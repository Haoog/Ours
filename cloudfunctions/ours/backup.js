const fs = require('fs')
const os = require('os')
const path = require('path')
const { createHash } = require('crypto')
const { Readable, Transform } = require('stream')
const { pipeline } = require('stream/promises')

// A grouping target, not a limit on the size of an individual media file.
const PART_BYTES = 64 * 1024 * 1024
const URL_BATCH = 50
const SIZE_CONCURRENCY = 6
const SIZE_TIMEOUT_MS = 8000
const MEDIA_PROBE_BUDGET_MS = 30000
const MEDIA_IDLE_TIMEOUT_MS = 15000

function isGlobalMediaSignError(error) {
  const code = String(error?.code || error?.errCode || '')
  if (/^(?:ETIMEDOUT|ECONNRESET|ECONNABORTED|ECONNREFUSED|EPIPE|EAI_AGAIN|ENETUNREACH|ENOTFOUND|ESOCKETTIMEDOUT|EHOSTUNREACH|ERR_NETWORK|ABORT_ERR|UNAVAILABLE|DEADLINE_EXCEEDED|INTERNAL_SERVER_ERROR|SYS_ERR|SYSTEM_ERROR|-1|-501001|-501002|-504002)$/i.test(code)) {
    return true
  }
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return true
  const message = `${error?.message || ''} ${error?.errMsg || ''}`
  return /\b(?:ETIMEDOUT|ECONNRESET|ECONNABORTED|ECONNREFUSED|EPIPE|EAI_AGAIN|ENETUNREACH|ENOTFOUND|ESOCKETTIMEDOUT|EHOSTUNREACH|DEADLINE_EXCEEDED|UNAVAILABLE|INTERNAL_SERVER_ERROR)\b|timed?\s*out|socket hang up|network\s*(?:error|timeout|unavailable)|temporarily unavailable|service unavailable|system error|网络超时|服务暂时不可用/i.test(message)
}

async function mediaURLs(cloud, inspected, remaining, onReady) {
  let abortedByGlobalError = false
  async function resolve(batch) {
    if (remaining() <= 0 || abortedByGlobalError) return
    let result
    try { result = await cloud.getTempFileURL({ fileList: batch.map(({ file }) => file.fileID) }) }
    catch (error) {
      if (isGlobalMediaSignError(error)) {
        abortedByGlobalError = true
        return
      }
      if (batch.length > 1) {
        const middle = Math.floor(batch.length / 2)
        await resolve(batch.slice(0, middle))
        await resolve(batch.slice(middle))
      }
      return
    }
    if (remaining() <= 0) return
    const items = Array.isArray(result?.fileList) ? result.fileList : []
    const positional = items.length === batch.length && !items.some(entry => entry?.fileID)
    const byID = new Map(items.filter(item => item?.fileID).map(item => [item.fileID, item]))
    const ready = []
    for (const [index, media] of batch.entries()) {
      const item = byID.get(media.file.fileID) || (positional ? items[index] : null)
      if (!item || (item.status !== undefined && item.status !== 0) || (item.code && item.code !== 'SUCCESS')) continue
      try {
        const url = new URL(item.tempFileURL)
        if (url.protocol !== 'https:') continue
        media.url = url.href
        if (media.size === null) ready.push(media)
      } catch { /* An unavailable link is recorded per media file. */ }
    }
    if (ready.length) onReady(ready)
  }
  for (let i = 0; i < inspected.length && remaining() > 0 && !abortedByGlobalError; i += URL_BATCH) {
    await resolve(inspected.slice(i, i + URL_BATCH))
  }
}

function parseSize(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null
  const n = Number(value)
  return Number.isSafeInteger(n) ? n : null
}

