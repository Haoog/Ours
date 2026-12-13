// Ours admin-api — 网页管理台专用云函数

const crypto = require('crypto')
const https = require('https')
const tcb = require('@cloudbase/node-sdk')

const app = tcb.init({ env: tcb.SYMBOL_CURRENT_ENV })
const db = app.database()
const DEFAULT_QUOTA = {
  maxMoments: 500,
  maxStorageBytes: 1024 * 1024 * 1024,
  maxMediaItems: 2000,
  maxMediaPerMoment: 12,
}
const QUOTA_FIELDS = ['maxMoments', 'maxStorageBytes', 'maxMediaItems', 'maxMediaPerMoment']
const USAGE_VERSION = 4
const USAGE_BATCH_SIZE = 100
const USAGE_CONCURRENCY = 6
const MOMENT_USAGE_FIELDS = {
  kind: true,
  images: true,
  imagePreviews: true,
  videos: true,
  videoCover: true,
  livePhotos: true,
  voices: true,
  mediaItems: true,
  mediaBytes: true,
}
const RANT_USAGE_FIELDS = {
  images: true,
  mediaItems: true,
  mediaBytes: true,
}
const MOMENT_LIST_FIELDS = {
  _id: true, content: true, authorRole: true, createdAt: true, momentDate: true,
  kind: true, tag: true, mood: true, unlockDate: true, location: true, images: true, videos: true,
  videoCover: true, livePhotos: true, voices: true,
}
const mediaSizeCache = new Map()
const MEDIA_SIZE_CACHE_LIMIT = 1000
const SPACE_LIST_FIELDS = {
  _id: true, createdAt: true, startDate: true, memberA: true, memberB: true,
  licenseId: true, planId: true, status: true, expiresAt: true,
  quota: true, usage: true, usageVersion: true, picks: true, cover: true,
}

function todayKey() {
  return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
}

function hashSecret(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function normalizeAccessCode(value) {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '')
}

function randomAccessCode() {
  const raw = crypto.randomBytes(6).toString('hex').toUpperCase()
  return `OURS-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`
}

function randomPositiveInteger(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(0, Math.floor(n)))
}

function normalizeQuota(input = {}, legacy = false) {
  return Object.fromEntries(QUOTA_FIELDS.map(field => {
    const value = input[field]
    if (legacy) return [field, randomPositiveInteger(value, DEFAULT_QUOTA[field])]
    if (value === undefined) return [field, DEFAULT_QUOTA[field]]
    const number = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN
    if (Number.isSafeInteger(number) && number >= 1) return [field, number]
    throw new Error(`额度 ${field} 必须是大于 0 的整数`)
  }))
}

function isCollectionMissingError(error) {
  const message = `${error?.message || ''}${error?.errMsg || ''}`
  return /DATABASE_COLLECTION_NOT_EXIST|collection not exist|集合不存在|ResourceNotFound/i.test(message)
}

function isMissingIndexOrCompatError(error) {
  const code = String(error?.code || error?.errCode || '')
  if (/^(?:DATABASE_QUERY_WITHOUT_INDEX|DATABASE_INDEX_NOT_FOUND|MISSING_INDEX|INDEX_NOT_FOUND|QUERY_NOT_SUPPORTED)$/i.test(code)) {
    return true
  }
  const message = `${error?.message || ''} ${error?.errMsg || ''}`
  return /\b(?:no (?:matching |usable )?index|(?:missing|required) (?:compound )?index|index (?:not found|does not exist|is required|unavailable)|orderBy.*not supported|unsupported.*sort)\b|(?:缺少.*索引|索引不存在|排序.*不支持)/i.test(message)
}

function nonNegativeInteger(value, fallback = 0) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(0, Math.floor(number))
}

function normalizeUsage(input = {}) {
  return {
    momentCount: nonNegativeInteger(input.momentCount),
    mediaItems: nonNegativeInteger(input.mediaItems),
    storageBytes: nonNegativeInteger(input.storageBytes),
  }
}

function countMomentMedia(moment = {}) {
  let count = 0
  count += Array.isArray(moment.images) ? moment.images.length : 0
  count += Array.isArray(moment.videos) ? moment.videos.length : 0
  if (moment.videoCover) count += 1
  for (const item of moment.livePhotos || []) {
    if (item.cover) count += 1
    if (item.video) count += 1
  }
  count += Array.isArray(moment.voices) ? moment.voices.length : 0
  return count
}

function countRantMedia(rant = {}) {
  return Array.isArray(rant.images) ? rant.images.length : 0
}

function collectMomentFileIDs(moment = {}) {
  const ids = []
  const push = value => {
    if (typeof value === 'string' && value) ids.push(value)
  }
  for (const id of moment.images || []) push(id)
  for (const preview of moment.imagePreviews || []) push(preview.fileID)
  for (const id of moment.videos || []) push(id)
  push(moment.videoCover)
  for (const item of moment.livePhotos || []) {
    push(item.cover)
    push(item.video)
  }
  for (const item of moment.voices || []) push(item.fileID)
  return ids
}

function collectRantFileIDs(rant = {}) {
  return (rant.images || []).filter(id => typeof id === 'string' && id)
}

function countWithFallback(value, fallback) {
  return value != null && Number.isFinite(Number(value)) ? nonNegativeInteger(value) : fallback
}

function coverUploadPrefix() {
  const prefix = process.env.OURS_UPLOAD_FILE_ID_PREFIX
  const env = process.env.TCB_ENV || process.env.SCF_NAMESPACE
  return typeof prefix === 'string' && /^cloud:\/\/[\w.-]+\/$/.test(prefix) &&
    (!env || prefix.startsWith(`cloud://${env}.`)) ? prefix : null
}

