const assert = require('assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const vm = require('vm')
const { createHash } = require('crypto')
const { execFileSync } = require('child_process')
const { crc32, deflateSync } = require('node:zlib')
const { createRequire } = require('node:module')
const { pathToFileURL } = require('node:url')
const ts = require('typescript')
const backupModule = require('../cloudfunctions/ours/backup')
const { planFiles, planBackupBatches, mediaEntry, selectBackupRecords, zipBackupPart, PART_BYTES } = backupModule
const backupPagePath = 'miniprogram/subpages/backup/backup.ts'
const previousRef = process.env.OURS_PREVIOUS_CLOUD_REF || '9f75610f19b627ec5d4e0c8bf7389169ce7fd813'
const previousSource = file => execFileSync('git', ['show', `${previousRef}:${file}`], { encoding: 'utf8' })

function loadBackupPage(source, { Date, wx, callOurs, todayKey }) {
  const session = { openid: 'alice', coupleId: 'space' }
  const services = {
    'cloud-api': { callOurs },
    session: { requireSession: () => session, coupleId: () => session.coupleId,
      captureCoupleWriteSession: () => ({ getCurrent: () => session }) },
    'page-boot': { ensureCloudReady: async () => {} },
    theme: { getThemeStyle: () => '', syncTheme() {} },
    date: { todayKey },
  }
  let page
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  })
  vm.runInNewContext(outputText, {
    exports: {}, wx, Date, Error, setTimeout, clearTimeout,
    require: id => services[path.basename(id)], Page: definition => { page = definition },
  })
  return { ...page, setData(data) { Object.assign(this.data, data) } }
}

function syntheticPng(index) {
  const chunk = (type, data) => {
    const name = Buffer.from(type)
    const result = Buffer.alloc(data.length + 12)
    result.writeUInt32BE(data.length)
    name.copy(result, 4)
    data.copy(result, 8)
    result.writeUInt32BE(crc32(Buffer.concat([name, data])), result.length - 4)
    return result
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(1)
  header.writeUInt32BE(1, 4)
  header.set([8, 2], 8)
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from([0, index, 255 - index, 100]))), chunk('IEND', Buffer.alloc(0)),
  ])
}

const originalFetch = global.fetch
const file = (n, size) => ({ fileID: `cloud://${n}`, path: `media/${n}.bin`, ...(size === undefined ? {} : { size }) })
let calls = 0, running = 0, peak = 0, mode = 'ok', archived
const archiveDirectories = []
const LARGE_BYTES = 210 * 1024 * 1024
const cloud = {
  async getTempFileURL({ fileList }) {
    calls++
    if (mode === 'mixed' && fileList.includes('cloud://no-link')) throw new Error('URL request failed')
    return { fileList: fileList.reverse().map(fileID => ({ fileID, status: 0, tempFileURL: `https://example.test/${fileID.slice(8)}` })) }
  },
  async uploadFile({ fileContent }) {
    archiveDirectories.push(path.dirname(fileContent.path))
    if (mode === 'upload-error') throw Error('upload failed')
    if (mode === 'large') {
      execFileSync('unzip', ['-t', fileContent.path], { stdio: 'pipe' })
      assert.match(execFileSync('unzip', ['-l', fileContent.path]).toString(), new RegExp(`${LARGE_BYTES}.*media/large.bin`))
    }
    const chunks = []
    for await (const chunk of fileContent) if (mode !== 'large') chunks.push(chunk)
    if (mode !== 'large') archived = Buffer.concat(chunks)
    return { fileID: 'cloud://zip' }
  },
}
const webStream = (size, byte = 65) => new ReadableStream({ pull(controller) { if (!size) return controller.close(); const n = Math.min(size, 65536); size -= n; controller.enqueue(new Uint8Array(n).fill(byte)) } })
global.fetch = async (url, options = {}) => {
  const id = url.split('/').pop()
  const unknownSize = mode === 'unknown' || id === 'no-size'
  if (options.method === 'HEAD') {
    running++; peak = Math.max(peak, running); await new Promise(resolve => setTimeout(resolve, 1)); running--
    return new Response(null, { status: mode === 'range' || unknownSize ? 405 : 200, headers: { 'content-length': id === 'large' ? String(LARGE_BYTES) : '3' } })
  }
  if (options.headers?.Range) return unknownSize ? new Response(null, { status: 200 }) : new Response(webStream(1), { status: 206, headers: { 'content-range': 'bytes 0-0/3' } })
  if (id === 'mid-read') {
    let read = false
    return new Response(new ReadableStream({ pull(controller) {
      if (read) return controller.error(new Error('stream disconnected'))
      read = true
      controller.enqueue(Uint8Array.of(65))
    } }))
  }
  if (id === 'no-read') return new Response(null, { status: 404 })
  return new Response(webStream(id === 'large' ? LARGE_BYTES : id === 'short' ? 2 : id === 'long' ? 4 : 3), { status: 200 })
}