async function mediaSize(probe) {
  try {
    const head = await probe({ method: 'HEAD' })
    if (!head) return null
    const size = head.ok ? parseSize(head.headers.get('content-length')) : null
    if (size !== null) return size
  } catch { /* Some storage endpoints do not support HEAD. */ }
  try {
    const response = await probe({ headers: { Range: 'bytes=0-0' } })
    if (!response) return null
    const match = /^bytes 0-0\/(\d+)$/.exec(response.headers.get('content-range') || '')
    const size = response.status === 206 && match ? parseSize(match[1]) : null
    if (response.body) void response.body.cancel().catch(() => {})
    if (size !== null && size > 0) return size
  } catch { /* The volume can retry size discovery. */ }
  return null
}

async function inspectMedia(cloud, files) {
  const inspected = files.map(file => ({ file, size: Number.isSafeInteger(file.size) && file.size >= 0 ? file.size : null }))
  const deadline = performance.now() + MEDIA_PROBE_BUDGET_MS
  let stopped = false
  const remaining = () => stopped ? 0 : deadline - performance.now()
  let timer
  const expired = new Promise(resolve => { timer = setTimeout(resolve, MEDIA_PROBE_BUDGET_MS) })
  const pending = []
  let next = 0
  let signingDone = false
  let wakeWorkers
  const waitForLinks = () => new Promise(resolve => { wakeWorkers = resolve })
  let linksReady = waitForLinks()
  const notifyWorkers = () => {
    wakeWorkers()
    linksReady = waitForLinks()
  }
  // Probe each signed batch while the SDK signs the remaining batches.
  const signing = mediaURLs(cloud, inspected, remaining, ready => {
    pending.push(...ready)
    notifyWorkers()
  }).finally(() => {
    signingDone = true
    wakeWorkers()
  })
  try {
    const probing = Promise.all(Array.from({ length: Math.min(SIZE_CONCURRENCY, files.length) }, async () => {
      while (remaining() > 0) {
        if (next === pending.length) {
          if (signingDone) return
          await linksReady
          continue
        }
        const item = pending[next++]
        const size = await mediaSize(options => {
          const left = remaining()
          if (left <= 0) return null
          const signal = AbortSignal.timeout(Math.min(SIZE_TIMEOUT_MS, Math.floor(left)))
          if (remaining() <= 0) return null
          return fetch(item.url, { ...options, redirect: 'error', signal })
        })
        if (remaining() > 0) item.size = size
      }
    }))
    await Promise.race([expired, Promise.all([signing, probing])])
    return inspected
  } finally {
    stopped = true
    clearTimeout(timer)
    wakeWorkers()
  }
}

const jsonBytes = value => Buffer.byteLength(JSON.stringify(value))

async function planFiles(cloud, files, records) {
  const inspected = await inspectMedia(cloud, files)
  const manifest = inspected.map(({ file, size }) => size === null ? file : { ...file, size })
  const plan = groupFiles(manifest, records)
  return records ? plan : plan.groups
}

function groupFiles(manifest, records) {
  let sharedBytes = 0
  if (records) {
    // Both complete JSON entries repeat in every ZIP. The importer requires Stored entries.
    sharedBytes = jsonBytes(records) + jsonBytes(manifest) + 2048
  }
  const groups = [[]]
  const knownBytes = [sharedBytes]
  let bytes = sharedBytes
  for (const [index, file] of manifest.entries()) {
    const size = file.size ?? null
    // Reserve a manifest index, a worst-case missing row and the media ZIP headers.
    const overhead = records ? volumeFileOverhead(file, index) : 0
    const plannedBytes = (size ?? PART_BYTES) + overhead
    if (groups[groups.length - 1].length && bytes + plannedBytes > PART_BYTES) {
      groups.push([])
      knownBytes.push(sharedBytes)
      bytes = sharedBytes
    }
    groups[groups.length - 1].push(file)
    knownBytes[groups.length - 1] += (size ?? 0) + overhead
    bytes += plannedBytes
  }
  return {
    groups,
    sharedBytes,
    deliveryPlan: {
      targetBytes: PART_BYTES,
      oversizedParts: knownBytes.filter(size => size > PART_BYTES).length,
      unknownSizeFiles: manifest.filter(file => file.size == null).length,
    },
  }
}