function coverPathValid(coupleId, fileID) {
  if (typeof fileID !== 'string' || fileID.length > 2048 || /\s/.test(fileID)) return false
  const root = `covers/${coupleId}/`
  const path = /^cloud:\/\/[\w.-]+\/(.+)$/.exec(fileID)?.[1]
  return Boolean(path?.startsWith(root) && path.length <= 1024 && /^(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.jpg$/.test(path.slice(root.length)))
}

function sameEnvCoverFileID(coupleId, fileID) {
  if (!coverPathValid(coupleId, fileID)) return null
  const env = process.env.TCB_ENV || process.env.SCF_NAMESPACE
  return !env || fileID.startsWith(`cloud://${env}.`) ? fileID : null
}

function coverFileID(coupleId, fileID, deleting = false) {
  if (!coverPathValid(coupleId, fileID)) return null
  const prefix = coverUploadPrefix()
  if (deleting && !prefix) throw new Error('无法核验扉页存储桶，请检查存储配置后重试')
  return prefix && fileID.startsWith(prefix) ? fileID : null
}

function coverBytes(cover) {
  return Number.isSafeInteger(cover?.bytes) && cover.bytes > 0 && cover.bytes <= 307200 ? cover.bytes : 0
}

function pickPhotoFileID(coupleId, item) {
  const fileID = item?.photoFileId
  if (typeof fileID !== 'string' || fileID.length > 2048 || /[\s\\?#]/.test(fileID)) return null
  const match = /^cloud:\/\/[\w.-]+\/(.+)$/.exec(fileID)
  const root = `moments/${coupleId}/picks/`
  if (!match || !match[1].startsWith(root) || match[1].length <= root.length) return null
  try {
    return match[1].split('/').every(part => {
      const decoded = decodeURIComponent(part)
      return decoded && decoded !== '.' && decoded !== '..' && !/[\/\\%\u0000-\u001f]/.test(decoded)
    }) ? fileID : null
  } catch {
    return null
  }
}

function requestContentLength(url, method = 'HEAD') {
  return new Promise(resolve => {
    let settled = false
    const finish = size => {
      if (settled) return
      settled = true
      resolve(size)
    }
    const request = https.request(url, {
      method,
      headers: method === 'GET' ? { Range: 'bytes=0-0' } : undefined,
      timeout: 5000,
    }, response => {
      const contentRange = response.headers['content-range']
      const rangeMatch = typeof contentRange === 'string' ? contentRange.match(/\/(\d+)$/) : null
      const contentLength = Number(response.headers['content-length'])
      const status = Number(response.statusCode || 0)
      const size = rangeMatch ? Number(rangeMatch[1]) : status === 206 ? NaN : contentLength
      finish(status >= 200 && status < 300 && Number.isFinite(size) && size >= 0 ? size : null)
      response.destroy()
    })
    request.once('timeout', () => {
      finish(null)
      request.destroy()
    })
    request.once('error', () => finish(null))
    request.once('close', () => finish(null))
    request.end()
  })
}

async function getFileSize(url) {
  const headSize = await requestContentLength(url)
  if (headSize !== null) return headSize
  return requestContentLength(url, 'GET')
}

async function getStorageSizes(fileIDs) {
  const uniqueIDs = [...new Set(fileIDs)]

  const sizesById = new Map(uniqueIDs.map(id => [id, mediaSizeCache.get(id)]))
  const pendingIDs = uniqueIDs.filter(id => !sizesById.get(id))
  if (pendingIDs.length) {
    const urls = await tempUrlMap(pendingIDs).catch(() => ({}))
    await mapWithConcurrency(pendingIDs, async fileID => {
      const url = urls[fileID]
      if (!url) return
      const cached = mediaSizeCache.get(fileID)
      const pending = cached || getFileSize(url).catch(() => null)
      sizesById.set(fileID, pending)
      if (!cached) {
        mediaSizeCache.set(fileID, pending)
        if (mediaSizeCache.size > MEDIA_SIZE_CACHE_LIMIT) {
          mediaSizeCache.delete(mediaSizeCache.keys().next().value)
        }
      }
      if ((await pending) === null && mediaSizeCache.get(fileID) === pending) mediaSizeCache.delete(fileID)
    }, 12)
  }

  return new Map(await Promise.all([...sizesById].map(async ([id, size]) => [id, await size])))
}

async function getCollectionDocs(collectionName, where, field) {
  const safeWhere = Object.fromEntries(
    Object.entries(where || {}).filter(([, value]) => value !== undefined),
  )
  if (Object.keys(safeWhere).length === 0) return []
  const documents = []
  let skip = 0
  while (true) {
    let query = db.collection(collectionName).where(safeWhere)
    if (field) query = query.field(field)
    const result = await query.orderBy('_id', 'asc').skip(skip).limit(USAGE_BATCH_SIZE).get()
    const rows = readQueryRows(result, collectionName)
    documents.push(...rows)
    if (rows.length < USAGE_BATCH_SIZE) break
    skip += rows.length
  }
  return documents
}

async function getAllCollectionDocs(collectionName, field) {
  const documents = []
  let lastId
  while (true) {
    let query = db.collection(collectionName)
    if (lastId !== undefined) query = query.where({ _id: db.command.gt(lastId) })
    if (field) query = query.field({ ...field, _id: true })
    const result = await query.orderBy('_id', 'asc').limit(USAGE_BATCH_SIZE).get()
    const rows = readQueryRows(result, collectionName)
    documents.push(...rows)
    if (rows.length < USAGE_BATCH_SIZE) break
    const nextId = rows.at(-1)?._id
    if (!nextId || nextId === lastId) throw new Error(`读取${collectionName}分页失败`)
    lastId = nextId
  }
  return documents
}

function assertReadSucceeded(res, collectionName) {
  const label = `读取 ${collectionName} 失败`
  if (res?.code) {
    const detail = res.message || res.errMsg || res.code
    throw Object.assign(new Error(`${label}：${detail}`), { code: res.code })
  }
  if (!res) throw new Error(`${label}：数据库未返回结果`)
  return res
}

function readQueryRows(res, collectionName) {
  const { data } = assertReadSucceeded(res, collectionName)
  if (!Array.isArray(data)) throw new Error(`读取 ${collectionName} 失败：数据库返回了无效的记录列表`)
  return data
}

function hasValidUsage(couple) {
  const { usage, usageVersion } = couple || {}
  return Number(usageVersion) === USAGE_VERSION && ['momentCount', 'mediaItems', 'storageBytes'].every(key =>
    Number.isSafeInteger(usage?.[key]) && usage[key] >= 0)
}

async function getSpaceUsage(coupleId, couple) {
  if (hasValidUsage(couple)) return normalizeUsage(couple.usage)
  const where = { coupleId }
  const [moments, rants] = await Promise.all([
    getOptionalCollectionDocs('moments', where, MOMENT_USAGE_FIELDS),
    getOptionalCollectionDocs('rants', where, RANT_USAGE_FIELDS),
  ])
  const posts = moments.filter(moment => moment.kind !== 'system')
  const picks = (Array.isArray(couple.picks) ? couple.picks : []).flatMap(item => {
    const id = pickPhotoFileID(coupleId, item)
    return id ? [{ ids: [id], bytes: item.photoBytes, count: 1 }] : []
  })
  const media = [
    ...posts.map(moment => ({ ids: [...new Set(collectMomentFileIDs(moment))], bytes: moment.mediaBytes,
      count: countWithFallback(moment.mediaItems, countMomentMedia(moment)) })),
    ...rants.map(rant => ({ ids: [...new Set(collectRantFileIDs(rant))], bytes: rant.mediaBytes,
      count: countWithFallback(rant.mediaItems, countRantMedia(rant)) })),
    ...picks,
    { ids: [], count: 0, bytes: coverBytes(couple.cover) },
  ]
  const sizes = await getStorageSizes(media.flatMap(record => record.ids))
  const incomplete = [...sizes.values()].some(size => size == null)
  const initial = { momentCount: posts.length, mediaItems: 0, storageBytes: 0 }
  for (const { ids, bytes, count } of media) {
    initial.mediaItems += count
    initial.storageBytes += !ids.length || (incomplete && Number.isSafeInteger(bytes) && bytes > 0)
      ? nonNegativeInteger(bytes)
      : ids.reduce((sum, id) => sum + (sizes.get(id) ?? 0), 0)
  }
  return initial
}

async function mapWithConcurrency(items, worker, concurrency = USAGE_CONCURRENCY) {
  const results = new Array(items.length)
  let nextIndex = 0
  const workerCount = Math.min(Math.max(1, concurrency), items.length)

  async function run() {
    while (nextIndex < items.length) {
      const index = nextIndex
      nextIndex += 1
      results[index] = await worker(items[index])
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => run()))
  return results
}

async function hydrateSpaces(documents) {
  return mapWithConcurrency(documents, async document => {
    const id = documentId(document)
    const usage = await getSpaceUsage(id, document)
    return mapSpace(document, usage)
  })
}

function normalizeLimit(value, fallback = 20, max = 100) {
  return randomPositiveInteger(value, fallback, max) || fallback
}

function currentIdentity() {
  const info = app.auth().getUserInfo()
  if (!info || !info.uid || info.isAnonymous) {
    throw new Error('请先登录管理台')
  }
  return info
}

async function findAdmin(info) {
  const byUid = await db.collection('admins').where({ uid: info.uid }).limit(1).get()
  const [uidAdmin] = readQueryRows(byUid, 'admins')
  if (uidAdmin && uidAdmin.status !== 'disabled') return uidAdmin

  if (info.openId) {
    const byOpenId = await db.collection('admins').where({ openid: info.openId }).limit(1).get()
    const [openIdAdmin] = readQueryRows(byOpenId, 'admins')
    if (openIdAdmin && openIdAdmin.status !== 'disabled') return openIdAdmin
  }
  return null
}

async function requireAdmin(action) {
  const identity = currentIdentity()
  const admin = await findAdmin(identity)
  if (!admin) throw new Error('当前账号没有管理台权限')
  const readActions = ['overview', 'listAccessCodes', 'listSpaces', 'getSpaceDetail', 'listMoments', 'listRecords']
  if (!readActions.includes(action) && admin.role != null && !['superadmin', 'operator'].includes(admin.role)) {
    throw new Error('当前账号没有管理台写入权限')
  }
  return { identity, admin }
}

function documentId(doc) {
  return String(doc?._id || doc?.id || doc?.codeId || '').trim()
}

async function readDocument(collectionName, id, connection = db) {
  const result = await connection.collection(collectionName).doc(id).get()
  assertReadSucceeded(result, collectionName)
  // The Node SDK returns an array outside transactions, and an object inside them.
  const data = Array.isArray(result?.data) ? result.data[0] : result?.data
  return data ? { ...data, _id: data._id || id } : null
}

function assertWriteSucceeded(result, label) {
  if (!result || result.code) {
    throw Object.assign(new Error(result?.message || result?.errMsg || `${label}失败`), { code: result?.code })
  }
  return result
}

function omitId(doc) {
  if (!doc) return null
  // CloudBase documents use _id, but keep compatibility with records returned
  // by older wrappers/imports that exposed the key as id or codeId.
  const id = documentId(doc)
  const { _id, id: legacyId, codeId, codeHash, ...rest } = doc
  // Put the normalized id last so a legacy user field named `id` cannot
  // overwrite the actual database document id.
  return { ...rest, id }
}

function mapSpace(doc, usage = doc?.usage) {
  if (!doc) return null
  const status = doc.status === 'suspended' || doc.status === 'revoked'
    ? doc.status
    : doc.expiresAt && Number(doc.expiresAt) <= Date.now()
      ? 'expired'
      : 'active'
  return {
    id: documentId(doc),
    startDate: doc.startDate || '',
    memberA: doc.memberA || null,
    memberB: doc.memberB || null,
    cover: sameEnvCoverFileID(documentId(doc), doc.cover?.fileID) ? { fileID: doc.cover.fileID, bytes: coverBytes(doc.cover) } : null,
    licenseId: doc.licenseId || null,
    planId: doc.planId || 'legacy',
    status,
    expiresAt: doc.expiresAt || null,
    // 旧空间可能没有 quota 字段，但业务云函数会按默认额度执行；
    // 管理台也必须展示同一套有效额度，不能把它误显示成无限制。
    quota: normalizeQuota(doc.quota || {}, true),
    usage: normalizeUsage(usage),
    createdAt: doc.createdAt || 0,
  }
}

function mapAccessCode(doc) {
  const item = omitId(doc)
  // 兼容早期没有 quota 字段的邀请码，避免管理台读取旧数据时整页崩溃。
  const quota = normalizeQuota(item.quota || {}, true)
  if ((item.status === 'unused' || item.status === 'active') && item.expiresAt && Number(item.expiresAt) <= Date.now()) {
    return {
      ...item,
      planId: item.planId || 'legacy',
      quota,
      status: 'expired',
    }
  }
  return {
    ...item,
    planId: item.planId || 'legacy',
    quota,
  }
}

async function listAccessCodes(payload = {}) {
  const limit = normalizeLimit(payload.limit, 20, 100)
  const skip = randomPositiveInteger(payload.skip, 0)
  const [res, count] = await Promise.all([
    Promise.resolve()
      .then(() => db.collection('access_codes').orderBy('createdAt', 'desc').skip(skip).limit(limit).get())
      .then(res => assertReadSucceeded(res, 'access_codes'))
      .catch(async error => {
        if (!isMissingIndexOrCompatError(error)) throw error
        const all = await getAllCollectionDocs('access_codes')
        all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || documentId(b).localeCompare(documentId(a)))
        return { data: all.slice(skip, skip + limit) }
      }),
    db.collection('access_codes').count().then(count => assertReadSucceeded(count, 'access_codes')),
  ])
  const data = readQueryRows(res, 'access_codes')
  const total = count.total || 0
  return { items: data.map(mapAccessCode), total, hasMore: skip + data.length < total }
}

async function createAccessCode(payload = {}) {
  const code = randomAccessCode()
  const now = Date.now()
  const expiresAt = Number(payload.expiresAt) > 0 ? Number(payload.expiresAt) : null
  const quota = normalizeQuota(payload)
  const data = {
    codeHash: hashSecret(normalizeAccessCode(code)),
    status: 'unused',
    coupleId: null,
    planId: String(payload.planId || 'basic').trim() || 'basic',
    quota,
    spaceExpiresAt: expiresAt,
    expiresAt,
    createdAt: now,
  }
  // @cloudbase/node-sdk 的 add/update 参数是文档本身；只有 wx-server-sdk 才需要包一层 data。
  const res = assertWriteSucceeded(await db.collection('access_codes').add(data), '创建邀请码')
  return {
    id: res.id || res._id,
    code,
    status: data.status,
    planId: data.planId,
    quota,
    expiresAt,
    createdAt: now,
  }
}

async function revokeAccessCode(payload = {}) {
  const id = String(payload.id || payload._id || payload.codeId || '').trim()
  if (!id) throw new Error('缺少邀请码 id')
  return db.runTransaction(async transaction => {
    const access = await readDocument('access_codes', id, transaction)
    if (!access) throw new Error('邀请码不存在')
    if (access.coupleId) {
      const space = await readDocument('couples', access.coupleId, transaction)
      if (!space) throw new Error('关联空间不存在')
      if (space.status === 'revoked' || space.deletedAt) throw new Error('关联空间正在删除')
      assertWriteSucceeded(await transaction.collection('couples').doc(access.coupleId).update({ status: 'suspended' }), '暂停空间')
    }
    assertWriteSucceeded(await transaction.collection('access_codes').doc(id).update({ status: 'revoked', revokedAt: Date.now() }), '撤销邀请码')
    return { id, status: 'revoked', coupleId: access.coupleId || null }
  })
}

async function deleteAccessCode(payload = {}) {
  const id = String(payload.id || payload._id || payload.codeId || '').trim()
  if (!id) throw new Error('缺少邀请码 id')
  return db.runTransaction(async transaction => {
    const access = await readDocument('access_codes', id, transaction)
    if (!access) throw new Error('邀请码不存在')

    // 已兑换的邀请码与空间绑定，不能只删授权记录，否则会留下失去授权来源的空间。
    if (access.coupleId || access.status === 'active') {
      throw new Error('已激活的邀请码不能直接删除，请先处理对应空间')
    }

    assertWriteSucceeded(await transaction.collection('access_codes').doc(id).remove(), '删除邀请码')
    return { id, deleted: true }
  })
}

async function resumeSpace(payload = {}) {
  const coupleId = String(payload.coupleId || '').trim()
  if (!coupleId) throw new Error('缺少空间 id')
  return db.runTransaction(async transaction => {
    const space = await readDocument('couples', coupleId, transaction)
    if (!space) throw new Error('空间不存在')
    if (space.status === 'revoked' || space.deletedAt) throw new Error('空间正在删除，无法恢复')
    if (space.expiresAt && Number(space.expiresAt) <= Date.now()) {
      throw new Error('空间授权已过期，请新建授权后再处理')
    }
    if (space.licenseId) {
      const license = await readDocument('access_codes', space.licenseId, transaction)
      if (!license) throw new Error('关联授权不存在，无法恢复空间')
      assertWriteSucceeded(await transaction.collection('access_codes').doc(space.licenseId).update({ status: 'active' }), '恢复授权')
    }
    assertWriteSucceeded(await transaction.collection('couples').doc(coupleId).update({ status: 'active' }), '恢复空间')
    return { coupleId, status: 'active' }
  })
}

function quotaMatches(left, right) {
  return Boolean(left && right) && QUOTA_FIELDS.every(field => (
    Number(left[field]) === Number(right[field])
  ))
}

async function verifySpaceQuota(coupleId, expectedQuota) {
  let latest = null
  // CloudBase 可能在刚写入后短暂读到旧副本，因此给回读留出同步时间。
  for (const delay of [0, 250, 750]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay))
    try {
      latest = await readDocument('couples', coupleId) || latest
      if (latest && quotaMatches(normalizeQuota(latest.quota || {}, true), expectedQuota)) {
        return { document: latest, verified: true }
      }
    } catch (error) {
      console.warn('verify space quota update failed', error?.message || error)
    }
  }
  return { document: latest, verified: false }
}