async function verifyArchive() {
  const files = Array.from({ length: 120 }, (_, i) => file(String(i)))
  const groups = await planFiles(cloud, files)
  assert.equal(groups.flat().length, 120); assert.equal(calls, 3); assert.ok(peak <= 6 && peak > 1)
  mode = 'range'; assert.equal((await planFiles(cloud, [file('small')]))[0][0].size, 3)
  mode = 'unknown'; assert.equal((await planFiles(cloud, [file('small')]))[0][0].size, undefined)
  mode = 'ok'; const planned = await planFiles(cloud, [file('large'), file('small')]); assert.equal(planned.length, 2); assert.equal(planned[0][0].size, LARGE_BYTES)
  const mixed = ['small', 'no-link', 'no-size', 'no-read', 'mid-read', 'short', 'long', 'good-after-failures'].map(id => file(id))
  mode = 'mixed'
  const mixedPlan = (await planFiles(cloud, mixed)).flat()
  assert.deepEqual(mixedPlan.map(item => item.size), [3, undefined, undefined, 3, 3, 3, 3, 3])
  assert.deepEqual((await planFiles(cloud, mixed)).map(group => group.length), [1, 1, 1, 5])
  const snapshot = { version: 4, coupleId: 'space', id: 'test', parts: 2, records: { exportedAt: 12345, moments: Array.from({ length: 500 }, () => ({ text: '一条回忆' })) }, files: mixedPlan }
  const nearTarget = [file('near', PART_BYTES - 1024), file('small', 3)]
  assert.equal((await planFiles(cloud, nearTarget)).length, 1)
  const budgeted = await planFiles(cloud, nearTarget, snapshot.records)
  assert.deepEqual(budgeted.groups.map(group => group.length), [1, 1])
  assert.equal(budgeted.deliveryPlan.oversizedParts, 1)
  const delivery = await planFiles(cloud, [file('large'), file('no-size'), file('small')], snapshot.records)
  assert.deepEqual(delivery.groups.map(group => group.length), [1, 1, 1])
  assert.deepEqual(delivery.deliveryPlan, { targetBytes: PART_BYTES, oversizedParts: 1, unknownSizeFiles: 1 })
  const name = 'Ours-2026-01-01-test-1.zip'
  const result = await zipBackupPart(cloud, snapshot, 0, mixedPlan, undefined, name)
  assert.equal(result.missing, 6)
  assert.equal(result.bytes, archived.length)
  assert.equal(result.sha256, createHash('sha256').update(archived).digest('hex'))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ours-verify-'))
  try {
    const zip = path.join(dir, 'a.zip'); fs.writeFileSync(zip, archived)
    const entry = name => execFileSync('unzip', ['-p', zip, name]).toString()
    execFileSync('unzip', ['-t', zip], { stdio: 'pipe' })
    assert.deepEqual(JSON.parse(entry('records.json')), snapshot.records)
    assert.deepEqual(JSON.parse(entry('media-manifest.json')), mixedPlan)
    const details = execFileSync('unzip', ['-v', zip]).toString()
    const recordsRow = details.match(/^\s*(\d+)\s+Stored\s+(\d+).*records\.json$/m)
    const bytes = Number(recordsRow?.[2])
    const previousBytes = Buffer.byteLength(JSON.stringify(snapshot.records, null, 2))
    assert.equal(bytes, Buffer.byteLength(entry('records.json')))
    assert.ok(bytes < previousBytes * 0.8)
    console.log(`records.json: ${previousBytes} -> ${bytes} bytes per volume`)
    assert.equal(entry('media/small.bin'), 'AAA')
    assert.equal(entry('media/good-after-failures.bin'), 'AAA')
    const status = JSON.parse(entry('backup-status.json'))
    assert.deepEqual(status, {
      part: 0, parts: 2, missing: mixed.slice(1, -1).map(({ fileID, path }, index) => ({
        fileID, path, reason: ['link_unavailable', 'size_unavailable', 'read_failed', 'read_failed', 'size_changed', 'size_changed'][index],
      })),
      volumeManifest: { snapshotId: 'test', name, volume: 1, volumes: 2, mediaIndexes: [0, 1, 2, 3, 4, 5, 6, 7] },
    })
    assert.deepEqual(execFileSync('unzip', ['-Z1', zip]).toString().trim().split('\n'), [
      'records.json', 'media-manifest.json', 'media/small.bin', 'media/good-after-failures.bin', 'backup-status.json',
    ])
    const secondFiles = [mixedPlan.at(-1)]
    const secondName = name.replace('-1.zip', '-2.zip')
    await zipBackupPart(cloud, snapshot, 1, secondFiles, undefined, secondName)
    fs.writeFileSync(zip, archived)
    execFileSync('unzip', ['-t', zip], { stdio: 'pipe' })
    assert.deepEqual(JSON.parse(entry('records.json')), snapshot.records)
    assert.deepEqual(JSON.parse(entry('media-manifest.json')), mixedPlan)
    assert.deepEqual(JSON.parse(entry('backup-status.json')).volumeManifest, {
      snapshotId: 'test', name: secondName, volume: 2, volumes: 2, mediaIndexes: [7],
    })
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  const beforeUploadFailure = archiveDirectories.length
  mode = 'upload-error'; await assert.rejects(zipBackupPart(cloud, snapshot, 0, [file('small', 3)]), /云存储上传备份卷失败/)
  assert.equal(archiveDirectories.length, beforeUploadFailure + 1)
  assert.equal(fs.existsSync(archiveDirectories.at(-1)), false)
  mode = 'ok'; assert.equal((await zipBackupPart(cloud, snapshot, 0, [mixedPlan[1]])).missing, 0)
  mode = 'large'; assert.ok((await zipBackupPart(cloud, snapshot, 0, [file('large', LARGE_BYTES)])).bytes > LARGE_BYTES)
  assert.equal(archiveDirectories.length, beforeUploadFailure + 3)
  assert.deepEqual(archiveDirectories.filter(directory => fs.existsSync(directory)), [])
  console.log('PASS: real ZIP contents, compressed metadata, budget, byte count and SHA-256, media errors and 210 MiB streaming')
}

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

async function verifyReceipts() {
  const day = 86400000
  let now = Date.parse('2026-01-01T15:59:58Z')
  class Clock extends Date { static now() { return now } }
  const couple = {
    _id: 'space', memberA: { openid: 'alice' }, memberB: { openid: 'bob' }, startDate: '2023-01-01',
    anniversaryEditReceipts: { synthetic: { fingerprint: 'receipt', expiresAt: now + day } },
  }
  const historicalAnniversary = { _id: 'old-ann', coupleId: 'space', title: '历史纪念日', date: '2023-01-01', remind: true }
  const snapshots = new Map(), storedZips = new Map(), deleted = [], builds = []
  const zipControls = []
  let transactionTail = Promise.resolve()
  let user = 'alice'
  let waits = 0
  let retryMetrics
  let heldReceiptSigning
  const signingTimeouts = []
  let momentRows = [], commentRows = [], likeRows = []
  const downloadLog = []
  const cloudEnv = {}
  let interactionRead, artifactUpload
  let readCounts, registrationFailure, failDelete, failTransactionRead, failZipUpload
  const warnings = []
  const comparison = test => Object.assign({ test }, { and: other => comparison(value => test(value) && other.test(value)) })
  const sameType = (value, target) => target instanceof Date ? value instanceof Date : typeof value === typeof target && !(value instanceof Date)
  const collection = (name, transactional = false) => {
    if (name !== 'couples') {
      const data = { moments: momentRows, anniversaries: [historicalAnniversary], moment_comments: commentRows, moment_likes: likeRows }[name] || []
      return { where(filters) {
        let limit = Infinity
        return {
          orderBy() { return this },
          limit(value) { limit = value; return this },
          field() { return this },
          async get() {
            if (interactionRead && filters.momentId?.values) await interactionRead(name, filters.momentId.values)
            const rows = data.filter(row => Object.entries(filters).every(([key, expected]) =>
              expected?.test ? expected.test(row[key]) : row[key] === expected))
              .sort((a, b) => a._id < b._id ? -1 : a._id > b._id ? 1 : 0).slice(0, limit)
            if (readCounts) readCounts[name] = (readCounts[name] || 0) + rows.length
            // The SDK rehydrates Date values in the same realm as the cloud handler.
            return { data: rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) =>
              [key, value instanceof Date ? new Clock(value.getTime()) : value]))) }
          },
        }
      } }
    }
    return { doc(id) {
      assert.equal(id, 'space')
      return {
        async get() {
          if (retryMetrics) { retryMetrics.reads++; now += 40 }
          if (transactional && failTransactionRead) {
            failTransactionRead = false
            throw new Error('synthetic registration lookup unavailable')
          }
          const data = structuredClone(couple)
          if (retryMetrics?.expiryChecks !== undefined) {
            for (const job of Object.values(data.backupJobs || {})) {
              const { expiresAt } = job
              Object.defineProperty(job, 'expiresAt', { get() { retryMetrics.expiryChecks++; return expiresAt } })
            }
          }
          return { data }
        },
        async update({ data }) {
          if (retryMetrics) { retryMetrics.writes++; now += 40 }
          const registering = data.backupJobs && Object.keys(data).some(key => key.startsWith('mediaCleanup.'))
          const failure = registering ? registrationFailure : undefined
          if (failure) registrationFailure = undefined
          if (failure?.endsWith('-unknown')) failTransactionRead = true
          if (failure?.startsWith('before')) throw new Error('synthetic registration failure')
          for (const [key, value] of Object.entries(data)) {
            if (key.startsWith('mediaCleanup.')) {
              couple.mediaCleanup ||= {}
              const id = key.split('.')[1]
              if (value.remove) delete couple.mediaCleanup[id]
              else couple.mediaCleanup[id] = structuredClone(value.set ?? value)
            } else couple[key] = structuredClone(value.set)
          }
          if (failure?.startsWith('after')) throw new Error('synthetic lost registration reply')
        },
      }
    } }
  }
  const db = {
    command: {
      set: value => ({ set: value }), remove: () => ({ remove: true }),
      gt: target => comparison(value => sameType(value, target) && value > target),
      lt: target => comparison(value => sameType(value, target) && value < target),
      gte: target => comparison(value => sameType(value, target) && value >= target),
      lte: target => comparison(value => sameType(value, target) && value <= target),
      exists: present => comparison(value => (value !== undefined) === present),
      in: values => Object.assign(comparison(value => values.includes(value)), { values }),
      and: clauses => Object.assign({}, ...clauses.filter(clause => !clause.references)),
      or: () => ({ references: true }),
    }, collection,
    async runTransaction(callback) {
      if (retryMetrics) retryMetrics.transactions++
      const result = transactionTail.then(() => callback({ collection: name => collection(name, true) }))
      transactionTail = result.catch(() => {})
      return result
    },
  }
  const sdk = {
    init() {}, database: () => db, getWXContext: () => ({ OPENID: user, ENV: 'test' }),
    async uploadFile({ cloudPath, fileContent }) {
      const fileID = `cloud://test.bucket/${cloudPath}`
      if (cloudPath.endsWith('.json')) {
        snapshots.set(fileID, JSON.parse(fileContent.toString('utf8')))
        if (artifactUpload) await artifactUpload(fileID)
      }
      else {
        if (failZipUpload) throw new Error('synthetic ZIP upload failure')
        const chunks = []
        for await (const chunk of fileContent) chunks.push(chunk)
        storedZips.set(fileID, Buffer.concat(chunks))
      }
      return { fileID }
    },
    async downloadFile({ fileID }) {
      const fileContent = snapshots.has(fileID) ? Buffer.from(JSON.stringify(snapshots.get(fileID))) : null
      downloadLog.push({ fileID, bytes: fileContent?.length ?? 0 })
      if (!fileContent) throw Object.assign(new Error('storage file not exists'), { errCode: -503003 })
      return { fileContent }
    },
    async getTempFileURL({ fileList }) {
      if (heldReceiptSigning) return heldReceiptSigning.promise
      return { fileList: fileList.map(fileID => ({ fileID, status: 0, tempFileURL: `https://example.test/receipt?t=${now}` })) }
    },
    async deleteFile({ fileList }) {
      deleted.push(...fileList)
      if (!failDelete) for (const fileID of fileList) {
        snapshots.delete(fileID)
        storedZips.delete(fileID)
      }
      return { fileList: fileList.map(fileID => ({ fileID, status: failDelete ? -1 : 0 })) }
    },
  }
  const server = fs.readFileSync(path.join(__dirname, '../cloudfunctions/ours/index.js'), 'utf8')
  const load = (plan = planFiles, oldRuntime) => {
    const context = vm.createContext({
      exports: {}, console: { ...console, warn: (...args) => warnings.push(args.join(' ')) }, Date: Clock, Buffer, process: { env: cloudEnv },
      setTimeout: (callback, delay) => {
        if (delay === 750) waits++
        if (heldReceiptSigning) signingTimeouts.push(delay)
        return setImmediate(callback)
      },
      clearTimeout: clearImmediate,
      require: id => id === 'wx-server-sdk' ? sdk : id === './backup' ? oldRuntime?.backup ?? {
        ...backupModule, planFiles: plan,
        async zipBackupPart(_sdk, snapshot, part, files, token, name) {
          const fileID = `cloud://test.bucket/backups/space/${snapshot.id}/part-${part + 1}-${token}.zip`
          builds.push({ fileID, part, files })
          const control = zipControls.shift()
          if (control) { control.entered.resolve(); await control.release.promise }
          return snapshot.version >= 3 ? zipBackupPart(sdk, snapshot, part, files, token, name) : { fileID, missing: 0, bytes: 123, sha256: 'a'.repeat(64) }
        },
      } : require(id),
    })
    vm.runInContext((oldRuntime?.server ?? server) + '\nexports.serialize = serializeCouple', context)
    return context.exports
  }
  const first = load(), second = load()
  const invoke = (instance, action, payload = {}) => instance.main({ action, payload: { coupleId: 'space', ...payload } })
  const requestId = 'backup-request-1234'
  const assertDownloads = (...fileIDs) => {
    const entries = downloadLog.splice(0)
    assert.deepEqual(entries, fileIDs.map(fileID => ({ fileID, bytes: Buffer.byteLength(JSON.stringify(snapshots.get(fileID))) })))
    return entries.reduce((total, entry) => total + entry.bytes, 0)
  }
  const start = await invoke(first, 'startBackup', { requestId })
  assert.equal(start.ok, true, start.error)
  const { snapshotFileID, generateUntil } = start.data
  assert.equal(generateUntil, now + day)
  assert.equal(snapshots.size, 1)
  const replay = await invoke(second, 'startBackup', { requestId })
  assert.equal(replay.data.snapshotFileID, snapshotFileID)
  assert.equal(snapshots.size, 1)
  assert.equal('backupJobs' in first.serialize(couple), false)
  assert.equal('anniversaryEditReceipts' in first.serialize(couple), false)
  const archivedRecords = snapshots.get(snapshotFileID).records
  assert.equal('anniversaryEditReceipts' in archivedRecords.space, false)
  assert.deepEqual(archivedRecords.anniversaries, [historicalAnniversary])
  assert.deepEqual({ ...start.data.deliveryPlan }, { targetBytes: PART_BYTES, oversizedParts: 0, unknownSizeFiles: 0 })
  const other = await invoke(first, 'startBackup', { requestId: 'backup-request-5678' })
  assert.equal(other.ok, true, other.error)
  const otherVolume = { snapshotFileID: other.data.snapshotFileID, part: 0 }
  const beforeMidnight = await invoke(first, 'exportBackupPart', otherVolume)
  assert.equal(beforeMidnight.ok, true, beforeMidnight.error)
  now += 3000
  const afterMidnight = await invoke(first, 'exportBackupPart', { ...otherVolume, replaceFileID: beforeMidnight.data.fileID })
  assert.equal(afterMidnight.ok, true, afterMidnight.error)
  assert.notEqual(beforeMidnight.data.fileID, afterMidnight.data.fileID)
  assert.equal(beforeMidnight.data.name, afterMidnight.data.name)
  builds.length = 0
  now = generateUntil - 1
  const payload = { snapshotFileID, part: 0 }
  const control = { entered: deferred(), release: deferred() }
  zipControls.push(control)
  const generating = invoke(first, 'exportBackupPart', payload)
  await Promise.race([control.entered.promise, generating.then(result => assert.fail(result.error || 'ZIP generation exited before starting'))])
  user = 'bob'
  const joining = invoke(second, 'exportBackupPart', payload)
  while (!waits) await new Promise(resolve => setImmediate(resolve))
  assert.equal(builds.length, 1)
  now = generateUntil + 1
  control.release.resolve()
  const [generated, joined] = await Promise.all([generating, joining])
  assert.equal(generated.ok, true, generated.error)
  assert.equal(joined.data.fileID, generated.data.fileID)
  assert.equal(generated.data.expiresAt, now + day)
  const zipBytes = storedZips.get(joined.data.fileID)
  assert.match(generated.data.name, /^Ours-2026-01-01-[a-f0-9]{24}-1\.zip$/)
  assert.notEqual(generated.data.name, afterMidnight.data.name)
  assert.equal(generated.data.bytes, zipBytes.length)
  assert.equal(generated.data.sha256, createHash('sha256').update(zipBytes).digest('hex'))
  assert.equal(builds.length, 1)
  snapshots.delete(snapshotFileID)
  now++
  const retrieved = await invoke(second, 'exportBackupPart', payload)
  assert.equal(retrieved.data.fileID, generated.data.fileID)
  assert.notEqual(retrieved.data.url, generated.data.url)

  // Signing is optional even if the SDK request never settles. The stored ZIP remains claimable.
  heldReceiptSigning = deferred()
  const beforeSlowSigning = builds.length
  const fallback = await Promise.race([
    invoke(second, 'exportBackupPart', payload),
    new Promise(resolve => setImmediate(() => setImmediate(() => resolve(null)))),
  ])
  assert.ok(fallback?.ok, 'a stalled URL signer must not block the ZIP receipt')
  assert.equal(fallback.data.fileID, retrieved.data.fileID)
  assert.equal(fallback.data.sha256, retrieved.data.sha256)
  assert.equal(fallback.data.url, undefined)
  assert.deepEqual(signingTimeouts, [2000])
  assert.equal(builds.length, beforeSlowSigning)
  heldReceiptSigning = undefined
  user = 'stranger'
  assert.equal((await invoke(second, 'exportBackupPart', payload)).ok, false)
  user = 'bob'
  now = generated.data.expiresAt
  const expired = await invoke(second, 'exportBackupPart', payload)
  assert.equal(expired.ok, false); assert.match(expired.error, /快照已过期|不可用/)

  // A version 1 snapshot has no groups or stored sizes, and older callers send no extra fields.
  const oldID = 'cloud://test.bucket/backups/space/old/snapshot.json'
  const oldFiles = Array.from({ length: 12 }, (_, index) => ({ ...file(index), fileID: `cloud://test.bucket/moments/space/images/legacy-${index}.bin` }))
  snapshots.set(oldID, { version: 1, id: 'old', coupleId: 'space', parts: 2, records: { exportedAt: now }, files: oldFiles })
  const olderPayload = { snapshotFileID: oldID, part: 1 }
  const slow = { entered: deferred(), release: deferred() }
  zipControls.push(slow)
  const stale = invoke(first, 'exportBackupPart', olderPayload)
  await Promise.race([slow.entered.promise, stale.then(result => assert.fail(result.error || 'ZIP generation exited before starting'))])
  const staleFile = builds.at(-1).fileID
  now += 15 * 60 * 1000 + 1
  const winner = await invoke(second, 'exportBackupPart', olderPayload)
  assert.equal(winner.ok, true, winner.error)
  assert.match(winner.data.name, /^Ours-\d{4}-\d{2}-\d{2}-2\.zip$/)
  assert.deepEqual(Array.from(builds.at(-1).files, item => item.fileID), oldFiles.slice(10).map(item => item.fileID))
  slow.release.resolve()
  assert.equal((await stale).ok, false)
  assert.ok(deleted.includes(staleFile))
  assert.notEqual(winner.data.fileID, staleFile)
  assert.equal((await invoke(first, 'exportBackupPart', olderPayload)).data.fileID, winner.data.fileID)
  const replacement = await invoke(first, 'exportBackupPart', { ...olderPayload, replaceFileID: winner.data.fileID })
  assert.equal(replacement.ok, true, replacement.error)
  assert.notEqual(replacement.data.fileID, winner.data.fileID)
  assert.equal((await invoke(second, 'exportBackupPart', { ...olderPayload, replaceFileID: winner.data.fileID })).data.fileID, replacement.data.fileID)
  assert.ok(Object.values(couple.mediaCleanup).some(task => task.fileIDs.includes(replacement.data.fileID) && task.readyAt > replacement.data.expiresAt))

  const version2ID = 'cloud://test.bucket/backups/space/version2/snapshot.json'
  const version2Files = [{ ...file('legacy-sized', 3), fileID: 'cloud://test.bucket/moments/space/images/legacy-sized.bin' }]
  snapshots.set(version2ID, { version: 2, id: 'version2', coupleId: 'space', parts: 1, records: { exportedAt: now }, files: version2Files, groups: [version2Files] })
  const version2 = await invoke(first, 'exportBackupPart', { snapshotFileID: version2ID, part: 0 })
  assert.equal(version2.ok, true, version2.error)
  assert.equal(builds.at(-1).files[0].size, 3)

  snapshots.delete(oldID)
  const originalJobs = couple.backupJobs
  const recentJobs = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [
    `prior-volume-${i}`, { expiresAt: now + (i % 5 ? day : -1) },
  ]))
  couple.backupJobs = { ...originalJobs, ...recentJobs }
  const beforeReclaim = builds.length
  retryMetrics = { reads: 0, writes: 0, transactions: 0, expiryChecks: 0 }
  const reclaimed = await invoke(second, 'exportBackupPart', olderPayload)
  const reclaimCost = retryMetrics
  retryMetrics = undefined
  assert.equal(reclaimed.ok, true, reclaimed.error)
  assert.equal(reclaimed.data.fileID, replacement.data.fileID)
  assert.equal(reclaimed.data.sha256, replacement.data.sha256)
  assert.equal(builds.length, beforeReclaim)
  assert.deepEqual(reclaimCost, { reads: 2, writes: 0, transactions: 1, expiryChecks: 1 })
  assert.deepEqual(couple.backupJobs, { ...originalJobs, ...recentJobs })
  couple.backupJobs = originalJobs
  console.log('Legacy ZIP reclaim after the snapshot disappears:', reclaimCost)
  console.log('PASS: idempotent snapshot receipt, cross-instance ZIP claim and reuse, independent expiry, stale-writer fencing, replacement and legacy snapshot')

  user = 'alice'
  const planning = { entered: deferred(), release: deferred() }
  const planner = load(async (...args) => {
    planning.entered.resolve()
    await planning.release.promise
    return planFiles(...args)
  })
  const planningPayload = { requestId: 'already-planning-backup' }
  const snapshotCount = snapshots.size
  const original = invoke(planner, 'startBackup', planningPayload)
  await planning.entered.promise
  assert.equal(couple.spaceGate.backup, null)
  const captureBeforeRetry = structuredClone(couple.backupCaptures)
  const retryStart = now
  retryMetrics = { reads: 0, writes: 0, transactions: 0 }
  const pending = await invoke(second, 'startBackup', planningPayload)
  const cost = { ...retryMetrics, elapsedMs: now - retryStart }
  retryMetrics = undefined
  const captureAfterRetry = structuredClone(couple.backupCaptures)
  planning.release.resolve()
  const planned = await original
  assert.equal(pending.ok, false)
  assert.match(pending.error, /备份正在规划，请稍后重试领取/)
  assert.equal(planned.ok, true, planned.error)
  assert.equal(Object.keys(captureBeforeRetry).length, 1)
  assert.deepEqual(captureAfterRetry, captureBeforeRetry)
  assert.deepEqual(couple.backupCaptures, {})
  assert.equal((await invoke(second, 'startBackup', planningPayload)).data.snapshotFileID, planned.data.snapshotFileID)
  assert.equal(snapshots.size, snapshotCount + 1)
  console.log('Same-request retry while planning (40 ms per DB read/write):', cost)
  assert.deepEqual(cost, { reads: 1, writes: 0, transactions: 0, elapsedMs: 40 })

  const started = deferred(), lateHead = deferred(), heldURLs = deferred(), signing = deferred()
  const starts = []
  let elapsed = 0, expire
  let allHeadsAvailable = false
  const edgeHead = deferred(), edgeHeadStarted = deferred()
  const budgetBackup = { exports: {} }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../cloudfunctions/ours/backup.js'), 'utf8'), {
    module: budgetBackup, require, Buffer, URL,
    performance: { now: () => elapsed }, AbortSignal,
    setTimeout(callback, delay) {
      const deadline = elapsed + delay
      expire = () => { elapsed = deadline; callback() }
      return 1
    },
    clearTimeout() {},
    async fetch(url, options) {
      starts.push({ url, options, elapsed })
      if (allHeadsAvailable && url.endsWith('/49.jpg')) {
        edgeHeadStarted.resolve()
        return edgeHead.promise
      }
      if (allHeadsAvailable || starts.length === 1) return new Response(null, { headers: { 'content-length': '3' } })
      if (starts.length === 7) started.resolve()
      return lateHead.promise
    },
  })
  const media = Array.from({ length: 10 }, (_, i) => `cloud://test.bucket/moments/space/${i}.jpg`)
  momentRows = [{ _id: 'with-media', coupleId: 'space', images: media }]
  const timedClient = load(budgetBackup.exports.planFiles)
  const timed = invoke(timedClient, 'startBackup', { requestId: 'probe-deadline-http' })
  await started.promise
  expire()
  const result = await timed
  assert.equal(result.ok, true, result.error)
  assert.equal(result.data.deliveryPlan.unknownSizeFiles, 9)
  assert.deepEqual(snapshots.get(result.data.snapshotFileID).files.map(item => item.size), [3, ...Array(9).fill(undefined)])
  lateHead.resolve(new Response(null, { status: 405 }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(starts.length, 7, 'late HEADs cannot start Range requests or the next files')
  assert(starts.every(call => call.options.method === 'HEAD' && call.elapsed === 0))

  let signCalls = 0
  sdk.getTempFileURL = async () => { signCalls++; signing.resolve(); return heldURLs.promise }
  momentRows[0].images = Array.from({ length: 55 }, (_, i) => `cloud://test.bucket/moments/space/${i}.jpg`)
  const lateSigning = invoke(timedClient, 'startBackup', { requestId: 'probe-deadline-signing' })
  await signing.promise
  expire()
  const unsigned = await lateSigning
  assert.equal(unsigned.ok, true, unsigned.error)
  assert.equal(unsigned.data.deliveryPlan.unknownSizeFiles, 55)
  assert.equal(snapshots.get(unsigned.data.snapshotFileID).files.length, 55)
  heldURLs.resolve({ fileList: [] })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(signCalls, 1)
  assert.equal(starts.length, 7)
  console.log('PASS: the probe deadline stops HTTP and URL batches while snapshots register unknown media sizes')

  // Generate and claim independently importable ZIPs through the production action handlers.
  const dateBatchDir = process.env.OURS_WX_DATE_BATCH_DIR
  momentRows = [
    { _id: 'date-a', coupleId: 'space', kind: 'post', momentDate: '2024-01-31', createdAt: Date.parse('2024-02-12T12:00:00Z'), content: '日期批次一', images: [], videos: [] },
    { _id: 'date-b', coupleId: 'space', kind: 'post', createdAt: Date.parse('2024-01-31T16:00:00Z'), content: '日期批次二', images: [], videos: [] },
  ]
  const datedHistory = [
    ['legacy-time', '2024-02-02', { time: Date.parse('2024-02-01T16:00:00Z') }],
    ['legacy-date-time', '2024-02-03', { time: new Date('2024-02-02T16:00:00Z') }],
    ['date-created', '2024-02-04', { createdAt: new Date('2024-02-03T16:00:00Z') }],
    ['date-sort', '2024-02-05', { sortAt: new Date('2024-02-04T16:00:00Z'), createdAt: Date.parse('2024-02-06T08:00:00Z'), momentDate: '2024-02-31' }],
  ]
  const today = new Date(now + 8 * 3600000).toISOString().slice(0, 10)
  momentRows.push(...datedHistory.map(([_id, , fields]) => ({ _id, coupleId: 'space', kind: 'post', content: _id, ...fields })),
    { _id: 'unknown-date', coupleId: 'space', kind: 'post', content: '无时间' },
    { _id: 'explicit-date', coupleId: 'space', kind: 'post', content: '以发生日为准', momentDate: '2024-02-08', time: now })
  commentRows = [{ _id: 'comment-a', coupleId: 'space', momentId: 'date-a', content: '随所属回忆', createdAt: Date.parse('2024-02-03T12:00:00Z') }]
  for (let index = 0; index < 40; index++) {
    const _id = `other-${index}`
    momentRows.push({ _id, coupleId: 'space', kind: 'post', momentDate: '2023-10-01', content: '范围外', createdAt: Date.parse('2023-10-01T01:00:00Z') })
    commentRows.push({ _id, coupleId: 'space', momentId: _id })
  }
  couple.memberA.avatarUrl = 'https://example.test/old-avatar.png'
  couple.curatedBooks = [{ id: 'book', title: '跨日手选', ids: ['date-b', 'date-a'], version: 4, lastEdit: 'internal' }]
  readCounts = {}
  const fullDateFixture = await invoke(first, 'startBackup', { requestId: 'full-date-read-count' })
  assert.equal(fullDateFixture.ok, true, fullDateFixture.error)
  const fullReads = Object.values(readCounts).reduce((sum, count) => sum + count, 0)
  const { parseWxBackup } = await import('../web/wx-import.js')
  const { prepareWxMemories } = await import('../web/wx-prepare.js')
  const dateSnapshots = new Set()
  for (const [index, date, id] of [[1, '2024-01-31', 'date-a'], [2, '2024-02-01', 'date-b']]) {
    const dateRange = { from: date, to: date }
    const request = { dateRange, requestId: 'synthetic-date-request' }
    readCounts = {}
    const started = await invoke(first, 'startBackup', request)
    assert.equal(started.ok, true, started.error)
    const rangeReads = Object.values(readCounts).reduce((sum, count) => sum + count, 0)
    assert.equal(readCounts.moments, 1)
    assert.equal(readCounts.moment_comments, index === 1 ? 1 : 0)
    assert(rangeReads < fullReads)
    console.log(`Date ${date}: ${rangeReads} documents returned versus ${fullReads} for full capture`)
    assert.deepEqual({ ...started.data.dateRange }, dateRange)
    assert.equal(started.data.parts, 1)
    const { snapshotFileID } = started.data
    dateSnapshots.add(snapshotFileID)
    assert.equal((await invoke(second, 'startBackup', request)).data.snapshotFileID, snapshotFileID)
    const claimed = await invoke(second, 'exportBackupPart', { snapshotFileID, part: 0 })
    assert.equal(claimed.ok, true, claimed.error)
    const archive = storedZips.get(claimed.data.fileID)
    assert.deepEqual(structuredClone(snapshots.get(snapshotFileID).records.space.curatedBooks), [{ id: 'book', title: '跨日手选', ids: [id] }])
    const parsed = await parseWxBackup([new Blob([archive])])
    assert.deepEqual(parsed.records.moments.map(item => item._id), [id])
    assert.equal(parsed.records.moment_comments.length, index === 1 ? 1 : 0)
    assert(parsed.warnings.some(warning => warning.includes('历史头像未打包')))
    const prepared = await prepareWxMemories(parsed)
    assert.deepEqual(prepared.ready.map(item => item.memory.date), [date])
    assert.equal(prepared.ready[0].memory.media.length, 0)
    assert.equal(started.data.migration.textOnly, 1)
    if (dateBatchDir) fs.writeFileSync(path.join(dateBatchDir, `date-batch-${index}.zip`), archive)
  }
  assert.equal(dateSnapshots.size, 2)
  const fullRecords = snapshots.get(fullDateFixture.data.snapshotFileID).records
  assert.deepEqual(structuredClone(fullRecords.space.curatedBooks), [{ id: 'book', title: '跨日手选', ids: ['date-b', 'date-a'] }])
  delete couple.curatedBooks
  assert.equal(fullRecords.moments.length, momentRows.length)
  assert.equal(fullRecords.moments.find(item => item._id === 'unknown-date').momentDate, '0000-00-00')
  assert.equal(fullRecords.moments.find(item => item._id === 'unknown-date').createdAt, 0)
  const byDay = async date => {
    readCounts = {}
    const result = await invoke(first, 'startBackup', { dateRange: { from: date, to: date } })
    assert.equal(result.ok, true, result.error)
    assert((readCounts.moments || 0) <= 1, `${date} must use bounded reads, got ${readCounts.moments}`)
    return snapshots.get(result.data.snapshotFileID).records.moments
  }
  for (const [id, date] of [...datedHistory, ['explicit-date', '2024-02-08']]) {
    const selected = await byDay(date)
    assert.deepEqual(selected.map(item => [item._id, item.momentDate]), [[id, date]])
    assert.deepEqual(selected[0], fullRecords.moments.find(item => item._id === id))
    assert.deepEqual(selected, selectBackupRecords(fullRecords, { from: date, to: date }).moments)
  }
  assert.deepEqual(await byDay('2024-02-06'), [], 'a publication timestamp must not override the known sort date')
  assert.deepEqual(await byDay(today), [], 'read day must not absorb undated, historical, or explicitly dated records')
  console.log('PASS: historical numeric and Date timestamps use their Beijing business days, agree with full backups, and keep narrow reads')
  const invalidRange = await invoke(first, 'startBackup', { dateRange: { from: '2024-02-02', to: '2024-02-01' } })
  assert.equal(invalidRange.ok, false)
  assert.match(invalidRange.error, /日期范围/)
  momentRows = [{ _id: 'with-media', coupleId: 'space', images: Array.from({ length: 55 }, (_, i) => `cloud://test.bucket/moments/space/${i}.jpg`) }]
  commentRows = []
  readCounts = undefined
  delete couple.memberA.avatarUrl
  console.log('PASS: independent date ranges generate and claim ZIPs through both server actions, preserve Beijing date boundaries and carry associated comments')

  const finalBatch = deferred(), finalBatchStarted = deferred()
  allHeadsAvailable = true
  const previousHeads = starts.length
  const startedAt = elapsed
  signCalls = 0
  const signed = fileIDs => ({
    fileList: fileIDs.map(fileID => ({ fileID, status: 0, tempFileURL: `https://example.test/${fileID.split('/').pop()}` })),
  })
  sdk.getTempFileURL = async ({ fileList }) => {
    const result = signed(fileList)
    if (++signCalls === 2) {
      finalBatchStarted.resolve(result)
      return finalBatch.promise
    }
    return result
  }
  const partialPayload = { requestId: 'probe-deadline-later-batch' }
  const partialPlanning = invoke(timedClient, 'startBackup', partialPayload)
  const lateLinks = await finalBatchStarted.promise
  await edgeHeadStarted.promise
  elapsed = startedAt + 29999
  edgeHead.resolve(new Response(null, { headers: { 'content-length': '3' } }))
  await new Promise(resolve => setImmediate(resolve))
  expire()
  const partial = await partialPlanning
  assert.equal(partial.ok, true, partial.error)
  const partialSnapshots = snapshots.size
  const partialReplay = await invoke(second, 'startBackup', partialPayload)
  assert.equal(partialReplay.ok, true, partialReplay.error)
  assert.deepEqual(partialReplay.data, structuredClone(partial.data))
  assert.equal(snapshots.size, partialSnapshots)
  finalBatch.resolve(lateLinks)
  await new Promise(resolve => setImmediate(resolve))
  const metrics = {
    elapsedMs: elapsed - startedAt, signCalls, heads: starts.length - previousHeads,
    unknown: partial.data.deliveryPlan.unknownSizeFiles, parts: partial.data.parts,
  }
  console.log('55 media files with the second signing batch stalled:', metrics)
  assert.deepEqual(metrics, { elapsedMs: 30000, signCalls: 2, heads: 50, unknown: 5, parts: 6 })
  assert.deepEqual(snapshots.get(partial.data.snapshotFileID).files.map(item => item.size), [
    ...Array(50).fill(3), ...Array(5).fill(undefined),
  ])

  // Sizes unavailable during planning each reserve a volume. Sizes become available before claim.
  const dateCounts = [['2024-01-31', 64], ['2024-02-01', 65]]
  const jpg = Uint8Array.of(0xff, 0xd8, 0xff, 0xd9)
  momentRows = dateCounts.flatMap(([date, count]) => Array.from({ length: Math.ceil(count / 9) }, (_, group) => {
    const images = Array.from({ length: Math.min(9, count - group * 9) }, (_, index) =>
      `cloud://test.bucket/moments/space/${date}-${group}-${index}.jpg`)
    const imagePreviews = [{ image: images[0], fileID: `cloud://test.bucket/moments/space/previews/${date}-${group}.jpg` }]
    return { _id: `${date}-${group}`, coupleId: 'space', kind: 'post', momentDate: date,
      createdAt: Date.parse(`${date}T08:00:00Z`), content: '合成大批次', images, videos: [], imagePreviews,
      mediaItems: images.length, mediaBytes: (images.length + imagePreviews.length) * jpg.length }
  }))
  sdk.getTempFileURL = async ({ fileList }) => signed(fileList)
  let sizesAvailable = false
  const fixtureFetch = global.fetch
  global.fetch = async (url, options = {}) => {
    assert.equal(new URL(url).hostname, 'example.test')
    if (options.method === 'HEAD') return sizesAvailable
      ? new Response(null, { headers: { 'content-length': String(jpg.length) } }) : new Response(null, { status: 405 })
    if (!sizesAvailable) return new Response(null, { status: 404 })
    return new Response(jpg)
  }
  try {
    const full = await invoke(first, 'startBackup', { requestId: 'large-full-fixture' })
    assert.equal(full.ok, true, full.error)
    assert.equal(full.data.parts, 129)
    for (const [date, count] of dateCounts) {
      sizesAvailable = false
      const start = await invoke(first, 'startBackup', { requestId: 'large-date-fixture', dateRange: { from: date, to: date } })
      assert.equal(start.ok, true, start.error)
      assert.equal(start.data.parts, count)
      sizesAvailable = true
      const archives = []
      for (let part = 0; part < count; part++) {
        const claim = await invoke(second, 'exportBackupPart', { snapshotFileID: start.data.snapshotFileID, part })
        assert.equal(claim.ok, true, claim.error)
        assert.equal(claim.data.missing, 0)
        const archive = storedZips.get(claim.data.fileID)
        archives.push(new Blob([archive]))
        if (dateBatchDir) fs.writeFileSync(path.join(dateBatchDir, `large-date-${date}-${part + 1}.zip`), archive)
      }
      const parsed = await parseWxBackup(archives)
      const sourceRows = momentRows.filter(row => row.momentDate === date)
      assert.deepEqual([...parsed.mediaByFileID.keys()].sort(), sourceRows.flatMap(row => row.images).sort())
      assert(parsed.records.moments.every(row => !Object.hasOwn(row, 'imagePreviews') && !Object.hasOwn(row, 'mediaBytes')))
      const prepared = await prepareWxMemories(parsed)
      assert.deepEqual(prepared.skipped, [])
      assert.equal(prepared.ready.length, Math.ceil(count / 9))
      assert.ok(prepared.ready.every(item => item.memory.date === date))
      assert.equal(prepared.ready.reduce((total, item) => total + item.memory.media.length, 0), count)
    }
    const previewCount = momentRows.reduce((total, row) => total + row.imagePreviews.length, 0)
    console.log(`PASS: ${previewCount} derived previews add no volumes or ZIP entries; all 129 originals import in date batches of 64 and 65 ZIPs`)

    const date = '2024-03-01'
    const source = new Map(Array.from({ length: 129 }, (_, index) => [
      `cloud://test.bucket/moments/space/split-${index}.png`, syntheticPng(index),
    ]))
    const ids = [...source.keys()]
    const sameDayRows = Array.from({ length: 17 }, (_, index) => ({
      _id: `split-${String(index).padStart(2, '0')}`, coupleId: 'space', kind: 'post', momentDate: date,
      createdAt: Date.parse(`${date}T08:00:00Z`), content: `同日拆分 ${index}`, images: ids.slice(index * 8, (index + 1) * 8),
    }))
    sameDayRows.at(-1).images.push(ids[0]) // Shared media travels with both references.
    const outside = { ...sameDayRows[0], _id: 'outside', momentDate: '2024-03-02', images: [] }
    momentRows = [...sameDayRows, outside]
    commentRows = sameDayRows.map(row => ({ _id: `comment-${row._id}`, coupleId: 'space', momentId: row._id, content: '随回忆归档' }))
    const oldComments = commentRows
    const dateRange = { from: date, to: date }
    sizesAvailable = false
    global.fetch = async (url, options = {}) => {
      assert.equal(new URL(url).hostname, 'example.test')
      const data = source.get(`cloud://test.bucket/moments/space/${new URL(url).pathname.slice(1)}`)
      assert.ok(data)
      if (!sizesAvailable) return new Response(null, { status: 405 })
      if (options.method === 'HEAD') return new Response(null, { headers: { 'content-length': String(data.length) } })
      return new Response(data)
    }
    const unsplit = await invoke(first, 'startBackup', { requestId: 'same-day-legacy-plan', dateRange })
    assert.equal(unsplit.ok, true, unsplit.error)
    assert.equal(unsplit.data.parts, 129)
    const request = { requestId: 'same-day-split-plan', splitBatches: true, dateRange }
    const legacyBatch = await invoke(first, 'startBackup', { ...request, requestId: 'same-day-split-v5' })
    assert.equal(legacyBatch.ok, true, legacyBatch.error)
    const legacyRootID = legacyBatch.data.snapshotFileID
    assert.equal(snapshots.get(legacyRootID).version, 5, 'missing verified bucket prefix keeps the V5 writer')
    cloudEnv.OURS_UPLOAD_FILE_ID_PREFIX = 'cloud://test.bucket/'
    downloadLog.length = 0
    couple.curatedBooks = [{ id: 'cross-batches', title: '跨批次合辑', ids: [...sameDayRows.map(row => row._id), 'deleted-moment'] }]
    const firstBatch = await invoke(first, 'startBackup', request)
    assert.equal(firstBatch.ok, true, firstBatch.error)
    assertDownloads()
    const rootID = firstBatch.data.snapshotFileID
    const root = snapshots.get(rootID)
    const batchCount = firstBatch.data.batches
    assert.equal(firstBatch.data.batch, 1)
    assert.ok(batchCount > 1)
    assert.equal(root.version, 6)
    assert(!Object.hasOwn(root, 'files') && !Object.hasOwn(root, 'records'))
    assert(root.batches.every(batch => !Object.hasOwn(batch, 'groups') && Number.isInteger(batch.files)))
    const task = Object.values(couple.mediaCleanup).find(task => task.snapshotFileID === rootID)
    assert.deepEqual(new Set(snapshots.get(task.backupPinsFileID).fileIDs), new Set(ids))
    cloudEnv.OURS_BACKUP_SNAPSHOT_V6 = '0'
    const rollbackBatch = await invoke(second, 'startBackup', { ...request, requestId: 'same-day-v5-optout' })
    assert.equal(rollbackBatch.ok, true, rollbackBatch.error)
    assert.equal(snapshots.get(rollbackBatch.data.snapshotFileID).version, 5)
    assert.deepEqual(structuredClone((await invoke(second, 'startBackup', request)).data), structuredClone(firstBatch.data))
    assertDownloads()
    assert.match((await invoke(first, 'claimBackupBatch', { snapshotFileID: rootID, batch: batchCount + 1 })).error, /批次无效/)
    assertDownloads(rootID)
    const legacyClaim = await invoke(second, 'claimBackupBatch', { snapshotFileID: legacyRootID, batch: 1 })
    assert.deepEqual(structuredClone(legacyClaim.data), structuredClone(legacyBatch.data))
    const legacyBytes = assertDownloads(legacyRootID)
    const target = root.batches[0]
    const validRef = target.fileID
    target.fileID = root.batches[1].fileID
    assert.match((await invoke(first, 'exportBackupPart', { snapshotFileID: rootID, part: 0 })).error, /批次无效/)
    assertDownloads(rootID)
    target.fileID = validRef
    const child = snapshots.get(validRef)
    snapshots.set(validRef, { ...child, rootId: 'other-backup' })
    assert.match((await invoke(first, 'exportBackupPart', { snapshotFileID: rootID, part: 0 })).error, /批次无效/)
    assertDownloads(rootID, validRef)
    snapshots.set(validRef, child)

    // Resume after edits to the source: claim and ZIP generation use captured records and IDs.
    momentRows = []; commentRows = []; sizesAvailable = true
    const cleanupBefore = structuredClone(couple.mediaCleanup)
    const deletedBefore = deleted.length
    const pendingMediaKey = 'split-pinned-media'
    couple.mediaCleanup = { split: task, [pendingMediaKey]: { fileIDs: [ids[0]], readyAt: now } }
    const pinProtection = await invoke(second, 'runMediaCleanup')
    assert.equal(pinProtection.ok, true, pinProtection.error)
    assert.equal(pinProtection.data.deferred, 1)
    assert.equal(deleted.length, deletedBefore)
    const pinsBytes = assertDownloads(task.backupPinsFileID)
    couple.mediaCleanup = cleanupBefore
    const oldVolume = await invoke(second, 'exportBackupPart', { snapshotFileID: legacyRootID, batch: 1, part: 0 })
    assert.equal(oldVolume.ok, true, oldVolume.error)
    assert.equal(assertDownloads(legacyRootID), legacyBytes)
    const io = []
    const restoredIDs = new Set(), restoredMedia = new Set(), restoredComments = new Set(), batchIDs = new Set()
    const fixture = { date, batches: [], memories: [] }
    let firstVolume
    for (let batch = 1; batch <= batchCount; batch++) {
      const payload = { snapshotFileID: rootID, batch }
      const received = await invoke(second, 'claimBackupBatch', payload)
      assert.equal(received.ok, true, received.error)
      const claimBytes = assertDownloads(rootID)
      const batchFileID = root.batches[batch - 1].fileID
      const info = received.data
      assert.equal(info.batch, batch)
      assert.equal(info.batches, batchCount)
      assert.deepEqual(structuredClone(info.dateRange), dateRange)
      assert.ok(info.parts >= 1 && info.parts <= 128)
      assert(!batchIDs.has(info.batchId)); batchIDs.add(info.batchId)
      assert.deepEqual(structuredClone((await invoke(first, 'claimBackupBatch', payload)).data), structuredClone(info))
      assert.equal(assertDownloads(rootID), claimBytes)
      if (batch === 1) assert.deepEqual(structuredClone(info), structuredClone(firstBatch.data))
      const archives = [], blobs = []
      for (let part = 0; part < info.parts; part++) {
        const claim = await invoke(second, 'exportBackupPart', { ...payload, part })
        assert.equal(claim.ok, true, claim.error)
        assert.equal(claim.data.missing, 0)
        const volumeBytes = assertDownloads(rootID, batchFileID)
        assert(volumeBytes < legacyBytes)
        const archive = storedZips.get(claim.data.fileID)
        assert.equal(claim.data.sha256, createHash('sha256').update(archive).digest('hex'))
        const blob = new Blob([archive]); blobs.push(blob)
        if (!part) {
          const replay = await invoke(first, 'exportBackupPart', { ...payload, part })
          assert.equal(replay.data.fileID, claim.data.fileID)
          assertDownloads()
          io.push({ batch, claimBytes, volumeBytes })
          if (batch === 1) firstVolume = blob
          else if (batch === 2) await assert.rejects(parseWxBackup([firstVolume, blob]), /不同备份批次|分卷/)
        }
        const name = claim.data.name
        if (dateBatchDir) fs.writeFileSync(path.join(dateBatchDir, name), archive)
        archives.push(name)
      }
      const parsed = await parseWxBackup(blobs.toReversed())
      assert.deepEqual(parsed.batch, { id: info.batchId, number: batch, total: batchCount })
      assert.equal(parsed.checks.crossBackupIdentityVerified, true)
      assert.deepEqual(parsed.records.space.curatedBooks[0].ids, parsed.records.moments.map(row => row._id))
      for (const row of parsed.records.moments) {
        assert(!restoredIDs.has(row._id)); restoredIDs.add(row._id)
        assert.deepEqual(row.images, sameDayRows.find(sourceRow => sourceRow._id === row._id).images)
      }
      for (const row of parsed.records.moment_comments) {
        assert(parsed.records.moments.some(moment => moment._id === row.momentId))
        assert(!restoredComments.has(row._id)); restoredComments.add(row._id)
      }
      for (const [id, blob] of parsed.mediaByFileID) {
        assert.deepEqual(Buffer.from(await blob.arrayBuffer()), source.get(id))
        restoredMedia.add(id)
      }
      const prepared = await prepareWxMemories(parsed)
      assert.deepEqual(prepared.skipped, [])
      fixture.batches.push({ archives, count: info.moments })
      for (const { memory } of prepared.ready) {
        const original = sameDayRows.find(row => row.content === memory.text)
        fixture.memories.push({ id: memory.id, text: memory.text, hashes: original.images.map(id => createHash('sha256').update(source.get(id)).digest('hex')) })
      }
    }
    assert.deepEqual([...restoredIDs], sameDayRows.map(row => row._id))
    assert.deepEqual([...restoredComments], oldComments.map(row => row._id))
    assert.deepEqual(restoredMedia, new Set(ids))
    if (dateBatchDir) fs.writeFileSync(path.join(dateBatchDir, 'same-day-fixture.json'), JSON.stringify(fixture))

    sizesAvailable = false
    momentRows = [{ ...sameDayRows[0], images: ids }]
    const beforeUnsplittable = snapshots.size
    const unsplittable = await invoke(first, 'startBackup', { ...request, requestId: 'same-day-single-too-large' })
    assert.equal(unsplittable.ok, false)
    assert.match(unsplittable.error, /单条回忆.*无法拆分.*128 卷/)
    assert.equal(snapshots.size, beforeUnsplittable)
    momentRows = [{ ...sameDayRows[0], images: [ids[0]] }]
    global.fetch = async () => new Response(null, { headers: { 'content-length': String(513 * 1024 * 1024) } })
    const tooLarge = await invoke(second, 'startBackup', { ...request, requestId: 'same-day-single-large-media' })
    assert.match(tooLarge.error, /单条回忆.*512 MiB/)
    assert.equal(snapshots.size, beforeUnsplittable)
    now = firstBatch.data.generateUntil
    assert.match((await invoke(second, 'claimBackupBatch', { snapshotFileID: rootID, batch: 2 })).error, /过期/)
    assertDownloads(rootID)
    assert.match((await invoke(second, 'exportBackupPart', { snapshotFileID: rootID, batch: 2, part: 0 })).error, /过期/)
    assertDownloads(rootID)
    console.log('V6 cloud.downloadFile bytes:', { v5ClaimAndVolume: legacyBytes, v6Batches: io, cleanupPins: pinsBytes, receiptReplay: 0 })
    console.log(`PASS: one filtered date with 129 source media and 17 memories, recovered from ${fixture.batches.reduce((sum, batch) => sum + batch.archives.length, 0)} ZIPs in ${batchCount} batches, preserving all comments and shared references`)
  } finally {
    delete couple.curatedBooks
    global.fetch = fixtureFetch
  }

  const interactionDate = '2024-04-01'
  const interactionRange = { from: interactionDate, to: interactionDate }
  momentRows = Array.from({ length: 500 }, (_, index) => ({
    _id: `query-${String(index).padStart(3, '0')}`, coupleId: 'space', kind: 'post', momentDate: interactionDate,
  }))
  commentRows = momentRows.map(({ _id }) => ({ _id: `comment-${_id}`, momentId: _id, coupleId: 'space' }))
  likeRows = momentRows.map(({ _id }) => ({ _id: `like-${_id}`, momentId: _id, coupleId: 'space' }))
  const interactionWaves = []
  let queryWave = []
  interactionRead = (name, ids) => new Promise(resolve => {
    assert.ok(couple.spaceGate.backup?.expiresAt > now)
    assert.equal(ids.length, 100)
    if (!queryWave.length) setImmediate(() => {
      const current = queryWave
      queryWave = []
      interactionWaves.push(current.map(({ name }) => name))
      for (const { resolve } of current) resolve()
    })
    queryWave.push({ name, resolve })
  })
  try {
    const queryBackup = await invoke(first, 'startBackup', { requestId: 'query-500-interactions', dateRange: interactionRange })
    assert.equal(queryBackup.ok, true, queryBackup.error)
    const { records } = snapshots.get(queryBackup.data.snapshotFileID)
    assert.equal(records.moments.length, 500)
    assert.deepEqual(records.moment_comments, commentRows)
    assert.deepEqual(records.moment_likes, likeRows)
    for (const name of ['moment_comments', 'moment_likes']) assert.equal(interactionWaves.flat().filter(value => value === name).length, 10)
    assert.deepEqual(interactionWaves.map(wave => wave.length), [8, 8, 2, 2])
    console.log('PASS S3: 500 selected moments, 20 interaction reads in 4 lock-held waves (groupSize=100, previously 50 reads/7 waves), peak 8')
  } finally {
    interactionRead = undefined
    likeRows = []
  }

  // S3: global media sign timeout/network error must short-circuit without bisecting into 99 requests.
  {
    let signCalls = 0
    const timeoutCloud = {
      async getTempFileURL() {
        signCalls++
        throw Object.assign(new Error('ETIMEDOUT socket hang up'), { code: 'ETIMEDOUT' })
      },
    }
    const fiftyFiles = Array.from({ length: 100 }, (_, i) => file(`timeout-${i}`))
    const plannedTimeout = await planFiles(timeoutCloud, fiftyFiles)
    assert.equal(signCalls, 1)
    assert.equal(plannedTimeout.flat().length, 100)
    console.log('PASS S3: global network/timeout sign error short-circuits immediately without bisection')
  }

  const mediaID = name => `cloud://test.bucket/moments/space/${name}.png`
  const largeID = mediaID('large'), maybeID = mediaID('unknown')
  const tooMany = Array.from({ length: 10 }, (_, index) => mediaID(`count-${index}`))
  const rows = {
    kind: { kind: 'checkin' }, voice: { content: '', voices: [{ fileID: mediaID('voice') }] },
    live: { content: '', livePhotos: [{ cover: mediaID('cover'), video: mediaID('live') }] },
    'voice-with-text': { content: '有文字保留', voices: [{ fileID: mediaID('voice') }] },
    'live-with-text': { content: '有实况和文字', livePhotos: [{ cover: mediaID('cover'), video: mediaID('live') }] },
    'image-with-voice': { content: '', images: [maybeID], voices: [{ fileID: mediaID('voice') }] },
    count: { images: tooMany }, size: { images: [largeID] }, text: { content: '长'.repeat(10001) },
    shape: { images: 42, videos: [mediaID('readable-even-with-malformed-images')] },
    'invalid-content': { content: 42 }, empty: { content: ' ' },
    'text-only': {}, 'media-preview': { images: [maybeID] },
  }
  const makeMoment = (_id, fields) => ({ _id, coupleId: 'space', kind: 'post', momentDate: '2024-01-01', content: _id, ...fields })
  momentRows = Object.entries(rows).map(([id, fields]) => makeMoment(id, fields))
  commentRows = [{ _id: 'archived-comment', coupleId: 'space', momentId: 'voice', content: '随原记录归档' }]
  const previousSigner = sdk.getTempFileURL
  const previousFetch = global.fetch
  try {
    sdk.getTempFileURL = async ({ fileList }) => ({ fileList: fileList.map(fileID => ({
      fileID, status: 0, tempFileURL: `https://example.test/${path.basename(fileID)}`,
    })) })
    global.fetch = async (url, { method } = {}) => {
      if (url.endsWith('/unknown.png')) return new Response(null, { status: 404 })
      if (method === 'HEAD') return new Response(null, { headers: {
        'content-length': String(url.endsWith('/large.png') ? 100 * 1024 ** 2 + 1 : 3),
      } })
      return new Response('raw')
    }
    const estimated = await invoke(first, 'startBackup', { requestId: 'migration-counts-fixture', splitBatches: true })
    assert.equal(estimated.ok, true, estimated.error)
    const { textOnly, preview, excluded } = estimated.data.migration
    assert.equal(textOnly, 2)
    assert.equal(preview, 4)
    assert.deepEqual(Object.fromEntries(excluded.map(({ key, count }) => [key, count])), {
      kind: 1, voice: 1, count: 1, size: 1, text: 1, shape: 2, empty: 1,
    })
    assert.equal(textOnly + preview + excluded.reduce((sum, { count }) => sum + count, 0), momentRows.length)
    // A live-only record with no usable tracks (e.g., >100MiB live cover and no text) is excluded under 'live'.
    const liveExcluded = backupModule.summarizeWebMigration({
      moments: [{ _id: 'unusable-live', coupleId: 'space', kind: 'post', content: '', livePhotos: [{ cover: largeID }] }],
    }, [{ fileID: largeID, size: 100 * 1024 ** 2 + 1 }])
    assert.deepEqual(liveExcluded, { textOnly: 0, preview: 0, excluded: [{ key: 'live', label: '无可用实况轨道', count: 1 }] })
    const { records, files, groups } = snapshots.get(estimated.data.snapshotFileID).batches[0]
    assert.deepEqual(new Set(records.moments.map(item => item._id)), new Set(Object.keys(rows)))
    assert.equal(records.moments.find(item => item._id === 'shape').images, 42)
    assert.deepEqual(records.moment_comments, commentRows)
    assert.deepEqual(new Set(files.map(item => item.fileID)), new Set([
      mediaID('voice'), mediaID('cover'), mediaID('live'), ...tooMany, largeID, mediaID('readable-even-with-malformed-images'), maybeID,
    ]))
    const attachment = files.find(file => file.fileID === mediaID('readable-even-with-malformed-images'))
    const part = groups.findIndex(group => group.some(file => file.fileID === attachment.fileID))
    const exported = await invoke(second, 'exportBackupPart', { snapshotFileID: estimated.data.snapshotFileID, batch: 1, part })
    assert.equal(exported.ok, true, exported.error)
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ours-migration-'))
    try {
      const archive = path.join(directory, 'volume.zip')
      fs.writeFileSync(archive, storedZips.get(exported.data.fileID))
      const read = entry => execFileSync('unzip', ['-p', archive, entry], { encoding: 'utf8' })
      assert.deepEqual(JSON.parse(read('records.json')), records)
      assert.equal(read(attachment.path), 'raw')
    } finally { fs.rmSync(directory, { recursive: true, force: true }) }
  } finally {
    sdk.getTempFileURL = previousSigner
    global.fetch = previousFetch
  }
  console.log('PASS: all eight migration exclusion reasons are counted, and preliminary exclusions preserve archive records and media references')

  const restoredImage = mediaID('restored'), readableImage = mediaID('readable')
  const restoredBytes = syntheticPng(10), readableBytes = syntheticPng(20)
  momentRows = [makeMoment('replacement', { images: [restoredImage, readableImage] })]
  commentRows = []
  let sourceRecovered = false
  try {
    sdk.getTempFileURL = async ({ fileList }) => /\.zip$/.test(fileList[0]) ? previousSigner({ fileList }) : ({
      fileList: fileList.map(fileID => ({ fileID, status: 0, tempFileURL: `https://example.test/${path.basename(fileID)}` })),
    })
    global.fetch = async (url, { method } = {}) => {
      const restoring = url.endsWith('/restored.png')
      const bytes = restoring ? restoredBytes : readableBytes
      if (method === 'HEAD') return new Response(null, { headers: { 'content-length': String(bytes.length) } })
      return restoring && !sourceRecovered ? new Response(null, { status: 404 }) : new Response(bytes)
    }
    const started = await invoke(first, 'startBackup', { requestId: 'replacement-media-fixture', splitBatches: true })
    assert.equal(started.ok, true, started.error)
    assert.equal(started.data.parts, 1)
    const payload = { snapshotFileID: started.data.snapshotFileID, batch: 1, part: 0 }
    const original = await invoke(first, 'exportBackupPart', payload)
    assert.equal(original.ok, true, original.error)
    assert.equal(original.data.missing, 1)
    const originalID = original.data.fileID
    const originalBytes = Buffer.from(storedZips.get(originalID))
    await assert.rejects(parseWxBackup([new Blob([originalBytes])]), /第 1 卷有 1 个媒体缺失/)
    sourceRecovered = true
    const replacement = { ...payload, replaceFileID: originalID }
    failZipUpload = true
    assert.match((await invoke(second, 'exportBackupPart', replacement)).error, /云存储上传备份卷失败/)
    failZipUpload = false
    const afterFailure = await invoke(first, 'exportBackupPart', payload)
    assert.equal(afterFailure.data.fileID, originalID)
    assert.equal(afterFailure.data.sha256, original.data.sha256)
    assert.deepEqual(storedZips.get(originalID), originalBytes)
    assert(!deleted.includes(originalID))
    const complete = await invoke(second, 'exportBackupPart', replacement)
    assert.equal(complete.ok, true, complete.error)
    assert.equal(complete.data.name, original.data.name)
    assert.notEqual(complete.data.fileID, originalID)
    assert.equal(complete.data.missing, 0)
    const completeBytes = storedZips.get(complete.data.fileID)
    assert.equal(complete.data.sha256, createHash('sha256').update(completeBytes).digest('hex'))
    const parsed = await parseWxBackup([new Blob([completeBytes])])
    assert.deepEqual(parsed.records.moments.map(item => item._id), ['replacement'])
    assert.deepEqual(Buffer.from(await parsed.mediaByFileID.get(restoredImage).arrayBuffer()), restoredBytes)
    assert.deepEqual(Buffer.from(await parsed.mediaByFileID.get(readableImage).arrayBuffer()), readableBytes)
    assert.deepEqual(storedZips.get(originalID), originalBytes)
  } finally {
    failZipUpload = false
    sdk.getTempFileURL = previousSigner
    global.fetch = previousFetch
  }
  console.log('PASS: failed replacement leaves the original ZIP and receipt intact; restored source bytes fill the same volume and import')

  momentRows = [makeMoment('compatibility', { content: '错峰升级回忆' })]
  commentRows = []
  user = 'alice'
  const beforeProbe = snapshots.size
  const capabilities = await invoke(first, 'claimBackupBatch', { capabilitiesOnly: true })
  assert.equal(capabilities.data.backupProtocol, 2)
  assert.equal(snapshots.size, beforeProbe)

  const oldBackup = { exports: {} }
  const backupRequire = createRequire(require.resolve('../cloudfunctions/ours/backup'))
  vm.runInNewContext(previousSource('cloudfunctions/ours/backup.js'), {
    module: oldBackup, require: backupRequire,
  }, {
    importModuleDynamically: id => import(pathToFileURL(backupRequire.resolve(id)).href),
  })
  const oldServer = load(planFiles, { server: previousSource('cloudfunctions/ours/index.js'), backup: oldBackup.exports })
  const openBackupPage = async (source, server) => {
    const local = new Map(), progress = new Map(), actions = []
    let requestedZip
    const wx = {
      env: { USER_DATA_PATH: '/data' },
      getStorageSync: key => progress.get(key),
      setStorageSync: (key, value) => progress.set(key, structuredClone(value)),
      downloadFile({ filePath, success }) {
        const archive = storedZips.get(requestedZip)
        assert(archive, 'the downloaded ZIP must have been uploaded by the cloud handler')
        local.set(filePath, archive)
        success({ statusCode: 200 })
      },
      getFileSystemManager: () => ({
        readdirSync: () => [...local.keys()].map(file => path.basename(file)),
        statSync: file => { assert(local.has(file)); return { isFile: () => true, size: local.get(file).length } },
        getFileInfo({ filePath, success }) {
          const file = local.get(filePath)
          assert(file)
          success({ size: file.length, digest: createHash('sha256').update(file).digest('hex') })
        },
        unlinkSync: file => local.delete(file),
        rename({ oldPath, newPath, success }) {
          assert(local.has(oldPath)); assert(!local.has(newPath))
          local.set(newPath, local.get(oldPath)); local.delete(oldPath); success()
        },
      }),
    }
    const client = loadBackupPage(source, {
      Date: Clock, wx, todayKey: () => new Date(now + 8 * 3600000).toISOString().slice(0, 10),
      async callOurs(action, payload) {
        actions.push(action)
        const response = await invoke(server, action, payload)
        if (!response.ok) throw new Error(response.error)
        if (action === 'exportBackupPart') requestedZip = response.data.fileID
        return response.data
      },
    })
    await client.onLoad()
    return { client, local, progress, actions }
  }
  const oldClient = await openBackupPage(previousSource(backupPagePath), first)
  await oldClient.client.onStart()
  assert.deepEqual(oldClient.actions, ['startBackup', 'exportBackupPart'])
  assert.equal(oldClient.client.data.error, '')
  assert.equal(oldClient.client.data.nextPart, 1)
  assert.equal(oldClient.local.size, 1)
  const [oldVolume] = oldClient.local.values()
  const restored = await parseWxBackup([new Blob([oldVolume])])
  assert.equal(restored.records.moments[0].content, '错峰升级回忆')
  oldClient.client.onUnload()
  console.log('PASS: baseline mini-program runs against the current cloud and saves a web-readable legacy-named ZIP')

  const currentClient = await openBackupPage(fs.readFileSync(backupPagePath, 'utf8'), oldServer)
  const beforeLegacyProbe = snapshots.size
  await currentClient.client.onToggleDateMode()
  assert.equal(currentClient.client.data.dateMode, false)
  assert.match(currentClient.client.data.error, /升级云函数/)
  await currentClient.client.onStart()
  assert.match(currentClient.client.data.error, /升级云函数/)
  assert.deepEqual(currentClient.actions, ['claimBackupBatch', 'claimBackupBatch'])
  assert.equal(snapshots.size, beforeLegacyProbe)
  assert.equal(currentClient.progress.size, 0)
  assert.equal(currentClient.local.size, 0)
  currentClient.client.onUnload()
  console.log('PASS: current mini-program runs against the baseline cloud and prompts for upgrade without starting a backup')

  cloudEnv.OURS_BACKUP_SNAPSHOT_V6 = '1'
  cloudEnv.OURS_UPLOAD_FILE_ID_PREFIX = 'cloud://test.bucket/'
  try {
    const v6Client = await openBackupPage(fs.readFileSync(backupPagePath, 'utf8'), second)
    downloadLog.length = 0
    try {
      await v6Client.client.onStart()
      assert.equal(v6Client.client.data.error, '')
      await v6Client.client.downloadNext()
    } finally { v6Client.client.onUnload() }
    assert.deepEqual(v6Client.actions, ['claimBackupBatch', 'startBackup', 'claimBackupBatch', 'exportBackupPart'])
    assert.equal(v6Client.client.data.error, '')
    assert.equal(v6Client.local.size, 1)
    const [rootID] = downloadLog.map(entry => entry.fileID)
    assert.equal(snapshots.get(rootID).version, 6)
    assertDownloads(rootID, snapshots.get(rootID).batches[0].fileID)
    const [v6Volume] = v6Client.local.values()
    assert.equal((await parseWxBackup([new Blob([v6Volume])])).records.moments[0].content, '错峰升级回忆')
    console.log('PASS: current mini-program plans V6 using protocol 2, then downloads a web-readable ZIP')
  } finally {
    delete cloudEnv.OURS_BACKUP_SNAPSHOT_V6
  }
  momentRows = []

  // Isolate this cleanup pass from expired fixtures created by earlier scenarios.
  couple.mediaCleanup = {}
  const taskFor = id => Object.values(couple.mediaCleanup).find(task => task.fileIDs.includes(id))
  const lastUpload = uploads => Array.from(uploads.keys()).at(-1)
  const orphanIDs = [], preservedIDs = []
  for (const [action, uploads] of [['startBackup', snapshots], ['exportBackupPart', storedZips]]) {
    const newPayload = async label => {
      const requestId = `synthetic-${action}-${label}`
      if (action === 'startBackup') return { requestId }
      const source = await invoke(first, 'startBackup', { requestId })
      assert.equal(source.ok, true, source.error)
      return { snapshotFileID: source.data.snapshotFileID, part: 0 }
    }
    const beforePayload = await newPayload('before')
    registrationFailure = 'before'
    failDelete = true
    const failed = await invoke(first, action, beforePayload)
    assert.match(failed.error, /registration failure/)
    const orphan = lastUpload(uploads)
    orphanIDs.push(orphan)
    assert.equal(deleted.at(-1), orphan)
    assert.equal(taskFor(orphan)?.readyAt, now)
    assert(uploads.has(orphan))
    const retry = await invoke(first, action, beforePayload)
    assert.equal(retry.ok, true, retry.error)

    for (const failure of ['after', 'before-unknown', 'after-unknown']) {
      const request = await newPayload(failure)
      const deletesBefore = deleted.length, warningsBefore = warnings.length
      registrationFailure = failure
      const response = await invoke(first, action, request)
      assert.match(response.error, failure.startsWith('before') ? /registration failure/ : /lost registration reply/)
      const fileID = lastUpload(uploads)
      preservedIDs.push(fileID)
      assert.equal(deleted.length, deletesBefore)
      assert(uploads.has(fileID))
      if (failure.endsWith('-unknown')) {
        assert.match(warnings.slice(warningsBefore).join('\n'), /registration lookup unavailable/)
      }
      if (failure === 'before-unknown') assert.equal(taskFor(fileID), undefined)
      else {
        assert(taskFor(fileID).readyAt > now)
        const replay = await invoke(second, action, request)
        assert.equal(replay.ok, true, replay.error)
        assert.equal(replay.data.fileID ?? replay.data.snapshotFileID, fileID)
      }
    }
  }
  console.log('PASS: snapshot and ZIP compensation preserve uploaded bytes when registration cannot be checked, and committed receipts remain claimable')

  const stillFailing = await invoke(second, 'runMediaCleanup')
  assert.equal(stillFailing.ok, true, stillFailing.error)
  assert.equal(stillFailing.data.deferred, 2)
  for (const id of orphanIDs) assert(taskFor(id).readyAt > now)
  now += 60_000
  failDelete = false
  const beforeCleanup = deleted.length
  const cleaned = await invoke(second, 'runMediaCleanup')
  assert.equal(cleaned.ok, true, cleaned.error)
  assert.deepEqual({ ...cleaned.data }, { processed: 2, deferred: 0 })
  assert.deepEqual(new Set(deleted.slice(beforeCleanup)), new Set(orphanIDs))
  for (const id of orphanIDs) {
    assert(!taskFor(id))
    assert(!snapshots.has(id) && !storedZips.has(id))
  }
  for (const id of preservedIDs) {
    assert(!deleted.includes(id))
    assert(snapshots.has(id) || storedZips.has(id))
  }
  console.log('PASS: snapshot and ZIP compensation register failed deletes; cleanup retries persist and eventually remove both orphans')

  cloudEnv.OURS_BACKUP_SNAPSHOT_V6 = '1'
  cloudEnv.OURS_UPLOAD_FILE_ID_PREFIX = 'cloud://test.bucket/'
  const v6Request = label => ({ requestId: `v6-artifacts-${label}`, splitBatches: true })
  const taskByRoot = rootID => Object.values(couple.mediaCleanup).find(task => task.snapshotFileID === rootID)
  const stagedTask = () => Object.values(couple.mediaCleanup).find(task => task.backupArtifacts && !task.snapshotFileID)
  couple.mediaCleanup = {}
  cloudEnv.OURS_UPLOAD_FILE_ID_PREFIX = 'cloud://test.wrong-bucket/'
  const wrongBucketFallback = await invoke(first, 'startBackup', v6Request('wrong-bucket'))
  assert.equal(wrongBucketFallback.ok, true, wrongBucketFallback.error)
  const fallbackRoot = wrongBucketFallback.data.snapshotFileID
  assert.equal(snapshots.get(fallbackRoot).version, 5)
  const stagedTasks = Object.values(couple.mediaCleanup).filter(task => task.backupArtifacts && !task.snapshotFileID)
  assert.equal(stagedTasks.length, 2, 'both bucket paths are registered for orphan cleanup')
  const actualPins = stagedTasks.find(task => task.backupArtifacts.prefix === 'cloud://test.bucket/').fileIDs[0]
  assert(snapshots.has(actualPins))
  assert.notEqual(actualPins.replace('/pins.json', '/snapshot.json'), fallbackRoot)
  assert.equal((await invoke(second, 'claimBackupBatch', { snapshotFileID: fallbackRoot, batch: 1 })).ok, true)
  console.log('PASS: a same-environment bucket mismatch registers cleanup and returns a usable V5 backup')
  cloudEnv.OURS_UPLOAD_FILE_ID_PREFIX = 'cloud://test.bucket/'
  couple.mediaCleanup = {}
  const uploadsEntered = deferred(), uploaded = deferred()
  artifactUpload = async fileID => {
    if (fileID.endsWith('/batch-1.json')) {
      uploadsEntered.resolve()
      await uploaded.promise
      throw new Error('synthetic lost child upload reply')
    }
  }
  const interruptedRequest = v6Request('interrupted')
  const interrupted = invoke(first, 'startBackup', interruptedRequest)
  await uploadsEntered.promise
  const staging = stagedTask()
  const base = `cloud://test.bucket/backups/space/${staging.backupArtifacts.id}/`
  const orphanArtifacts = [`${base}snapshot.json`, `${base}pins.json`, `${base}batch-1.json`]
  assert.equal(snapshots.has(orphanArtifacts[0]), false)
  assert(orphanArtifacts.slice(1).every(id => snapshots.has(id)))
  const capture = Object.values(couple.backupCaptures).find(capture => capture.expiresAt + 15 * 60_000 === staging.readyAt)
  assert(capture)
  const concurrentMedia = mediaID('cleanup-during-v6-capture')
  couple.mediaCleanup.concurrent = { fileIDs: [concurrentMedia], readyAt: now }
  downloadLog.length = 0
  assert.equal((await invoke(second, 'runMediaCleanup')).data.deferred, 1)
  assertDownloads()
  assert(!deleted.includes(concurrentMedia))
  now = capture.expiresAt
  artifactUpload = undefined
  const fresh = await invoke(second, 'startBackup', interruptedRequest)
  assert.equal(fresh.ok, true, fresh.error)
  assert.notEqual(fresh.data.snapshotFileID, orphanArtifacts[0])
  uploaded.resolve()
  assert.match((await interrupted).error, /lost child upload reply/)
  assert(taskByRoot(fresh.data.snapshotFileID))

  now = staging.readyAt
  const deleteOffset = deleted.length
  failDelete = true
  assert.equal((await invoke(second, 'runMediaCleanup')).data.deferred, 2)
  assert.deepEqual(new Set(deleted.slice(deleteOffset).filter(id => id.startsWith(base))), new Set(orphanArtifacts))
  assert(stagedTask())
  now += 60_000
  failDelete = false
  assert.equal((await invoke(second, 'runMediaCleanup')).ok, true)
  assert.equal(stagedTask(), undefined)
  assert(orphanArtifacts.every(id => !snapshots.has(id)))
  assert(snapshots.has(fresh.data.snapshotFileID))
  console.log('PASS: V6 pre-registers artifacts, protects pending media during capture, and reaps a stale attempt after a lost child-upload response')

  for (const failure of ['before-unknown', 'after-unknown']) {
    couple.mediaCleanup = {}
    const request = v6Request(failure)
    const before = new Set(snapshots.keys())
    artifactUpload = fileID => {
      if (fileID.endsWith('/snapshot.json')) registrationFailure = failure
    }
    const response = await invoke(first, 'startBackup', request)
    artifactUpload = undefined
    assert.match(response.error, failure.startsWith('before') ? /registration failure/ : /lost registration reply/)
    const files = [...snapshots.keys()].filter(id => !before.has(id))
    assert.equal(files.length, 3)
    const rootID = files.find(id => id.endsWith('/snapshot.json'))
    const task = failure.startsWith('before') ? stagedTask() : taskByRoot(rootID)
    assert(task?.readyAt > now)
    if (failure.startsWith('after')) {
      delete cloudEnv.OURS_BACKUP_SNAPSHOT_V6
      const replay = await invoke(second, 'startBackup', request)
      assert.equal(replay.data.snapshotFileID, rootID)
      const claim = await invoke(second, 'claimBackupBatch', { snapshotFileID: rootID, batch: 1 })
      assert.deepEqual(structuredClone(claim.data), structuredClone(replay.data))
      failDelete = true
      now = task.readyAt
      assert.equal((await invoke(second, 'runMediaCleanup')).data.deferred, 1)
      assert(files.every(id => snapshots.has(id)))
      failDelete = false
      now += 60_000
    } else {
      now = task.readyAt
    }
    downloadLog.length = 0
    assert.equal((await invoke(second, 'runMediaCleanup')).ok, true)
    assertDownloads()
    assert(files.every(id => !snapshots.has(id)))
    assert.equal(Object.keys(couple.mediaCleanup).length, 0)
  }
  console.log('PASS: V6 ambiguous commits retain all artifacts until their registered deadline and clean up without downloading them')

  const owned = 'cloud://test.bucket/moments/space/images/owned.jpg'
  const foreign = 'cloud://test.bucket/moments/other/images/sample.jpg'
  const foreignAvatar = 'cloud://test.bucket/avatars/other/sample.jpg'
  const legacy = 'cloud://test.bucket/backups/space/legacy-permissions/snapshot.json'
  const unsafe = [{ fileID: foreignAvatar, path: 'media/avatar.jpg', size: 3 }]
  snapshots.set(legacy, { version: 2, id: 'legacy-permissions', coupleId: 'space', parts: 1,
    records: { exportedAt: now }, files: unsafe, groups: [unsafe] })
  const beforeUnsafe = builds.length
  const rejected = await invoke(first, 'exportBackupPart', { snapshotFileID: legacy, part: 0 })
  assert.match(rejected.error, /非本空间/)
  assert.equal(builds.length, beforeUnsafe)
  const legacyKey = createHash('sha256').update(JSON.stringify(['exportBackupPart', legacy, 0])).digest('hex')
  couple.backupJobs[legacyKey] = { expiresAt: now + day, receipt: { fileID: 'cloud://test.bucket/backups/space/legacy-permissions/part-1.zip' } }
  assert.match((await invoke(first, 'exportBackupPart', { snapshotFileID: legacy, part: 0 })).error, /非本空间/)
  assert.equal(builds.length, beforeUnsafe)

  couple.memberA.avatarUrl = foreignAvatar
  couple.curatedBooks = [{ id: 'security', title: '归属核验', ids: ['owned-moment', 'deleted-moment'] }]
  momentRows = [{ _id: 'owned-moment', coupleId: 'space', kind: 'post', momentDate: '2024-01-01', images: [owned, foreign] }]
  const securityCapture = await invoke(first, 'startBackup', { requestId: 'security-backup-capture' })
  assert.equal(securityCapture.ok, true, securityCapture.error)
  const safe = snapshots.get(securityCapture.data.snapshotFileID)
  assert.deepEqual(safe.files.map(item => item.fileID), [owned])
  assert.deepEqual(safe.records.moments[0].images, [owned])
  assert.equal(safe.records.space.memberA.avatarUrl, '')
  assert.deepEqual(safe.records.space.curatedBooks[0].ids, ['owned-moment'])
  console.log('PASS B2-1: backup excludes foreign avatars/media, refuses unsafe historical snapshots and receipts, and removes orphan book IDs')

  // The cover is shared by every batch but its provenance belongs only to the batch containing the source.
  const coverID = 'cloud://test.bucket/covers/space/first.jpg'
  const frame = { x: 0.5, y: 0.25, fit: 'fill', scale: 1 }
  const coverContent = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  const originalContent = syntheticPng(7)
  const pickID = 'cloud://test.bucket/moments/space/picks/ticket.png'
  const pickContent = syntheticPng(23)
  const archivedWish = { id: 'w', title: '去旅行', fulfilled: true, fulfilledDate: '2024-01-02', momentId: 'next-moment' }
  const archivedNote = { id: 'n', label: '偏爱', value: '橙子', aboutRole: 'B' }
  const archivedPick = { id: 'p', category: 'place', title: '公园', photoFileId: pickID, pickedCount: 2 }
  couple.wishes = [{ ...archivedWish, coverUrl: 'https://signed.invalid/wish', internal: 'secret' }]
  couple.loverNotes = [{ ...archivedNote, internal: 'secret' }]
  couple.loverNoteReceipts = [{ key: 'private', result: { item: archivedNote } }]
  couple.picks = [{ ...archivedPick, photoBytes: pickContent.length, photoUrl: 'https://signed.invalid/pick' },
    { id: 'foreign', photoFileId: foreign }, { id: 'wrong-bucket', photoFileId: pickID.replace('test.bucket', 'other.bucket') }]
  couple.cover = { schemaVersion: 1, fileID: coverID, bytes: coverContent.length, width: 16, height: 16,
    home: frame, profile: frame, source: 'moment', sourceMomentId: 'owned-moment', sourceImageFileID: owned,
    sourceDate: '2024-01-01', sourceExcerpt: '仅限来源日期' }
  couple.mediaCleanup = {}
  couple.backupJobs = {}
  momentRows = [{ _id: 'owned-moment', coupleId: 'space', kind: 'post', momentDate: '2024-01-01', images: [owned],
    editVersions: { images: 'abc123', content: 'cafe' } },
    { _id: 'next-moment', coupleId: 'space', kind: 'post', momentDate: '2024-01-02', content: '下一天' }]
  commentRows = []; likeRows = []
  const oldSigning = sdk.getTempFileURL
  const oldFetch = global.fetch
  try {
    sdk.getTempFileURL = async ({ fileList }) => ({ fileList: fileList.map(fileID => ({
      fileID, status: 0, tempFileURL: `https://example.test/${encodeURIComponent(fileID)}`,
    })) })
    global.fetch = async (url, options) => {
      const fileID = decodeURIComponent(new URL(url).pathname.slice(1))
      const content = fileID === coverID ? coverContent : fileID === pickID ? pickContent : originalContent
      return new Response(options.method === 'HEAD' ? null : content, { headers: { 'content-length': String(content.length) } })
    }
    const full = await invoke(first, 'startBackup', { ...v6Request('cover-full') })
    assert.equal(full.ok, true, full.error)
    const root = snapshots.get(full.data.snapshotFileID)
    assert.equal(root.version, 6)
    const child = snapshots.get(root.batches[0].fileID)
    const pins = snapshots.get(full.data.snapshotFileID.replace(/snapshot\.json$/, 'pins.json'))
    assert.deepEqual(pins.fileIDs, [owned, pickID, coverID])
    assert.deepEqual(child.records.space.cover, couple.cover)
    assert.deepEqual(child.records.space.wishes, [archivedWish])
    assert.deepEqual(child.records.space.loverNotes, [archivedNote])
    assert.deepEqual(child.records.space.picks, [archivedPick, { id: 'foreign', photoFileId: '' }, { id: 'wrong-bucket', photoFileId: '' }])
    assert.doesNotMatch(JSON.stringify(child.records), /editVersions|loverNoteReceipts|photoBytes|signed\.invalid|secret/)
    assert.deepEqual(child.files.map(file => file.fileID), [owned, pickID, coverID])
    assert.deepEqual(root.batches[0].migration.excluded.map(({ key, count }) => [key, count]), [['wishes', 1], ['loverNotes', 1], ['picks', 3]])
    const range = { from: '2024-01-02', to: '2024-01-02' }
    const narrow = await invoke(first, 'startBackup', { requestId: 'cover-without-source', dateRange: range })
    assert.equal(narrow.ok, true, narrow.error)
    const limited = snapshots.get(narrow.data.snapshotFileID)
    assert.deepEqual(limited.files.map(file => file.fileID), [coverID])
    assert.equal(limited.records.space.cover.fileID, coverID)
    for (const field of ['wishes', 'loverNotes', 'picks']) assert.equal(Object.hasOwn(limited.records.space, field), false)
    const limitedV6 = await invoke(first, 'startBackup', { requestId: 'space-archive-without-range', splitBatches: true, dateRange: range })
    assert.equal(limitedV6.ok, true, limitedV6.error)
    const limitedRoot = snapshots.get(limitedV6.data.snapshotFileID)
    const limitedBatch = snapshots.get(limitedRoot.batches[0].fileID)
    for (const field of ['wishes', 'loverNotes', 'picks']) assert.equal(Object.hasOwn(limitedBatch.records.space, field), false)
    assert(!limitedRoot.batches[0].migration.excluded.some(item => ['wishes', 'loverNotes', 'picks'].includes(item.key)))
    assert.deepEqual(snapshots.get(limitedV6.data.snapshotFileID.replace(/snapshot\.json$/, 'pins.json')).fileIDs, [coverID])
    assert.doesNotMatch(JSON.stringify(limited.records), /sourceMomentId|sourceImageFileID|sourceDate|sourceExcerpt|仅限来源日期|owned-moment/)
    const big = Array.from({ length: 6 }, (_, index) => ({ _id: index ? `other-${index}` : 'owned-moment',
      images: [index ? `cloud://test.bucket/moments/space/images/${index}.jpg` : owned] }))
    const fileList = [...big.flatMap(row => row.images), coverID, pickID].map((id, i) => ({ ...mediaEntry(id, i),
      size: id === coverID ? coverContent.length : id === pickID ? pickContent.length : 200 * 1024 * 1024 }))
    const batches = await planBackupBatches(sdk, { ...child.records, moments: big }, row => row.images, fileList)
    assert(batches.length > 1)
    for (const batch of batches) {
      assert.equal(batch.files.filter(file => file.fileID === coverID).length, 1)
      assert.equal(batch.files.filter(file => file.fileID === pickID).length, 1)
      assert.deepEqual(batch.records.space.picks, child.records.space.picks)
      const included = batch.records.moments.some(row => row._id === 'owned-moment')
      for (const field of ['sourceMomentId', 'sourceImageFileID', 'sourceDate', 'sourceExcerpt']) {
        assert.equal(Object.hasOwn(batch.records.space.cover, field), included)
      }
    }
    console.log('PASS: cover metadata stays in scope, every split batch includes the derivative and V6 pins it')

    // Isolate the V6 pins from the V4 snapshot and then change the active page.
    for (const [key, task] of Object.entries(couple.mediaCleanup)) {
      if ([narrow.data.snapshotFileID, limitedV6.data.snapshotFileID].includes(task.snapshotFileID)) delete couple.mediaCleanup[key]
    }
    couple.cover = null
    couple.picks = []
    couple.mediaCleanup.retired = { fileIDs: [coverID, pickID], readyAt: now }
    downloadLog.length = 0
    assert.equal((await invoke(second, 'runMediaCleanup')).data.deferred, 1)
    assertDownloads(full.data.snapshotFileID.replace(/snapshot\.json$/, 'pins.json'))
    assert(!deleted.includes(coverID))
    assert(!deleted.includes(pickID))
    const part = { snapshotFileID: full.data.snapshotFileID, batch: 1, part: 0 }
    const listedCover = child.files.find(row => row.fileID === coverID)
    listedCover.fileID = coverID.replace('test.bucket', 'test.foreign')
    assert.match((await invoke(first, 'exportBackupPart', part)).error, /非本空间/)
    listedCover.fileID = coverID
    const receipt = await invoke(second, 'exportBackupPart', part)
    assert.equal(receipt.ok, true, receipt.error)
    const parsed = await parseWxBackup([new Blob([storedZips.get(receipt.data.fileID)])])
    assert.deepEqual(Buffer.from(await parsed.mediaByFileID.get(coverID).arrayBuffer()), coverContent)
    const prepared = await prepareWxMemories(parsed)
    assert.equal(prepared.omitted.spaceCover, 1)
    assert.deepEqual([prepared.omitted.wishes, prepared.omitted.loverNotes, prepared.omitted.picks], [1, 1, 3])
    assert.deepEqual(Buffer.from(await parsed.mediaByFileID.get(pickID).arrayBuffer()), pickContent)
    assert.equal(prepared.ready.length, 2)
    assert.equal(prepared.ready[0].memory.media.length + prepared.ready[1].memory.media.length, 1)
    assert.deepEqual(Buffer.from(await prepared.ready.flatMap(row => row.memory.media)[0].blob.arrayBuffer()), originalContent)
    listedCover.fileID = coverID.replace('test.bucket', 'test.foreign')
    const replace = { ...part, replaceFileID: receipt.data.fileID }
    assert.match((await invoke(first, 'exportBackupPart', replace)).error, /非本空间/)
    // Reclaiming an already checked ZIP never reads the modified snapshot or regenerates the archive.
    downloadLog.length = 0
    assert.equal((await invoke(second, 'exportBackupPart', part)).data.fileID, receipt.data.fileID)
    assertDownloads()
    now += day + 16 * 60000
    momentRows = []
    assert.equal((await invoke(second, 'runMediaCleanup')).ok, true)
    assert(deleted.includes(coverID))
    assert(deleted.includes(pickID))
    console.log('PASS: complete space archive, pick photo ZIP bytes and V6 pins survive replacement, date ranges omit space extensions, and Web imports only memories')
  } finally {
    sdk.getTempFileURL = oldSigning
    global.fetch = oldFetch
  }
}

;(async () => {
  await verifyArchive()
  await verifyReceipts()
})().finally(() => { global.fetch = originalFetch }).catch(error => { console.error(error); process.exitCode = 1 })