function volumeFileOverhead(file, index) {
  const missing = { fileID: file.fileID, path: file.path, reason: 'size_unavailable' }
  return String(index).length + jsonBytes(missing) + 2 * Buffer.byteLength(file.path) + 256
}

// Keep these container limits aligned with web/wx-import.js. Web conversion
// still has its own rules for which kinds of mini-program records it can restore.
const MiB = 1024 * 1024
const MAX_PARTS = 128
// Stored ZIP plus one fully staged attachment must fit in the 512 MiB /tmp.
const MAX_VOLUME_BYTES = 240 * MiB
const TMP_BACKUP_BUDGET = 480 * MiB
let reservedTmpBytes = 0
const MAX_ARCHIVE_BYTES = 1536 * MiB
const MAX_MEDIA_BYTES = 224 * MiB
const MAX_TOTAL_MEDIA_BYTES = 1024 * MiB
const LISTS = ['moments', 'anniversaries', 'moment_comments', 'moment_likes', 'checkins', 'notes', 'rants']

function mediaEntry(fileID, index) {
  const ext = fileID.match(/\.[a-zA-Z0-9]+$/)?.[0] || '.bin'
  return { fileID, path: `media/${String(index + 1).padStart(5, '0')}${ext}` }
}

function fitsJsonValues(value, depth = 0, budget = { left: 250000 }) {
  if (value === undefined) return true // JSON.stringify omits these object properties.
  if (--budget.left < 0) return false
  if (!value || typeof value !== 'object') return true
  if (depth >= 64) return false
  if (Array.isArray(value)) return value.every(item => fitsJsonValues(item ?? null, depth + 1, budget))
  return Object.entries(value).every(([key, item]) => item === undefined ||
    (fitsJsonValues(key, depth + 1, budget) && fitsJsonValues(item, depth + 1, budget)))
}

function budgetForPlan(plan, records, files) {
  if (plan.groups.length > MAX_PARTS) return `超过网页版每批 ${MAX_PARTS} 卷上限`
  if (LISTS.reduce((sum, list) => sum + records[list].length, 0) > 50000 || jsonBytes(records) > 16 * MiB || !fitsJsonValues(records)) {
    return '记录清单超过网页版上限'
  }
  if (files.length > 10000 || jsonBytes(files) > 8 * MiB) return '媒体清单超过网页版上限'
  if (files.some(file => file.path.length > 255 || file.fileID.length > 4096 || file.fileID.length <= 8 || /[\u0000-\u001f\u007f]/.test(file.fileID))) return '媒体路径或文件 ID 无法导入网页版'
  if (files.some(file => file.size > 512 * MiB)) return '单个媒体超过网页版 512 MiB 的 ZIP 解析上限'
  if (files.some(file => file.size > MAX_MEDIA_BYTES)) return '单个媒体超过云函数 224 MiB 的导出上限'
  // Size probes can be retried at export. Reserve one target-size slot for an
  // unresolved file and enforce that slot when its size finally becomes known.
  const mediaBytes = files.reduce((sum, file) => sum + (file.size ?? PART_BYTES), 0)
  if (mediaBytes > MAX_TOTAL_MEDIA_BYTES) return '媒体总大小（含暂未测得大小的预留空间）超过网页版每批上限'
  const indexes = new Map(files.map((file, index) => [file.path, index]))
  let archiveBytes = 0
  for (const group of plan.groups) {
    let volumeBytes = plan.sharedBytes
    let directoryBytes = 2048
    let statusBytes = 1024
    for (const file of group) {
      volumeBytes += (file.size ?? PART_BYTES) + volumeFileOverhead(file, indexes.get(file.path))
      directoryBytes += Buffer.byteLength(file.path) + 128
      statusBytes += String(indexes.get(file.path)).length + 1
    }
    // A complete volume has no missing rows. Incomplete ones remain useful
    // archives, but the importer will require a replacement before restoring.
    if (volumeBytes > MAX_VOLUME_BYTES || directoryBytes > 2 * MiB || statusBytes > 64 * 1024) return '单卷大小或目录超过导出上限'
    archiveBytes += volumeBytes
  }
  return archiveBytes > MAX_ARCHIVE_BYTES ? 'ZIP 总大小超过网页版每批上限' : ''
}