async function updateSpaceQuota(payload = {}) {
  const coupleId = String(payload.coupleId || '').trim()
  if (!coupleId) throw new Error('缺少空间 id')

  const input = payload.quota && typeof payload.quota === 'object' ? payload.quota : payload
  const couple = await readDocument('couples', coupleId)
  if (!couple) throw new Error('空间不存在')

  const nextInput = { ...normalizeQuota(couple.quota || {}, true) }
  for (const field of QUOTA_FIELDS) {
    if (input[field] !== undefined) nextInput[field] = input[field]
  }
  const quota = normalizeQuota(nextInput)
  const updatedAt = Date.now()

  // 额度是空间文档的运行时数据，不使用事务，避免事务提交后管理台读到旧快照。
  // @cloudbase/node-sdk 的 update 接收要修改的字段本身；不能写成 { data: {...} }，
  // 否则会真的生成一个名为 data 的顶层字段，quota 仍然保持旧值。
  // 先只写正式字段，等回读确认成功后再清理历史错误版本留下的 data 字段。
  const writeResult = await db.collection('couples').doc(coupleId).update({
    quota,
    quotaUpdatedAt: updatedAt,
  })
  if (writeResult?.code) {
    throw new Error(writeResult.message || writeResult.errMsg || '空间额度写入失败')
  }

  // Node SDK 的 update 请求成功就代表正式字段已经提交。刚写入后读取接口
  // 偶尔会返回旧副本，不能因为这个短暂的最终一致性窗口把已成功的保存报成失败。
  // 优先使用回读到的新文档；回读不到时使用本次已提交的文档快照返回给前端。
  const submittedDocument = {
    ...couple,
    quota,
    quotaUpdatedAt: updatedAt,
  }
  const verification = await verifySpaceQuota(coupleId, quota)
  const verifiedDocument = verification.verified && verification.document
    ? verification.document
    : submittedDocument
  if (!verification.verified) {
    console.warn('quota write accepted; readback still has an old snapshot', {
      coupleId,
      updated: writeResult?.updated,
    })
  }
  if (couple.data && typeof couple.data === 'object' && couple.data.quota) {
    // 这是早期错误写法留下的临时字段，只在正式 quota 已经回读成功后清理；
    // 清理失败不影响本次额度保存，避免把“已保存”误报成失败。
    await db.collection('couples').doc(coupleId).update({ data: db.command.remove() }).catch(error => {
      console.warn('clean legacy quota field failed', error?.message || error)
    })
  }
  let licenseSynced = false
  const licenseId = String(couple.licenseId || verifiedDocument.licenseId || '').trim()
  if (licenseId) {
    try {
      const license = await readDocument('access_codes', licenseId)
      if (license) {
        assertWriteSucceeded(await db.collection('access_codes').doc(licenseId).update({
          quota,
          quotaUpdatedAt: verifiedDocument.quotaUpdatedAt || updatedAt,
        }), '同步授权额度')
        licenseSynced = true
      }
    } catch (error) {
      // 空间额度已经真实落库；邀请码只是历史额度快照，同步失败不影响空间使用。
      console.warn('sync access code quota failed', error?.message || error)
    }
  }

  // A document read does not always include _id, and the submitted snapshot
  // does not contain the calculated usage. Return both explicitly so the
  // frontend keeps the same selected space and does not briefly show 0 usage.
  const responseDocument = {
    // Some CloudBase read paths can return a partial document after an update.
    // Keep the original space metadata (members, creation time, status, etc.)
    // and overlay the verified quota fields on top of it.
    ...couple,
    ...verifiedDocument,
    quota,
    quotaUpdatedAt: verifiedDocument.quotaUpdatedAt || updatedAt,
    _id: documentId(verifiedDocument) || coupleId,
  }
  const responseUsage = await getSpaceUsage(coupleId, responseDocument)

  return {
    coupleId,
    quota: normalizeQuota(responseDocument.quota || {}, true),
    updatedAt: responseDocument.quotaUpdatedAt || updatedAt,
    licenseSynced,
    // 这里的 true 表示 CloudBase 写入请求已成功；readback 可能因最终一致性
    // 暂时落后，但刷新后会从正式 quota 字段读取到本次保存的值。
    verified: true,
    space: mapSpace(responseDocument, responseUsage),
  }
}