function backupCoverForMoments(cover, included) {
  if (cover?.source !== 'moment' || included.has(cover.sourceMomentId)) return cover
  const { sourceMomentId, sourceImageFileID, sourceDate, sourceExcerpt, ...derivative } = cover
  return derivative
}

async function planBackupBatches(cloud, records, collectFileIDs, files) {
  const inspected = await inspectMedia(cloud, files)
  const sizes = new Map(inspected.map(({ file, size }) => [file.fileID, size]))
  const plan = (selected, ids) => {
    if (selected.space.curatedBooks?.length || selected.space.cover) {
      const included = new Set(selected.moments.map(row => row._id))
      const space = { ...selected.space }
      if (space.curatedBooks) space.curatedBooks = space.curatedBooks.map(book => ({ ...book, ids: book.ids.filter(id => included.has(id)) }))
      if (space.cover) space.cover = backupCoverForMoments(space.cover, included)
      selected = { ...selected, space }
    }
    const manifest = [...ids].map((fileID, index) => {
      const entry = mediaEntry(fileID, index)
      const size = sizes.get(fileID)
      return size == null ? entry : { ...entry, size }
    })
    const result = groupFiles(manifest, selected)
    const error = budgetForPlan(result, selected, manifest)
    return { groups: result.groups, deliveryPlan: result.deliveryPlan, files: manifest, records: selected, error }
  }
  const full = plan(records, sizes.keys())
  if (!full.error) return [full]

  // Capture queries already order each list by _id. A moment and all its
  // interactions travel together, followed by the other lists in fixed order.
  const units = records.moments.map(record => ({ list: 'moments', record, children: [] }))
  const moments = new Map()
  for (const unit of units) {
    const id = unit.record._id
    if (typeof id !== 'string' || !id || moments.has(id)) throw new Error('无法按回忆拆分：存在缺失或重复的回忆 ID')
    moments.set(id, unit)
  }
  for (const list of LISTS.slice(1)) {
    for (const record of records[list]) {
      const unit = { list, record }
      const parent = list === 'moment_comments' || list === 'moment_likes' ? moments.get(record.momentId) : undefined
      if (parent) parent.children.push(unit)
      else units.push(unit)
    }
  }
  if (!units.length) throw new Error(`无法拆分备份：${full.error}`)
  // Each split batch repeats the space metadata together with its media.
  const spaceIDs = [records.space.memberA?.avatarUrl, records.space.memberB?.avatarUrl, records.space.cover?.fileID,
    ...(records.space.picks || []).map(item => item.photoFileId)].filter(id => sizes.has(id))
  const candidate = (start, end) => {
    const selected = { ...records }
    for (const list of LISTS) selected[list] = []
    const ids = new Set(spaceIDs)
    for (let i = start; i < end; i++) {
      const { list, record, children } = units[i]
      selected[list].push(record)
      if (children) for (const child of children) selected[child.list].push(child.record)
      if (list === 'moments' || list === 'rants') for (const id of collectFileIDs(record)) ids.add(id)
    }
    return plan(selected, ids)
  }
  const batches = []
  // Bisect in capture order. Each probe is local and reuses the captured sizes.
  const divide = (start, end) => {
    const batch = candidate(start, end)
    if (!batch.error) { batches.push(batch); return }
    if (end - start === 1) {
      const label = units[start].list === 'moments' ? '单条回忆及其互动和附件' : '单条归档记录及其附件'
      throw new Error(`${label}无法拆分：${batch.error}。请检查该记录的附件，或改选其他日期范围。`)
    }
    const middle = start + Math.floor((end - start) / 2)
    divide(start, middle)
    divide(middle, end)
  }
  divide(0, units.length)
  return batches
}