async function listSpaces(payload = {}) {
  const limit = normalizeLimit(payload.limit, 20, 100)
  const skip = randomPositiveInteger(payload.skip, 0)
  const [res, count] = await Promise.all([
    Promise.resolve()
      .then(() => db.collection('couples').field(SPACE_LIST_FIELDS).orderBy('createdAt', 'desc').orderBy('_id', 'desc').skip(skip).limit(limit).get())
      .then(res => assertReadSucceeded(res, 'couples'))
      .catch(async error => {
        if (!isMissingIndexOrCompatError(error)) throw error
        const all = await getAllCollectionDocs('couples', SPACE_LIST_FIELDS)
        all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || documentId(b).localeCompare(documentId(a)))
        return { data: all.slice(skip, skip + limit) }
      }),
    db.collection('couples').count().then(count => assertReadSucceeded(count, 'couples')),
  ])
  const data = readQueryRows(res, 'couples')
  const total = count.total || 0
  return { items: await hydrateSpaces(data), total, hasMore: skip + data.length < total }
}

async function getSpaceDetail(payload = {}) {
  const coupleId = String(payload.coupleId || '').trim()
  if (!coupleId) throw new Error('缺少空间 id')
  const data = await readDocument('couples', coupleId)
  if (!data) throw new Error('空间不存在')
  // @cloudbase/node-sdk 的 doc().get() 结果有时不带 _id；补回请求使用的
  // 文档 id，避免管理台进入详情或保存额度后丢失空间上下文。
  const document = { ...data, _id: documentId(data) || coupleId }
  const [license, usage] = await Promise.all([
    document.licenseId ? readDocument('access_codes', document.licenseId).catch(() => null) : null,
    getSpaceUsage(coupleId, document),
  ])
  const wishes = Array.isArray(document.wishes) ? document.wishes : []
  const done = wishes.filter(wish => wish.fulfilled === true).length
  const picks = Array.isArray(document.picks) ? document.picks : []
  return {
    space: mapSpace(document, usage), license: omitId(license),
    loverNoteCount: Array.isArray(document.loverNotes) ? document.loverNotes.length : 0,
    pickCounts: { total: picks.length, photoCount: picks.filter(item => pickPhotoFileID(coupleId, item)).length },
    wishCounts: { total: wishes.length, open: wishes.length - done, done },
    wishes: wishes.slice(0, 10).map(({ id, title, category, fulfilled, fulfilledDate }) =>
      ({ id, title, category, fulfilled, fulfilledDate })),
  }
}

function collectMediaIDs(moment = {}) {
  const ids = []
  const push = id => {
    if (typeof id === 'string' && id) ids.push(id)
  }
  for (const id of moment.images || []) push(id)
  for (const id of moment.videos || []) push(id)
  push(moment.videoCover)
  for (const photo of moment.livePhotos || []) {
    push(photo.cover)
    push(photo.video)
  }
  for (const voice of moment.voices || []) push(voice.fileID)
  return [...new Set(ids)]
}

async function tempUrlMap(fileIDs) {
  const map = {}
  const batchSize = 50
  const batches = []
  for (let i = 0; i < fileIDs.length; i += batchSize) {
    batches.push(fileIDs.slice(i, i + batchSize))
  }
  const results = await mapWithConcurrency(batches, batch => app.getTempFileURL({ fileList: batch }).catch(() => null), 4)
  for (const res of results) {
    for (const item of res?.fileList || []) {
      if (item.tempFileURL) map[item.fileID] = item.tempFileURL
    }
  }
  return map
}

function mediaView(moment, urls) {
  const toItem = fileID => ({ fileID, url: urls[fileID] || '' })
  return {
    images: (moment.images || []).map(toItem),
    videos: (moment.videos || []).map(toItem),
    videoCover: moment.videoCover ? toItem(moment.videoCover) : null,
    livePhotos: (moment.livePhotos || []).map(item => ({
      cover: toItem(item.cover),
      video: toItem(item.video),
      duration: item.duration || 0,
    })),
    voices: (moment.voices || []).map(item => ({
      ...toItem(item.fileID),
      duration: item.duration || 0,
    })),
  }
}