async function stageMedia(url, size, destination) {
  if (!url) return 'link_unavailable'
  if (size === null) return 'size_unavailable'
  const controller = new AbortController()
  let timer
  const allowProgress = () => {
    clearTimeout(timer)
    timer = setTimeout(() => controller.abort(), MEDIA_IDLE_TIMEOUT_MS)
  }
  allowProgress()
  try {
    let response
    try { response = await fetch(url, { redirect: 'error', signal: controller.signal }) }
    catch { return 'read_failed' }
    if (!response.ok || !response.body) {
      if (response.body) await response.body.cancel().catch(() => {})
      return 'read_failed'
    }
    let count = 0
    let sizeMismatch = false
    const guard = new Transform({ transform(chunk, encoding, callback) {
      allowProgress()
      count += chunk.length
      sizeMismatch = count > size
      callback(sizeMismatch ? new Error('媒体大小发生变化') : null, chunk)
    } })
    const output = fs.createWriteStream(destination)
    try { await pipeline(Readable.fromWeb(response.body), guard, output) }
    catch (error) {
      if (error.path === destination || error.syscall === 'write') throw error
      return sizeMismatch ? 'size_changed' : 'read_failed'
    }
    return count === size ? null : 'size_changed'
  } finally { clearTimeout(timer) }
}