async function listMoments(payload = {}) {
  const coupleId = String(payload.coupleId || '').trim()
  if (!coupleId) throw new Error('缺少空间 id')
  const limit = normalizeLimit(payload.limit, 20, 50)
  const skip = randomPositiveInteger(payload.skip, 0)
  const query = db.collection('moments').where({ coupleId })
  const [res, count] = await Promise.all([
    Promise.resolve()
      .then(() => query.field(MOMENT_LIST_FIELDS).orderBy('momentDate', 'desc').orderBy('createdAt', 'desc').orderBy('_id', 'desc').skip(skip).limit(limit).get())
      .then(res => assertReadSucceeded(res, 'moments'))
      .catch(async error => {
        if (!isMissingIndexOrCompatError(error)) throw error
        const all = await getCollectionDocs('moments', { coupleId }, MOMENT_LIST_FIELDS)
        all.sort((a, b) => String(b.momentDate || '').localeCompare(String(a.momentDate || '')) || (b.createdAt || 0) - (a.createdAt || 0) || documentId(b).localeCompare(documentId(a)))
        return { data: all.slice(skip, skip + limit) }
      }),
    db.collection('moments').where({ coupleId }).count().then(count => assertReadSucceeded(count, 'moments')),
  ])
  const today = todayKey()
  const data = readQueryRows(res, 'moments').map(doc => {
    if (!(doc.unlockDate && today < doc.unlockDate)) return { ...doc, capsuleLocked: false }
    const { _id, authorRole, createdAt, momentDate, kind, tag, mood, unlockDate } = doc
    return { _id, authorRole, createdAt, momentDate, kind, tag, mood, unlockDate, capsuleLocked: true, content: '' }
  })
  const total = count.total || 0
  const ids = [...new Set(data.flatMap(collectMediaIDs))]
  const urls = await tempUrlMap(ids)
  const items = data.map(doc => ({
    id: doc._id,
    content: doc.content,
    authorRole: doc.authorRole,
    createdAt: doc.createdAt,
    momentDate: doc.momentDate,
    kind: doc.kind,
    tag: doc.tag,
    mood: doc.mood,
    unlockDate: doc.unlockDate,
    capsuleLocked: doc.capsuleLocked,
    location: doc.location,
    // Keep the required AdminMoment.images field for existing clients.
    images: doc.images || [],
    media: mediaView(doc, urls),
  }))
  return { items, total, hasMore: skip + items.length < total }
}