async function zipBackupPart(cloud, snapshot, part, mediaFiles, attempt, name) {
  const inspected = await inspectMedia(cloud, mediaFiles)
  if (snapshot.version >= 5 && inspected.some(({ file, size }) => file.size == null && size > PART_BYTES)) {
    throw new Error('备份媒体超出规划时的单卷预留空间，请重新生成备份以按实际大小拆分')
  }
  const compact = snapshot.version >= 4
  const serialize = value => JSON.stringify(value, null, compact ? 0 : 2)
  const records = serialize(snapshot.records)
  const manifest = serialize(snapshot.files)
  const largest = inspected.reduce((max, { size }) => Math.max(max, size || 0), 0)
  const volumeBudget = Buffer.byteLength(records) + Buffer.byteLength(manifest) + 65536 +
    inspected.reduce((total, { file, size }, index) => total + (size || 0) + volumeFileOverhead(file, index), 0)
  if (largest > MAX_MEDIA_BYTES || volumeBudget > MAX_VOLUME_BYTES) {
    throw new Error('备份卷超出云函数临时磁盘预算，请缩小范围后重新生成备份')
  }
  const { ZipArchive } = await import('archiver')
  const reservation = largest + volumeBudget
  if (reservedTmpBytes + reservation > TMP_BACKUP_BUDGET) throw new Error('云函数正在生成其他备份卷，请稍后重试')
  const archive = new ZipArchive({ store: true, forceZip64: true })
  let directory
  try { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ours-backup-')) }
  catch { throw new Error('云函数无法创建备份临时目录，请稍后重试') }
  reservedTmpBytes += reservation
  const archivePath = path.join(directory, 'backup.zip')
  const mediaPath = path.join(directory, 'media')
  const output = fs.createWriteStream(archivePath)
  const hash = createHash('sha256')
  let bytes = 0
  const digest = new Transform({ transform(chunk, encoding, callback) {
    bytes += chunk.length
    if (bytes > volumeBudget) return callback(new Error('备份卷超出临时磁盘预留'))
    hash.update(chunk)
    callback(null, chunk)
  } })
  const closed = new Promise(resolve => output.once('close', resolve))
  const writing = pipeline(archive, digest, output)
  // Listen throughout staging, even while there are no archive entries in flight.
  const warning = new Promise((_, reject) => archive.once('warning', reject))
  const failure = Promise.all([writing, warning])
  failure.catch(() => {})
  const missing = []
  let uploading = false
  try {
    archive.append(records, { name: 'records.json' })
    archive.append(manifest, { name: 'media-manifest.json' })
    for (const { file, url, size } of inspected) {
      let reason
      try {
        // Verify the source before appending. ZIP streams cannot roll back a partial entry.
        reason = await stageMedia(url, size, mediaPath)
        if (reason) {
          missing.push({ fileID: file.fileID, path: file.path, reason })
          continue
        }
        let onEntry
        const entry = new Promise(resolve => {
          onEntry = item => { if (item.name === file.path) resolve() }
          archive.on('entry', onEntry)
        })
        try {
          archive.file(mediaPath, { name: file.path })
          await Promise.race([entry, failure])
        } finally { archive.removeListener('entry', onEntry) }
      } finally { fs.rmSync(mediaPath, { force: true }) }
    }
    const status = { part, parts: snapshot.parts, missing }
    if (compact) {
      const mediaIndexes = new Set(mediaFiles.map(file => file.path))
      // Indexes into media-manifest.json avoid repeating file IDs and paths in the status file.
      status.volumeManifest = {
        snapshotId: snapshot.id, name, volume: part + 1, volumes: snapshot.parts,
        mediaIndexes: snapshot.files.flatMap((file, index) => mediaIndexes.has(file.path) ? [index] : []),
      }
      if (snapshot.version >= 5) {
        status.volumeManifest.batch = snapshot.batch
        status.volumeManifest.batches = snapshot.batches
      }
    }
    archive.append(serialize(status), { name: 'backup-status.json' })
    await Promise.race([Promise.all([archive.finalize(), writing, closed]), failure])
    uploading = true
    const input = fs.createReadStream(archivePath)
    const inputClosed = new Promise(resolve => input.once('close', resolve))
    const inputError = new Promise((resolve, reject) => input.once('error', reject))
    inputError.catch(() => {})
    let result
    try {
      const suffix = attempt ? `-${attempt}` : ''
      result = await Promise.race([cloud.uploadFile({ cloudPath: `backups/${snapshot.coupleId}/${snapshot.id}/part-${part + 1}${suffix}.zip`, fileContent: input }), inputError])
    } finally {
      input.destroy()
      await inputClosed
    }
    if (!result.fileID) throw new Error('云存储未返回备份文件 ID')
    return { fileID: result.fileID, missing: missing.length, bytes, sha256: hash.digest('hex') }
  } catch (error) {
    const storageFull = ['ENOSPC', 'EDQUOT'].includes(error.code)
    const reason = storageFull ? '云函数临时磁盘空间不足' : uploading ? '云存储上传备份卷失败，请检查云环境的文件大小限制' : '云函数写入备份 ZIP 失败'
    throw new Error(`${reason}，请重试或重新生成备份`, { cause: error })
  } finally {
    archive.abort(); output.destroy()
    await closed
    try { fs.rmSync(directory, { recursive: true, force: true }) }
    finally { reservedTmpBytes -= reservation }
  }
}

// Compare calendar dates in Beijing time, matching the mini-program and the web importer.
function selectBackupRecords(records, range) {
  if (!range) return records
  const within = (record, field) => {
    const localTime = new Date(Number.isFinite(record.createdAt) ? record.createdAt + 8 * 3600000 : NaN)
    const date = typeof record[field] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(record[field]) ? record[field]
      : Number.isFinite(localTime.getTime()) ? localTime.toISOString().slice(0, 10) : ''
    return date >= range.from && date <= range.to
  }
  const moments = records.moments.filter(item => within(item, 'momentDate'))
  const momentIDs = new Set(moments.map(item => item._id))
  return {
    ...records,
    moments,
    anniversaries: records.anniversaries.filter(item => within(item, 'date')),
    moment_comments: records.moment_comments.filter(item => momentIDs.has(item.momentId)),
    moment_likes: records.moment_likes.filter(item => momentIDs.has(item.momentId)),
    checkins: records.checkins.filter(item => within(item, 'date')),
    notes: records.notes.filter(item => within(item, 'date')),
    rants: records.rants.filter(item => within(item, 'date')),
  }
}

// The web preview decides actual eligibility from the archived bytes and records.
function summarizeWebMigration(records, files) {
  const sizes = new Map(files.map(file => [file.fileID, file.size]))
  const reasons = [
    ['kind', '系统记录'], ['voice', '纯语音'], ['live', '无可用实况轨道'],
    ['count', '媒体超过 9 个'], ['size', '单个媒体超过 100 MiB'],
    ['text', '文字超过 10000 字'], ['shape', '文字或媒体引用格式无效'],
    ['empty', '没有可迁移的文字或媒体'],
  ]
  const counts = new Map()
  let textOnly = 0, preview = 0
  for (const record of records.moments) {
    const { content, videoCover } = record
    const lists = ['images', 'videos', 'voices', 'livePhotos'].map(key => record[key] == null || record[key] === '' ? [] : record[key])
    const [images, videos, voices, livePhotos] = lists
    let reason
    if ((record.kind !== undefined && record.kind !== 'post') || record.systemKind) reason = 'kind'
    else if (typeof content === 'string' && content.length > 10000) reason = 'text'
    else if (lists.some(value => !Array.isArray(value)) || (content != null && typeof content !== 'string')) reason = 'shape'
    else {
      const references = [...images, ...videos]
      if (videoCover != null && videoCover !== '' && !images.includes(videoCover)) references.push(videoCover)
      const invalidVoice = voices.some(item => !item || typeof item !== 'object' || typeof item.fileID !== 'string' || !sizes.has(item.fileID))
      const invalidLive = livePhotos.some(item => !item || typeof item !== 'object' ||
        (item.cover != null && item.cover !== '' && typeof item.cover !== 'string') ||
        (item.video != null && item.video !== '' && typeof item.video !== 'string'))
      if (references.length > 9) reason = 'count'
      else if (invalidVoice || invalidLive || references.some(id => typeof id !== 'string' || !sizes.has(id))) reason = 'shape'
      else if (references.some(id => sizes.get(id) > 100 * MiB)) reason = 'size'
      else {
        const seen = new Set(references)
        let liveMedia = 0
        for (const id of [...livePhotos.map(item => item.cover), ...livePhotos.map(item => item.video)]) {
          if (typeof id === 'string' && id && !seen.has(id) && sizes.has(id) &&
              !(sizes.get(id) > 100 * MiB) && references.length + liveMedia < 9) {
            seen.add(id)
            liveMedia++
          }
        }
        if (references.length || liveMedia || !record._id || !record.coupleId || record.mediaItems || record.mediaBytes) preview++
        else if (content?.trim()) textOnly++
        else if (voices.length) reason = 'voice'
        else if (livePhotos.length) reason = 'live'
        else reason = 'empty'
      }
    }
    if (reason) counts.set(reason, (counts.get(reason) || 0) + 1)
  }
  return {
    textOnly, preview,
    excluded: [
      ...reasons.filter(([key]) => counts.has(key)).map(([key, label]) => ({ key, label, count: counts.get(key) })),
      ...[['wishes', '心愿清单'], ['loverNotes', '偏爱手账'], ['picks', '签筒选项']].flatMap(([key, label]) =>
        records.space?.[key]?.length ? [{ key, label: `${label}（ZIP 归档）`, count: records.space[key].length }] : []),
    ],
  }
}

function backupBatchSummary(batch) {
  return {
    parts: batch.parts,
    files: batch.files.length,
    moments: batch.records.moments.length,
    deliveryPlan: batch.deliveryPlan,
    migration: summarizeWebMigration(batch.records, batch.files),
  }
}

module.exports = { zipBackupPart, planFiles, planBackupBatches, backupCoverForMoments, mediaEntry, PART_BYTES, selectBackupRecords, summarizeWebMigration, backupBatchSummary }