async function listRecords(payload = {}) {
  const allowed = new Set([
    'checkins',
    'anniversaries',
    'rants',
    'notes',
    'moment_comments',
    'moment_likes',
  ])
  const collectionName = String(payload.collection || '')
  if (!allowed.has(collectionName)) throw new Error('不支持查看这个数据集合')
  const coupleId = String(payload.coupleId || '').trim()
  if (!coupleId) throw new Error('缺少空间 id')
  const limit = normalizeLimit(payload.limit, 100, 100)
  let rows
  try {
    const res = await db.collection(collectionName).where({ coupleId }).orderBy('createdAt', 'desc').limit(limit).get()
    rows = readQueryRows(res, collectionName)
  } catch (error) {
    if (isCollectionMissingError(error)) return []
    if (!isMissingIndexOrCompatError(error)) throw error
    const docs = await getOptionalCollectionDocs(collectionName, { coupleId })
    rows = docs.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) ||
      documentId(b).localeCompare(documentId(a))).slice(0, limit)
  }
  return rows.map(doc => {
    const { _id, ...rest } = doc
    return { id: _id, ...rest }
  })
}

const SPACE_CHILD_COLLECTIONS = [
  'moments',
  'rants',
  'checkins',
  'anniversaries',
  'notes',
  'moment_comments',
  'moment_likes',
  'space_invites',
  'space_memberships',
]

async function getOptionalCollectionDocs(collectionName, where, field) {
  try {
    return await getCollectionDocs(collectionName, where, field)
  } catch (error) {
    if (isCollectionMissingError(error)) return []
    throw error
  }
}

async function removeDocuments(collectionName, documents) {
  const failures = await mapWithConcurrency(documents, async document => {
    if (!document?._id) return null
    try {
      assertWriteSucceeded(await db.collection(collectionName).doc(document._id).remove(), `删除${collectionName}记录`)
      return null
    } catch (error) {
      return error
    }
  }, 10)
  const failure = failures.find(Boolean)
  if (failure) throw failure
}

function collectSpaceFileIDs(coupleId, couple, moments, rants) {
  const ids = []
  const push = (fileID, coverOnly = false) => {
    if (typeof fileID !== 'string' || !fileID.startsWith('cloud://')) return
    if (coverFileID(coupleId, fileID, true)) { ids.push(fileID); return }
    if (coverOnly) return
    const allowed = [`moments/${coupleId}/`, `avatars/${coupleId}/`, `backups/${coupleId}/`]
    const separator = fileID.indexOf('/', 'cloud://'.length)
    const path = separator < 0 ? '' : fileID.slice(separator + 1)
    if (allowed.some(prefix => path.startsWith(prefix)) && !path.split('/').some(part => part === '.' || part === '..')) ids.push(fileID)
  }

  for (const moment of moments) {
    for (const fileID of collectMomentFileIDs(moment)) push(fileID)
  }
  for (const rant of rants) {
    for (const fileID of collectRantFileIDs(rant)) push(fileID)
  }
  for (const item of couple?.picks || []) push(pickPhotoFileID(coupleId, item))
  push(couple?.memberA?.avatarUrl)
  push(couple?.memberB?.avatarUrl)
  if (coverPathValid(coupleId, couple?.cover?.fileID) && !coverFileID(coupleId, couple.cover.fileID, true)) {
    throw new Error('历史扉页文件与当前存储配置桶不一致，请检查存储配置后重试')
  }
  push(couple?.cover?.fileID, true)
  const collectBackupRefs = entry => {
    if (!entry || typeof entry !== 'object') return
    push(entry.fileID)
    push(entry.snapshotFileID)
    collectBackupRefs(entry.receipt)
    collectBackupRefs(entry.previous)
  }
  for (const job of Object.values(couple?.backupJobs || {})) collectBackupRefs(job)

  const bucketPrefix = prefix => typeof prefix === 'string' && /^cloud:\/\/[\w.-]+\/$/.test(prefix)
  const uploadPrefix = process.env.OURS_UPLOAD_FILE_ID_PREFIX
  for (const task of Object.values(couple?.mediaCleanup || {})) {
    if (!task) continue
    collectBackupRefs(task)
    push(task.backupPinsFileID)
    for (const fileID of task.fileIDs || []) {
      if (task.unverifiedCoverBucket && coverPathValid(coupleId, fileID) && !coverFileID(coupleId, fileID, true)) {
        throw new Error('待清理历史扉页与当前存储配置桶不一致，请检查存储配置后重试')
      }
      push(fileID)
    }
    if (typeof task.cloudPath === 'string') {
      if (task.cloudPath.startsWith(`covers/${coupleId}/`) && !coverUploadPrefix()) {
        throw new Error('无法核验扉页上传路径，请检查存储配置后重试')
      }
      if (bucketPrefix(uploadPrefix)) push(uploadPrefix + task.cloudPath)
    }
    const artifacts = task.backupArtifacts
    if (!artifacts || !bucketPrefix(artifacts.prefix) || !/^[a-f0-9]{24}$/.test(artifacts.id) ||
        !Number.isSafeInteger(artifacts.batches) || artifacts.batches < 1) continue
    const root = `${artifacts.prefix}backups/${coupleId}/${artifacts.id}/`
    push(`${root}snapshot.json`)
    push(`${root}pins.json`)
    for (let batch = 1; batch <= artifacts.batches; batch++) push(`${root}batch-${batch}.json`)
  }
  for (const fileID of couple?.pendingDeleteFiles || []) push(fileID)
  return [...new Set(ids)]
}

async function deleteCloudFiles(fileIDs) {
  const uniqueIDs = [...new Set(fileIDs)]
  let failed = 0
  const batchSize = 50
  for (let i = 0; i < uniqueIDs.length; i += batchSize) {
    const batch = uniqueIDs.slice(i, i + batchSize)
    try {
      const result = await app.deleteFile({ fileList: batch })
      const codes = new Map((result.fileList || []).map(item => [item.fileID, item.code]))
      failed += batch.filter(id => !codes.has(id) || !['', undefined, 'SUCCESS', 'STORAGE_FILE_NONEXIST'].includes(codes.get(id))).length
    } catch (error) {
      failed += batch.length
      console.warn('delete space media failed', error?.message || error)
    }
  }
  return { requested: uniqueIDs.length, failed }
}

async function deleteSpace(payload = {}) {
  const coupleId = String(payload.coupleId || '').trim()
  if (!coupleId) throw new Error('缺少空间 id')
  // 先暂停空间，避免删除过程中又有新的业务写入。
  await db.runTransaction(async transaction => {
    const couple = await readDocument('couples', coupleId, transaction)
    if (!couple) throw new Error('空间不存在')
    if (couple.status !== 'revoked' || !couple.deletedAt) {
      assertWriteSucceeded(await transaction.collection('couples').doc(coupleId)
        .update({ status: 'revoked', deletedAt: Date.now() }), '暂停空间')
    }
  })

  const records = {}
  for (const collectionName of SPACE_CHILD_COLLECTIONS) {
    records[collectionName] = await getOptionalCollectionDocs(collectionName, { coupleId })
  }
  const moments = records.moments || []
  const rants = records.rants || []
  // Re-read the revoked space and merge any manifest from a previous delete attempt.
  const { fileIDs, licenseId } = await db.runTransaction(async transaction => {
    const couple = await readDocument('couples', coupleId, transaction)
    if (!couple || couple.status !== 'revoked' || !couple.deletedAt) throw new Error('空间删除状态已变更')
    const fileIDs = collectSpaceFileIDs(coupleId, couple, moments, rants)
    assertWriteSucceeded(await transaction.collection('couples').doc(coupleId)
      .update({ pendingDeleteFiles: fileIDs }), '记录待清理文件')
    return { fileIDs, licenseId: couple.licenseId }
  })

  for (const collectionName of SPACE_CHILD_COLLECTIONS) {
    await removeDocuments(collectionName, records[collectionName] || [])
  }

  const deletedRequestScope = hashSecret(coupleId)
  for (const collectionName of ['moments', 'moment_comments', 'anniversaries']) {
    const markers = await getOptionalCollectionDocs(collectionName, { deletedRequestScope })
    await removeDocuments(collectionName, markers)
  }

  const linkedCodes = await getOptionalCollectionDocs('access_codes', { coupleId })
  if (licenseId) {
    const license = await readDocument('access_codes', licenseId).catch(() => null)
    if (license && !linkedCodes.some(code => code._id === license._id)) {
      linkedCodes.push(license)
    }
  }
  await removeDocuments('access_codes', linkedCodes)
  const fileResult = await deleteCloudFiles(fileIDs)
  // Keep the revoked space and its cleanup manifest so an administrator can retry.
  if (!fileResult.failed) assertWriteSucceeded(await db.collection('couples').doc(coupleId).remove(), '删除空间')
  const deletedRecords = Object.values(records).reduce((total, list) => total + list.length, 0)
  return {
    coupleId,
    deletedRecords,
    deletedFiles: fileResult.requested - fileResult.failed,
    failedFiles: fileResult.failed,
    ...(fileResult.failed ? { partial: true } : {}),
  }
}

async function overview() {
  const [codes, hydratedSpaces] = await Promise.all([
    db.collection('access_codes').count().then(count => assertReadSucceeded(count, 'access_codes')),
    getAllCollectionDocs('couples', SPACE_LIST_FIELDS).then(hydrateSpaces),
  ])
  const usage = hydratedSpaces.reduce(
    (total, space) => ({
      momentCount: total.momentCount + space.usage.momentCount,
      storageBytes: total.storageBytes + space.usage.storageBytes,
    }),
    { momentCount: 0, storageBytes: 0 },
  )
  return {
    spaces: hydratedSpaces.length,
    accessCodes: codes.total || 0,
    moments: usage.momentCount,
    storageBytes: usage.storageBytes,
    activeSpaces: hydratedSpaces.filter(space => space.status === 'active').length,
  }
}

async function identity() {
  const info = currentIdentity()
  const admin = await findAdmin(info)
  return {
    uid: info.uid,
    openId: info.openId || '',
    isAdmin: !!admin,
    role: admin?.role || null,
  }
}

exports.main = async event => {
  const { action, payload = {} } = event || {}
  try {
    if (action === 'identity') return { ok: true, data: await identity() }

    await requireAdmin(action)
    let data
    switch (action) {
      case 'overview':
        data = await overview()
        break
      case 'createAccessCode':
        data = await createAccessCode(payload)
        break
      case 'listAccessCodes':
        data = await listAccessCodes(payload)
        break
      case 'revokeAccessCode':
        data = await revokeAccessCode(payload)
        break
      case 'deleteAccessCode':
        data = await deleteAccessCode(payload)
        break
      case 'resumeSpace':
        data = await resumeSpace(payload)
        break
      case 'updateSpaceQuota':
        data = await updateSpaceQuota(payload)
        break
      case 'listSpaces':
        data = await listSpaces(payload)
        break
      case 'getSpaceDetail':
        data = await getSpaceDetail(payload)
        break
      case 'listMoments':
        data = await listMoments(payload)
        break
      case 'listRecords':
        data = await listRecords(payload)
        break
      case 'deleteSpace':
        data = await deleteSpace(payload)
        break
      default:
        return { ok: false, error: `未知 action: ${action}` }
    }
    return { ok: true, data }
  } catch (err) {
    return { ok: false, error: err?.message || String(err) }
  }
}
