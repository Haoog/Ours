// cloudfunctions/ours/index.js — Ours 业务云函数（鉴权 + 数据读写）

const cloud = require('wx-server-sdk')
const crypto = require('crypto')
const https = require('https')
const { performance } = require('node:perf_hooks')
const { URL } = require('node:url')
const { types: { isDate } } = require('util')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command

// The cloud function is packaged independently of the mini program.
const MOMENT_TAG_LABELS = {
  daily: '日常', travel: '旅行', rant: '吐槽', food: '美食', date: '约会', walk: '散步', festival: '节日',
}
const MOMENT_TAGS = ['', ...Object.keys(MOMENT_TAG_LABELS)]
const QUERY_BATCH_SIZE = 100
// Deploy ours with a timeout no greater than 600 seconds. The extra five
// minutes cover clock skew and teardown after the platform stops an invocation.
const SPACE_LEASE_MS = 15 * 60 * 1000
const BACKUP_LIFETIME_MS = 24 * 60 * 60 * 1000
const BACKUP_GRACE_MS = SPACE_LEASE_MS
const BACKUP_ZIP_LIFETIME_MS = 24 * 60 * 60 * 1000
const CLOUD_DELETE_BATCH_SIZE = 50
const CLEANUP_TASK_LIMIT = 50
const MAX_CLEANUP_SNAPSHOT_READS = 12
const MAX_CLEANUP_QUEUE = 500
const MAX_UPLOAD_INTENT_QUEUE = MAX_CLEANUP_QUEUE - 50
const UPLOAD_INTENT_RETENTION_MS = 7 * 24 * 3600 * 1000
const CLEANUP_RETRY_MS = 60 * 1000
const UPLOAD_INTENT_LIFETIME_MS = 24 * 60 * 60 * 1000
const CLEANUP_TRIGGER = 'oursMediaCleanup'
// These writes coordinate with backup on the same document inside their own transaction.
const SPACE_SELF_COORDINATED_ACTIONS = new Set([
  'registerUploadIntent', 'cleanupUploadedFiles', 'reportFailedUpload', 'updateCoupleCover', 'updateProfile', 'updateStartDate',
  'addWish', 'updateWish', 'fulfillWish', 'deleteWish', 'addLoverNote', 'updateLoverNote', 'deleteLoverNote',
  'editCuratedBook', 'recordPickDraw',
])
const SPACE_WRITE_ACTIONS = new Set([
  ...SPACE_SELF_COORDINATED_ACTIONS,
  'createPartnerInvite', 'createPartnerInviteOnce',
  'addMoment', 'updateMoment', 'updateMomentFields', 'compareAndUpdateMomentFields', 'compareAndRemoveMomentAttachments',
  'setMomentLike', 'seedDemoData', 'addCheckin',
  'addAnniversary', 'addAnniversaryOnce', 'updateAnniversary', 'deleteAnniversary', 'addRant',
  'sendNote', 'markNoteRead', 'addComment', 'addCommentOnce', 'deleteComment', 'toggleMomentLike',
])
const DEFAULT_QUOTA = {
  maxMoments: 500,
  maxStorageBytes: 1024 * 1024 * 1024,
  maxMediaItems: 2000,
  maxMediaPerMoment: 12,
}
// A versioned usage snapshot lets older spaces be reconciled from their real
// records before the first write after this quota implementation is deployed.
const USAGE_VERSION = 4
const MAX_COVER_BYTES = 307200
const MAX_IMAGE_PREVIEWS = 12
const MAX_IMAGE_PREVIEW_BYTES = 256 * 1024

function todayKey(d = new Date()) {
  const local = new Date(d.getTime() + 8 * 3600000)
  const y = local.getUTCFullYear()
  const m = String(local.getUTCMonth() + 1).padStart(2, '0')
  const day = String(local.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function prevDayKey(dateKey) {
  return new Date(dateKeyEpoch(dateKey) - 86400000).toISOString().slice(0, 10)
}

function dateKeyEpoch(key) {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''))
  if (!parts) return NaN
  const year = Number(parts[1]), month = Number(parts[2]), day = Number(parts[3])
  if (year < 1000) return NaN
  const value = Date.UTC(year, month - 1, day)
  const parsed = new Date(value)
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day ? value : NaN
}

function assertValidDateKey(key, label = '日期') {
  if (!Number.isFinite(dateKeyEpoch(key))) throw new Error(`${label}格式不正确`)
  return key
}

const MOMENT_MOODS = ['', 'sunny', 'rainy', 'snowy', 'sunset', 'cozy', 'tipsy', 'heart', 'healing']

function validateMood(mood) {
  if (!MOMENT_MOODS.includes(mood)) throw new Error('回忆心情印章无效')
  return mood
}

function validateUnlockDate(unlockDate, today) {
  if (typeof unlockDate !== 'string') throw new Error('胶囊解锁日期格式不正确')
  assertValidDateKey(unlockDate, '胶囊解锁日期')
  const bound = new Date(dateKeyEpoch(today))
  const month = bound.getUTCMonth()
  bound.setUTCFullYear(bound.getUTCFullYear() + 20)
  if (bound.getUTCMonth() !== month) bound.setUTCDate(0)
  if (unlockDate <= today || dateKeyEpoch(unlockDate) > bound.getTime()) {
    throw new Error('胶囊解锁日期须晚于今天且在未来 20 年内')
  }
  return unlockDate
}

function capsuleDaysLeft(unlockDate, today) {
  return (dateKeyEpoch(unlockDate) - dateKeyEpoch(today)) / 86400000
}

function isLockedCapsule(moment, today) {
  return Boolean(moment.unlockDate && today < moment.unlockDate)
}

function maskLockedCapsule(moment, today) {
  if (!moment.unlockDate) return moment
  if (!isLockedCapsule(moment, today)) return { ...moment, capsuleLocked: false, capsuleUnlocked: true }
  const { _id, id = _id, coupleId, authorRole, authorOpenid, momentDate, createdAt, sortAt, tag, mood,
    kind, commentCount, likeCount, likedByMe, unlockDate } = moment
  return { id, coupleId, authorRole, authorOpenid, momentDate, createdAt, sortAt, tag, mood,
    kind, commentCount, likeCount, likedByMe, unlockDate, capsuleLocked: true,
    capsuleDaysLeft: capsuleDaysLeft(unlockDate, today), content: '', images: [], videos: [],
    videoCover: '', livePhotos: [], voices: [], coverUrl: '', previewImages: [],
    storedPreviewURLs: [], previewOriginals: {}, imagePreviews: [], location: null }
}

function matchesExpectedDate(expectedDate, today) {
  if (expectedDate === undefined) return false
  if (typeof expectedDate !== 'string') throw new Error('缓存日期格式不正确')
  return assertValidDateKey(expectedDate, '缓存日期') === today
}

function filtersUsePrivateMomentFields(payload) {
  return Boolean(payload.keyword || payload.locationKey || payload.locationName || payload.mediaFilter)
}

function visibleCapsuleWhere(where, today) {
  return _.and([where, _.or([
    { unlockDate: _.exists(false) }, { unlockDate: _.lte(today) },
  ])])
}

function daysBetween(startISO, end = new Date()) {
  const ms = dateKeyEpoch(todayKey(end)) - dateKeyEpoch(startISO)
  return Math.max(0, Math.floor(ms / 86400000)) + 1
}

function dateKeyFromTs(ts) {
  return todayKey(new Date(ts))
}

function sortAtForMomentDate(momentDate, createdAt) {
  const base = new Date(`${momentDate}T00:00:00+08:00`).getTime()
  const publicationTime = momentTimestamp(createdAt)
  return base + (publicationTime === undefined ? 0 : (publicationTime + 8 * 3600000) % 86400000)
}

function compareMomentOrder(a, b) {
  const left = normalizeMomentFields(a)
  const right = normalizeMomentFields(b)
  return right.momentDate.localeCompare(left.momentDate) ||
    (momentTimestamp(b.createdAt) ?? MISSING_MOMENT_TIME) - (momentTimestamp(a.createdAt) ?? MISSING_MOMENT_TIME) ||
    String(b._id || b.id).localeCompare(String(a._id || a.id))
}

function requestMomentId(openid, coupleId, requestId) {
  if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(requestId)) {
    throw new Error('缺少有效的发布编号，请更新小程序后重试')
  }
  return hashSecret(`${openid}:${coupleId}:${requestId}`).slice(0, 32)
}

async function optionalDoc(collection, id) {
  try {
    return (await collection.doc(id).get()).data || null
  } catch (error) {
    if (/DOCUMENT_NOT_EXIST|document.*not.*exist|文档不存在/i.test(`${error.errMsg || ''}${error.message || ''}`)) return null
    throw error
  }
}

function requestDeletionMarker(coupleId) {
  // Keep the original document ID reserved without exposing a live row to space queries.
  return { deletedRequestScope: hashSecret(coupleId) }
}

function isDeletedRequest(record, coupleId) {
  return typeof record?.deletedRequestScope === 'string' && record.deletedRequestScope === hashSecret(coupleId)
}

function rejectDeletedRequest(message) {
  throw Object.assign(new Error(message), { creationDeleted: true })
}

function publishedMoment(record, coupleId, id) {
  if (isDeletedRequest(record, coupleId)) rejectDeletedRequest('这条回忆已发布，后来被删除')
  if (record.coupleId !== coupleId) throw new Error('动态不存在')
  return maskLockedCapsule(normalizeMomentFields({ ...record, id }), todayKey())
}

const MOMENT_ORDER_VERSION = 3
const MOMENT_TIME_VERSION = 1
const UNKNOWN_MOMENT_DATE = '0000-00-00'
const MISSING_MOMENT_TIME = Number.MIN_SAFE_INTEGER

const MOMENT_TIME_UPPER_BOUND = Date.UTC(10000, 0, 1) - 8 * 3600000

function momentTimestamp(value) {
  const time = isDate(value) ? value.getTime() : value
  return Number.isFinite(time) && time > 0 && time < MOMENT_TIME_UPPER_BOUND ? time : undefined
}

const MOMENT_BASE_QUERY_VERSION = 1
const MOMENT_QUERY_VERSION = 2
// A transaction touches up to 10 documents, with at most one get and update each.
const MOMENT_MIGRATION_BATCH_SIZE = 10
// Warm-instance single flight. Other instances can still scan and race; each write rereads in a transaction.
const momentMigrations = new Map()

async function ensureMomentFields(coupleId, couple, field, version) {
  while (!(couple[field] >= version)) {
    let migration = momentMigrations.get(coupleId)
    if (!migration) {
      migration = migrateMomentFields(coupleId, field, version).finally(() => momentMigrations.delete(coupleId))
      momentMigrations.set(coupleId, migration)
    }
    couple = await migration
  }
  return couple
}

async function migrateMomentFields(coupleId, field, version) {
  const spaces = db.collection('couples')
  const couple = await optionalDoc(spaces, coupleId)
  if (!couple) throw new Error('空间不存在')
  const needsDates = !(couple.momentOrderVersion >= MOMENT_ORDER_VERSION)
  const needsTimes = !(couple.momentTimeVersion >= MOMENT_TIME_VERSION)
  const needsQuery = !(couple.momentQueryVersion >= version)
  const requested = {
    momentOrderVersion: needsDates, momentTimeVersion: needsTimes, momentQueryVersion: needsQuery,
  }
  if (!requested[field]) return couple

  // Combine the two sort-key migrations when needed. A query-field backfill must preserve the timeline version.
  const combined = field !== 'momentQueryVersion' && needsDates && needsTimes
  const dates = combined || field === 'momentOrderVersion'
  const times = combined || field === 'momentTimeVersion'
  // Preserve the lazy rollout of the filter fields, including for old offset clients.
  const query = field === 'momentQueryVersion' && needsQuery
  const missingDate = dates && _.or([{ momentDate: _.exists(false) }, { momentDate: _.in(['', null, false, 0]) }])
  const posts = { kind: 'post' }
  const moments = db.collection('moments')
  let lastId = null
  for (;;) {
    const scope = { coupleId, ...(lastId === null ? {} : { _id: _.gt(lastId) }) }
    let where
    if (combined) where = _.and([scope, _.or([posts, missingDate])])
    else if (dates) where = _.and([scope, missingDate])
    else if (times) where = { ...scope, ...posts }
    else if (version === MOMENT_BASE_QUERY_VERSION) where = { ...scope, ...posts, locationKey: _.exists(false) }
    else where = _.and([{ ...scope, ...posts }, _.or([
      { locationKey: _.exists(false) }, { hasVoice: _.exists(false) }, { hasVideo: _.exists(false) },
    ])])
    // The query SDK has no field-type predicate. Project sort keys and skip already canonical rows.
    const projection = {
      _id: true, ...(combined && { kind: true, momentDate: true }),
      ...(times && { createdAt: true }), ...(times && query && { locationKey: true, hasVoice: true, hasVideo: true }),
    }
    const { data } = await moments.where(where).orderBy('_id', 'asc').field(projection).limit(QUERY_BATCH_SIZE).get()
    const candidates = times ? data.filter(row => {
      if (combined && !row.momentDate) return true
      if (combined && row.kind !== 'post') return false
      return row.createdAt !== (momentTimestamp(row.createdAt) ?? null) || (query && missingMomentQueryFields(row))
    }) : data
    for (let start = 0; start < candidates.length; start += MOMENT_MIGRATION_BATCH_SIZE) {
      const batch = candidates.slice(start, start + MOMENT_MIGRATION_BATCH_SIZE)
      await db.runTransaction(async transaction => {
        const records = transaction.collection('moments')
        const updates = []
        for (const { _id } of batch) {
          const current = await optionalDoc(records, _id)
          if (!current || current.coupleId !== coupleId) continue
          const patch = {}
          if (dates && !current.momentDate) {
            const { momentDate, sortAt } = normalizeMomentFields(current)
            Object.assign(patch, { momentDate, sortAt })
          }
          if (current.kind === 'post') {
            const createdAt = momentTimestamp(current.createdAt) ?? null
            if (times && current.createdAt !== createdAt) patch.createdAt = createdAt
            if (query && missingMomentQueryFields(current)) {
              for (const [key, value] of Object.entries(momentQueryFields(current))) {
                if (current[key] === undefined) patch[key] = value
              }
            }
          }
          if (Object.keys(patch).length) updates.push({ _id, patch })
        }
        for (const { _id, patch } of updates) await records.doc(_id).update({ data: patch })
      })
    }
    if (data.length < QUERY_BATCH_SIZE) break
    lastId = data[data.length - 1]._id
  }
  return db.runTransaction(async transaction => {
    const spaces = transaction.collection('couples')
    const current = await optionalDoc(spaces, coupleId)
    if (!current) throw new Error('空间不存在')
    const patch = {}
    if (dates && !(current.momentOrderVersion >= MOMENT_ORDER_VERSION)) patch.momentOrderVersion = MOMENT_ORDER_VERSION
    if (query && !(current.momentQueryVersion >= version)) patch.momentQueryVersion = version
    if (times && !(current.momentTimeVersion >= MOMENT_TIME_VERSION)) {
      patch.momentTimeVersion = MOMENT_TIME_VERSION
      patch.timelineVersion = timelineVersionOf(current) + 1
    }
    if (Object.keys(patch).length) await spaces.doc(coupleId).update({ data: patch })
    return { ...current, ...patch }
  })
}

async function ensureMomentTimes(coupleId, couple) {
  return ensureMomentFields(coupleId, couple, 'momentTimeVersion', MOMENT_TIME_VERSION)
}

async function ensureMomentDates(coupleId, couple) {
  return ensureMomentFields(coupleId, couple, 'momentOrderVersion', MOMENT_ORDER_VERSION)
}

function normalizeMomentFields(doc) {
  if (!doc) return doc
  const legacyTime = momentTimestamp(doc.time)
  const publicationTime = momentTimestamp(doc.createdAt)
  const savedSortAt = momentTimestamp(doc.sortAt)
  const dateSource = savedSortAt ?? publicationTime ?? legacyTime
  const momentDate = doc.momentDate || (dateSource === undefined ? UNKNOWN_MOMENT_DATE : dateKeyFromTs(dateSource))
  const createdAt = publicationTime ?? legacyTime ?? 0
  const sortAt = savedSortAt ?? (momentDate === UNKNOWN_MOMENT_DATE ? 0 : sortAtForMomentDate(momentDate, createdAt))
  return { ...doc, createdAt, momentDate, sortAt }
}

function resolveMomentDate(payload, couple) {
  const raw = (payload.momentDate || todayKey()).trim()
  assertValidDateKey(raw)
  const today = todayKey()
  if (raw > today) throw new Error('回忆日期不能晚于今天')
  if (couple.startDate && raw < couple.startDate) {
    throw new Error('回忆日期不能早于「在一起」开始日')
  }
  return raw
}

function bothRolesOn(checkins) {
  const roles = new Set(checkins.map(c => c.role))
  return roles.has('A') && roles.has('B')
}

function roleOf(openid, couple) {
  if (couple?.memberA && couple.memberA.openid === openid) return 'A'
  if (couple?.memberB && couple.memberB.openid === openid) return 'B'
  return null
}

function serializeCouple(doc) {
  if (!doc) return null
  const id = doc._id || doc.id
  const publicFields = ['startDate', 'status', 'createdAt', 'expiresAt', 'planId', 'licenseId', 'quota', 'usage',
    'usageVersion', 'timelineVersion', 'profileWriteVersions', 'streakDays', 'lastStreakDate']
  const result = { id }
  for (const key of publicFields) if (Object.hasOwn(doc, key)) result[key] = doc[key]
  for (const key of ['memberA', 'memberB']) {
    const member = doc[key]
    if (member) result[key] = Object.fromEntries(['openid', 'nickname', 'avatarUrl'].filter(k => Object.hasOwn(member, k)).map(k => [k, member[k]]))
    else if (member === null) result[key] = null
  }
  if (doc.memberA?.openid && doc.memberA.openid === doc.memberB?.openid) result.memberB = null
  const cover = publicCover(doc.cover, id)
  const coverPhotoByRole = cover
    ? (['A', 'B'].includes(doc.coverPhotoByRole) ? doc.coverPhotoByRole
      : ['A', 'B'].includes(doc.coverUpdatedByRole) ? doc.coverUpdatedByRole : undefined)
    : undefined
  return {
    ...result, cover,
    coverVersion: integerOr(doc.coverVersion, 0), coverPhotoVersion: integerOr(doc.coverPhotoVersion, 0),
    coverUpdatedAt: integerOr(doc.coverUpdatedAt, 0),
    ...(['A', 'B'].includes(doc.coverUpdatedByRole) ? { coverUpdatedByRole: doc.coverUpdatedByRole } : {}),
    ...(coverPhotoByRole ? { coverPhotoByRole } : {}),
    coverWriteId: validCoverWriteId(doc.coverWriteId) ? doc.coverWriteId : '',
    wishVersion: integerOr(doc.wishVersion, 0),
    anniversaryVersion: integerOr(doc.anniversaryVersion, 0),
    timelineVersion: integerOr(doc.timelineVersion, 0),
  }
}

function normalizeAccessCode(value) {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '')
}

function hashSecret(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function randomToken(bytes = 24) {
  return crypto.randomBytes(bytes).toString('hex')
}

function randomAccessCode() {
  const raw = crypto.randomBytes(6).toString('hex').toUpperCase()
  return `OURS-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`
}

function integerOr(value, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.floor(n)))
}

function normalizeQuota(input = {}) {
  return {
    maxMoments: integerOr(input.maxMoments, DEFAULT_QUOTA.maxMoments, 0),
    maxStorageBytes: integerOr(
      input.maxStorageBytes,
      DEFAULT_QUOTA.maxStorageBytes,
      0,
    ),
    maxMediaItems: integerOr(input.maxMediaItems, DEFAULT_QUOTA.maxMediaItems, 0),
    maxMediaPerMoment: integerOr(
      input.maxMediaPerMoment,
      DEFAULT_QUOTA.maxMediaPerMoment,
      0,
    ),
  }
}

function usageOf(couple) {
  return {
    momentCount: integerOr(couple?.usage?.momentCount, 0, 0),
    mediaItems: integerOr(couple?.usage?.mediaItems, 0, 0),
    storageBytes: integerOr(couple?.usage?.storageBytes, 0, 0),
  }
}

// Mark only explicit rejections. SDK or transport failures may occur after a write commits.
class BusinessRejection extends Error {}

function assertAccessActive(couple) {
  if (!couple) throw new BusinessRejection('空间不存在')
  if (couple.status === 'suspended' || couple.status === 'revoked') {
    throw new BusinessRejection('这个空间已被暂停使用，请联系管理员')
  }
  if (couple.expiresAt && Number(couple.expiresAt) <= Date.now()) {
    throw new BusinessRejection('这个空间的授权已过期，请联系管理员')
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

function momentFileIDs(moment = {}) {
  const ids = []
  const push = id => {
    if (id && typeof id === 'string') ids.push(id)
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
  return [...new Set(ids)]
}

function requestContentLength(url, method = 'HEAD') {
  return new Promise(resolve => {
    let settled = false
    const finish = value => {
      if (settled) return
      settled = true
      resolve(value)
    }

    let request
    try {
      request = https.request(
        url,
        {
          method,
          headers: method === 'GET' ? { Range: 'bytes=0-0' } : undefined,
          timeout: 5000,
        },
        response => {
          const contentRange = response.headers['content-range']
          const rangeMatch = typeof contentRange === 'string' ? contentRange.match(/\/(\d+)$/) : null
          const contentLength = Number(response.headers['content-length'])
          const status = Number(response.statusCode || 0)
          // A ranged response's content-length is only the selected byte.
          const size = rangeMatch ? Number(rangeMatch[1]) : status === 206 ? NaN : contentLength
          finish(status >= 200 && status < 300 && Number.isFinite(size) && size >= 0 ? size : null)
          response.destroy()
        },
      )
      request.once('timeout', () => {
        request.destroy()
        finish(null)
      })
      request.once('error', () => finish(null))
      request.end()
    } catch {
      finish(null)
    }
  })
}

async function measureCloudFileSizes(fileIDs) {
  const uniqueIDs = [...new Set(fileIDs.filter(id => typeof id === 'string' && id))]
  if (!uniqueIDs.length) return new Map()

  const urls = new Map()
  for (let i = 0; i < uniqueIDs.length; i += 50) {
    try {
      const urlResult = await cloud.getTempFileURL({ fileList: uniqueIDs.slice(i, i + 50) })
      for (const item of urlResult?.fileList || []) {
        if (item?.fileID && item?.tempFileURL) urls.set(item.fileID, item.tempFileURL)
      }
    } catch {
      throw new BusinessRejection('媒体文件大小无法核验，请重试')
    }
  }
  if (urls.size !== uniqueIDs.length) {
    throw new BusinessRejection('媒体文件无法读取，请重新选择后重试')
  }

  const sizes = new Array(uniqueIDs.length)
  let nextIndex = 0
  const worker = async () => {
    while (nextIndex < uniqueIDs.length) {
      const index = nextIndex++
      const url = urls.get(uniqueIDs[index])
      const headSize = await requestContentLength(url)
      if (headSize !== null) {
        sizes[index] = headSize
        continue
      }
      const rangedSize = await requestContentLength(url, 'GET')
      if (rangedSize === null) throw new BusinessRejection('媒体文件大小无法核验，请重试')
      sizes[index] = rangedSize
    }
  }
  await Promise.all(Array.from({ length: Math.min(12, uniqueIDs.length) }, worker))
  return new Map(uniqueIDs.map((id, index) => [id, sizes[index]]))
}

async function measureCloudFileBytes(fileIDs) {
  const sizes = await measureCloudFileSizes(fileIDs)
  return [...sizes.values()].reduce((total, size) => total + size, 0)
}

function assertMomentMediaBelongsToCouple(coupleId, moment) {
  for (const fileID of momentFileIDs(moment)) {
    if (!cloudFileInPath(fileID, `moments/${coupleId}/`) || cloudFileInPath(fileID, `moments/${coupleId}/picks/`)) {
      throw new Error('动态中包含无效的媒体文件')
    }
  }
}

function cloudFileInPath(fileID, prefix) {
  if (typeof fileID !== 'string' || !fileID.startsWith('cloud://')) return false
  if (fileID.length > 2048 || /[\s\\?#]/.test(fileID)) return false
  const separator = fileID.indexOf('/', 'cloud://'.length)
  if (separator < 0 || !/^[\w.-]+$/.test(fileID.slice(8, separator))) return false
  const path = fileID.slice(separator + 1)
  if (!path.startsWith(prefix) || path.length <= prefix.length) return false
  try {
    return path.split('/').every(part => {
      const decoded = decodeURIComponent(part)
      return decoded && decoded !== '.' && decoded !== '..' && !/[\/\\%\u0000-\u001f]/.test(decoded)
    })
  } catch { return false }
}

const LARGE_COUPLE_FIELDS = [
  'curatedBooks', 'wishes', 'wishVersion', 'loverNotes', 'loverNoteVersion', 'loverNoteReceipts', 'picks', 'pickVersion',
  'mediaCleanup', 'backupJobs', 'backupCaptures',
  'anniversaryEditReceipts', 'mapContentEdits', 'spaceGate',
]

function backupPickPhotoInSpace(fileID, coupleId) {
  const env = currentCloudEnv()
  return cloudFileInPath(fileID, `moments/${coupleId}/`) && (!env || fileID.startsWith(`cloud://${env}.`))
}

function projectCouple(query, include = []) {
  const requested = include.includes('wishes') ? [...include, 'wishVersion'] : include
  const fields = Object.fromEntries(LARGE_COUPLE_FIELDS.filter(field => !requested.includes(field)).map(field => [field, false]))
  return query.field ? query.field(fields) : query
}

async function findCoupleByMember(openid, include = []) {
  const query = db
    .collection('couples')
    .where(
      _.or([
        { 'memberA.openid': openid },
        { 'memberB.openid': openid },
      ]),
    )
    .limit(1)
  const res = await projectCouple(query, include).get()
  return res.data[0] || null
}

function membershipDoc(transaction, openid) {
  return transaction.collection('space_memberships').doc(hashSecret(openid).slice(0, 32))
}

async function assertMembershipAvailable(transaction, openid) {
  const membership = await optionalDoc(transaction.collection('space_memberships'), hashSecret(openid).slice(0, 32))
  if (membership) throw new Error('你已加入一个双人空间')
}

async function getCoupleDoc(coupleId, include) {
  const document = db.collection('couples').doc(coupleId)
  const res = await projectCouple(document, include).get()
  return res.data || null
}

async function readCoupleVersion(coupleId, field) {
  const document = db.collection('couples').doc(coupleId)
  const { data } = await (document.field ? document.field({ [field]: true }) : document).get()
  if (!data) throw new Error('空间不存在')
  return data[field]
}

async function requireMember(openid, coupleId, include) {
  const couple = await getCoupleDoc(coupleId, include)
  if (!couple) throw new BusinessRejection('空间不存在')
  const role = roleOf(openid, couple)
  if (!role) throw new BusinessRejection('无权访问该空间')
  assertAccessActive(couple)
  return { couple, role }
}

function assertSpaceWriteMember(openid, couple) {
  if (!couple) throw new Error('空间不存在')
  const role = roleOf(openid, couple)
  if (!role) throw new Error('无权访问该空间')
  assertAccessActive(couple)
  if (couple.spaceGate?.backup?.expiresAt > Date.now()) {
    throw new Error('空间正在备份或处理其他操作，请稍后重试')
  }
  return role
}

// Every participant updates the same document transactionally, so a backup
// cannot pass a ticket acquired by an already running operation.
async function acquireSpaceLease(openid, coupleId, options = {}) {
  const token = randomToken(16)
  const snapshot = await db.runTransaction(async transaction => {
    const ref = transaction.collection('couples').doc(coupleId)
    const couple = await optionalDoc(transaction.collection('couples'), coupleId)
    if (!couple) throw new BusinessRejection('空间不存在')
    if (options.inviteHash) {
      const invite = await optionalDoc(transaction.collection('space_invites'), options.inviteId)
      if (!invite || invite.tokenHash !== options.inviteHash || invite.coupleId !== coupleId) throw new Error('邀请链接已失效')
      assertAccessActive(couple)
      if (couple.memberA?.openid === openid) throw new Error('不能加入自己创建的空间')
      const alreadyJoined = invite.status === 'used' && invite.usedBy === openid && couple.memberB?.openid === openid
      if (!alreadyJoined) assertJoinableInvite(invite, couple, options.inviteHash)
    } else {
      if (!options.maintenance && !roleOf(openid, couple)) throw new BusinessRejection('无权访问该空间')
      if (!options.allowInactive) assertAccessActive(couple)
    }
    const record = options.readRecord ? await options.readRecord(transaction) : undefined
    if (options.readRecord && !record) return null
    const now = Date.now()
    const previous = couple.spaceGate || {}
    const tickets = Object.fromEntries(Object.entries(previous.tickets || {}).filter(([, expiry]) => expiry > now))
    const backup = previous.backup?.expiresAt > now ? previous.backup : null
    if (backup || (options.exclusive && Object.keys(tickets).length)) {
      const error = new BusinessRejection('空间正在备份或处理其他操作，请稍后重试')
      if (options.coverWrite && backup?.coverWrite) error.coverBusy = true
      throw error
    }
    const spaceGate = options.exclusive
      ? { tickets, backup: { token, expiresAt: now + SPACE_LEASE_MS, ...(options.coverWrite ? { coverWrite: true } : {}) } }
      : { tickets: { ...tickets, [token]: now + SPACE_LEASE_MS }, backup: null }
    assertReadSucceeded(await ref.update({ data: { spaceGate: _.set(spaceGate) } }), 'couples')
    return options.readRecord ? { couple, record } : {}
  })
  return snapshot && { coupleId, token, exclusive: !!options.exclusive, ...snapshot }
}

function assertExclusiveLease(couple, lease) {
  const lock = couple?.spaceGate?.backup
  if (!lock || lock.token !== lease.token || lock.expiresAt <= Date.now()) throw new BusinessRejection('空间操作窗口已结束，请重试')
}

async function releaseSpaceLease(lease) {
  if (!lease) return
  await db.runTransaction(async transaction => {
    const couple = await optionalDoc(transaction.collection('couples'), lease.coupleId)
    if (!couple) return
    const gate = couple.spaceGate || {}
    if (lease.exclusive) {
      if (gate.backup?.token !== lease.token) return
      gate.backup = null
    } else {
      if (!gate.tickets?.[lease.token]) return
      delete gate.tickets[lease.token]
    }
    await transaction.collection('couples').doc(lease.coupleId).update({ data: { spaceGate: _.set(gate) } })
  })
}

async function safelyReleaseSpaceLease(lease) {
  try { await releaseSpaceLease(lease) } catch (error) { console.warn('space lease release', error.message) }
}

async function getAllByWhere(collectionName, where, options = {}) {
  const batchSize = Math.min(options.batchSize || QUERY_BATCH_SIZE, QUERY_BATCH_SIZE)
  const out = []
  let lastId = null

  while (true) {
    const pageWhere = lastId === null ? where : options.logicalWhere
      ? _.and([where, { _id: _.gt(lastId) }]) : { ...where, _id: _.gt(lastId) }
    let query = db.collection(collectionName).where(pageWhere)
      .orderBy('_id', 'asc')
    if (options.field) {
      const sortFields = Object.fromEntries((options.orderBy || []).map(([field]) => [field, true]))
      query = query.field({ ...options.field, ...sortFields, _id: true })
    }

    const res = await query.limit(batchSize).get()
    assertReadSucceeded(res, collectionName)
    out.push(...res.data)
    if (res.data.length < batchSize) break
    lastId = res.data[res.data.length - 1]._id
  }

  if (options.orderBy?.length) {
    out.sort((a, b) => {
      for (const [field, direction] of options.orderBy) {
        const left = field.split('.').reduce((value, key) => value?.[key], a)
        const right = field.split('.').reduce((value, key) => value?.[key], b)
        if (left === right) continue
        return (left == null ? -1 : right == null ? 1 : left < right ? -1 : 1) * (direction === 'desc' ? -1 : 1)
      }
      return 0
    })
  }
  return out
}

function usageFromRecords(moments, rants) {
  const postMoments = moments.filter(moment => moment.kind !== 'system')
  const mediaRecords = [...postMoments, ...rants]
  const mediaItems = mediaRecords.reduce((total, record) => (
    total + (record.mediaItems != null && Number.isFinite(Number(record.mediaItems))
      ? integerOr(record.mediaItems, 0, 0)
      : countMomentMedia(record))
  ), 0)
  return {
    momentCount: postMoments.length,
    mediaItems,
  }
}

async function rebuildUsage(coupleId, { excludeMomentId, excludeRantId, excludePickId, preferRecordedBytes = false,
  returnNullOnMediaError = false, allowUnknownStorage = false } = {}) {
  const [records, couple] = await Promise.all([
    getAllByWhere('moments', { coupleId }),
    getCoupleDoc(coupleId, ['picks']),
  ])
  if (!couple) throw new BusinessRejection('空间不存在')
  const moments = excludeMomentId === undefined ? records : records.filter(moment => moment._id !== excludeMomentId)
  let rants = []
  try {
    rants = await getAllByWhere('rants', { coupleId })
    if (excludeRantId !== undefined) rants = rants.filter(rant => rant._id !== excludeRantId)
  } catch (error) {
    const code = String(error?.errCode ?? error?.code ?? '')
    const missingByCode = ['-502005', 'TCB_DB_COLLECTION_NOT_EXISTS', 'DATABASE_COLLECTION_NOT_EXIST'].includes(code)
    const missingByMessage = /DATABASE_COLLECTION_NOT_EXIST|collection not exist|集合不存在|ResourceNotFound/i
      .test(`${error?.message || ''}${error?.errMsg || ''}`)
    if (!missingByCode && (preferRecordedBytes || !missingByMessage)) throw error
  }
  const picks = (couple.picks || []).filter(item => item && (excludePickId === undefined || item.id !== excludePickId) &&
    cloudFileInPath(item.photoFileId, `moments/${coupleId}/picks/`))
  const basicUsage = usageFromRecords(moments, rants)
  basicUsage.mediaItems += picks.length
  const mediaRecords = [
    ...moments.filter(moment => moment.kind !== 'system'),
    ...rants,
  ]
  const media = mediaRecords.map(record => ({
    ids: collectMomentFileIDs(record),
    bytes: record.mediaBytes,
  })).concat(picks.map(item => ({ ids: [item.photoFileId], bytes: item.photoBytes })))
  // The derivative was measured on set. Never count its source twice or charge a media slot.
  if (couple.cover) media.push({ ids: [], bytes: coverBytes(couple.cover) })
  let sizes
  let usedRecordedBytes = preferRecordedBytes
  try {
    const toMeasure = preferRecordedBytes ? media.filter(record => !hasRecordedMediaBytes(record)) : media
    sizes = await measureCloudFileSizes(toMeasure.flatMap(record => record.ids))
  } catch (error) {
    if (preferRecordedBytes) throw error
    // Keep the server-measured charge if a file is no longer readable.
    usedRecordedBytes = true
    const unrecorded = media.filter(record => !hasRecordedMediaBytes(record))
    try {
      sizes = await measureCloudFileSizes(unrecorded.flatMap(record => record.ids))
    } catch (unrecordedError) {
      if (returnNullOnMediaError) return null
      if (allowUnknownStorage) return { ...basicUsage, storageBytes: null }
      throw unrecordedError
    }
  }
  // A file referenced by two records is charged to both records. Duplicate
  // IDs within one record are already removed by collectMomentFileIDs.
  const storageBytes = media.reduce((total, record) => {
    if (!record.ids.length || (usedRecordedBytes && hasRecordedMediaBytes(record))) {
      return total + integerOr(record.bytes, 0, 0)
    }
    return total + record.ids.reduce((sum, id) => sum + sizes.get(id), 0)
  }, 0)
  return {
    ...basicUsage,
    storageBytes,
  }
}

function hasRecordedMediaBytes(record) {
  return Number.isSafeInteger(record.bytes) && record.bytes > 0
}

function hasValidUsage(couple) {
  return Number(couple?.usageVersion) === USAGE_VERSION &&
    ['momentCount', 'mediaItems', 'storageBytes'].every(key =>
      Number.isSafeInteger(couple?.usage?.[key]) && couple.usage[key] >= 0)
}

async function usageForWrite(coupleId, couple, options) {
  if (hasValidUsage(couple)) return usageOf(couple)
  return rebuildUsage(coupleId, options)
}

function normalizeMomentTag(tag) {
  return MOMENT_TAGS.includes(tag) ? tag : ''
}

async function validateMomentPayload(openid, payload = {}, membership) {
  const { coupleId, content, tag, momentDate: rawDate } = payload
  const { couple, role } = membership ?? await requireMember(openid, coupleId)
  await assertTextSafe(openid, content, '文字')
  return {
    couple,
    role,
    momentTag: normalizeMomentTag(tag),
    momentDate: resolveMomentDate({ momentDate: rawDate }, couple),
  }
}

async function listCheckinsForDate(coupleId, date) {
  const res = await db
    .collection('checkins')
    .where({ coupleId, date })
    .get()
  return res.data
}

function checkinStreak(couple, date, bothChecked) {
  const saved = integerOr(couple.streakDays, 0)
  if (bothChecked && couple.lastStreakDate === date) return Math.max(1, saved)
  // Give both members the full business day to continue yesterday's streak.
  const previous = couple.lastStreakDate === prevDayKey(date) ? saved : 0
  return previous + (bothChecked ? 1 : 0)
}

function checkinDocumentId(coupleId, date, type, openid = '') {
  return hashSecret(JSON.stringify(['checkin', coupleId, date, type, openid])).slice(0, 32)
}

async function bootstrap(openid, payload = {}) {
  const { inviteToken, nickname = '', avatarUrl = '' } = payload

  let couple = await findCoupleByMember(openid, ['wishVersion'])
  if (couple) {
    const expired = couple.expiresAt && Number(couple.expiresAt) <= Date.now()
    const status = couple.status === 'suspended' || couple.status === 'revoked'
      ? couple.status
      : expired
        ? 'expired'
        : 'ready'
    let inviteOutcome
    if (inviteToken) {
      const tokenHash = hashSecret(String(inviteToken).trim())
      const { data } = await db.collection('space_invites').where({ tokenHash }).limit(1).get()
      const invite = data[0]
      if (invite?.coupleId === couple._id) inviteOutcome = 'sameSpace'
      else if (!invite || invite.status !== 'active') inviteOutcome = 'invalid'
      else if (invite.expiresAt && Number(invite.expiresAt) <= Date.now()) inviteOutcome = 'expired'
      else inviteOutcome = 'otherSpace'
    }
    return {
      status,
      couple: serializeCouple(couple),
      role: roleOf(openid, couple),
      openid,
      ...(inviteOutcome ? { inviteOutcome } : {}),
    }
  }

  if (inviteToken) {
    couple = await joinPartnerInvite(openid, {
      inviteToken,
      nickname,
      avatarUrl,
    })
    return {
      status: 'ready',
      couple: serializeCouple(couple),
      role: 'B',
      openid,
      inviteOutcome: 'joined',
    }
  }

  return { status: 'needsInviteCode', openid }
}

async function createCouple(openid, payload = {}) {
  const existing = await findCoupleByMember(openid)
  if (existing) {
    assertAccessActive(existing)
    return serializeCouple(existing)
  }

  throw new Error('请先输入有效的邀请码')
}

async function redeemAccessCode(openid, payload = {}) {
  const result = couple => ({
    ...serializeCouple(couple),
    ...(payload.includeViewer === true ? { viewer: { openid, role: roleOf(openid, couple) } } : {}),
  })
  const existing = await findCoupleByMember(openid)
  if (existing) {
    assertAccessActive(existing)
    return result(existing)
  }

  const code = normalizeAccessCode(payload.code)
  if (!code || code.length < 8) throw new Error('请输入有效的邀请码')
  const startDate = String(payload.startDate || '').trim()
  if (!startDate) throw new Error('请选择在一起的开始日期')
  assertValidDateKey(startDate)
  if (startDate > todayKey()) throw new Error('开始日期不能晚于今天')

  const coupleId = randomToken(16)
  const nickname = validateNickname(payload.nickname === undefined ? '' : payload.nickname) || '你'
  const avatarUrl = validateAvatarUrl(payload.avatarUrl === undefined ? '' : payload.avatarUrl, coupleId)
  const codeHash = hashSecret(code)
  const codeRes = await db.collection('access_codes').where({ codeHash }).limit(1).get()
  const accessId = codeRes.data[0]?._id
  if (!accessId) throw new Error('邀请码不存在')
  let created

  await db.runTransaction(async transaction => {
    await assertMembershipAvailable(transaction, openid)
    const access = await optionalDoc(transaction.collection('access_codes'), accessId)
    if (!access || access.codeHash !== codeHash) throw new Error('邀请码不存在')
    if (access.status !== 'unused') throw new Error('邀请码已使用或已失效')
    if (access.expiresAt && Number(access.expiresAt) <= Date.now()) {
      throw new Error('邀请码已过期')
    }

    const quota = normalizeQuota(access.quota || {})
    const data = {
      startDate,
      memberA: { openid, nickname, avatarUrl },
      memberB: null,
      licenseId: access._id,
      planId: access.planId || 'basic',
      status: 'active',
      expiresAt: access.spaceExpiresAt || null,
      quota,
      usage: { momentCount: 0, mediaItems: 0, storageBytes: 0 },
      usageVersion: USAGE_VERSION,
      momentTimeVersion: MOMENT_TIME_VERSION,
      momentOrderVersion: MOMENT_ORDER_VERSION,
      momentQueryVersion: MOMENT_QUERY_VERSION,
      streakDays: 0,
      lastStreakDate: null,
      createdAt: Date.now(),
    }

    await transaction.collection('couples').doc(coupleId).set({ data })
    await membershipDoc(transaction, openid).set({ data: { coupleId } })
    await transaction.collection('access_codes').doc(access._id).update({
      data: {
        status: 'active',
        coupleId,
        redeemedBy: openid,
        redeemedAt: Date.now(),
      },
    })
    created = { _id: coupleId, ...data }
  })

  return result(created)
}

const INVITE_REQUEST_LIFETIME_MS = 24 * 60 * 60 * 1000
const INVITE_REQUEST_CLOCK_SKEW_MS = 5 * 60 * 1000

function partnerInviteBaseline(couple) {
  return hashSecret(`invite-baseline:${couple.inviteTokenHash || ''}`)
}

async function getPartnerInviteBaseline(openid, { coupleId }) {
  const { couple, role } = await requireMember(openid, coupleId)
  if (role !== 'A') throw new Error('无权访问该空间')
  if (couple.memberB && couple.memberB.openid !== openid) return { status: 'joined' }
  return { status: 'ready', baseline: partnerInviteBaseline(couple) }
}

async function createPartnerInvite(openid, payload = {}, once = false) {
  const { coupleId, reportJoined, requestId, ownerOpenid, baseline } = payload
  const requestTime = once && typeof requestId === 'string' && /^(\d{13})-[a-f0-9]{32}$/.exec(requestId)
  const token = once ? payload.token : randomToken()
  if (once && (!requestTime || typeof token !== 'string' || !/^[a-f0-9]{48}$/.test(token) ||
      typeof baseline !== 'string' || !/^[a-f0-9]{64}$/.test(baseline) || ownerOpenid !== openid)) {
    return { status: 'rejected' }
  }
  await requireMember(openid, coupleId)
  const tokenHash = hashSecret(token)
  const inviteId = once ? hashSecret(JSON.stringify([openid, coupleId, requestId])) : tokenHash
  return db.runTransaction(async transaction => {
    const ref = transaction.collection('couples').doc(coupleId)
    const couple = await optionalDoc(transaction.collection('couples'), coupleId)
    const role = roleOf(openid, couple || {})
    if (!role || (once && role !== 'A')) throw new Error('无权访问该空间')
    assertAccessActive(couple)
    const selfBound = role === 'A' && couple.memberB?.openid === openid
    if (couple.memberB && !selfBound) {
      if (once || reportJoined === true) return { status: 'joined' }
      throw new Error('这个空间已经连接好啦')
    }
    const now = Date.now()
    const invites = transaction.collection('space_invites')
    if (once) {
      const issuedAt = Number(requestTime[1])
      if (issuedAt + INVITE_REQUEST_LIFETIME_MS <= now) return { status: 'expired' }
      if (issuedAt > now + INVITE_REQUEST_CLOCK_SKEW_MS) {
        throw new Error('设备时间比服务器快超过 5 分钟，请开启自动设置时间后重试邀请')
      }
      // The invite document doubles as the receipt. Its scope and request ID determine the document key.
      const recorded = await optionalDoc(invites, inviteId)
      if (recorded) {
        if (recorded.tokenHash !== tokenHash) return { status: 'rejected' }
        if (recorded.status !== 'active' || couple.inviteTokenHash !== tokenHash) return { status: 'superseded' }
        if (recorded.expiresAt <= now) return { status: 'expired' }
        return { status: 'created', expiresAt: recorded.expiresAt }
      }
      // A delayed first delivery must not displace a different request that has since rotated the card.
      if (baseline !== partnerInviteBaseline(couple)) return { status: 'superseded' }
    }
    const expiresAt = now + 7 * 24 * 60 * 60 * 1000
    await invites.doc(inviteId).set({ data: {
      tokenHash, coupleId, status: 'active', expiresAt, createdBy: openid, createdAt: now,
    } })
    await ref.update({ data: { inviteTokenHash: tokenHash, ...(selfBound ? { memberB: null } : {}) } })
    return once ? { status: 'created', expiresAt } : { token, expiresAt }
  })
}

async function validatePartnerInvite(openid, { coupleId, token }) {
  if (typeof token !== 'string' || !token) return { status: 'invalid' }
  const tokenHash = hashSecret(token)
  const result = await db.collection('space_invites').where({ tokenHash }).limit(1).get()
  const invite = result.data[0]
  // Check the space after the invite read so rotations or joins during that read are visible.
  const couple = await optionalDoc(db.collection('couples'), coupleId)
  if (!couple || roleOf(openid, couple) !== 'A') throw new Error('无权访问该空间')
  assertAccessActive(couple)
  if (couple.memberB && couple.memberB.openid !== openid) return { status: 'joined' }
  const valid = invite?.coupleId === coupleId && invite.status === 'active' &&
    (!couple.inviteTokenHash || couple.inviteTokenHash === tokenHash) && (!invite.expiresAt || Number(invite.expiresAt) > Date.now())
  return { status: valid ? 'valid' : 'invalid' }
}

function assertJoinableInvite(invite, couple, tokenHash) {
  // Spaces without a pointer retain compatibility with historical invites until the first new invite.
  if (couple.inviteTokenHash && couple.inviteTokenHash !== tokenHash) throw new Error('邀请链接已失效')
  if (invite.status !== 'active') throw new Error('邀请链接已失效')
  if (invite.expiresAt && Number(invite.expiresAt) <= Date.now()) throw new Error('邀请链接已过期')
  if (couple.memberB) throw new Error('该空间已满')
}

async function joinPartnerInvite(openid, payload = {}) {
  const { inviteToken, nickname = '', avatarUrl = '' } = payload
  const token = String(inviteToken || '').trim()
  if (!token) throw new Error('邀请链接无效')

  const tokenHash = hashSecret(token)
  const [inviteRes, existing] = await Promise.all([
    db.collection('space_invites').where({ tokenHash }).limit(1).get(),
    findCoupleByMember(openid),
  ])
  const matchedInvite = inviteRes.data[0]
  if (!matchedInvite) throw new Error('邀请链接已失效')
  if (existing && existing._id !== matchedInvite.coupleId) throw new Error('你已加入一个双人空间')

  const cleanNickname = validateNickname(nickname)
  const cleanAvatar = validateAvatarUrl(avatarUrl, matchedInvite.coupleId)
  const lease = await acquireSpaceLease(openid, matchedInvite.coupleId, { inviteHash: tokenHash, inviteId: matchedInvite._id })
  try {
  let joined
  await db.runTransaction(async transaction => {
    const invite = await optionalDoc(transaction.collection('space_invites'), matchedInvite._id)
    if (!invite || invite.tokenHash !== tokenHash) throw new Error('邀请链接已失效')
    const couple = await optionalDoc(transaction.collection('couples'), invite.coupleId)
    if (!couple) throw new Error('空间不存在')
    assertAccessActive(couple)
    if (couple.memberA?.openid === openid) throw new Error('不能加入自己创建的空间')
    if (invite.status === 'used' && invite.usedBy === openid && couple.memberB?.openid === openid) {
      joined = couple
      return
    }
    assertJoinableInvite(invite, couple, tokenHash)
    await assertMembershipAvailable(transaction, openid)

    const memberB = {
      openid,
      nickname: cleanNickname,
      avatarUrl: cleanAvatar,
    }
    await transaction.collection('couples').doc(invite.coupleId).update({
      data: { memberB },
    })
    await membershipDoc(transaction, openid).set({ data: { coupleId: invite.coupleId } })
    await transaction.collection('space_invites').doc(invite._id).update({
      data: { status: 'used', usedBy: openid, usedAt: Date.now() },
    })
    joined = { ...couple, _id: invite.coupleId, memberB }
  })

  return serializeCouple(joined)
  } finally {
    await safelyReleaseSpaceLease(lease)
  }
}

// 兼容旧 action 名，但不再接受裸 coupleId，避免通过空间 id 越权加入。
async function joinCouple(openid, payload = {}) {
  return joinPartnerInvite(openid, payload)
}

// A revision belongs to one field. A newer edit in the same client runtime can
// supersede a pending edit; a different runtime must have seen the latest revision.
function canApplyProfileWrite(current, baseline, writeId) {
  if (current === baseline) return true
  if (!current) return false
  const [currentClient, currentOrder] = current.split(':')
  const [client, order] = writeId.split(':')
  return client === currentClient && Number(order) > Number(currentOrder)
}

class ProfileWriteRejection extends Error {}

async function writeCoupleProfile(openid, { coupleId, writeId, writeBase }, fieldsForRole) {
  const versioned = writeId !== undefined
  if (versioned && (typeof writeId !== 'string' || !/^[a-z0-9]{8,64}:[1-9]\d{0,14}$/.test(writeId) ||
      !writeBase || typeof writeBase !== 'object' || Array.isArray(writeBase))) {
    throw new ProfileWriteRejection('资料更新编号无效')
  }
  return db.runTransaction(async transaction => {
    const couples = transaction.collection('couples')
    const couple = await optionalDoc(couples, coupleId)
    let role
    try { role = assertSpaceWriteMember(openid, couple) } catch (error) { throw new ProfileWriteRejection(error.message) }

    const fields = fieldsForRole(role)
    const revisions = { ...couple.profileWriteVersions }
    const changes = {}
    const revision = versioned ? writeId : Object.keys(fields).length ? randomToken(16) : ''
    for (const [field, value] of Object.entries(fields)) {
      const versionKey = field.replace('.', '_')
      const current = revisions[versionKey] || ''
      if (current === revision) continue
      if (versioned && !canApplyProfileWrite(current, writeBase[versionKey], revision)) {
        throw new ProfileWriteRejection('资料已更新，请刷新后重试')
      }
      const [root, key] = field.split('.')
      if (key === 'avatarUrl' && couple[root]?.avatarUrl !== value) {
        if (cloudFileInPath(value, `avatars/${coupleId}/`)) {
          settleUploadIntents(changes, couple, coupleId, [value])
        }
        const previous = couple[root]?.avatarUrl
        if (cloudFileInPath(previous, `avatars/${coupleId}/`)) {
          addMediaCleanupToUpdate(changes, couple, [previous], Date.now(), 'avatar')
        }
      }
      changes[field] = value
      revisions[versionKey] = revision
      if (key) couple[root] = { ...couple[root], [key]: value }
      else couple[root] = value
    }
    if (Object.keys(changes).length) {
      // Revision keys use underscores in storage to avoid dotted database keys.
      assertReadSucceeded(await couples.doc(coupleId).update({ data: { ...changes, profileWriteVersions: revisions } }), 'couples')
      couple.profileWriteVersions = revisions
    }
    return serializeCouple(couple)
  })
}

async function updateStartDate(openid, payload = {}) {
  const { startDate } = payload
  try { assertValidDateKey(startDate) } catch (error) { throw new ProfileWriteRejection(error.message) }
  if (startDate > todayKey()) throw new ProfileWriteRejection('开始日期不能晚于今天')
  return writeCoupleProfile(openid, payload, () => ({ startDate }))
}

async function updateProfile(openid, payload = {}) {
  const { coupleId, nickname, avatarUrl } = payload
  let cleanNickname, cleanAvatarUrl
  try {
    if (nickname !== undefined) cleanNickname = validateNickname(nickname)
    if (avatarUrl !== undefined) cleanAvatarUrl = validateAvatarUrl(avatarUrl, coupleId)
  } catch (error) {
    throw new ProfileWriteRejection(error.message)
  }
  if (cleanNickname === '') throw new ProfileWriteRejection('请输入昵称')
  return writeCoupleProfile(openid, payload, role => {
    const field = role === 'A' ? 'memberA' : 'memberB'
    return {
      ...(cleanNickname === undefined ? {} : { [`${field}.nickname`]: cleanNickname }),
      ...(cleanAvatarUrl === undefined ? {} : { [`${field}.avatarUrl`]: cleanAvatarUrl }),
    }
  })
}

function collectMomentFileIDs(moment) {
  return momentFileIDs(moment).filter(id => id.startsWith('cloud://'))
}

function collectStoredMedia(record) {
  const list = value => Array.isArray(value) ? value.filter(item => item != null) : []
  const { images, videos, livePhotos, voices, videoCover, imagePreviews } = record
  return collectMomentFileIDs({ images: list(images), videos: list(videos), livePhotos: list(livePhotos),
    voices: list(voices), videoCover, imagePreviews: list(imagePreviews) })
}

async function deleteCloudFiles(fileIDs) {
  const failed = []
  if (!fileIDs.length) return failed
  const batchSize = CLOUD_DELETE_BATCH_SIZE
  for (let i = 0; i < fileIDs.length; i += batchSize) {
    const batch = fileIDs.slice(i, i + batchSize)
    try {
      const result = await cloud.deleteFile({ fileList: batch })
      const statuses = new Map((result.fileList || []).map(item => [item.fileID, item.status]))
      for (const id of batch) {
        const status = statuses.get(id)
        if (status !== 0 && status !== -503003) failed.push(id)
      }
    } catch (e) {
      failed.push(...batch)
      console.warn('deleteFile partial fail', e.message)
    }
  }
  return failed
}

// msgSecCheck 命中违规时可能抛出的错误码（v2 仍可能以此形式返回）
const SEC_VIOLATION_CODES = new Set([87014, 87024])

function validateAvatarUrl(avatarUrl, coupleId) {
  if (avatarUrl === '' || cloudFileInPath(avatarUrl, 'avatars/' + coupleId + '/')) return avatarUrl
  if (typeof avatarUrl === 'string' && avatarUrl.length <= 2048 && /^https:\/\//i.test(avatarUrl) && !/\s|\\/.test(avatarUrl)) {
    try {
      const url = new URL(avatarUrl)
      if (url.hostname && !url.username && !url.password) return avatarUrl
    } catch { /* Invalid URL. */ }
  }
  throw new Error('\u5934\u50CF\u5730\u5740\u65E0\u6548')
}

function validateNickname(nickname) {
  if (typeof nickname !== 'string' || [...nickname.trim()].length > 32) throw new Error('\u6635\u79F0\u65E0\u6548\uFF0C\u6700\u591A32\u4E2A\u5B57')
  return nickname.trim()
}

async function assertTextSafe(openid, text, label = '\u5185\u5BB9') {
  const content = (text || '').trim()
  if (!content) return
  let res
  try {
    res = await cloud.openapi.security.msgSecCheck({
      openid,
      version: 2,
      scene: 2,
      content,
    })
  } catch (err) {
    // 区分两类失败：命中违规（errCode 87014/87024）vs 服务异常（配额/网络/token 等）
    const code = err && err.errCode
    if (SEC_VIOLATION_CODES.has(code)) {
      throw new Error(`${label}含有不合适的信息，请修改后重试`)
    }
    console.warn('msgSecCheck 服务异常', code, err && (err.errMsg || err.message))
    throw new Error('内容审核服务暂时不可用，请稍后再试')
  }
  // v2：errCode=0 仅代表请求成功，真正结论看 result.suggest（risky/pass/review）
  const suggest = (res && res.result && res.result.suggest) || (res && res.suggest)
  if (suggest === 'risky') {
    throw new Error(`${label}含有不合适的信息，请修改后重试`)
  }
}

function daysUntilAnniversary(dateStr, yearly = true, now = new Date()) {
  if (typeof dateStr !== 'string' || dateStr.length !== 10) return null
  const original = dateKeyEpoch(dateStr)
  if (!Number.isFinite(original)) return null
  const today = todayKey(now)
  const todayEpoch = dateKeyEpoch(today)
  if (!yearly || original >= todayEpoch) return (original - todayEpoch) / 86400000
  const [, month, day] = dateStr.split('-').map(Number)
  const inYear = year => Date.UTC(year, month - 1, Math.min(day, new Date(Date.UTC(year, month, 0)).getUTCDate()))
  const year = Number(today.slice(0, 4))
  const next = inYear(year) < todayEpoch ? inYear(year + 1) : inYear(year)
  return (next - todayEpoch) / 86400000
}

function imagePreviewID(previews, image) {
  return previews?.find(entry => entry.image === image)?.fileID
}

function pickCoverFileID(m) {
  if (m.images?.length) return imagePreviewID(m.imagePreviews, m.images[0]) || m.images[0]
  if (m.livePhotos?.[0]?.cover) return m.livePhotos[0].cover
  if (m.videoCover) return m.videoCover
  return ''
}

function listPreviewFiles(m, max = 9) {
  if (m.images?.length) return m.images.slice(0, max).filter(Boolean).map(image => {
    const derived = imagePreviewID(m.imagePreviews, image)
    return { fileID: derived || image, original: derived && derived !== image ? image : '' }
  })
  const covers = (m.livePhotos || []).map(photo => photo.cover).filter(Boolean).slice(0, max)
  if (!covers.length && m.videoCover) covers.push(m.videoCover)
  return covers.map(fileID => ({ fileID, original: '' }))
}

const TIMELINE_URL_CACHE_MAX = 1024
const TIMELINE_URL_CACHE_TTL_MS = 30_000
const TIMELINE_URL_EXPIRY_MARGIN_MS = 30_000
const timelineFileUrls = new Map()

function rememberTimelineFileUrl(key, { tempFileURL: url, maxAge }, startedAt, receivedAt) {
  // wx-server-sdk forwards the storage response's maxAge in seconds. Start
  // counting at dispatch and leave time for the client to load the image.
  if (!Number.isSafeInteger(maxAge) || typeof url !== 'string' || url.length > 4096 || key.length > 2048) return
  const expiresAt = startedAt + Math.min(TIMELINE_URL_CACHE_TTL_MS, maxAge * 1000 - TIMELINE_URL_EXPIRY_MARGIN_MS)
  if (expiresAt <= receivedAt || timelineFileUrls.get(key)?.startedAt >= startedAt) return
  try {
    const { protocol } = new URL(url)
    if (protocol !== 'https:' && protocol !== 'http:') return
  } catch {
    return
  }
  timelineFileUrls.delete(key)
  timelineFileUrls.set(key, { url, startedAt, expiresAt })
  if (timelineFileUrls.size > TIMELINE_URL_CACHE_MAX) timelineFileUrls.delete(timelineFileUrls.keys().next().value)
}

async function resolveFileUrls(fileIDs, timeoutMs = 0, timelineScope) {
  const cloudIds = [...new Set(fileIDs.filter(id => id && typeof id === 'string' && id.startsWith('cloud://')))]
  const map = {}
  if (!cloudIds.length) return map

  const cacheKey = id => JSON.stringify([timelineScope, id])
  const now = timelineScope === undefined ? 0 : performance.now()
  const missing = timelineScope === undefined ? cloudIds : cloudIds.filter(id => {
    const key = cacheKey(id)
    const entry = timelineFileUrls.get(key)
    if (!entry) return true
    if (entry.expiresAt <= now) {
      timelineFileUrls.delete(key)
      return true
    }
    map[id] = entry.url
    return false
  })
  const batchSize = 50
  const concurrency = timeoutMs ? 4 : 1
  let next = 0
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.ceil(missing.length / batchSize)) }, async () => {
    while (next < missing.length) {
      const batch = missing.slice(next, next + batchSize)
      next += batchSize
      let timer
      try {
        const startedAt = timelineScope === undefined ? 0 : performance.now()
        const signing = cloud.getTempFileURL({ fileList: batch })
        const res = await (timeoutMs ? Promise.race([
          signing,
          new Promise(resolve => { timer = setTimeout(resolve, timeoutMs) }),
        ]) : signing)
        const receivedAt = timelineScope === undefined ? 0 : performance.now()
        for (const item of res?.fileList || []) {
          if (item?.status !== 0 || !item.tempFileURL || !batch.includes(item.fileID)) continue
          map[item.fileID] = item.tempFileURL
          if (timelineScope !== undefined && receivedAt - startedAt < timeoutMs) {
            rememberTimelineFileUrl(cacheKey(item.fileID), item, startedAt, receivedAt)
          }
        }
      } catch (e) {
        console.warn('resolveFileUrls', e.message)
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }
  }))
  return Object.fromEntries(cloudIds.filter(id => map[id]).map(id => [id, map[id]]))
}

const MEDIA_FILTER_FIELDS = new Map([
  ['image', 'hasImage'],
  ['live', 'hasLivePhoto'],
])
const MEDIA_FILTER_ARRAYS = new Map([
  ['voice', 'voices'],
  ['video', 'videos'],
])

function momentQueryFields(moment) {
  const hasLivePhoto = Boolean(moment.livePhotos?.length)
  return {
    locationKey: momentLocationKey(moment.location),
    hasText: typeof moment.content === 'string' && /\S/.test(moment.content),
    hasImage: Boolean(moment.images?.length) || hasLivePhoto,
    hasVoice: Boolean(moment.voices?.length),
    hasVideo: Boolean(moment.videos?.length),
    hasLivePhoto,
  }
}

function missingMomentQueryFields(moment) {
  return moment.locationKey === undefined || moment.hasVoice === undefined || moment.hasVideo === undefined
}

async function ensureMomentQueryFields(coupleId, couple, version = MOMENT_BASE_QUERY_VERSION) {
  return ensureMomentFields(coupleId, couple, 'momentQueryVersion', version)
}

async function aggregationRows(query) {
  const { list } = await query.end()
  if (!Array.isArray(list)) throw new Error('数据库聚合返回无效')
  return list
}

async function countListComments(where) {
  try {
    const rows = await aggregationRows(db.collection('moment_comments').aggregate().match(where)
      .group({ _id: '$momentId', count: _.aggregate.sum(1) }))
    return new Map(rows.map(row => [row._id, row.count]))
  } catch (error) {
    if (_.aggregate) console.warn('countListComments aggregate', error.message)
    const rows = await getAllByWhere('moment_comments', where, { field: { momentId: true } })
    const counts = new Map()
    for (const { momentId } of rows) counts.set(momentId, (counts.get(momentId) || 0) + 1)
    return counts
  }
}

function momentLikesAggregation(where, couple) {
  const agg = _.aggregate
  // Historical rows can identify a member by role alone. A populated OpenID takes precedence.
  const roleForOpenid = ['B', 'A'].reduce((fallback, role) => {
    const openid = couple[`member${role}`]?.openid
    return openid ? agg.cond([agg.eq(['$openid', agg.literal(openid)]), role, fallback]) : fallback
  }, null)
  const legacyRole = agg.cond([agg.in(['$role', ['A', 'B']]), '$role', null])
  const role = agg.cond([agg.in([agg.ifNull(['$openid', null]), [null, '', false, 0]]), legacyRole, roleForOpenid])
  return db.collection('moment_likes').aggregate().match(where)
    .addFields({ resolvedRole: role }).match({ resolvedRole: _.in(['A', 'B']) })
}

async function readListLikes(where, couple) {
  try {
    const agg = _.aggregate
    const liked = agg.cond([agg.eq(['$liked', true]), true, agg.cond([agg.eq(['$liked', false]), false, null])])
    // Keep at most three candidates per role. Sort by the last ID so the same
    // boolean row wins as in the original ascending-ID scan.
    const rows = await aggregationRows(momentLikesAggregation(where, couple)
      .group({ _id: { momentId: '$momentId', role: '$resolvedRole', liked }, lastId: agg.max('$_id') })
      .sort({ lastId: 1 })
      .group({ _id: '$_id.momentId', states: agg.push('$_id') }))
    return rows.flatMap(row => row.states)
  } catch (error) {
    if (_.aggregate) console.warn('readListLikes aggregate', error.message)
    return getAllByWhere('moment_likes', where, { field: { momentId: true, openid: true, role: true, liked: true } })
  }
}

async function readMomentInteractions(momentIds, coupleId, role, couple) {
  const commentCount = new Map()
  const likeMap = new Map()
  const batchSize = 20
  const readBatch = async ids => {
    const momentId = _.in(ids)
    const where = { coupleId, momentId }
    const [comments, likes] = await Promise.allSettled([
      countListComments(where),
      readListLikes(where, couple),
    ])
    if (comments.status === 'fulfilled') {
      for (const id of ids) commentCount.set(id, comments.value.get(id) ?? 0)
    } else {
      console.warn('enrichMomentsList comments', comments.reason?.message)
    }
    if (likes.status === 'fulfilled') {
      const byMoment = new Map(ids.map(id => [id, []]))
      for (const row of likes.value) byMoment.get(row.momentId)?.push(row)
      for (const [id, rows] of byMoment) likeMap.set(id, summarizeMomentLikes(rows, couple))
    } else {
      console.warn('enrichMomentsList likes', likes.reason?.message)
    }
  }
  // The same-day list can span years, so run at most two batches at a time.
  const parallelBatches = 2
  const batches = Array.from({ length: Math.ceil(momentIds.length / batchSize) }, (_, index) =>
    momentIds.slice(index * batchSize, (index + 1) * batchSize))
  for (let index = 0; index < batches.length; index += parallelBatches) {
    await Promise.all(batches.slice(index, index + parallelBatches).map(readBatch))
  }
  return momentIds.map(id => {
    const likes = likeMap.get(id)
    return {
      id,
      commentCount: commentCount.get(id) ?? null,
      ...(likes ? { likeCount: likes.count, likedByMe: role === 'A' ? likes.likedByA : likes.likedByB } : { likesUnknown: true }),
    }
  })
}

async function getMomentInteractions(openid, payload = {}) {
  const { coupleId, ids } = payload
  const { role, couple } = await requireMember(openid, coupleId)
  if (!Array.isArray(ids) || ids.length > 20 || ids.some(id => typeof id !== 'string' || !id)) {
    throw new Error('回忆列表无效')
  }
  return readMomentInteractions([...new Set(ids)], coupleId, role, couple)
}

async function enrichMomentsList(items, coupleId, role, couple, { skipInteractions = false, reusePreviewUrls = false, maxPreviews = 9 } = {}) {
  if (!items.length) return []
  const previews = items.map(m => m.capsuleLocked ? [] : listPreviewFiles(m, maxPreviews))
  const [urlMap, interactions] = await Promise.all([
    resolveFileUrls(previews.flatMap(files => files.map(entry => entry.fileID)), 3000, reusePreviewUrls ? coupleId : undefined),
    skipInteractions ? [] : readMomentInteractions(items.map(m => m.id), coupleId, role, couple),
  ])
  return items.map((raw, index) => {
    const m = normalizeMomentFields(raw)
    const media = previews[index].map(({ fileID, original }) => ({
      src: (fileID.startsWith('cloud://') ? urlMap[fileID] : fileID) || original,
      original,
      stored: Boolean(original && (!fileID.startsWith('cloud://') || urlMap[fileID])),
    })).filter(({ src }) => src)
    if (m.capsuleLocked) return { ...m, ...interactions[index] }
    const previewImages = media.map(({ src }) => src)
    const storedPreviewURLs = media.filter(({ stored }) => stored).map(({ src }) => src)
    const previewOriginals = Object.fromEntries(media.filter(({ original }) => original).map(({ src, original }) => [src, original]))
    return {
      ...m,
      ...interactions[index],
      coverUrl: previewImages[0] || '',
      previewImages,
      ...(storedPreviewURLs.length ? { storedPreviewURLs } : {}),
      ...(Object.keys(previewOriginals).length ? { previewOriginals } : {}),
    }
  })
}

function mapCoordinates(location) {
  if (![location?.latitude, location?.longitude].every(value =>
    typeof value === 'number' || (typeof value === 'string' && value.trim())
  )) return null
  const latitude = Number(location.latitude), longitude = Number(location.longitude)
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null
  return { latitude, longitude }
}

function mapPlaceKey({ latitude, longitude }, fromLink = false) {
  // A link can encode the negative side of zero, which Number parses as -0.
  const format = value => fromLink && Object.is(value, -0) ? '-0.0000' : value.toFixed(4)
  return `${format(latitude)},${format(longitude)}`
}

function momentLocationKey(location) {
  const coordinates = mapCoordinates(location)
  if (coordinates) return mapPlaceKey(coordinates)
  const name = typeof location?.name === 'string' ? location.name.trim() : ''
  return name ? `name:${name}` : ''
}

function momentStampWhere({ mood, capsuleOnly }) {
  if (mood !== undefined) validateMood(mood)
  if (capsuleOnly !== undefined && typeof capsuleOnly !== 'boolean') throw new Error('胶囊筛选类型无效')
  return { ...(mood && { mood }), ...(capsuleOnly && { unlockDate: _.gt('') }) }
}

function momentQueryWhere(payload, openid, couple, role, current) {
  let matches = current?.kind === 'post'
  const { coupleId, tag, mediaFilter, keyword, locationKey, year, month, authorFilter } = payload
  const where = { coupleId, kind: 'post', ...momentStampWhere(payload) }
  if (where.mood && current?.mood !== where.mood) matches = false
  if (payload.capsuleOnly === true && !current?.unlockDate) matches = false
  if (tag) {
    where.tag = tag
    if (current?.tag !== tag) matches = false
  }
  if (locationKey) {
    const key = String(locationKey)
    if (key.startsWith('name:') && key.slice(5).trim()) {
      where.locationKey = `name:${key.slice(5).trim()}`
    } else {
      const parts = key.split(',')
      const [latitude, longitude] = parts
      const coordinates = mapCoordinates({ latitude, longitude })
      if (parts.length !== 2 || parts.some(part => !part.trim()) || !coordinates) throw new Error('地点无效')
      where.locationKey = mapPlaceKey(coordinates, true)
    }
  }
  if (locationKey && current?.locationKey !== where.locationKey) matches = false
  if (payload.locationName) {
    where['location.name'] = String(payload.locationName)
    if (current?.location?.name !== where['location.name']) matches = false
  }
  if (payload.momentDate !== undefined) {
    if (typeof payload.momentDate !== 'string') throw new Error('回忆日期格式不正确')
    where.momentDate = assertValidDateKey(payload.momentDate, '回忆日期')
    if (current?.momentDate !== where.momentDate) matches = false
  } else if (Number(year) >= 1970) {
    const start = `${Number(year)}-${String(Number(month) || 1).padStart(2, '0')}-01`
    const end = Number(month) ? `${Number(year)}-${String(Number(month)).padStart(2, '0')}-31` : `${Number(year)}-12-31`
    where.momentDate = _.gte(start).and(_.lte(end))
    if (!(current?.momentDate >= start && current.momentDate <= end)) matches = false
  }
  if (mediaFilter) {
    const flag = MEDIA_FILTER_FIELDS.get(mediaFilter)
    const attachments = MEDIA_FILTER_ARRAYS.get(mediaFilter)
    if (!flag && !attachments) throw new Error('媒体筛选类型无效')
    if (attachments && !(couple.momentQueryVersion >= MOMENT_QUERY_VERSION)) {
      where[`${attachments}.0`] = _.exists(true)
      if (current?.[attachments]?.[0] === undefined) matches = false
    } else {
      const field = flag || (mediaFilter === 'voice' ? 'hasVoice' : 'hasVideo')
      where[field] = true
      if (current?.[field] !== true) matches = false
    }
  }
  const conditions = [where]
  if (keyword) {
    const regexp = String(keyword).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const rx = db.RegExp({ regexp, options: 'i' })
    if (current) {
      const pattern = new RegExp(regexp, 'i')
      if (![current.content, current.location?.name, current.location?.address]
        .some(value => typeof value === 'string' && pattern.test(value))) matches = false
    }
    conditions.push(_.or([{ content: rx }, { 'location.name': rx }, { 'location.address': rx }]))
  }
  if (authorFilter) {
    if (authorFilter !== 'me' && authorFilter !== 'partner') throw new Error('作者筛选类型无效')
    const partnerRole = role === 'A' ? 'B' : 'A'
    const authorRole = authorFilter === 'me' ? role : partnerRole
    const authorOpenid = authorFilter === 'me' ? openid :
      (partnerRole === 'A' ? couple.memberA : couple.memberB)?.openid
    if (!authorOpenid || (authorFilter === 'partner' && authorOpenid === openid)) {
      where._id = _.exists(false)
      matches = false
    } else {
      if (current?.authorOpenid !== authorOpenid &&
          !((current?.authorOpenid == null || current.authorOpenid === '') && current?.authorRole === authorRole)) matches = false
      // Early records may identify the author only by their role in this space.
      conditions.push(_.or([
        { authorOpenid },
        { authorRole, authorOpenid: _.exists(false) },
        { authorRole, authorOpenid: _.in(['', null]) },
      ]))
    }
  }
  const query = conditions.length === 1 ? where : _.and(conditions)
  return current ? { where: query, matches } : query
}

function momentCursor(row) {
  return { momentDate: row.momentDate, createdAt: row.createdAt ?? MISSING_MOMENT_TIME, id: row._id }
}

function momentTimeRange({ createdAt, id }, op) {
  const missing = _.or([{ createdAt: _.exists(false) }, { createdAt: null }])
  if (createdAt === MISSING_MOMENT_TIME) {
    const ties = _.and([missing, { _id: _[op](id) }])
    return op === 'lt' ? ties : _.or([ties, { createdAt: _.gt(MISSING_MOMENT_TIME) }])
  }
  const dated = [{ createdAt: _[op](createdAt) }, { createdAt, _id: _[op](id) }]
  return _.or(op === 'lt' ? [...dated, missing] : dated)
}

function momentOrderRange(where, cursor, op) {
  const { momentDate } = cursor
  return _.and([where, _.or([
    { momentDate: _[op](momentDate) },
    _.and([{ momentDate }, momentTimeRange(cursor, op)]),
  ])])
}

const OCCURRENCE_PREVIEW_SORT = { momentDate: -1, createdAt: -1, _id: -1 }
const PUBLICATION_PREVIEW_SORT = { createdAt: -1, _id: -1 }

async function readRecentMomentRows(where, sort, pageSize, includeHomeFields = false, offset = 0) {
  try {
    const agg = _.aggregate
    const array = field => agg.cond([agg.isArray(field), field, []])
    const first = field => agg.arrayElemAt([array(field), 0])
    const cover = agg.let({
      vars: { image: agg.ifNull([first('$images'), '']), live: first('$livePhotos') },
      in: agg.cond([agg.neq(['$$image', '']), '$$image', agg.cond([
        agg.neq([agg.ifNull(['$$live.cover', '']), '']), '$$live.cover', agg.ifNull(['$videoCover', '']),
      ])]),
    })
    let query = db.collection('moments').aggregate().match(where).sort(sort)
    if (offset) query = query.skip(offset)
    return await aggregationRows(query.limit(pageSize)
      .project({
        _id: 1, momentDate: 1, createdAt: 1, authorRole: 1, locationName: '$location.name',
        ...(includeHomeFields ? {
          sortAt: 1, time: 1, tag: 1,
          latitude: '$location.latitude', longitude: '$location.longitude',
        } : {}),
        content: 1, unlockDate: 1, mood: 1,
        imageCount: agg.size(array('$images')),
        livePhotoCount: agg.size(array('$livePhotos')),
        hasVideo: agg.gt([agg.size(array('$videos')), 0]),
        hasVoice: agg.gt([agg.size(array('$voices')), 0]),
        cover, firstImage: first('$images'), imagePreviews: 1,
      }))
  } catch (error) {
    if (_.aggregate) console.warn('getRecentMomentPreviews aggregate', error.message)
    let query = db.collection('moments').where(where)
    for (const field of Object.keys(sort)) query = query.orderBy(field, 'desc')
    if (offset) query = query.skip(offset)
    const { data } = await query.field({
      _id: true, content: true, authorRole: true, momentDate: true, createdAt: true, 'location.name': true, ...CAPSULE_PREVIEW_FIELDS,
      ...(includeHomeFields ? {
        sortAt: true, time: true, tag: true, 'location.latitude': true, 'location.longitude': true,
      } : {}),
      images: true, imagePreviews: true, 'livePhotos.cover': true, videos: true, 'voices.fileID': true, videoCover: true,
    }).limit(pageSize).get()
    return data.map(m => ({
      _id: m._id, content: m.content, authorRole: m.authorRole, momentDate: m.momentDate, createdAt: m.createdAt,
      unlockDate: m.unlockDate, mood: m.mood, locationName: m.location?.name,
      ...(includeHomeFields ? {
        sortAt: m.sortAt, time: m.time, tag: m.tag,
        latitude: m.location?.latitude, longitude: m.location?.longitude,
      } : {}),
      imageCount: m.images?.length || 0, livePhotoCount: m.livePhotos?.length || 0,
      hasVideo: Boolean(m.videos?.length), hasVoice: Boolean(m.voices?.length),
      cover: m.images?.[0] || m.livePhotos?.[0]?.cover || m.videoCover || '',
      firstImage: m.images?.[0], imagePreviews: m.imagePreviews,
    }))
  }
}

function homeBackfillOf({ momentDate, createdAt }) {
  const publishedAt = momentTimestamp(createdAt)
  if (publishedAt === undefined || typeof momentDate !== 'string' || !Number.isFinite(dateKeyEpoch(momentDate))) return undefined
  return momentDate !== dateKeyFromTs(publishedAt)
}

async function formatRecentMomentPreviews(rows, includeHomeFields = false, coupleId) {
  const today = todayKey()
  rows = rows.map(row => maskLockedCapsule(row, today))
  for (const row of rows) {
    if (row.firstImage) row.cover = imagePreviewID(row.imagePreviews, row.firstImage) || row.cover
  }
  const urls = await resolveFileUrls(rows.map(m => m.cover), 3000, coupleId)
  return { items: rows.map(m => {
    if (m.capsuleLocked) return m
    // Normalization may fill either date from legacy display fields.
    const homeBackfill = includeHomeFields ? homeBackfillOf(m) : undefined
    const tag = includeHomeFields ? normalizeMomentTag(m.tag) : ''
    const locationName = String(m.locationName ?? '').trim()
    const coordinates = includeHomeFields && locationName ? mapCoordinates(m) : null
    const { createdAt, momentDate } = normalizeMomentFields(m)
    const { _id: id, authorRole, imageCount, livePhotoCount, hasVideo, hasVoice } = m
    const cover = typeof m.cover === 'string' ? m.cover : ''
    const signedCover = cover.startsWith('cloud://') ? urls[cover] : ''
    const text = typeof m.content === 'string' ? m.content : ''
    return {
      id, createdAt, momentDate, authorRole, imageCount, livePhotoCount, hasVideo, hasVoice,
      ...capsulePreviewState(m),
      ...(homeBackfill === undefined ? {} : { homeBackfill }),
      ...(tag ? { tag } : {}),
      ...(locationName ? { locationName } : {}),
      ...(coordinates ? { locationKey: mapPlaceKey(coordinates) } : {}),
      content: truncateSummary(text, 40),
      coverSource: signedCover || cover,
      ...(cover.startsWith('cloud://') ? { coverFileID: cover } : {}),
      ...(m.firstImage && m.firstImage !== cover ? { coverOriginalSource: m.firstImage } : {}),
    }
  }) }
}

function isMissingRecentPreviewIndex(error) {
  return /^(?:DATABASE_QUERY_WITHOUT_INDEX|DATABASE_INDEX_NOT_FOUND)$/.test(error?.code || error?.errCode || '') ||
    /\b(?:no (?:matching |usable )?index|(?:missing|required) (?:compound )?index|index (?:not found|does not exist|is required))\b|(?:缺少.*索引|索引不存在)/i
      .test(`${error?.message || ''} ${error?.errMsg || ''}`)
}

async function readLatestHomeOccurrence(scope) {
  try {
    // Use the same range and order as the occurrence timeline, without migrating or signing records.
    const { data: [row] } = await db.collection('moments')
      .where({ ...scope, momentDate: _.gte('1970-01-01').and(_.lte(todayKey())) })
      .orderBy('momentDate', 'desc').orderBy('createdAt', 'desc').orderBy('_id', 'desc')
      .field({ _id: true, momentDate: true }).limit(1).get()
    if (typeof row?._id === 'string' && row._id && typeof row.momentDate === 'string' &&
        Number.isFinite(dateKeyEpoch(row.momentDate))) {
      return { id: row._id, momentDate: row.momentDate }
    }
  } catch (error) {
    console.warn('readLatestHomeOccurrence unavailable', error?.message || error?.errMsg)
  }
}

async function getPublishedMomentPreviews(coupleId, pageSize, memberCouple, skipLatestOccurrence = false) {
  const scope = { coupleId, kind: 'post' }
  // Read BSON Dates first so a concurrent conversion to milliseconds cannot escape both queries.
  const dates = _.gt(new Date(0)).and(_.lt(new Date(MOMENT_TIME_UPPER_BOUND)))
  const timestamps = _.gt(0).and(_.lt(MOMENT_TIME_UPPER_BOUND))
  const readPublication = createdAt => readRecentMomentRows({ ...scope, createdAt }, PUBLICATION_PREVIEW_SORT, pageSize, true)
  let candidates = []
  let occurrenceRead
  try {
    const historical = memberCouple.momentTimeVersion >= MOMENT_TIME_VERSION ? [] : await readPublication(dates)
    const publicationRead = readPublication(timestamps)
    occurrenceRead = skipLatestOccurrence ? Promise.resolve(undefined) : readLatestHomeOccurrence(scope)
    candidates = [...historical, ...await publicationRead]
  } catch (error) {
    if (!isMissingRecentPreviewIndex(error)) throw error
    console.warn('getPublishedMomentPreviews missing index', error.message)
  }
  if (candidates.length && candidates.every(row => momentTimestamp(row.createdAt) !== undefined)) {
    // A concurrent timeline migration can return the same row in both storage formats.
    const unique = [...new Map(candidates.map(row => [row._id, row])).values()]
    unique.sort((a, b) => momentTimestamp(b.createdAt) - momentTimestamp(a.createdAt) ||
      (a._id < b._id ? 1 : a._id > b._id ? -1 : 0))
    const [preview, latestOccurrence] = await Promise.all([
      formatRecentMomentPreviews(unique.slice(0, pageSize), true, coupleId), occurrenceRead,
    ])
    return { ...preview, recentPreviewOrder: 'published', ...(latestOccurrence ? { latestOccurrence } : {}) }
  }
  const rows = await readRecentMomentRows(scope, OCCURRENCE_PREVIEW_SORT, pageSize, true)
  return { ...await formatRecentMomentPreviews(rows, true, coupleId), recentPreviewOrder: 'occurred' }
}

function capsulePreviewState(row) {
  const { mood, unlockDate } = row
  return { ...(mood !== undefined && { mood }),
    ...(unlockDate && { unlockDate, capsuleLocked: false, capsuleUnlocked: true }) }
}

const CAPSULE_PREVIEW_FIELDS = { unlockDate: true, mood: true }
const MOMENT_TEXT_FIELDS = { _id: true, momentDate: true, createdAt: true, content: true }
const SEARCH_LIST_FIELDS = {
  _id: true, kind: true, momentDate: true, createdAt: true, time: true, sortAt: true,
  content: true, authorRole: true, tag: true, location: true, images: true, imagePreviews: true,
  livePhotos: true, videoCover: true, videos: true, voices: true,
}

function momentTextPreview({ _id, id = _id, momentDate, content }) {
  return {
    id, momentDate,
    content: typeof content === 'string' ? Array.from(content.trim().replace(/\s+/g, ' ')).slice(0, 49).join('') : '',
  }
}

function timelineVersionOf(couple) {
  return integerOr(couple?.timelineVersion, 0)
}

const MAP_EDIT_HISTORY_LIMIT = 16

function mapEditHistory(couple) {
  const history = couple.mapContentEdits
  if (!Array.isArray(history) || history.length > MAP_EDIT_HISTORY_LIMIT || !history.length) return []
  const version = timelineVersionOf(couple)
  return history.every((entry, index) => entry?.version === version - history.length + index + 1 &&
    (entry.id === null || (typeof entry.id === 'string' && entry.id.length > 0 && typeof entry.content === 'string' &&
      typeof entry.date === 'string'))) ? history : []
}

async function queryMomentsPage(openid, payload, withKeyword) {
  const { coupleId, limit = 20, skip = 0, dayMemoryDate } = payload
  const today = todayKey()
  const sameDay = matchesExpectedDate(payload.expectedDate, today)
  const { role, couple: memberCouple } = await requireMember(openid, coupleId)
  const { cursor } = payload
  // A null cursor opts in from the first page; omission keeps the offset contract.
  const useCursor = cursor !== undefined
  const pageSize = integerOr(limit, 20, 1, 50)
  const offset = integerOr(skip, 0)
  const recentPreview = !withKeyword && !useCursor && offset === 0 && payload.recentPreview === true
  // Publication order is only available for the unfiltered home preview.
  if (recentPreview && payload.recentPreviewOrder === 'published' && Object.keys(payload).every(key =>
    ['coupleId', 'limit', 'skip', 'recentPreview', 'recentPreviewOrder', 'expectedDate', 'skipLatestOccurrence'].includes(key))) {
    return getPublishedMomentPreviews(coupleId, pageSize, memberCouple, payload.skipLatestOccurrence === true)
  }
  const exactDay = !withKeyword && dayMemoryDate !== undefined
  if (exactDay) {
    if (typeof dayMemoryDate !== 'string') throw new Error('回忆日期格式不正确')
    assertValidDateKey(dayMemoryDate, '回忆日期')
  }
  let couple = await ensureMomentDates(coupleId, memberCouple)
  if (exactDay || useCursor) couple = await ensureMomentTimes(coupleId, couple)
  if (exactDay) {
    const timelineVersion = timelineVersionOf(couple)
    const changed = () => ({ matchedDate: dayMemoryDate, timelineVersion, timelineChanged: true, items: [], hasMore: false })
    if (payload.dayMemoryCursor && Number.isInteger(payload.expectedTimelineVersion) &&
        payload.expectedTimelineVersion !== timelineVersion) return changed()
    const dayLimit = 40
    let where = { coupleId, kind: 'post', momentDate: dayMemoryDate, ...momentStampWhere(payload) }
    if (payload.dayMemoryCursor) {
      const { momentDate, createdAt, id } = payload.dayMemoryCursor
      if (momentDate !== dayMemoryDate || !Number.isFinite(createdAt) || typeof id !== 'string' || !id) {
        throw new Error('回忆分页位置无效')
      }
      where = _.and([where, momentTimeRange({ createdAt, id }, 'lt')])
    }
    if (!couple.hasCapsules && !payload.capsuleOnly) where = _.and([where, { unlockDate: _.exists(false) }])
    const includeVoice = payload.dayMemoryIncludeVoice === true
    const includeCover = payload.dayMemoryIncludeCover === true
    const { data } = await db.collection('moments')
      .where(where)
      .orderBy('momentDate', 'desc').orderBy('createdAt', 'desc').orderBy('_id', 'desc')
      .field({ ...MOMENT_TEXT_FIELDS, authorRole: true, images: true, livePhotos: true, videos: true,
        ...((couple.hasCapsules || payload.capsuleOnly) && { unlockDate: true, authorOpenid: true, kind: true, tag: true }),
        ...((couple.hasMomentMood || couple.hasCapsules || payload.mood || payload.capsuleOnly) && { mood: true }),
        ...(includeVoice ? { 'voices.fileID': true } : {}),
        ...(includeCover ? { 'imagePreviews.image': true, 'imagePreviews.fileID': true, videoCover: true } : {}) })
      .limit(dayLimit + 1).get()
    const rows = data.slice(0, dayLimit).map(row => maskLockedCapsule(row, today))
    const covers = includeCover ? rows.map(pickCoverFileID) : []
    const urls = covers.length ? await resolveFileUrls(covers, 3000) : {}
    // Cover signing is part of this snapshot. Discard it if the timeline changed while signing.
    if (timelineVersion !== integerOr(await readCoupleVersion(coupleId, 'timelineVersion'), 0)) return changed()
    const last = data[dayLimit - 1]
    const hasMore = data.length > dayLimit
    return {
      matchedDate: dayMemoryDate,
      timelineVersion,
      hasMore,
      ...(hasMore ? { nextCursor: momentCursor(last) } : {}),
      items: rows.map((row, index) => {
        if (row.capsuleLocked) return row
        const source = covers[index]
        const coverUrl = typeof source === 'string' && source.startsWith('cloud://') ? urls[source] : source
        return {
          ...momentTextPreview(row), ...capsulePreviewState(row),
          ...(row.authorRole === 'A' || row.authorRole === 'B' ? { authorRole: row.authorRole } : {}),
          ...(Array.isArray(row.images) && row.images.length ? { hasPhoto: true } : {}),
          ...(Array.isArray(row.livePhotos) && row.livePhotos.length ? { hasLive: true } : {}),
          ...(Array.isArray(row.videos) && row.videos.length ? { hasVideo: true } : {}),
          ...(includeVoice && Array.isArray(row.voices) && row.voices.some(voice => voice?.fileID) ? { hasVoice: true } : {}),
          ...(typeof coverUrl === 'string' && /^https?:\/\/[^/\s][^\s]*$/i.test(coverUrl) ? { coverUrl } : {}),
        }
      }),
    }
  }
  const queryFilters = { ...payload, keyword: withKeyword ? payload.keyword : '' }
  const filters = momentQueryWhere(queryFilters, openid, couple, role)
  const where = (couple.hasCapsules || payload.capsuleOnly) && (withKeyword || filtersUsePrivateMomentFields(queryFilters))
    ? visibleCapsuleWhere(filters, today) : filters
  if (MEDIA_FILTER_ARRAYS.has(payload.mediaFilter)) {
    // The first page still uses the legacy attachment predicate chosen above.
    couple = await ensureMomentQueryFields(coupleId, couple, MOMENT_QUERY_VERSION)
  } else if (payload.locationKey || MEDIA_FILTER_FIELDS.has(payload.mediaFilter)) {
    couple = await ensureMomentQueryFields(coupleId, couple)
  }
  const timelineVersion = timelineVersionOf(couple)
  const { expectedTimelineVersion } = payload
  if (cursor === null && expectedTimelineVersion === timelineVersion &&
      (sameDay || (!couple.hasCapsules && !payload.capsuleOnly && !payload.mood))) {
    return { items: [], hasMore: false, timelineVersion, timelineUnchanged: true }
  }
  if (cursor && Number.isInteger(expectedTimelineVersion) && expectedTimelineVersion !== timelineVersion) {
    return { items: [], hasMore: false, timelineVersion, timelineChanged: true }
  }
  if (recentPreview) {
    return formatRecentMomentPreviews(await readRecentMomentRows(where, OCCURRENCE_PREVIEW_SORT, pageSize))
  }

  let pageWhere = where
  if (useCursor && cursor !== null) {
    const { momentDate, createdAt, id } = cursor || {}
    if (typeof momentDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(momentDate) ||
        !Number.isFinite(createdAt) || typeof id !== 'string' || !id) {
      throw new Error('回忆分页位置无效')
    }
    // Use the saved sort keys even if the boundary record has since been deleted.
    pageWhere = momentOrderRange(where, { momentDate, createdAt, id }, 'lt')
  }
  const photoAlbum = payload.photoAlbum === true && payload.mediaFilter === 'image'
  const searchListProjection = withKeyword && payload.searchListProjection === true
  const timelineListProjection = !withKeyword && useCursor && payload.timelineListProjection === true &&
    !photoAlbum && payload.recapPreview !== true
  const reelProjection = payload.reelProjection === true && !photoAlbum && payload.recapPreview !== true &&
    !timelineListProjection && !searchListProjection
  // A concurrent first capsule must not enter a page whose legacy projection omits its unlock date.
  if (!couple.hasCapsules && !payload.capsuleOnly && (searchListProjection || timelineListProjection || reelProjection)) {
    pageWhere = _.and([pageWhere, { unlockDate: _.exists(false) }])
  }
  let query = db.collection('moments').where(pageWhere)
    .orderBy('momentDate', 'desc').orderBy('createdAt', 'desc').orderBy('_id', 'desc')
  if (!withKeyword && useCursor && (payload.curatedPreview === true || (payload.locationKey && payload.locationPreview === true))) {
    const curated = payload.curatedPreview === true ? require('./curated') : null
    const { data } = await query.field({ ...MOMENT_TEXT_FIELDS, ...CAPSULE_PREVIEW_FIELDS, authorRole: true, ...curated?.mediaFields,
      ...(curated && { 'location.name': true, 'location.address': true }) }).limit(pageSize + 1).get()
    const last = data[pageSize - 1]
    const hasMore = data.length > pageSize
    return {
      items: data.slice(0, pageSize).map(row => {
        const masked = maskLockedCapsule(row, today)
        if (masked.capsuleLocked) return masked
        const { authorRole } = row
        const preview = { ...momentTextPreview(row), ...capsulePreviewState(masked), ...(curated ? curated.mediaSummary(row) : {}),
          ...(curated && row.location ? { location: row.location } : {}) }
        return authorRole === 'A' || authorRole === 'B' ? { ...preview, authorRole } : preview
      }),
      hasMore,
      nextCursor: hasMore ? momentCursor(last) : null,
    }
  }
  if (!useCursor) query = query.skip(offset)
  const extensionFields = {
    ...((couple.hasCapsules || payload.capsuleOnly) && { unlockDate: true, authorOpenid: true }),
    ...((couple.hasCapsules || couple.hasMomentMood || payload.mood || payload.capsuleOnly) && { mood: true }),
  }
  if (timelineListProjection) query = query.field({ ...SEARCH_LIST_FIELDS, ...extensionFields, systemKind: true, meta: true })
  else if (searchListProjection) query = query.field({ ...SEARCH_LIST_FIELDS, ...extensionFields })
  else if (reelProjection) query = query.field({ ...SEARCH_LIST_FIELDS, ...extensionFields, mood: true })
  const includeTotal = !cursor || payload.includeTotal !== false || (withKeyword && expectedTimelineVersion !== timelineVersion)
  const [countRes, res] = await Promise.all([
    includeTotal ? db.collection('moments').where(where).count() : null,
    query.limit(useCursor ? pageSize + 1 : pageSize).get(),
  ])
  const total = countRes?.total || 0
  const rows = res.data.slice(0, pageSize)
  const raw = rows.map(m => {
    const { _id, ...rest } = m
    return maskLockedCapsule(normalizeMomentFields({ id: _id, ...rest }), today)
  })
  const { year, month } = payload
  // Album tiles resolve thumbnails near the viewport. Keep raw media references for the viewer.
  const recapPreview = payload.recapPreview === true && !withKeyword && cursor === null &&
    Number.isInteger(year) && year >= 1970 && Number.isInteger(month) && month >= 1 && month <= 12
  let items = photoAlbum ? raw : await enrichMomentsList(raw, coupleId, role, couple, {
    skipInteractions: recapPreview || reelProjection,
    reusePreviewUrls: useCursor && !withKeyword && !recapPreview,
    maxPreviews: reelProjection ? 1 : 9,
  })
  if ((searchListProjection || timelineListProjection) && !photoAlbum) {
    // The signed previews and their original fallbacks have already been built.
    for (const item of items) if (!item.capsuleLocked) delete item.imagePreviews
  } else if (reelProjection) {
    items = items.map(item => {
      if (item.capsuleLocked) return item
      return {
        id: item.id,
        momentDate: item.momentDate,
        createdAt: item.createdAt,
        sortAt: item.sortAt,
        content: item.content,
        authorRole: item.authorRole,
        ...(item.tag ? { tag: item.tag } : {}),
        ...(item.mood !== undefined ? { mood: item.mood } : {}),
        ...(item.location ? { location: item.location } : {}),
        ...(item.unlockDate ? { unlockDate: item.unlockDate, capsuleUnlocked: true } : {}),
        coverUrl: item.coverUrl,
        previewImages: item.previewImages,
        ...(item.storedPreviewURLs ? { storedPreviewURLs: item.storedPreviewURLs } : {}),
        ...(item.previewOriginals ? { previewOriginals: item.previewOriginals } : {}),
        hasPhoto: Boolean(item.images?.length || item.livePhotos?.length),
        images: item.images?.length ? [item.images[0]] : [],
        ...(item.livePhotos?.length ? { livePhotos: [item.livePhotos[0]] } : {}),
        ...(item.videoCover ? { videoCover: item.videoCover } : {}),
        ...(item.videos?.length ? { videos: [item.videos[0]] } : {}),
        ...(item.voices?.length ? { voices: [item.voices[0]] } : {}),
      }
    })
  }
  if (!useCursor) return { items, total, hasMore: offset + items.length < total }

  // Validate after both the row query and any signing or interaction reads.
  if (timelineVersion !== integerOr(await readCoupleVersion(coupleId, 'timelineVersion'), 0)) {
    return { items: [], hasMore: false, timelineVersion, timelineChanged: true }
  }
  const hasMore = res.data.length > pageSize
  const last = rows[rows.length - 1]
  return {
    items,
    ...(includeTotal ? { total } : {}),
    hasMore,
    nextCursor: hasMore ? momentCursor(last) : null,
    timelineVersion,
  }
}

async function mapWithReadConcurrency(items, read) {
  const results = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await read(items[index])
    }
  }))
  return results
}

async function listRandomOldMomentPreviews(openid, { coupleId, today, limit, excludeIds, mood, capsuleOnly }) {
  const { couple } = await requireMember(openid, coupleId)
  await ensureMomentDates(coupleId, couple)
  const cutoff = typeof today === 'string' && Number.isFinite(dateKeyEpoch(today)) ? today : todayKey()
  const size = integerOr(limit, 3, 1, 6)
  const serverToday = todayKey()
  const history = { coupleId, kind: 'post', momentDate: _.gte('1970-01-01').and(_.lt(cutoff)),
    ...momentStampWhere({ mood, capsuleOnly }) }
  const moments = db.collection('moments')
  const excluded = Array.isArray(excludeIds)
    ? [...new Set(excludeIds.filter(id => typeof id === 'string' && id.length > 0 && id.length <= 160))].slice(0, 100)
    : []
  const visibleHistory = visibleCapsuleWhere(history, serverToday)
  const where = excluded.length
    ? visibleCapsuleWhere({ ...history, _id: _.nin(excluded) }, serverToday) : visibleHistory
  const [count, remaining] = await Promise.all([
    moments.where(visibleHistory).count(),
    excluded.length ? moments.where(where).count() : null,
  ])
  assertReadSucceeded(count, 'moments')
  if (remaining) assertReadSucceeded(remaining, 'moments')
  const { total } = count
  const eligible = remaining?.total ?? total
  if (!eligible) return { items: [], total, remaining: 0 }

  let rows
  if (eligible <= size) {
    rows = await readRecentMomentRows(where, OCCURRENCE_PREVIEW_SORT, size)
  } else {
    // Perform a partial shuffle without allocating an array of all historical offsets.
    const swapped = new Map()
    const offsets = Array.from({ length: size }, (_, draw) => {
      const end = eligible - draw - 1
      const pick = crypto.randomInt(end + 1)
      const offset = swapped.get(pick) ?? pick
      swapped.set(pick, swapped.get(end) ?? end)
      return offset
    })
    const samples = await mapWithReadConcurrency(offsets, offset =>
      readRecentMomentRows(where, OCCURRENCE_PREVIEW_SORT, 1, false, offset))
    rows = [...new Map(samples.flat().map(row => [row._id, row])).values()]
  }
  rows = rows.filter(row => !isLockedCapsule(row, serverToday))
  return { ...await formatRecentMomentPreviews(rows), total, remaining: Math.max(0, eligible - rows.length) }
}

async function listMoments(openid, payload = {}) {
  if (payload.randomOldPreview === true) return listRandomOldMomentPreviews(openid, payload)
  return queryMomentsPage(openid, payload, false)
}

async function searchMoments(openid, payload = {}) {
  const { keyword } = payload
  const text = typeof keyword === 'string' ? keyword.trim() : ''
  if (!text) return { items: [], total: 0, hasMore: false }
  return queryMomentsPage(openid, { ...payload, keyword: text }, true)
}

const ON_THIS_DAY_PAGE_SIZE = 8

async function getOnThisDayPage(payload, couple, today) {
  const { coupleId, cursor, expectedTimelineVersion, historyMonthDay } = payload
  if (historyMonthDay !== undefined && (typeof historyMonthDay !== 'string' ||
      !Number.isFinite(dateKeyEpoch(`2000-${historyMonthDay}`)))) throw new Error('回忆月日无效')
  const monthScope = historyMonthDay ? { historyMonthDay } : {}
  const timelineVersion = timelineVersionOf(couple)
  const changed = () => ({ date: today, ...monthScope, items: [], nextCursor: null, timelineVersion, changed: true })
  if (payload.date !== today || (cursor && expectedTimelineVersion !== timelineVersion)) return changed()
  const md = historyMonthDay || today.slice(5)
  const todayYear = Number(today.slice(0, 4))
  const startYear = Number.isFinite(dateKeyEpoch(couple.startDate)) ? Number(couple.startDate.slice(0, 4)) : 1970
  const firstYear = Math.min(startYear, 1970)
  const useDatePattern = todayYear - firstYear > 100
  const candidateDates = []
  if (!useDatePattern) {
    for (let year = firstYear; year < todayYear; year++) {
      const date = `${String(year).padStart(4, '0')}-${md}`
      if (Number.isFinite(dateKeyEpoch(date))) candidateDates.push(date)
    }
  }
  const scope = useDatePattern
    ? _.and([{ coupleId, kind: 'post', momentDate: db.RegExp({ regexp: `^\\d{4}-${md}$`, options: '' }) },
      { momentDate: _.lt(`${todayYear}-01-01`) }])
    : { coupleId, kind: 'post', momentDate: _.in(candidateDates) }
  if (cursor && (!Number.isFinite(dateKeyEpoch(cursor.momentDate)) || cursor.momentDate.slice(5) !== md ||
      cursor.momentDate.slice(0, 4) >= today.slice(0, 4) || !Number.isFinite(cursor.createdAt) || typeof cursor.id !== 'string' || !cursor.id)) {
    throw new Error('那年今日分页位置无效')
  }
  if (!useDatePattern && !candidateDates.length) return { date: today, timelineVersion, ...monthScope, items: [], nextCursor: null }
  const agg = _.aggregate
  const array = field => agg.cond([agg.isArray(field), field, []])
  const first = field => agg.arrayElemAt([array(field), 0])
  const rows = await aggregationRows(db.collection('moments').aggregate()
    .match(cursor ? momentOrderRange(scope, cursor, 'lt') : scope)
    .sort({ momentDate: -1, createdAt: -1, _id: -1 }).limit(ON_THIS_DAY_PAGE_SIZE + 1)
    .project({
      _id: 1, momentDate: 1, createdAt: 1, unlockDate: 1, mood: 1,
      content: agg.substrCP([agg.ifNull(['$content', '']), 0, 49]),
      authorRole: 1,
      firstImage: agg.ifNull([first('$images'), '']),
      stored: agg.arrayElemAt([agg.filter({
        input: array('$imagePreviews'), as: 'preview', cond: agg.eq(['$$preview.image', first('$images')]),
      }), 0]),
      live: agg.gt([agg.size(array('$livePhotos')), 0]),
      liveCover: agg.let({ vars: { photo: first('$livePhotos') }, in: agg.ifNull(['$$photo.cover', '']) }),
      video: agg.gt([agg.size(array('$videos')), 0]),
      videoCover: 1,
      hasVoice: agg.gt([agg.size(agg.filter({
        input: array('$voices'), as: 'voice',
        cond: agg.cond([
          agg.eq([{ $type: '$$voice.fileID' }, 'string']),
          agg.neq([{ $trim: { input: '$$voice.fileID' } }, '']), false,
        ]),
      })), 0]),
    }))
  const page = rows.slice(0, ON_THIS_DAY_PAGE_SIZE)
  const masked = page.map(row => maskLockedCapsule(row, today))
  const covers = masked.map(row => row.stored?.fileID || row.firstImage || row.liveCover || row.videoCover || '')
  const urls = await resolveFileUrls(covers, 3000)
  if (today !== todayKey() || timelineVersion !== integerOr(await readCoupleVersion(coupleId, 'timelineVersion'), 0)) {
    return changed()
  }
  return {
    date: today, timelineVersion, ...monthScope,
    nextCursor: rows.length > page.length ? momentCursor(page[page.length - 1]) : null,
    items: masked.map((row, index) => {
      if (row.capsuleLocked) return row
      const cover = covers[index]
      const stored = row.firstImage && row.stored?.fileID === cover && cover !== row.firstImage
      const usableStored = stored && (!cover.startsWith('cloud://') || urls[cover])
      return {
        ...momentTextPreview(row), ...capsulePreviewState(row), coverUrl: urls[cover] || (stored && !usableStored ? row.firstImage : cover),
        hasPhoto: Boolean(row.firstImage), hasLive: row.live, hasVideo: row.video,
        ...(row.authorRole === 'A' || row.authorRole === 'B' ? { authorRole: row.authorRole } : {}),
        ...(row.hasVoice === true ? { hasVoice: true } : {}),
        hasVideoCover: Boolean(cover && row.video && !row.firstImage && !row.liveCover),
        ...(usableStored ? { coverOriginal: row.firstImage } : {}),
      }
    }),
  }
}

async function getOnThisDay(openid, payload = {}) {
  const { coupleId } = payload
  const { role, couple } = await requireMember(openid, coupleId)
  const datedCouple = await ensureMomentDates(coupleId, couple)
  if (payload.historyPreview === true) {
    const orderedCouple = await ensureMomentTimes(coupleId, datedCouple)
    return getOnThisDayPage(payload, orderedCouple, todayKey())
  }
  const today = todayKey()
  const md = today.slice(5)
  const moments = await getAllByWhere('moments', {
    coupleId, kind: 'post',
    momentDate: db.RegExp({ regexp: `^[0-9]{4}-${md}$`, options: '' }),
  }, { orderBy: [['momentDate', 'desc'], ['createdAt', 'desc']] })
  const filtered = moments
    .filter(m => {
      if (m.kind === 'system') return false
      const norm = normalizeMomentFields(m)
      const parts = norm.momentDate.split('-')
      const key = `${parts[1]}-${parts[2]}`
      return key === md
        && Number(parts[0]) < Number(today.slice(0, 4))
    })
    .map(m => {
      const { _id, ...rest } = m
      return maskLockedCapsule(normalizeMomentFields({ id: _id, ...rest }), today)
    })
  const items = await enrichMomentsList(filtered, coupleId, role, datedCouple)
  return items
}

function readMomentCalendarRows(where, field, orderBy) {
  return getAllByWhere('moments', where, { field, orderBy })
}

async function getCapsuleSummary(openid, { coupleId }) {
  await requireMember(openid, coupleId)
  const today = todayKey()
  const rows = await readMomentCalendarRows({ coupleId, kind: 'post', unlockDate: _.gte(today) },
    { unlockDate: true, authorRole: true, createdAt: true },
    [['momentDate', 'desc'], ['createdAt', 'desc'], ['_id', 'desc']])
  let lockedCount = 0
  let nextLocked = null
  const unlockedToday = []
  for (const row of rows) {
    const { _id: id, unlockDate, authorRole, createdAt } = row
    if (typeof unlockDate !== 'string' || unlockDate < today) continue
    const summary = { id, unlockDate, authorRole, createdAt: momentTimestamp(createdAt) ?? 0 }
    if (unlockDate === today) unlockedToday.push(summary)
    if (unlockDate <= today) continue
    lockedCount++
    if (!nextLocked || unlockDate < nextLocked.unlockDate) {
      nextLocked = { ...summary, daysLeft: capsuleDaysLeft(unlockDate, today) }
    }
  }
  return { lockedCount, nextLocked, unlockedToday }
}

async function getYearHeatmap(openid, { coupleId, year = Number(todayKey().slice(0, 4)) }) {
  const { couple } = await requireMember(openid, coupleId)
  if (!Number.isInteger(year) || year < 1970 || year > 2100) throw new Error('年份须在 1970 至 2100 之间')
  const [rows, anniversaries] = await Promise.all([
    ensureMomentDates(coupleId, couple).then(() => readMomentCalendarRows({ coupleId, kind: 'post',
      momentDate: _.gte(`${year}-01-01`).and(_.lte(`${year}-12-31`)),
    }, { _id: true, momentDate: true })),
    getAllByWhere('anniversaries', { coupleId }, { field: { date: true, title: true, yearly: true } }).catch(error => {
      if (isAnniversaryCollectionMissing(error)) return []
      throw error
    }),
  ])
  const counts = new Map()
  const titles = new Map()
  for (const row of rows) counts.set(row.momentDate, (counts.get(row.momentDate) || 0) + 1)
  for (const record of anniversaries.sort(compareAnniversaryDateAndId)) {
    if (!Number.isFinite(dateKeyEpoch(record.date))) continue
    const [originalYear, month, day] = record.date.split('-').map(Number)
    if (originalYear > year || (record.yearly === false && originalYear !== year)) continue
    const epoch = Date.UTC(year, month - 1, Math.min(day, new Date(Date.UTC(year, month, 0)).getUTCDate()))
    const date = new Date(epoch).toISOString().slice(0, 10)
    if (!titles.has(date)) titles.set(date, record.title)
  }
  let previous = ''
  let streak = 0
  let longestStreak = 0
  const days = [...new Set([...counts.keys(), ...titles.keys()])].sort().map(date => {
    const count = counts.get(date) || 0
    if (count) {
      streak = previous === prevDayKey(date) ? streak + 1 : 1
      longestStreak = Math.max(longestStreak, streak)
      previous = date
    }
    const level = count >= 5 ? 4 : count >= 3 ? 3 : count
    return { date, count, level, ...(titles.has(date) && { anniversaryTitle: titles.get(date) }) }
  })
  return { year, totalMoments: rows.length, activeDays: counts.size, longestStreak, days }
}

async function getMomentsStats(openid, payload = {}) {
  const { coupleId, year, month } = payload
  const y = year === undefined ? Number(todayKey().slice(0, 4)) : year
  const m = month
  if (!Number.isInteger(y) || y < 1 || y > 9999 ||
      (m !== undefined && (!Number.isInteger(m) || m < 1 || m > 12))) throw new Error('请选择有效年月')
  const { couple: memberCouple } = await requireMember(openid, coupleId)
  const couple = await ensureMomentDates(coupleId, memberCouple)
  if (payload.recapOldestYear === true) {
    const { data } = await db.collection('moments').where({ coupleId, kind: 'post', momentDate: _.gte('1970-01-01') })
      .orderBy('momentDate', 'asc').limit(1).field({ momentDate: true }).get()
    const year = Number(data[0]?.momentDate?.slice(0, 4))
    return { oldestYear: Number.isInteger(year) && year >= 1970 ? year : null }
  }
  const isMonth = m !== undefined
  const includeSameDay = payload.recapSameDay === true && isMonth
  const prepareCandidates = payload.recapPrepareSameDay === true && isMonth
  const yearKey = String(y).padStart(4, '0')
  const prefix = isMonth ? `${yearKey}-${String(m).padStart(2, '0')}` : yearKey
  const scope = { coupleId, kind: 'post', momentDate: _.gte(`${prefix}-`).and(_.lt(`${prefix}-\uffff`)) }
  const version = timelineVersionOf(couple)
  const versionIsCurrent = async () => version === integerOr(await readCoupleVersion(coupleId, 'timelineVersion'), 0)
  const { recapCandidates } = payload
  if (includeSameDay && recapCandidates !== undefined) {
    const changed = { year: y, month: m, recapCandidatesChanged: true, sameDayStatus: 'incomplete' }
    if (recapCandidates?.version !== version || recapCandidates?.month !== prefix) return changed
    const { pairs } = recapCandidates
    if (!Array.isArray(pairs) || pairs.length > 31 || pairs.some((pair, i) =>
      !Array.isArray(pair) || pair.length !== 3 || typeof pair[0] !== 'string' ||
      !pair[0].startsWith(`${prefix}-`) || !Number.isFinite(dateKeyEpoch(pair[0])) ||
      (i > 0 && pairs[i - 1][0] <= pair[0]) || pair[1] === pair[2] ||
      pair.slice(1).some(id => typeof id !== 'string' || !id))) return changed
    const previews = await readRecapSameDay(scope, pairs)
    if (!await versionIsCurrent()) return changed
    return { year: y, month: m, ...previews }
  }
  const includePlaces = isMonth && payload.recapPlaces === true
  const field = { _id: true, kind: true, momentDate: true, createdAt: true, authorRole: true, tag: true,
    unlockDate: true, 'location.latitude': true, 'location.longitude': true, 'location.name': true }
  // The one-step same-day recap retains its original ID pagination within the month range.
  const moments = includeSameDay ? await getAllByWhere('moments', scope, { field }) : []
  if (!includeSameDay) {
    const collection = db.collection('moments')
    const canonical = couple.momentTimeVersion >= MOMENT_TIME_VERSION
    let boundary = null
    for (;;) {
      const where = boundary && canonical ? momentOrderRange(scope, boundary, 'lt') : scope
      let query = collection.where(where).orderBy('momentDate', 'desc').orderBy('createdAt', 'desc').orderBy('_id', 'desc')
      if (!canonical && moments.length) query = query.skip(moments.length)
      const { data } = await query.field(field).limit(QUERY_BATCH_SIZE).get()
      moments.push(...data)
      if (data.length < QUERY_BATCH_SIZE) break
      boundary = momentCursor(data[data.length - 1])
    }
    // Preserve the response order of historical place groups.
    moments.sort((a, b) => a._id < b._id ? -1 : a._id > b._id ? 1 : 0)
  }
  let list = moments.filter(doc => doc.kind !== 'system')
  if (m >= 1 && m <= 12) {
    list = list.filter(doc => {
      const norm = normalizeMomentFields(doc)
      const parts = norm.momentDate.split('-')
      return Number(parts[0]) === y && Number(parts[1]) === m
    })
  } else {
    list = list.filter(doc => {
      const norm = normalizeMomentFields(doc)
      return Number(norm.momentDate.split('-')[0]) === y
    })
  }
  const tagCount = Object.fromEntries(MOMENT_TAGS.map(tag => [tag, 0]))
  const places = new Set()
  const historicalLocations = new Map()
  const sameDay = new Map()
  const recordedDayCounts = new Map()
  let countA = 0
  let countB = 0
  const today = todayKey()
  for (const doc of list) {
    if (doc.authorRole === 'A') countA += 1
    else countB += 1
    const date = doc.momentDate
    if (isMonth && Number.isFinite(dateKeyEpoch(date))) {
      recordedDayCounts.set(date, (recordedDayCounts.get(date) || 0) + 1)
      if ((includeSameDay || prepareCandidates) && doc._id && (doc.authorRole === 'A' || doc.authorRole === 'B')) {
        const day = sameDay.get(date) || {}
        const previous = day[doc.authorRole]
        if (!previous || compareMomentOrder(doc, previous) < 0) day[doc.authorRole] = doc
        sameDay.set(date, day)
      }
    }
    tagCount[normalizeMomentTag(doc.tag)] += 1
    const locationKey = momentLocationKey(maskLockedCapsule(doc, today).location)
    if (locationKey) {
      places.add(locationKey)
      if (includePlaces && locationKey.startsWith('name:')) {
        historicalLocations.set(locationKey, (historicalLocations.get(locationKey) || 0) + 1)
      }
    }
  }
  const topTag =
    Object.entries(tagCount)
      .filter(([k]) => k)
      .filter(([, count]) => count > 0)
      .sort((a, b) => b[1] - a[1])[0]?.[0] || ''
  const pairs = [...sameDay.entries()]
    .filter(([, { A, B }]) => A && B && A._id !== B._id)
    .sort(([left], [right]) => right.localeCompare(left))
    .map(([date, { A, B }]) => [date, A._id, B._id])
  const previews = includeSameDay ? await readRecapSameDay(scope, pairs) : {}
  const current = !(includeSameDay || prepareCandidates) || await versionIsCurrent()
  return {
    year: y,
    month: m || 0,
    total: list.length,
    countA,
    countB,
    placeCount: places.size,
    ...(includePlaces ? {
      mappedPlaceCount: places.size - historicalLocations.size,
      historicalPlaces: [...historicalLocations].map(([key, count]) => ({ key, name: key.slice(5), count })),
    } : {}),
    topTag,
    ...(isMonth ? { recordedDays: [...recordedDayCounts.entries()]
      .sort(([left], [right]) => right.localeCompare(left))
      .map(([date, count]) => ({ date, count })) } : {}),
    ...(includeSameDay ? current ? previews : { sameDayStatus: 'incomplete' } : {}),
    ...(prepareCandidates && (current ? { recapCandidates: { version, month: prefix, pairs } } : { recapCandidatesChanged: true })),
  }
}

async function readRecapSameDay(scope, pairs) {
  const incomplete = { sameDayStatus: 'incomplete' }
  const ids = pairs.flatMap(([, a, b]) => [a, b])
  const byId = new Map()
  try {
    const batches = Array.from({ length: Math.ceil(ids.length / 20) }, (_, i) => ids.slice(i * 20, (i + 1) * 20))
    const pages = await mapWithReadConcurrency(batches, async batch => {
      const { data } = await db.collection('moments').where({ ...scope, _id: _.in(batch) })
        .field({ ...MOMENT_TEXT_FIELDS, unlockDate: true, authorRole: true }).limit(batch.length).get()
      return data
    })
    for (const doc of pages.flat()) byId.set(doc._id, doc)
  } catch (error) {
    console.warn('getMomentsStats same-day previews', error.message)
    return incomplete
  }
  const sameDay = []
  const today = todayKey()
  for (const [date, idA, idB] of pairs) {
    const a = byId.get(idA)
    const b = byId.get(idB)
    if (a?.momentDate !== date || a.authorRole !== 'A' || b?.momentDate !== date || b.authorRole !== 'B') return incomplete
    sameDay.push({ date, a: momentTextPreview(maskLockedCapsule(a, today)), b: momentTextPreview(maskLockedCapsule(b, today)) })
  }
  return { sameDayStatus: 'complete', sameDay }
}

const TIMELINE_SUMMARY_CACHE_LIMIT = 64
const TIMELINE_SUMMARY_CACHE_MS = 60_000
const timelineSummaryCache = new Map()

function readTimelineSummary(key) {
  const entry = timelineSummaryCache.get(key)
  if (!entry) return
  timelineSummaryCache.delete(key)
  if (entry.expiresAt <= Date.now()) return
  timelineSummaryCache.set(key, entry)
  return JSON.parse(entry.body)
}

function storeTimelineSummary(key, result) {
  timelineSummaryCache.delete(key)
  if (timelineSummaryCache.size >= TIMELINE_SUMMARY_CACHE_LIMIT) {
    timelineSummaryCache.delete(timelineSummaryCache.keys().next().value)
  }
  timelineSummaryCache.set(key, { body: JSON.stringify(result), expiresAt: Date.now() + TIMELINE_SUMMARY_CACHE_MS })
}

async function listMomentCollections(openid, payload = {}) {
  const { coupleId, expectedTimelineVersion, versioned, placeAliases, coverSources } = payload
  const today = todayKey()
  const sameDay = matchesExpectedDate(payload.expectedDate, today)
  let { couple } = await requireMember(openid, coupleId)
  if (versioned !== true) {
    return aggregateMomentCollections(coupleId, placeAliases === true, coverSources === true, couple.momentOrderVersion === MOMENT_ORDER_VERSION, today)
  }
  let timelineVersion = timelineVersionOf(couple)
  if (expectedTimelineVersion === timelineVersion && (!couple.hasCapsules || sameDay)) return { timelineVersion, timelineUnchanged: true }
  for (let attempt = 0; attempt < 2; attempt++) {
    // Collection summaries contain only cover IDs. The cover endpoint resolves them separately.
    const canonicalOrder = couple.momentOrderVersion === MOMENT_ORDER_VERSION
    const key = JSON.stringify(['collections', coupleId, timelineVersion, placeAliases === true, coverSources === true,
      canonicalOrder, couple.hasCapsules ? today : null])
    const cached = readTimelineSummary(key)
    if (cached) return cached
    const result = await aggregateMomentCollections(coupleId, placeAliases === true, coverSources === true, canonicalOrder, today)
    const { couple: latestCouple } = await requireMember(openid, coupleId)
    const latest = timelineVersionOf(latestCouple)
    if (latest === timelineVersion && canonicalOrder === (latestCouple.momentOrderVersion === MOMENT_ORDER_VERSION)) {
      const response = { ...result, timelineVersion }
      storeTimelineSummary(key, response)
      return response
    }
    couple = latestCouple
    timelineVersion = latest
  }
  throw new Error('合辑有更新，请重试')
}

async function aggregateMomentCollections(coupleId, includeAliases, coverSources, canonicalOrder, today) {
  const scope = { coupleId, kind: 'post' }
  const moments = await getAllByWhere('moments', scope, { field: {
    tag: true, momentDate: true, createdAt: true, unlockDate: true, ...(!canonicalOrder ? { sortAt: true, time: true } : {}),
    ...(coverSources ? { hasImage: true, hasText: true } : {}),
    'location.latitude': true, 'location.longitude': true, 'location.name': true, 'location.address': true,
  } })
  async function matchingIds(ids, condition) {
    const batches = []
    for (let start = 0; start < ids.length; start += QUERY_BATCH_SIZE) {
      batches.push(ids.slice(start, start + QUERY_BATCH_SIZE))
    }
    const results = await mapWithReadConcurrency(batches, async batch => {
      const { data } = await db.collection('moments').where(_.and([{ ...scope, _id: _.in(batch) }, condition]))
        .field({ _id: true }).limit(batch.length).get()
      return data.map(row => row._id)
    })
    return new Set(results.flat())
  }
  // Older posts may predate the flags. Read only matching IDs without migrating posts.
  const visibleMoments = moments.filter(doc => !isLockedCapsule(doc, today))
  const legacyIds = coverSources ? visibleMoments.filter(doc => typeof doc.hasImage !== 'boolean').map(doc => doc._id) : []
  const legacyPhotos = legacyIds.length ? await matchingIds(legacyIds,
    _.or([{ 'images.0': _.exists(true) }, { 'livePhotos.0.cover': _.exists(true) }])) : new Set()
  const byTag = new Map()
  const byPlace = new Map()
  const unknownText = new Map()
  function includeText(group, doc) {
    if (!group.text || compareMomentOrder(doc, group.text) < 0) group.text = doc
  }
  function include(groups, key, doc) {
    let group = groups.get(key)
    if (!group) {
      group = { count: 0, latest: doc }
      groups.set(key, group)
    }
    group.count++
    if (compareMomentOrder(doc, group.latest) < 0) group.latest = doc
    if (coverSources) {
      if ((doc.hasImage === true || legacyPhotos.has(doc._id)) && (!group.photo || compareMomentOrder(doc, group.photo) < 0)) group.photo = doc
      if (doc.hasText === true) includeText(group, doc)
      if (typeof doc.hasText !== 'boolean') {
        if (!unknownText.has(doc._id)) unknownText.set(doc._id, { doc, groups: [] })
        unknownText.get(doc._id).groups.push(group)
      }
    }
    return group
  }
  for (const doc of visibleMoments) {
    if (doc.tag) include(byTag, doc.tag, doc)
    const key = momentLocationKey(doc.location)
    if (!key) continue
    const group = include(byPlace, key, doc)
    const alias = typeof doc.location.name === 'string' ? doc.location.name.trim() : ''
    if (includeAliases && alias) (group.aliases ||= new Set()).add(alias)
  }
  const needsText = group => !group.photo && group.count > 1
  const candidateIds = [...unknownText].filter(([, { groups }]) => groups.some(needsText)).map(([id]) => id)
  if (candidateIds.length) {
    const written = await matchingIds(candidateIds, { content: db.RegExp({ regexp: '\\S', options: '' }) })
    for (const id of written) {
      const { doc, groups } = unknownText.get(id)
      for (const group of groups) {
        if (needsText(group)) includeText(group, doc)
      }
    }
  }
  const summary = ({ count, latest, photo, text }) => ({ count, ...(coverSources ? {
    latestDate: normalizeMomentFields(latest).momentDate, latestAt: momentTimestamp(latest.createdAt) ?? 0,
    coverId: (photo || text || latest)._id, coverHasPhoto: Boolean(photo),
  } : {}) })
  return {
    tags: [...byTag].map(([key, group]) => ({ key, label: Object.hasOwn(MOMENT_TAG_LABELS, key) ? MOMENT_TAG_LABELS[key] : key, ...summary(group) })),
    places: [...byPlace].map(([key, group]) => {
      const { name, address } = group.latest.location
      const displayName = name || address || key
      return { key, name: displayName, address: address || '', ...summary(group),
        ...(group.aliases?.size ? { aliases: [...group.aliases].filter(alias => alias !== String(displayName).trim()) } : {}) }
    }).sort((a, b) => b.count - a.count),
  }
}

async function getCollectionCovers(openid, { coupleId, ids, signUrls }) {
  await requireMember(openid, coupleId)
  if (!Array.isArray(ids) || ids.length > 20 || ids.some(id => typeof id !== 'string' || !id || id.length > 160)) throw new Error('合辑封面编号无效')
  if (!ids.length) return []
  const { curatedCoverSource, coverFields, available } = require('./curated')
  const { data } = await db.collection('moments').where({ coupleId, _id: _.in([...new Set(ids)]) })
    .field({ ...MOMENT_TEXT_FIELDS, unlockDate: true, coupleId: true, kind: true, systemKind: true,
      ...coverFields, imagePreviews: true }).limit(ids.length).get()
  const today = todayKey()
  const covers = data.filter(doc => available(doc, coupleId) && !isLockedCapsule(doc, today)).map(doc => {
    const source = curatedCoverSource(doc)
    const preview = imagePreviewID(doc.imagePreviews, source)
    return { id: doc._id, excerpt: momentTextPreview(doc).content, src: preview || source,
      ...(preview && preview !== source ? { original: source } : {}) }
  })
  if (signUrls !== true) return covers
  const sources = covers.map(cover => cover.src).filter(id => cloudFileInPath(id, `moments/${coupleId}/`))
  const urls = await resolveFileUrls(sources, 3000, coupleId)
  return covers.map(cover => {
    const fileID = cover.src
    return Object.hasOwn(urls, fileID) ? { ...cover, src: urls[fileID], fileID } : cover
  })
}

function neighborFilterKey(payload, openid, couple, role) {
  const { coupleId } = payload
  return JSON.stringify([coupleId, payload.tag, payload.mediaFilter, payload.keyword,
    payload.locationName, payload.locationKey, payload.year, payload.month,
    ...(payload.momentDate !== undefined || payload.authorFilter ? [payload.momentDate, payload.authorFilter] : []),
    ...(payload.authorFilter ? [openid, role, couple.memberA?.openid, couple.memberB?.openid] : []),
    ...(payload.mood || payload.capsuleOnly === true ? [{ ...(payload.mood && { mood: payload.mood }),
      ...(payload.capsuleOnly === true && { capsuleOnly: true }) }] : [])])
}

async function getMomentNeighbors(openid, payload = {}) {
  const { coupleId } = payload
  let { role, couple } = await requireMember(openid, coupleId)
  couple = await ensureMomentDates(coupleId, couple)
  couple = await ensureMomentTimes(coupleId, couple)
  if (payload.locationKey || MEDIA_FILTER_FIELDS.has(payload.mediaFilter)) couple = await ensureMomentQueryFields(coupleId, couple)
  const filterKeyFor = (snapshot, memberRole) => neighborFilterKey(payload, openid, snapshot, memberRole)
  for (let attempt = 0; attempt < 2; attempt++) {
    const filters = momentQueryWhere(payload, openid, couple, role)
    const capsuleScope = (couple.hasCapsules || payload.capsuleOnly) && filtersUsePrivateMomentFields(payload)
    const today = todayKey()
    const where = capsuleScope ? visibleCapsuleWhere(filters, today) : filters
    if (payload.versioned !== true) return readMomentNeighbors(where, payload.momentId)
    const timelineVersion = timelineVersionOf(couple)
    const filterKey = filterKeyFor(couple, role)
    const hint = capsuleScope ? undefined : payload.positionHint
    const result = await readMomentNeighbors(where, payload.momentId, timelineVersion, filterKey, hint)
    const latest = await requireMember(openid, coupleId)
    if (timelineVersionOf(latest.couple) === timelineVersion && filterKeyFor(latest.couple, latest.role) === filterKey) {
      return { ...result, timelineVersion, filterKey }
    }
    couple = latest.couple
    role = latest.role
  }
  throw new Error('回忆有更新，请重试')
}

async function readMomentNeighbors(where, momentId, timelineVersion, filterKey, hint, knownMoment) {
  const collection = db.collection('moments')
  const assertMomentRead = result => {
    assertReadSucceeded(result, 'moments')
    return result
  }
  const countTotal = () => collection.where(where).count().then(assertMomentRead)
  const current = knownMoment !== undefined ? knownMoment : typeof momentId === 'string' && momentId
    ? assertMomentRead(await collection.where(_.and([where, { _id: momentId }]))
      .field({ _id: true, momentDate: true, createdAt: true }).limit(1).get()).data[0]
    : null
  if (!current) {
    const { total } = await countTotal()
    return { prevId: null, nextId: null, index: 0, total }
  }

  const sortKey = momentCursor(current)
  const range = op => collection.where(momentOrderRange(where, sortKey, op))
  const nearest = (query, order) => query
    .orderBy('momentDate', order).orderBy('createdAt', order).orderBy('_id', order)
    .field({ _id: true }).limit(1).get().then(assertMomentRead).then(({ data }) => data[0]?._id ?? null)
  const freshPosition = async () => {
    const [before, total] = await Promise.all([range('gt').count().then(assertMomentRead), countTotal()])
    return { index: before.total + 1, total: total.total }
  }
  const index = hint?.direction === 'next' ? hint.index + 1 : hint?.index - 1
  const canReuse = hint && hint.timelineVersion === timelineVersion && hint.filterKey === filterKey &&
    (hint.direction === 'next' || hint.direction === 'prev') && typeof hint.fromId === 'string' &&
    Number.isSafeInteger(hint.index) && Number.isSafeInteger(hint.total) &&
    hint.index >= 1 && hint.index <= hint.total && index >= 1 && index <= hint.total
  const [prevId, nextId, position] = await Promise.all([
    nearest(range('gt'), 'asc'), nearest(range('lt'), 'desc'), canReuse ? null : freshPosition(),
  ])
  if (canReuse && (hint.direction === 'next' ? prevId : nextId) === hint.fromId &&
      (index === 1) === (prevId === null) && (index === hint.total) === (nextId === null)) {
    return { prevId, nextId, index, total: hint.total }
  }
  return { prevId, nextId, ...(position ?? await freshPosition()) }
}

async function getMomentsBriefStats(openid, payload = {}) {
  const { coupleId } = payload
  const { couple } = await requireMember(openid, coupleId)
  const count = db.collection('moments').where({ coupleId, kind: 'post' }).count()
  if (payload.totalOnly === true) {
    const { total } = await count
    const timelineVersion = timelineVersionOf(couple)
    if (timelineVersion !== integerOr(await readCoupleVersion(coupleId, 'timelineVersion'), 0)) {
      throw new Error('回忆有更新，请重试')
    }
    return { total, timelineVersion }
  }
  const [totalRes, aRes, bRes] = await Promise.all([
    count,
    db.collection('moments').where({ coupleId, kind: 'post', authorRole: 'A' }).count(),
    db.collection('moments').where({ coupleId, kind: 'post', authorRole: 'B' }).count(),
  ])
  return {
    total: totalRes.total || 0,
    countA: aRes.total || 0,
    countB: bRes.total || 0,
  }
}

async function getMoment(openid, payload = {}) {
  const { coupleId, momentId } = payload
  const [, m] = await Promise.all([
    requireMember(openid, coupleId),
    typeof momentId === 'string' && momentId ? optionalDoc(db.collection('moments'), momentId) : null,
  ])
  if (!m || m.coupleId !== coupleId) return null
  return momentDetailResponse(m)
}

function momentDetailResponse(moment) {
  const { _id, ...rest } = moment
  const locationKey = moment.kind === 'system' ? '' : momentLocationKey(moment.location)
  return maskLockedCapsule(normalizeMomentFields({ id: _id, ...rest, locationKey }), todayKey())
}

async function readDetailNeighbors(openid, payload, couple, role, moment) {
  const filters = { ...payload.filters, coupleId: payload.coupleId }
  const timelineVersion = timelineVersionOf(couple)
  const filterKey = neighborFilterKey(filters, openid, couple, role)
  const legacyDates = !(couple.momentOrderVersion >= MOMENT_ORDER_VERSION)
  const legacyQuery = Boolean((filters.locationKey || MEDIA_FILTER_FIELDS.has(filters.mediaFilter)) &&
    !(couple.momentQueryVersion >= MOMENT_BASE_QUERY_VERSION))
  const anchor = { ...moment,
    ...(legacyDates && { momentDate: normalizeMomentFields(moment).momentDate }),
    ...(legacyQuery && momentQueryFields(moment)),
  }
  const { where: filtered, matches } = momentQueryWhere(filters, openid, couple, role, anchor)
  const capsuleScope = (couple.hasCapsules || filters.capsuleOnly) && filtersUsePrivateMomentFields(filters)
  const today = todayKey()
  const where = capsuleScope ? visibleCapsuleWhere(filtered, today) : filtered
  const current = matches && !(capsuleScope && isLockedCapsule(anchor, today)) ? { _id: anchor._id, momentDate: anchor.momentDate,
    createdAt: momentTimestamp(anchor.createdAt) ?? null } : null
  const result = legacyDates || legacyQuery || !(couple.momentTimeVersion >= MOMENT_TIME_VERSION)
    ? await readLegacyDetailNeighbors(filters, openid, couple, role, filtered, current, legacyDates, legacyQuery, capsuleScope ? today : undefined)
    : await readMomentNeighbors(where, payload.momentId, timelineVersion, filterKey, capsuleScope ? undefined : payload.positionHint, current)
  if (filters.authorFilter) {
    const latest = await requireMember(openid, payload.coupleId)
    if (timelineVersionOf(latest.couple) !== timelineVersion ||
        neighborFilterKey(filters, openid, latest.couple, latest.role) !== filterKey) {
      throw new Error('回忆有更新，请重试')
    }
  } else if (integerOr(await readCoupleVersion(payload.coupleId, 'timelineVersion'), 0) !== timelineVersion) {
    throw new Error('回忆有更新，请重试')
  }
  return { ...result, timelineVersion, filterKey }
}

async function readLegacyDetailNeighbors(filters, openid, couple, role, where, current, legacyDates, legacyQuery, capsuleToday) {
  // Detail reads can reach historical spaces before the timeline fields are backfilled.
  const { locationKey, mediaFilter } = filters
  const mediaField = MEDIA_FILTER_FIELDS.get(mediaFilter)
  const query = legacyDates || legacyQuery ? momentQueryWhere({ ...filters,
    ...(legacyDates && { momentDate: undefined, year: undefined, month: undefined }),
    ...(legacyQuery && { locationKey: undefined, ...(mediaField && { mediaFilter: undefined }) }),
  }, openid, couple, role) : where
  const visible = capsuleToday ? visibleCapsuleWhere(query, capsuleToday) : query
  let rows = await getAllByWhere('moments', visible, {
    logicalWhere: Boolean(capsuleToday || filters.keyword || filters.authorFilter),
    field: { _id: true, momentDate: true, createdAt: true,
      ...(legacyDates && { time: true, sortAt: true }),
      ...(legacyQuery && {
        ...(locationKey && { location: true }),
        ...(mediaField && { livePhotos: true }),
        ...(mediaFilter === 'image' && { images: true }),
      }),
    },
  })
  if (legacyQuery) {
    const expectedLocationKey = locationKey ? momentQueryWhere({ coupleId: filters.coupleId, locationKey }).locationKey : undefined
    rows = rows.filter(row => {
      const fields = momentQueryFields(row)
      return (!locationKey || fields.locationKey === expectedLocationKey) && (!mediaField || fields[mediaField])
    })
  }
  if (legacyDates) {
    rows = rows.map(row => ({ ...row, momentDate: normalizeMomentFields(row).momentDate }))
    if (filters.momentDate !== undefined) rows = rows.filter(row => row.momentDate === filters.momentDate)
    else if (Number(filters.year) >= 1970) {
      const prefix = Number(filters.month) ? `${Number(filters.year)}-${String(Number(filters.month)).padStart(2, '0')}-` : `${Number(filters.year)}-`
      rows = rows.filter(row => row.momentDate.startsWith(prefix))
    }
  }
  const total = rows.length
  if (!current) return { prevId: null, nextId: null, index: 0, total }
  rows = rows.filter(row => row._id !== current._id).map(row => ({ ...row, time: undefined }))
  rows.push(current)
  rows.sort(compareMomentOrder)
  const index = rows.indexOf(current)
  return { prevId: rows[index - 1]?._id ?? null, nextId: rows[index + 1]?._id ?? null, index: index + 1, total: rows.length }
}

async function getMomentDetail(openid, payload = {}) {
  const { coupleId, momentId, commentLimit, includeLikes, includeNeighbors } = payload
  const [{ couple, role }, row] = await Promise.all([
    requireMember(openid, coupleId),
    typeof momentId === 'string' && momentId ? optionalDoc(db.collection('moments'), momentId) : null,
  ])
  if (!row || row.coupleId !== coupleId) return { moment: null }

  const moment = momentDetailResponse(row)
  const post = row.kind !== 'system' && !moment.capsuleLocked
  const media = collectStoredMedia(moment).filter(id => cloudFileInPath(id, `moments/${coupleId}/`))
  const [comments, likes, neighbors, signedMediaUrls] = await Promise.all([
    post && commentLimit !== 0 && commentLimit !== false
      ? readCommentsPage({ coupleId, momentId }, false, integerOr(commentLimit, 20, 1, 50)).catch(() => null) : undefined,
    post && includeLikes !== false
      ? readListLikes({ coupleId, momentId }, couple).then(rows => summarizeMomentLikes(rows, couple)).catch(() => null) : undefined,
    includeNeighbors === true ? readDetailNeighbors(openid, payload, couple, role, row).catch(() => null) : undefined,
    resolveFileUrls(media, 3000, coupleId).catch(() => ({})),
  ])
  // Null marks a failed read. An omitted field was never requested.
  return { moment, signedMediaUrls,
    ...(comments !== undefined && { comments }), ...(likes !== undefined && { likes }),
    ...(neighbors !== undefined && { neighbors }) }
}

async function measureImagePreviews(coupleId, entries, images) {
  if (entries === undefined) return []
  if (!Array.isArray(entries) || entries.length > MAX_IMAGE_PREVIEWS) throw new Error('列表预览清单无效')
  const originals = new Set(images)
  const sources = new Set()
  const ids = new Set()
  const clean = entries.map(entry => {
    const { image, fileID } = entry || {}
    if (!originals.has(image) || sources.has(image) || ids.has(fileID) || originals.has(fileID) ||
        !cloudFileInPath(fileID, `moments/${coupleId}/previews/`)) throw new Error('列表预览清单无效')
    sources.add(image)
    ids.add(fileID)
    return { image, fileID }
  })
  if (!clean.length) return []
  try {
    const sizes = await measureCloudFileSizes([...ids])
    return clean.map(entry => ({ ...entry, bytes: sizes.get(entry.fileID) }))
      .filter(entry => entry.bytes > 0 && entry.bytes <= MAX_IMAGE_PREVIEW_BYTES)
  } catch (error) {
    console.warn('measureImagePreviews', error.message)
    return []
  }
}

function validateMomentLocation(location) {
  if (location == null) return null
  if (typeof location !== 'object' || Array.isArray(location)) throw new Error('地点无效')
  const clean = {}
  const city = location.city ?? location.addressComponent?.city ?? location.address_component?.city
  for (const [field, value, limit] of [['name', location.name, 128], ['address', location.address, 256], ['city', city, 64]]) {
    if (value === undefined) continue
    if (typeof value !== 'string' || [...value.trim()].length > limit) throw new Error('地点文字无效')
    clean[field] = value.trim()
  }
  for (const [field, limit] of [['latitude', 90], ['longitude', 180]]) {
    const value = location[field]
    if (value === undefined) continue
    if (!Number.isFinite(value) || Math.abs(value) > limit) throw new Error('地点坐标无效')
    clean[field] = value
  }
  return clean
}

function validateMomentMedia({ images = [], videos = [], videoCover = '', livePhotos = [], voices = [] }) {
  const isID = id => typeof id === 'string' && id.length > 0 && id.length <= 2048
  const validList = (list, check) => Array.isArray(list) && list.length <= 100 && list.every(check)
  const attachment = (item, fields) => item && typeof item === 'object' && !Array.isArray(item) &&
    fields.every(field => isID(item[field])) && (item.duration === undefined || (Number.isFinite(item.duration) && item.duration >= 0))
  if (!validList(images, isID) || !validList(videos, isID) || (videoCover !== '' && !isID(videoCover)) ||
      !validList(livePhotos, item => attachment(item, ['cover', 'video'])) ||
      !validList(voices, item => attachment(item, ['fileID']))) throw new Error('动态中包含无效的媒体文件')
  return { images, videos, videoCover,
    livePhotos: livePhotos.map(({ cover, video, duration }) => ({ cover, video, ...(duration === undefined ? {} : { duration }) })),
    voices: voices.map(({ fileID, duration }) => ({ fileID, ...(duration === undefined ? {} : { duration }) })),
  }
}

async function addMoment(openid, payload = {}) {
  const { coupleId, content, location, requestId } = payload
  const membership = await requireMember(openid, coupleId)
  const id = requestMomentId(openid, coupleId, requestId)
  const uncertain = error => { throw Object.assign(error, { resultUncertain: true }) }
  const existing = await optionalDoc(db.collection('moments'), id).catch(uncertain)
  if (existing) return publishedMoment(existing, coupleId, id)
  const { role, momentTag, momentDate, couple } = await validateMomentPayload(openid, payload, membership)
  const mood = payload.mood === undefined ? undefined : validateMood(payload.mood)
  const unlockDate = payload.unlockDate === undefined ? undefined : validateUnlockDate(payload.unlockDate, todayKey())
  const media = validateMomentMedia(payload)
  const cleanLocation = validateMomentLocation(location)
  const mediaItems = countMomentMedia(media)
  if (!String(content || '').trim() && !mediaItems) throw new Error('请填写文字或添加媒体')
  assertMomentMediaBelongsToCouple(coupleId, media)
  const quota = normalizeQuota(couple.quota || {})
  if (mediaItems > quota.maxMediaPerMoment) {
    throw new Error(`一条动态最多添加 ${quota.maxMediaPerMoment} 个媒体文件`)
  }
  const allowUnknownStorage = mediaItems === 0
  const currentUsage = await usageForWrite(coupleId, couple, { allowUnknownStorage })
  if (currentUsage.momentCount >= quota.maxMoments) {
    throw new Error('已达到动态数量额度，请联系管理员')
  }
  if (currentUsage.mediaItems + mediaItems > quota.maxMediaItems) {
    throw new Error('已达到媒体数量额度，请联系管理员')
  }
  // Never trust a client-reported byte count. The client uploads first, then
  // this server-side check measures the referenced cloud files before writing
  // the record and charging the space.
  const mediaBytes = await measureCloudFileBytes(momentFileIDs(media))
  if (currentUsage.storageBytes !== null && currentUsage.storageBytes + mediaBytes > quota.maxStorageBytes) {
    throw new Error('已达到存储空间额度，请联系管理员')
  }
  const previews = await measureImagePreviews(coupleId, payload.imagePreviews, media.images)
  const createdAt = Date.now()
  const legacyUsage = hasValidUsage(couple) ? null : currentUsage
  const data = normalizeMomentFields({
    coupleId,
    kind: 'post',
    systemKind: null,
    content: (content || '').trim(),
    ...media,
    mediaItems,
    mediaBytes,
    location: cleanLocation,
    tag: momentTag,
    ...(mood !== undefined && { mood }),
    ...(unlockDate !== undefined && { unlockDate }),
    authorOpenid: openid,
    authorRole: role,
    createdAt,
    momentDate,
    sortAt: sortAtForMomentDate(momentDate, createdAt),
  })
  let saved = data
  const rejectPublish = message => { throw Object.assign(new Error(message), { publishRejected: true }) }
  await db.runTransaction(async transaction => {
    const freshRes = await transaction.collection('couples').doc(coupleId).get()
    const freshCouple = freshRes.data
    if (!freshCouple) rejectPublish('空间不存在')
    try { assertAccessActive(freshCouple) } catch (error) { rejectPublish(error.message) }
    if (!roleOf(openid, freshCouple)) rejectPublish('无权访问该空间')
    const duplicate = await optionalDoc(transaction.collection('moments'), id)
    if (duplicate) {
      publishedMoment(duplicate, coupleId, id)
      saved = duplicate
      return
    }
    try {
      resolveMomentDate({ momentDate }, freshCouple)
      if (unlockDate !== undefined) validateUnlockDate(unlockDate, todayKey())
    } catch (error) { rejectPublish(error.message) }
    const usageCurrent = hasValidUsage(freshCouple)
    if (!usageCurrent && freshCouple.usageRevision !== couple.usageRevision) {
      rejectPublish('空间用量已更新，请重试保存')
    }
    const freshUsage = usageCurrent ? usageOf(freshCouple) : legacyUsage
    if (!freshUsage) rejectPublish('空间用量已更新，请重试保存')
    const freshQuota = normalizeQuota(freshCouple.quota || {})
    if (mediaItems > freshQuota.maxMediaPerMoment) {
      rejectPublish(`一条动态最多添加 ${freshQuota.maxMediaPerMoment} 个媒体文件`)
    }
    if (freshUsage.momentCount >= freshQuota.maxMoments) {
      rejectPublish('已达到动态数量额度，请联系管理员')
    }
    if (freshUsage.mediaItems + mediaItems > freshQuota.maxMediaItems) {
      rejectPublish('已达到媒体数量额度，请联系管理员')
    }
    const knownStorage = freshUsage.storageBytes !== null
    if ((!knownStorage && mediaItems > 0) ||
      (knownStorage && freshUsage.storageBytes + mediaBytes > freshQuota.maxStorageBytes)) {
      rejectPublish(knownStorage ? '已达到存储空间额度，请联系管理员' : '空间媒体用量暂时无法核验，请重试')
    }

    const availableBytes = knownStorage ? freshQuota.maxStorageBytes - freshUsage.storageBytes - mediaBytes : 0
    let previewBytes = 0
    const imagePreviews = []
    for (const { image, fileID, bytes } of previews) {
      if (previewBytes + bytes > availableBytes) continue
      imagePreviews.push({ image, fileID })
      previewBytes += bytes
    }
    saved = imagePreviews.length ? { ...data, imagePreviews, mediaBytes: mediaBytes + previewBytes } : data
    await transaction.collection('moments').doc(id).set({ data: { ...saved, ...momentQueryFields(saved) } })
    const nextUsage = {
      timelineVersion: timelineVersionOf(freshCouple) + 1,
      'usage.momentCount': freshUsage.momentCount + 1,
      'usage.mediaItems': freshUsage.mediaItems + mediaItems,
      ...(unlockDate !== undefined && { hasCapsules: true }),
      ...(mood !== undefined && { hasMomentMood: true }),
    }
    if (knownStorage) {
      nextUsage['usage.storageBytes'] = freshUsage.storageBytes + saved.mediaBytes
      nextUsage.usageVersion = USAGE_VERSION
    } else {
      // Text adds no media storage. Keep the old byte count and leave the
      // storage migration pending for a subsequent read that can verify it.
      nextUsage.usageRevision = (Number(freshCouple.usageRevision) || 0) + 1
    }
    settleUploadIntents(nextUsage, freshCouple, coupleId, momentFileIDs(saved))
    await transaction.collection('couples').doc(coupleId).update({ data: nextUsage })
  }).catch(error => {
    if (error.creationDeleted || error.publishRejected) throw error
    return uncertain(error)
  })
  return maskLockedCapsule(normalizeMomentFields({ ...saved, id }), todayKey())
}

async function validateMoment(openid, payload = {}) {
  const { momentTag, momentDate, couple } = await validateMomentPayload(openid, payload)
  const mediaItems = integerOr(payload.mediaItems, 0)
  const quota = normalizeQuota(couple.quota)
  const mediaBytes = integerOr(payload.mediaBytes, 0)
  const usage = await usageForWrite(payload.coupleId, couple, { allowUnknownStorage: mediaItems === 0 && mediaBytes === 0 })
  if (mediaItems > quota.maxMediaPerMoment) throw new Error(`一条动态最多添加 ${quota.maxMediaPerMoment} 个媒体文件`)
  if (usage.momentCount >= quota.maxMoments) throw new Error('已达到动态数量额度，请联系管理员')
  if (usage.mediaItems + mediaItems > quota.maxMediaItems) throw new Error('已达到媒体数量额度，请联系管理员')
  if (usage.storageBytes !== null && usage.storageBytes + mediaBytes > quota.maxStorageBytes) throw new Error('已达到存储空间额度，请联系管理员')
  return { tag: momentTag, momentDate }
}

function currentCloudEnv() {
  const env = cloud.getWXContext().ENV || process.env.TCB_ENV || process.env.SCF_NAMESPACE
  return typeof env === 'string' && /^[\w-]+$/.test(env) ? env : null
}

function uploadPathPrefix(prefix = process.env.OURS_UPLOAD_FILE_ID_PREFIX) {
  const env = currentCloudEnv()
  // A path alone cannot identify the storage bucket. Never infer it from a client receipt.
  return env && typeof prefix === 'string' &&
    prefix.startsWith(`cloud://${env}.`) && /^cloud:\/\/[\w.-]+\/$/.test(prefix) ? prefix : null
}

function coverPath(path, coupleId) {
  const root = `covers/${coupleId}/`
  return typeof path === 'string' && path.length <= 1024 && path.startsWith(root) &&
    /^(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.jpg$/.test(path.slice(root.length)) && !/\s/.test(path)
}

function sameEnvCoverFileInSpace(fileID, coupleId) {
  const env = currentCloudEnv()
  if (!cloudFileInPath(fileID, `covers/${coupleId}/`)) return false
  if (env && !fileID.startsWith(`cloud://${env}.`)) return false
  const separator = fileID.indexOf('/', 'cloud://'.length)
  return separator >= 'cloud://'.length + 1 && coverPath(fileID.slice(separator + 1), coupleId)
}

function coverFileInSpace(fileID, coupleId) {
  const prefix = uploadPathPrefix()
  return !!prefix && typeof fileID === 'string' && fileID.startsWith(prefix) &&
    cloudFileInPath(fileID, `covers/${coupleId}/`) && coverPath(fileID.slice(prefix.length), coupleId)
}

function coverBytes(cover) {
  return Number.isSafeInteger(cover?.bytes) && cover.bytes > 0 && cover.bytes <= MAX_COVER_BYTES ? cover.bytes : 0
}

function validCoverWriteId(id) {
  return typeof id === 'string' && /^[\w.:-]{1,128}$/.test(id)
}

function coverFrame(frame) {
  const { x, y, scale, fit } = frame || {}
  if (![x, y, scale].every(Number.isFinite) || x < 0 || x > 1 || y < 0 || y > 1 ||
      scale < 1 || scale > 2.5 || !['fill', 'contain'].includes(fit)) throw new BusinessRejection('扉页构图无效')
  return { x, y, scale, fit }
}

function coverFields(input, coupleId, { allowUnverifiedBucket = false } = {}) {
  const { schemaVersion = 1, fileID, width, height, home, profile, source } = input || {}
  const validPath = allowUnverifiedBucket ? sameEnvCoverFileInSpace(fileID, coupleId) : coverFileInSpace(fileID, coupleId)
  if (!validPath) throw new BusinessRejection('扉页文件路径无效')
  if (schemaVersion !== 1 || !['album', 'moment'].includes(source)) throw new BusinessRejection('扉页来源无效')
  if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 1440) || width * height > 1310720) {
    throw new BusinessRejection('扉页图片尺寸无效')
  }
  return { schemaVersion, fileID, width, height, home: coverFrame(home), profile: coverFrame(profile), source }
}

function coverExcerpt(text) {
  if (typeof text !== 'string') return ''
  const clean = text.replace(/<[^>]*>/g, ' ').replace(/(?:[a-z][\w+.-]*:\/\/|www\.)\S+|\S+@\S+/gi, ' ')
    .replace(/(?:\+?\d[\s-]*){7,}[xX]?/g, '***').replace(/[\s\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim()
  return Array.from(clean).slice(0, 28).join('')
}

function sameEnvSourcePhotoInSpace(id, coupleId) {
  const env = currentCloudEnv()
  if (!cloudFileInPath(id, `moments/${coupleId}/`)) return false
  if (env && !id.startsWith(`cloud://${env}.`)) return false
  const separator = id.indexOf('/', 'cloud://'.length)
  if (separator < 'cloud://'.length + 1) return false
  const rel = id.slice(separator + 1 + `moments/${coupleId}/`.length)
  return !/^(videos|voices|previews|picks)\//i.test(rel) &&
    !/\.(mp4|mov|m4v|webm|avi|mkv|3gp|mp3|m4a|aac|wav)$/i.test(id)
}

function sourcePhotoInSpace(id, coupleId) {
  const prefix = uploadPathPrefix()
  return !!prefix && cloudFileInPath(id, `moments/${coupleId}/`) && id.startsWith(prefix) &&
    !/^(videos|voices|previews|picks)\//i.test(id.slice(`${prefix}moments/${coupleId}/`.length)) &&
    !/\.(mp4|mov|m4v|webm|avi|mkv|3gp|mp3|m4a|aac|wav)$/i.test(id)
}

function hasSourcePhoto(moment, id, coupleId) {
  if (!moment || moment.coupleId !== coupleId || moment.kind === 'system' || isLockedCapsule(moment, todayKey()) ||
      !cloudFileInPath(id, `moments/${coupleId}/`) || moment.videos?.includes(id)) return false
  const live = Array.isArray(moment.livePhotos) ? moment.livePhotos : []
  if (live.some(item => item?.video === id)) return false
  return (Array.isArray(moment.images) && moment.images.includes(id)) || live.some(item => item?.cover === id &&
    cloudFileInPath(item.video, `moments/${coupleId}/`) && item.video.startsWith(id.slice(0, id.indexOf('/', 8) + 1)))
}

async function coverSource(transaction, input, coupleId) {
  const { sourceMomentId, sourceImageFileID } = input
  const moment = typeof sourceMomentId === 'string' && /^[\w-]{1,128}$/.test(sourceMomentId)
    ? await optionalDoc(transaction.collection('moments'), sourceMomentId) : null
  if (!sourcePhotoInSpace(sourceImageFileID, coupleId) || !hasSourcePhoto(moment, sourceImageFileID, coupleId)) {
    throw new BusinessRejection('来源回忆或照片不可用')
  }
  const created = momentTimestamp(moment.createdAt) ?? momentTimestamp(moment.time) ?? momentTimestamp(moment.sortAt)
  const sourceDate = typeof moment.momentDate === 'string' && Number.isFinite(dateKeyEpoch(moment.momentDate))
    ? moment.momentDate : created === undefined ? '' : dateKeyFromTs(created)
  if (!sourceDate) throw new BusinessRejection('来源回忆日期无效')
  return { sourceMomentId, sourceImageFileID, sourceDate, sourceExcerpt: coverExcerpt(moment.content) }
}

function publicCover(cover, coupleId) {
  if (!coverBytes(cover)) return null
  let fields
  try { fields = coverFields(cover, coupleId, { allowUnverifiedBucket: true }) } catch { return null }
  fields.bytes = cover.bytes
  if (fields.source === 'moment') {
    const { sourceMomentId, sourceImageFileID, sourceDate, sourceExcerpt } = cover
    if (typeof sourceMomentId !== 'string' || !/^[\w-]{1,128}$/.test(sourceMomentId) ||
        !sameEnvSourcePhotoInSpace(sourceImageFileID, coupleId) || typeof sourceDate !== 'string' || !Number.isFinite(dateKeyEpoch(sourceDate))) return null
    Object.assign(fields, { sourceMomentId, sourceImageFileID, sourceDate, sourceExcerpt: coverExcerpt(sourceExcerpt) })
  }
  return fields
}

function coverMember(openid, couple) {
  const role = roleOf(openid, couple)
  if (!role) throw new BusinessRejection('无权访问该空间')
  assertAccessActive(couple)
  if (couple.status !== 'active') throw new BusinessRejection('空间尚未启用')
  if (!couple.memberA?.openid || !couple.memberB?.openid || couple.memberA.openid === couple.memberB.openid) {
    throw new BusinessRejection('双方绑定后才能更换扉页')
  }
  return role
}

function coverReceipt(couple, { expectedVersion, writeId, mode }) {
  if (couple.coverWriteId === writeId) return { ok: true, applied: false, couple: serializeCouple(couple) }
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw new BusinessRejection('扉页版本无效')
  if ((couple.coverVersion || 0) !== expectedVersion) {
    return { ok: false, conflict: true, couple: serializeCouple(couple), message: 'TA 刚刚换了扉页，先看看新的吧' }
  }
  if (mode === 'clear' && !couple.cover) return { ok: true, applied: false, couple: serializeCouple(couple) }
  if (mode === 'frame' && !couple.cover) throw new BusinessRejection('请先设置扉页')
}

function coverRevision(couple, role, writeId) {
  return { coverVersion: (couple.coverVersion || 0) + 1, coverUpdatedAt: Date.now(), coverUpdatedByRole: role, coverWriteId: writeId }
}

function retireCover(data, couple, coupleId, { allowUnverifiedPrefix = false } = {}) {
  const fileID = couple.cover?.fileID
  if (!sameEnvCoverFileInSpace(fileID, coupleId)) return
  const prefix = uploadPathPrefix()
  if (prefix && coverFileInSpace(fileID, coupleId)) {
    // Reuse the intent slot. Retirement revokes pending signing and never queues the same page twice.
    const key = uploadIntentKey(fileID.slice(prefix.length))
    data[`mediaCleanup.${key}`] = _.set({ fileIDs: [fileID], readyAt: Date.now() })
    return
  }
  if (!prefix && !allowUnverifiedPrefix) throw new BusinessRejection('无法核验扉页存储桶，请稍后重试')
  const key = hashSecret(`retire-cover:${fileID}`).slice(0, 32)
  data[`mediaCleanup.${key}`] = _.set({ fileIDs: [fileID], readyAt: Date.now(), unverifiedCoverBucket: true })
}

async function updateCoupleCover(openid, payload) {
  const { coupleId, writeId, mode } = payload
  if (!validCoverWriteId(writeId) || !['set', 'frame', 'clear'].includes(mode)) throw new BusinessRejection('扉页操作无效')
  let lease
  // A racing partner normally commits during the first wait. Read the receipt before probing any files.
  for (let attempt = 0; !lease; attempt++) {
    const { couple } = await requireMember(openid, coupleId)
    coverMember(openid, couple)
    const receipt = coverReceipt(couple, payload)
    if (receipt) return receipt
    try { lease = await acquireSpaceLease(openid, coupleId, { exclusive: true, coverWrite: true }) }
    catch (error) {
      if (!error.coverBusy || attempt >= 5) throw error
      await new Promise(resolve => setTimeout(resolve, 25 * (2 ** attempt)))
    }
  }
  try {
    const { couple: locked } = await requireMember(openid, coupleId)
    coverMember(openid, locked)
    const receipt = coverReceipt(locked, payload)
    if (receipt) return receipt
    const input = payload.cover ?? payload
    let next = null
    if (mode === 'set') {
      next = coverFields(input, coupleId)
      next.bytes = await measureCloudFileBytes([next.fileID])
      if (!coverBytes(next)) throw new BusinessRejection('扉页图片为空或超过 300 KB')
    }
    const rebuilt = mode !== 'frame' && !hasValidUsage(locked)
      ? await rebuildUsage(coupleId) : null
    return await db.runTransaction(async transaction => {
      const spaces = transaction.collection('couples')
      const couple = await optionalDoc(spaces, coupleId)
      const role = coverMember(openid, couple)
      assertExclusiveLease(couple, lease)
      const receipt = coverReceipt(couple, payload)
      if (receipt) return receipt
      const changes = coverRevision(couple, role, writeId)
      let cover = next
      if (mode === 'frame') {
        cover = { ...couple.cover, home: coverFrame(input.home), profile: coverFrame(input.profile) }
        if (!['A', 'B'].includes(couple.coverPhotoByRole) && ['A', 'B'].includes(couple.coverUpdatedByRole)) {
          changes.coverPhotoByRole = couple.coverUpdatedByRole
        }
      } else {
        if (next?.source === 'moment') cover = { ...next, ...await coverSource(transaction, input, coupleId) }
        const usage = rebuilt || (hasValidUsage(couple) ? usageOf(couple) : null)
        if (!usage) throw new BusinessRejection('空间用量已更新，请重试')
        const delta = coverBytes(cover) - coverBytes(couple.cover)
        const storageBytes = Math.max(0, usage.storageBytes + delta)
        if (delta > 0 && storageBytes > normalizeQuota(couple.quota || {}).maxStorageBytes) {
          throw new BusinessRejection('已达到存储空间额度，请联系管理员')
        }
        changes.usage = { ...usage, storageBytes }
        changes.usageVersion = USAGE_VERSION
        if (cover) settleUploadIntents(changes, couple, coupleId, [cover.fileID])
        if (cover?.fileID !== couple.cover?.fileID) {
          if (cover) {
            changes.coverPhotoVersion = (couple.coverPhotoVersion || 0) + 1
            changes.coverPhotoByRole = role
          } else {
            changes.coverPhotoByRole = null
          }
          retireCover(changes, couple, coupleId)
        } else if (cover && !['A', 'B'].includes(couple.coverPhotoByRole) && ['A', 'B'].includes(couple.coverUpdatedByRole)) {
          changes.coverPhotoByRole = couple.coverUpdatedByRole
        }
        enforceCleanupCapacity(changes, couple)
      }
      // Replace the entire object so changing to album cannot leave source fields in storage.
      const data = { ...changes, cover: cover ? _.set(cover) : null }
      assertReadSucceeded(await spaces.doc(coupleId).update({ data }), 'couples')
      return { ok: true, applied: true, couple: serializeCouple({ ...couple, ...changes, cover }) }
    })
  } finally { await safelyReleaseSpaceLease(lease) }
}

function clearDetachedCover(data, couple, coupleId, role, momentId, after) {
  const cover = couple.cover
  if (cover?.source !== 'moment' || cover.sourceMomentId !== momentId || hasSourcePhoto(after, cover.sourceImageFileID, coupleId)) return
  Object.assign(data, coverRevision(couple, role, randomToken(16)), { cover: null, coverPhotoByRole: null })
  // A deletion can reuse a pre-transaction rebuild on SDK retries. Keep that baseline immutable.
  const bytes = coverBytes(cover)
  if (data.usage) data.usage = { ...data.usage, storageBytes: Math.max(0, data.usage.storageBytes - bytes) }
  else data['usage.storageBytes'] = Math.max(0, usageOf(couple).storageBytes - bytes)
  retireCover(data, couple, coupleId, { allowUnverifiedPrefix: true })
}

function uploadIntentCreatedAt(task) {
  if (Number.isFinite(task.createdAt)) return task.createdAt
  const timestamp = Number(/\/(\d{13})_/.exec(task.cloudPath || '')?.[1])
  return Math.min(timestamp || Infinity, task.readyAt - UPLOAD_INTENT_LIFETIME_MS)
}

function expiredUploadIntent(task, now, prefix) {
  return !prefix && task?.cloudPath && uploadIntentCreatedAt(task) <= now - UPLOAD_INTENT_RETENTION_MS
}

const cleanupRemovals = new WeakMap()

function markCleanupRemoval(data, key) {
  data[`mediaCleanup.${key}`] = _.remove()
  let removed = cleanupRemovals.get(data)
  if (!removed) {
    removed = new Set()
    cleanupRemovals.set(data, removed)
  }
  removed.add(key)
}

function intentCloudPath(fileID, coupleId) {
  if (typeof fileID !== 'string' || !fileID.startsWith('cloud://')) return null
  const prefix = uploadPathPrefix()
  if (prefix) return fileID.startsWith(prefix) ? fileID.slice(prefix.length) : null
  if (!cloudFileInPath(fileID, `moments/${coupleId}/`) && !cloudFileInPath(fileID, `avatars/${coupleId}/`)) return null
  const separator = fileID.indexOf('/', 'cloud://'.length)
  return separator >= 'cloud://'.length + 1 ? fileID.slice(separator + 1) : null
}

function settleUploadIntents(data, couple, coupleId, fileIDs = []) {
  const cleanup = couple?.mediaCleanup
  if (!cleanup || typeof cleanup !== 'object') return
  for (const fileID of new Set(fileIDs)) {
    if (!fileID || typeof fileID !== 'string') continue
    const cloudPath = intentCloudPath(fileID, coupleId)
    if (cloudPath) {
      const intentKey = uploadIntentKey(cloudPath)
      if (Object.hasOwn(cleanup, intentKey) && !Object.hasOwn(data, `mediaCleanup.${intentKey}`)) {
        markCleanupRemoval(data, intentKey)
      }
    }
    const uploadKey = hashSecret(`upload-file:${fileID}`).slice(0, 32)
    if (Object.hasOwn(cleanup, uploadKey) && !Object.hasOwn(data, `mediaCleanup.${uploadKey}`)) {
      markCleanupRemoval(data, uploadKey)
    }
  }
}

function enforceCleanupCapacity(data, couple) {
  const root = 'mediaCleanup.'
  const removed = cleanupRemovals.get(data)
  const additions = Object.keys(data).filter(field => {
    if (!field.startsWith(root)) return false
    const key = field.slice(root.length)
    return !removed?.has(key) && !Object.hasOwn(couple.mediaCleanup || {}, key)
  })
  if (!additions.length) return
  const tasks = Object.entries(couple.mediaCleanup || {}).filter(([key]) => !removed?.has(key))
  if (tasks.length + additions.length <= MAX_CLEANUP_QUEUE) return
  const now = Date.now()
  const prefix = uploadPathPrefix()
  const removable = tasks.filter(([key, task]) => !Object.hasOwn(data, root + key) &&
    (!task || task.completed === true || expiredUploadIntent(task, now, prefix)))
    .sort(([, a], [, b]) => (a?.readyAt || 0) - (b?.readyAt || 0))
  const excess = tasks.length + additions.length - MAX_CLEANUP_QUEUE
  if (removable.length < excess) throw new BusinessRejection('媒体清理队列已满，请清理后重试')
  for (const [key] of removable.slice(0, excess)) markCleanupRemoval(data, key)
}

function addMediaCleanupToUpdate(data, couple, fileIDs, readyAt, kind) {
  const key = hashSecret(JSON.stringify([kind, fileIDs])).slice(0, 32)
  if (!couple.mediaCleanup?.[key]) data[`mediaCleanup.${key}`] = { fileIDs, readyAt }
  enforceCleanupCapacity(data, couple)
}

function uploadIntentKey(path) {
  return hashSecret(`upload-intent:${path}`).slice(0, 32)
}

async function enqueueMediaCleanup(coupleId, tasks, openid, { maxUploadIntents } = {}) {
  await db.runTransaction(async transaction => {
    const couples = transaction.collection('couples')
    const couple = await optionalDoc(couples, coupleId)
    if (openid !== undefined) assertSpaceWriteMember(openid, couple)
    else if (!couple) throw new Error('空间不存在')
    const data = {}
    let newIntents = 0
    for (const [key, task] of tasks) {
      const current = couple.mediaCleanup?.[key]
      if (!current) {
        data[`mediaCleanup.${key}`] = task
        if (task?.cloudPath) newIntents++
      } else if (current.cloudPath && task.fileIDs && coverPath(current.cloudPath, coupleId)) {
        data[`mediaCleanup.${key}`] = _.set(task)
      }
    }
    if (maxUploadIntents !== undefined && newIntents > 0) {
      const now = Date.now()
      const prefix = uploadPathPrefix()
      const activeIntents = Object.values(couple.mediaCleanup || {}).filter(task =>
        task?.cloudPath && !task.completed && !expiredUploadIntent(task, now, prefix)).length
      if (activeIntents + newIntents > maxUploadIntents) {
        throw new BusinessRejection('媒体清理队列已满，请清理后重试')
      }
    }
    enforceCleanupCapacity(data, couple)
    if (Object.keys(data).length) assertReadSucceeded(await couples.doc(coupleId).update({ data }), 'couples')
  })
}

async function registerUploadIntent(openid, payload = {}) {
  const { coupleId, cloudPath, cloudPaths } = payload
  const batch = cloudPaths !== undefined
  const paths = batch ? cloudPaths : [cloudPath]
  if (!Array.isArray(paths) || !paths.length || paths.length > 24) throw new Error('每批须登记 1 至 24 个上传路径')
  const prefix = `moments/${coupleId}/`
  const uniquePaths = [...new Set(paths)]
  const createdAt = Date.now()
  const tasks = uniquePaths.map(path => {
    const cover = coverPath(path, coupleId) && !!uploadPathPrefix()
    if (!cover && (typeof path !== 'string' || !path.startsWith(prefix) ||
        !/^(images|videos|voices|previews|picks)\/\d{13}_[a-z0-9]{1,16}\.[a-zA-Z0-9_]{1,24}$/.test(path.slice(prefix.length)))) {
      throw new Error('上传路径无效')
    }
    return [uploadIntentKey(path), { cloudPath: path, createdAt, readyAt: createdAt + UPLOAD_INTENT_LIFETIME_MS }]
  })
  await enqueueMediaCleanup(coupleId, tasks, openid, { maxUploadIntents: MAX_UPLOAD_INTENT_QUEUE })
  return batch ? { cloudPaths: uniquePaths } : { cloudPath }
}

async function cleanupUploadedFiles(openid, payload = {}) {
  const { coupleId, fileIDs = payload.fileID ? [payload.fileID] : [] } = payload
  if (!Array.isArray(fileIDs) || fileIDs.length > CLOUD_DELETE_BATCH_SIZE) throw new Error('每批最多登记 50 个文件')
  const prefixes = [`moments/${coupleId}/`, `avatars/${coupleId}/`]
  const acceptedFileIDs = [...new Set(fileIDs)].filter(id => coverFileInSpace(id, coupleId) ||
    prefixes.some(prefix => cloudFileInPath(id, prefix) && id.length <= 1024 && id.slice(id.indexOf('/', 'cloud://'.length) + 1).length > prefix.length))
  const readyAt = Date.now() + 3600000
  await enqueueMediaCleanup(coupleId, acceptedFileIDs.map(fileID => {
    const key = coverFileInSpace(fileID, coupleId) ? uploadIntentKey(fileID.slice(uploadPathPrefix().length))
      : hashSecret(`upload-file:${fileID}`).slice(0, 32)
    return [key, { fileIDs: [fileID], readyAt }]
  }), openid)
  return { queued: acceptedFileIDs.length, acceptedFileIDs }
}

function backupArtifactPath(coupleId, id) {
  return `backups/${coupleId}/${id}/`
}

function backupBatchFilename(batch) {
  return `batch-${batch}.json`
}

function cleanupBackupArtifacts(coupleId, task) {
  const artifacts = task.backupArtifacts
  const prefix = uploadPathPrefix(artifacts.prefix)
  if (!prefix || !/^[a-f0-9]{24}$/.test(artifacts.id) ||
      !Number.isSafeInteger(artifacts.batches) || artifacts.batches < 1) return null
  const base = `${prefix}${backupArtifactPath(coupleId, artifacts.id)}`
  const cursor = task.backupArtifactCursor ?? 0
  const total = artifacts.batches + 2
  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor >= total) return null
  const fileIDs = []
  for (let index = cursor; index < Math.min(total, cursor + CLOUD_DELETE_BATCH_SIZE); index++) {
    const name = index === 0 ? 'snapshot.json' : index === 1 ? 'pins.json' : backupBatchFilename(index - 1)
    fileIDs.push(`${base}${name}`)
  }
  return { fileIDs, cursor, total }
}

async function readCleanupSnapshot(fileID, coupleId, pins = false) {
  try {
    const source = await cloud.downloadFile({ fileID })
    const snapshot = JSON.parse(source.fileContent.toString('utf8'))
    const exportedAt = pins ? snapshot.exportedAt : snapshot.records?.exportedAt
    const fileIDs = pins ? snapshot.fileIDs : snapshot.files?.map(file => file?.fileID)
    if (snapshot.coupleId !== coupleId || !Number.isFinite(exportedAt) ||
        !Array.isArray(fileIDs) || fileIDs.some(id => typeof id !== 'string' || !id.startsWith('cloud://'))) {
      throw new Error('备份引用不完整')
    }
    return { retainUntil: exportedAt + BACKUP_LIFETIME_MS + BACKUP_GRACE_MS, fileIDs }
  } catch (error) {
    console.warn('backup cleanup snapshot unavailable', error.message)
    return null
  }
}

async function readCleanupMedia(coupleId, fileIDs) {
  const referenceFields = [
    'images', 'videos', 'videoCover', 'imagePreviews.fileID', 'livePhotos.cover', 'livePhotos.video', 'voices.fileID',
    // Recognize legacy objects in string arrays so a matching row fails closed.
    'images.fileID', 'videos.fileID',
  ]
  const projection = { coupleId: true, images: true, videos: true, videoCover: true, imagePreviews: true, livePhotos: true, voices: true }
  const pathValue = value => value == null || typeof value === 'string'
  const listOf = (value, valid) => value == null || (Array.isArray(value) && value.every(valid))
  const used = new Set()
  for (const name of ['moments', 'rants']) {
    const unchecked = new Set(fileIDs.filter(id => !used.has(id)))
    while (unchecked.size) {
      const batch = [...unchecked].slice(0, 20)
      const values = _.in(batch)
      const references = _.or(referenceFields.map(field => ({ [field]: values })))
      let data
      try {
        const result = await db.collection(name).where(_.and([{ coupleId }, references])).field(projection).limit(1).get()
        data = result?.data
      } catch (error) {
        const code = String(error?.errCode ?? error?.code ?? '')
        if (name === 'rants' && ['-502005', 'TCB_DB_COLLECTION_NOT_EXISTS', 'DATABASE_COLLECTION_NOT_EXIST'].includes(code)) break
        throw error
      }
      if (!Array.isArray(data) || data.length > 1) throw new Error('清理引用查询结果不完整')
      if (!data.length) {
        for (const id of batch) unchecked.delete(id)
        continue
      }
      const [row] = data
      if (row?.coupleId !== coupleId || !listOf(row.images, pathValue) || !listOf(row.videos, pathValue) || !pathValue(row.videoCover) ||
          !listOf(row.imagePreviews, preview => preview && typeof preview.image === 'string' && typeof preview.fileID === 'string') ||
          !listOf(row.livePhotos, photo => photo && typeof photo === 'object' && pathValue(photo.cover) && pathValue(photo.video)) ||
          !listOf(row.voices, voice => voice && typeof voice === 'object' && pathValue(voice.fileID))) {
        throw new Error('清理引用记录格式不完整')
      }
      // A successful query must resolve at least one candidate. Removing hits
      // bounds lookups even when thousands of records reference the same file.
      const hits = collectMomentFileIDs(row).filter(id => unchecked.has(id))
      if (!hits.some(id => batch.includes(id))) throw new Error('清理引用查询结果不一致')
      for (const id of hits) {
        unchecked.delete(id)
        used.add(id)
      }
    }
  }
  return used
}

async function drainMediaCleanup(coupleId, lease) {
  const couple = await getCoupleDoc(coupleId, ['mediaCleanup', 'backupCaptures', 'picks'])
  const now = Date.now()
  const tasks = Object.entries(couple?.mediaCleanup || {}).filter(([, task]) => task && Number.isFinite(task.readyAt))
  const pending = tasks.filter(([, task]) => task.readyAt <= now)
    .sort(([, left], [, right]) => left.readyAt - right.readyAt).slice(0, CLEANUP_TASK_LIMIT)
  if (!pending.length) return { processed: 0, deferred: 0 }

  const isSnapshot = id => cloudFileInPath(id, `backups/${coupleId}/`) && id.endsWith('/snapshot.json')
  const isZip = id => cloudFileInPath(id, `backups/${coupleId}/`) && id.endsWith('.zip')
  const snapshotReads = new Map()
  const inspect = (fileID, pins = false) => {
    if (!snapshotReads.has(fileID) && snapshotReads.size < MAX_CLEANUP_SNAPSHOT_READS) {
      snapshotReads.set(fileID, readCleanupSnapshot(fileID, coupleId, pins))
    }
    return snapshotReads.get(fileID)
  }
  const snapshotExpiry = (task, fileID) => task.snapshotFileID === fileID && Number.isFinite(task.retainUntil) ? task.retainUntil : null
  const prefix = uploadPathPrefix()
  const candidates = pending.map(([key, task]) => {
    if (expiredUploadIntent(task, now, prefix) || task.completed === true) return { key, task, fileIDs: [], discard: true }
    const artifacts = task.backupArtifacts ? cleanupBackupArtifacts(coupleId, task) : null
    const fileIDs = artifacts?.fileIDs ?? (Array.isArray(task.fileIDs) ? task.fileIDs : task.cloudPath && prefix ? [`${prefix}${task.cloudPath}`] : [])
    return { key, task, fileIDs, artifacts }
  })
  // Inspect due snapshots first so an unreadable historical snapshot cannot starve unrelated work.
  for (const { task, fileIDs } of candidates) {
    if (task.backupArtifacts) continue
    for (const id of fileIDs) if (isSnapshot(id) && snapshotExpiry(task, id) === null) await inspect(id)
  }
  let unknown = Object.values(couple.backupCaptures || {}).some(capture => capture?.expiresAt > now)
  // Active references finish an intent. Snapshot pins only postpone deletion of a detached file.
  const activeFiles = new Set([couple.memberA?.avatarUrl, couple.memberB?.avatarUrl, couple.cover?.fileID])
  const protectedFiles = new Set()
  const isSpaceMedia = id => cloudFileInPath(id, `moments/${coupleId}/`) || cloudFileInPath(id, `avatars/${coupleId}/`) ||
    coverFileInSpace(id, coupleId)
  const pendingMedia = [...new Set(candidates.flatMap(({ fileIDs }) => fileIDs))]
    .filter(id => isSpaceMedia(id) && !activeFiles.has(id))
  if (pendingMedia.length && !unknown) {
    for (const [, task] of tasks) {
      if (task.backupArtifacts) {
        if (!task.snapshotFileID || task.retainUntil <= now) continue
        const artifacts = cleanupBackupArtifacts(coupleId, task)
        const pins = artifacts?.cursor === 0 && task.snapshotFileID === artifacts.fileIDs[0] &&
          task.backupPinsFileID === artifacts.fileIDs[1] && await inspect(task.backupPinsFileID, true)
        if (!pins || pins.retainUntil !== task.retainUntil) { unknown = true; continue }
        for (const id of pins.fileIDs) protectedFiles.add(id)
        continue
      }
      for (const id of Array.isArray(task.fileIDs) ? task.fileIDs : []) {
        if (!isSnapshot(id) || (snapshotExpiry(task, id) ?? Infinity) <= now) continue
        const snapshot = await inspect(id)
        if (!snapshot) { unknown = true; continue }
        if (snapshot.retainUntil > now) for (const id of snapshot.fileIDs) protectedFiles.add(id)
      }
    }
  }
  const used = new Set((couple.picks || []).map(item => item.photoFileId).filter(Boolean))
  const mediaCandidates = new Set(pendingMedia.filter(id => !protectedFiles.has(id) && !used.has(id)).slice(0, CLOUD_DELETE_BATCH_SIZE))
  if (mediaCandidates.size && !unknown) {
    try {
      for (const id of await readCleanupMedia(coupleId, [...mediaCandidates])) used.add(id)
    } catch (error) {
      unknown = true
      console.warn('pending cleanup references', error.message)
    }
  }

  const deletable = new Set()
  const rows = []
  for (const candidate of candidates) {
    const { task, fileIDs } = candidate
    const deferred = new Set()
    const attempted = new Set()
    for (const id of fileIDs) {
      if (candidate.artifacts) {
        if (task.retainUntil > now) { deferred.add(id); continue }
      } else if (isSnapshot(id)) {
        const retainUntil = snapshotExpiry(task, id) ?? (await inspect(id))?.retainUntil
        if (!Number.isFinite(retainUntil) || retainUntil > now) { deferred.add(id); continue }
      } else if (!isZip(id)) {
        if (!isSpaceMedia(id)) { deferred.add(id); continue }
        if (used.has(id) || activeFiles.has(id)) continue
        if (unknown || !mediaCandidates.has(id)) { deferred.add(id); continue }
      }
      if (deletable.size >= CLOUD_DELETE_BATCH_SIZE && !deletable.has(id)) { deferred.add(id); continue }
      deletable.add(id)
      attempted.add(id)
    }
    rows.push({ ...candidate, deferred, attempted })
  }
  assertExclusiveLease(await getCoupleDoc(coupleId, ['spaceGate']), lease)
  const failed = new Set(await deleteCloudFiles([...deletable]))
  const data = {}
  let deferredCount = 0
  for (const { key, task, deferred, attempted, artifacts, discard } of rows) {
    if (discard) {
      data[`mediaCleanup.${key}`] = _.remove()
      continue
    }
    if (task.backupArtifacts) {
      const complete = artifacts && !deferred.size && ![...attempted].some(id => failed.has(id))
      const cursor = complete ? artifacts.cursor + artifacts.fileIDs.length : task.backupArtifactCursor ?? 0
      data[`mediaCleanup.${key}`] = complete && cursor === artifacts.total ? _.remove() :
        _.set({ ...task, backupArtifactCursor: cursor, readyAt: Date.now() + CLEANUP_RETRY_MS })
      if (!complete || cursor < artifacts.total) deferredCount++
      continue
    }
    let momentId = task.momentId
    if (momentId) {
      try {
        const current = await optionalDoc(db.collection('moments'), momentId)
        if (!current || isDeletedRequest(current, coupleId)) {
          const results = await Promise.allSettled(['moment_comments', 'moment_likes'].map(async name => {
            try { await db.collection(name).where({ coupleId, momentId }).remove() } catch (error) {
              if (!isCollectionMissingError(error)) throw error
            }
          }))
          const failure = results.find(result => result.status === 'rejected')
          if (failure) throw failure.reason
        }
        momentId = undefined
      } catch (error) { console.warn('pending cleanup interactions', error.message) }
    }
    const remaining = [...deferred, ...[...attempted].filter(id => failed.has(id))]
    const field = `mediaCleanup.${key}`
    if (remaining.length || momentId || (task.cloudPath && !prefix)) {
      const retry = { ...task, readyAt: Date.now() + CLEANUP_RETRY_MS }
      if (task.cloudPath) retry.createdAt = uploadIntentCreatedAt(task)
      if (!momentId) delete retry.momentId
      if (!task.cloudPath) retry.fileIDs = remaining
      data[field] = _.set(retry)
      deferredCount++
    } else data[field] = _.remove()
  }
  await db.collection('couples').doc(coupleId).update({ data })
  return { processed: rows.length, deferred: deferredCount }
}

async function runMediaCleanup(openid, coupleId, maintenance = false, background = false) {
  if (background) {
    const { couple } = await requireMember(openid, coupleId, ['mediaCleanup'])
    if (!Object.values(couple.mediaCleanup || {}).some(task => Number.isFinite(task?.readyAt) && task.readyAt <= Date.now())) {
      return { processed: 0, deferred: 0 }
    }
  }
  const lease = await acquireSpaceLease(openid, coupleId, { allowInactive: maintenance, maintenance, exclusive: true })
  try { return await drainMediaCleanup(coupleId, lease) } finally { await safelyReleaseSpaceLease(lease) }
}

async function runScheduledMediaCleanup() {
  const state = db.collection('maintenance_state')
  const checkpoint = await optionalDoc(state, CLEANUP_TRIGGER)
  const where = checkpoint?.after ? { _id: _.gt(checkpoint.after) } : {}
  const { data } = await db.collection('couples').where(where).orderBy('_id', 'asc')
    .field({ _id: true, mediaCleanup: true }).limit(3).get()
  let processed = 0
  for (const couple of data) {
    if (!Object.values(couple.mediaCleanup || {}).some(task => task?.readyAt <= Date.now())) continue
    try {
      const outcome = await runMediaCleanup(null, couple._id, true)
      processed += outcome.processed
    } catch (error) { console.warn('scheduled media cleanup', error.message) }
  }
  await state.doc(CLEANUP_TRIGGER).set({ data: { after: data.length === 3 ? data[2]._id : '' } })
  return { spaces: data.length, processed }
}

async function resolveMediaUrls(openid, payload = {}) {
  const { coupleId, fileIDs = [] } = payload
  if (!Array.isArray(fileIDs) || fileIDs.length > 100) throw new Error('每次最多解析100个媒体文件')
  const bucket = uploadPathPrefix()
  const needsIntents = fileIDs.some(id => coverFileInSpace(id, coupleId))
  const { couple } = await requireMember(openid, coupleId, needsIntents ? ['mediaCleanup'] : [])
  const allowed = [`moments/${coupleId}/`, `avatars/${coupleId}/`]
  const safeFileIDs = [...new Set(fileIDs)].filter(id => {
    if (allowed.some(prefix => cloudFileInPath(id, prefix))) return !bucket || id.startsWith(bucket)
    if (!coverFileInSpace(id, coupleId)) return false
    if (couple.cover?.fileID === id) return !!publicCover(couple.cover, coupleId)
    const path = id.slice(bucket.length)
    const task = couple.mediaCleanup?.[uploadIntentKey(path)]
    return task?.cloudPath === path && !task.completed && task.readyAt > Date.now() &&
      uploadIntentCreatedAt(task) + UPLOAD_INTENT_LIFETIME_MS > Date.now()
  })
  return resolveSpaceMediaUrls(coupleId, couple, safeFileIDs)
}

async function resolveSpaceMediaUrls(coupleId, couple, safeFileIDs) {
  if (couple.hasCapsules && safeFileIDs.some(id => cloudFileInPath(id, `moments/${coupleId}/`) &&
      !cloudFileInPath(id, `moments/${coupleId}/picks/`))) {
    const locked = await getAllByWhere('moments', { coupleId, kind: 'post', unlockDate: _.gt(todayKey()) }, { field: {
      images: true, videos: true, videoCover: true, livePhotos: true, voices: true, imagePreviews: true,
    } })
    const protectedIDs = new Set(locked.flatMap(collectStoredMedia))
    return resolveFileUrls(safeFileIDs.filter(id => !protectedIDs.has(id)), 3000)
  }
  return resolveFileUrls(safeFileIDs, 3000)
}

async function insertCheckinSystemMoment(moments, id, coupleId, date, streakDays, createdAt) {
  await moments.doc(id).set({
    data: {
      coupleId,
      kind: 'system',
      systemKind: 'checkin',
      checkinDate: date,
      content: `今天你们都签到了 · 连续双人签到 ${streakDays} 天`,
      images: [],
      videos: [],
      livePhotos: [],
      voices: [],
      location: null,
      tag: '',
      authorOpenid: 'system',
      authorRole: 'A',
      createdAt,
      momentDate: date,
      sortAt: sortAtForMomentDate(date, createdAt),
      meta: { date, streakDays },
    },
  })
}

async function deleteRecord(openid, payload, collection, id, remove) {
  const { coupleId } = payload
  const lease = await acquireSpaceLease(openid, coupleId, { exclusive: true, async readRecord(transaction) {
    const record = await optionalDoc(transaction.collection(collection), id)
    if (!record || (collection === 'moments' && isDeletedRequest(record, coupleId))) return null
    if (record.coupleId !== coupleId) throw new Error(collection === 'moments' ? '动态不存在' : '吐槽不存在')
    return record
  } })
  if (!lease) return { ok: true }
  const { couple, record, ...lock } = lease
  try { return await remove(openid, payload, lock, { couple, record }) } finally { await safelyReleaseSpaceLease(lock) }
}

async function deleteMoment(openid, payload, lease, { couple, record }) {
  const { coupleId, momentId } = payload
  const fileIDs = collectMomentFileIDs(record)
  const mediaBytes = Number.isFinite(record.mediaBytes)
    ? record.mediaBytes : await measureCloudFileBytes(fileIDs).catch(() => null)
  const needsRebuild = !hasValidUsage(couple)
  const reconciledUsage = mediaBytes !== null && needsRebuild
    ? await rebuildUsage(coupleId, { returnNullOnMediaError: true })
    : null
  // The exclusive space lease covers this scan and the deletion transaction.
  // A file still referenced by a remaining record must be measured successfully.
  const remainingUsage = mediaBytes === null || (needsRebuild && reconciledUsage === null)
    ? await rebuildUsage(coupleId, { excludeMomentId: momentId })
    : null
  await db.runTransaction(async transaction => {
    const moment = await optionalDoc(transaction.collection('moments'), momentId)
    if (!moment || isDeletedRequest(moment, coupleId)) return
    if (moment.coupleId !== coupleId) throw new Error('动态不存在')
    const coupleRes = await transaction.collection('couples').doc(coupleId).get()
    const couple = coupleRes.data
    if (!couple) throw new Error('空间不存在')
    assertAccessActive(couple)
    if (!roleOf(openid, couple)) throw new Error('无权访问该空间')
    assertExclusiveLease(couple, lease)
    const usage = hasValidUsage(couple)
      ? usageOf(couple)
      : reconciledUsage
    if (!remainingUsage && !usage) throw new Error('空间用量已更新，请重试删除')
    const document = transaction.collection('moments').doc(momentId)
    if (moment.kind !== 'system' && /^[a-f0-9]{32}$/.test(momentId)) {
      await document.set({ data: requestDeletionMarker(coupleId) })
    } else {
      await document.remove()
    }
    const data = {
        ...(moment.kind === 'system' ? {} : { timelineVersion: timelineVersionOf(couple) + 1 }),
        ...(couple.curatedBooks?.some(book => book.ids.includes(momentId)) ? {
          curatedBooks: _.set(couple.curatedBooks.map(book => book.ids.includes(momentId) ? {
            ...book, ids: book.ids.filter(id => id !== momentId), version: book.version + 1,
          } : book)),
        } : {}),
        ...(couple.wishes?.some(wish => wish.momentId === momentId) ? {
          wishes: _.set(couple.wishes.map(wish => {
            if (wish.momentId !== momentId) return wish
            const { momentId: removed, ...unlinked } = wish
            return unlinked
          })),
          wishVersion: (couple.wishVersion || 0) + 1,
        } : {}),
        usage: remainingUsage ?? {
          momentCount: Math.max(0, usage.momentCount - (moment.kind === 'system' ? 0 : 1)),
          mediaItems: Math.max(0, usage.mediaItems - integerOr(moment.mediaItems, countMomentMedia(moment), 0)),
          storageBytes: Math.max(0, usage.storageBytes - mediaBytes),
        },
        ...(hasValidUsage(couple) ? {} : { usageVersion: USAGE_VERSION }),
        [`mediaCleanup.${hashSecret(momentId).slice(0, 32)}`]: {
          fileIDs, momentId, readyAt: Date.now(),
        },
    }
    clearDetachedCover(data, couple, coupleId, roleOf(openid, couple), momentId, null)
    enforceCleanupCapacity(data, couple)
    await transaction.collection('couples').doc(coupleId).update({ data })
  })
  return { ok: true }
}

async function listCheckins(openid, payload = {}) {
  const { coupleId, year, month } = payload
  await requireMember(openid, coupleId)
  const y = Number(year)
  const m = Number(month)
  if (!y || !m || m < 1 || m > 12) throw new Error('请选择有效月份')

  const prefix = `${y}-${String(m).padStart(2, '0')}`
  const lastDay = new Date(y, m, 0).getDate()
  const startKey = `${prefix}-01`
  const endKey = `${prefix}-${String(lastDay).padStart(2, '0')}`

  const records = await getAllByWhere('checkins', {
    coupleId,
    date: _.gte(startKey).and(_.lte(endKey)),
  })
  return records.map(c => {
    const { _id, ...rest } = c
    return { id: _id, ...rest }
  })
}

async function addCheckin(openid, payload, lease) {
  const { coupleId, mood, note, expectedDate } = payload
  const createdAt = Date.now()
  const date = todayKey(new Date(createdAt))
  if (expectedDate !== undefined && expectedDate !== date) throw new Error('签到日期已变更，请重试')
  // Legacy records have generated IDs. Discover them outside the transaction;
  // concurrent writers use deterministic IDs, and the lease excludes deletion.
  const existing = await listCheckinsForDate(coupleId, date)
  if (!existing.some(record => record.openid === openid)) await assertTextSafe(openid, note, '签到备注')
  const { data: legacyCards } = await db.collection('moments')
    .where({ coupleId, kind: 'system', systemKind: 'checkin', checkinDate: date }).limit(1).get()

  return db.runTransaction(async transaction => {
    const spaces = transaction.collection('couples')
    const records = transaction.collection('checkins')
    const moments = transaction.collection('moments')
    const couple = await optionalDoc(spaces, coupleId)
    const role = couple && roleOf(openid, couple)
    if (!role) throw new Error('无权访问该空间')
    assertAccessActive(couple)
    const id = checkinDocumentId(coupleId, date, 'member', openid)
    const saved = existing.find(record => record.openid === openid) || await optionalDoc(records, id)
    const partnerOpenid = (role === 'A' ? couple.memberB : couple.memberA)?.openid
    const partner = partnerOpenid && partnerOpenid !== openid && (
      existing.find(record => record.openid === partnerOpenid && record.role !== role) ||
      await optionalDoc(records, checkinDocumentId(coupleId, date, 'member', partnerOpenid))
    )
    const bothChecked = Boolean(partner && partner.role === (role === 'A' ? 'B' : 'A'))
    const streakDays = checkinStreak(couple, date, bothChecked)
    const cardId = checkinDocumentId(coupleId, date, 'system')
    const needsCard = bothChecked && !legacyCards.length && !(await optionalDoc(moments, cardId))
    const needsStreak = bothChecked && (couple.lastStreakDate !== date || couple.streakDays !== streakDays)

    const now = Date.now()
    if (!(couple.spaceGate?.tickets?.[lease.token] > now) || couple.spaceGate.backup?.expiresAt > now) {
      throw new Error('空间操作窗口已结束，请重试')
    }
    if (todayKey(new Date(now)) !== date) throw new Error('签到日期已变更，请重试')
    const fields = saved || { coupleId, date, openid, role, mood: mood || null, note: (note || '').trim(), createdAt }
    if (!saved) await records.doc(id).set({ data: fields })
    if (needsCard) await insertCheckinSystemMoment(moments, cardId, coupleId, date, streakDays, createdAt)
    if (!saved || needsCard || needsStreak) {
      // Both roles write the same document, so concurrent first check-ins
      // conflict and retry even though their individual record IDs differ.
      await spaces.doc(coupleId).update({ data: {
        checkinRevision: integerOr(couple.checkinRevision, 0) + 1,
        ...(needsStreak ? { streakDays, lastStreakDate: date } : {}),
      } })
    }
    return { checkin: { ...fields, id: saved?._id || id }, bothChecked, streakDays }
  })
}

async function getCheckinState(openid, payload = {}) {
  const today = todayKey()
  const { coupleId, date = today } = payload
  const { couple } = await requireMember(openid, coupleId)
  const list = await listCheckinsForDate(coupleId, date)
  const todayList = date === today ? list : await listCheckinsForDate(coupleId, today)
  return {
    checkins: list,
    bothChecked: bothRolesOn(list),
    hasCheckedIn: list.some(record => record.openid === openid),
    streakDays: checkinStreak(couple, today, bothRolesOn(todayList)),
  }
}

function anniversaryResponse(id, record, now) {
  const { _id, addRequestFingerprint, version, ...fields } = record
  return { id, ...fields, version: version ?? 0, daysLeft: daysUntilAnniversary(fields.date, fields.yearly !== false, now) }
}

function anniversaryAddFingerprint({ title, date, yearly, remind }) {
  return hashSecret(JSON.stringify([title, date, yearly, remind]))
}

function isAnniversaryCollectionMissing(error) {
  const code = error?.errCode ?? error?.code
  return String(code) === '-502005' || code === 'TCB_DB_COLLECTION_NOT_EXISTS' || isCollectionMissingError(error)
}

async function anniversaryWrite(operation) {
  try {
    return await operation()
  } catch (error) {
    if (!isAnniversaryCollectionMissing(error)) throw error
    const failure = new Error('纪念日未配置，请联系管理员创建 anniversaries 集合')
    failure.anniversaryRejected = true
    throw failure
  }
}

async function listAnniversaries(openid, payload = {}) {
  const { coupleId } = payload
  await requireMember(openid, coupleId)
  const records = await getAllByWhere('anniversaries', { coupleId }).catch(error => {
    if (isAnniversaryCollectionMissing(error)) return []
    throw error
  })
  records.sort(compareAnniversaryDateAndId)
  const now = new Date()
  return records.map(record => anniversaryResponse(record._id, record, now))
}

function compareAnniversaryDateAndId(a, b) {
  return String(a.date || '').localeCompare(String(b.date || '')) ||
    String(a._id || '').localeCompare(String(b._id || ''))
}

async function assertAnniversaryTitleSafe(openid, title) {
  try {
    await assertTextSafe(openid, title, '纪念日名称')
  } catch (error) {
    if (error.message === '纪念日名称含有不合适的信息，请修改后重试') error.anniversaryRejected = true
    throw error
  }
}

async function addAnniversary(openid, payload = {}, requireRequestId = false) {
  const { coupleId, title, date, yearly = true, remind = true, requestId } = payload
  await requireMember(openid, coupleId)
  if (typeof title !== 'string' || !title.trim()) throw new Error('请填写纪念日名称')
  if (requireRequestId && (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(requestId))) {
    throw new Error('缺少有效的纪念日请求编号')
  }

  const id = requireRequestId ? hashSecret(JSON.stringify([coupleId, openid, requestId])).slice(0, 32) : null
  const fields = { title: title.trim(), date, yearly: !!yearly, remind: !!remind }
  const fingerprint = anniversaryAddFingerprint(fields)
  const replay = saved => {
    if (isDeletedRequest(saved, coupleId)) rejectDeletedRequest('这个纪念日已添加，后来被删除')
    const original = saved.addRequestFingerprint || anniversaryAddFingerprint(saved)
    if (saved.coupleId !== coupleId || original !== fingerprint) {
      throw new Error('纪念日请求编号与原记录不匹配')
    }
    return anniversaryResponse(id, saved)
  }
  if (id) {
    const existing = await anniversaryWrite(() => optionalDoc(db.collection('anniversaries'), id))
    if (existing) return replay(existing)
  }

  if (!date) throw new Error('请选择日期')
  if (typeof date !== 'string' || date.length !== 10) throw new Error('日期格式不正确')
  assertValidDateKey(date)
  await assertAnniversaryTitleSafe(openid, fields.title)
  const data = { coupleId, ...fields, createdAt: Date.now(), version: 1 }
  const documentId = id || randomToken(12)
  return anniversaryWrite(() => db.runTransaction(async transaction => {
    const couples = transaction.collection('couples')
    const couple = await optionalDoc(couples, coupleId)
    if (!couple) throw new Error('空间不存在')
    if (!roleOf(openid, couple)) throw new Error('无权访问该空间')
    assertAccessActive(couple)
    const collection = transaction.collection('anniversaries')
    if (id) {
      const existing = await optionalDoc(collection, id)
      if (existing) return replay(existing)
    }
    await collection.doc(documentId).set({ data })
    await couples.doc(coupleId).update({ data: {
      anniversaryRevision: randomToken(12),
      anniversaryVersion: integerOr(couple.anniversaryVersion, 0) + 1,
    } })
    return anniversaryResponse(documentId, data)
  }))
}

const ANNIVERSARY_EDIT_RECEIPT_MS = 24 * 60 * 60 * 1000
const ANNIVERSARY_EDIT_RECEIPT_LIMIT = 256
const ANNIVERSARY_EDIT_CLOCK_SKEW_MS = 5 * 60 * 1000

async function updateAnniversary(openid, payload = {}, once = false) {
  const { coupleId, anniversaryId, baseline, changes, requestId } = payload
  const { couple: authorizedCouple } = await requireMember(openid, coupleId, once ? ['anniversaryEditReceipts'] : [])
  if (typeof anniversaryId !== 'string' || !anniversaryId) throw new Error('纪念日不存在')
  const labels = { title: '名称', date: '日期', yearly: '重复方式' }
  const patchMode = Object.hasOwn(payload, 'baseline') || Object.hasOwn(payload, 'changes')
  if (patchMode && (!baseline || typeof baseline.title !== 'string' || typeof baseline.date !== 'string' ||
      typeof baseline.yearly !== 'boolean' || !changes || typeof changes !== 'object' || Array.isArray(changes) ||
      Object.keys(changes).some(key => !Object.hasOwn(labels, key)))) {
    throw new Error('纪念日编辑数据无效，请重新打开编辑')
  }
  const input = patchMode ? changes : { title: payload.title, date: payload.date, yearly: payload.yearly }
  const fields = {}
  if (Object.hasOwn(input, 'title')) {
    if (typeof input.title !== 'string' || !input.title.trim()) throw new Error('请填写纪念日名称')
    fields.title = input.title.trim()
  }
  if (Object.hasOwn(input, 'date')) {
    if (typeof input.date !== 'string' || input.date.length !== 10) throw new Error('日期格式不正确')
    assertValidDateKey(input.date)
    fields.date = input.date
  }
  if (Object.hasOwn(input, 'yearly')) {
    if (typeof input.yearly !== 'boolean') throw new Error('请选择纪念日重复方式')
    fields.yearly = input.yearly
  }
  if (patchMode) {
    for (const key of Object.keys(fields)) if (fields[key] === baseline[key]) delete fields[key]
  }
  let key, fingerprint, issuedAt, expiresAt
  const assertRequestWindow = now => {
    if (now >= expiresAt) throw new Error('修改确认已超出有效时间，请刷新后重新编辑')
    if (issuedAt > now + ANNIVERSARY_EDIT_CLOCK_SKEW_MS) {
      throw new Error('设备时间比服务器快超过 5 分钟，请开启自动设置时间后重试纪念日修改')
    }
  }
  const confirmed = (couple, now) => {
    const receipt = couple.anniversaryEditReceipts?.[key]
    if (!receipt || receipt.expiresAt <= now) return false
    if (receipt.fingerprint !== fingerprint) throw new Error('修改请求编号与提交内容不匹配')
    return true
  }
  if (once) {
    if (!patchMode || typeof requestId !== 'string' || !/^\d{13}_[a-z0-9]{10,32}$/.test(requestId)) {
      throw new Error('纪念日修改请求编号无效')
    }
    issuedAt = Number(requestId.slice(0, 13))
    expiresAt = issuedAt + ANNIVERSARY_EDIT_RECEIPT_MS
    const now = Date.now()
    assertRequestWindow(now)
    key = hashSecret(JSON.stringify([openid, coupleId, requestId]))
    const keys = Object.keys(fields).sort()
    fingerprint = hashSecret(JSON.stringify([anniversaryId, baseline.title, baseline.date, baseline.yearly,
      keys.map(field => [field, fields[field]])]))
    if (confirmed(authorizedCouple, now)) return { requestId }
  }
  if (fields.title !== undefined) await assertAnniversaryTitleSafe(openid, fields.title)

  const commit = () => anniversaryWrite(() => db.runTransaction(async transaction => {
    const couples = transaction.collection('couples')
    const couple = await optionalDoc(couples, coupleId)
    if (!couple) throw new Error('空间不存在')
    if (!roleOf(openid, couple)) throw new Error('无权访问该空间')
    assertAccessActive(couple)
    const now = Date.now()
    if (once) {
      assertRequestWindow(now)
      if (confirmed(couple, now)) return { requestId }
    }
    const collection = transaction.collection('anniversaries')
    const record = await optionalDoc(collection, anniversaryId)
    if (!record || record.coupleId !== coupleId) throw new Error('纪念日不存在')
    const updates = { ...fields }
    const title = typeof record.title === 'string' ? record.title : ''
    const current = {
      title: patchMode ? title.trim() : title,
      date: typeof record.date === 'string' ? record.date : '',
      yearly: record.yearly !== false,
    }
    const conflicts = []
    for (const key of Object.keys(updates)) {
      if (current[key] === updates[key]) delete updates[key]
      else if (patchMode && current[key] !== baseline[key]) conflicts.push(key)
    }
    if (conflicts.length) {
      throw new Error(`纪念日的${conflicts.map(key => labels[key]).join('、')}已被修改，请刷新列表后重新编辑`)
    }
    const coupleChanges = {}
    if (once) {
      // Keep every live receipt. Expired request IDs cannot be applied as new edits.
      const receipts = Object.fromEntries(Object.entries(couple.anniversaryEditReceipts || {})
        .filter(([, receipt]) => receipt.expiresAt > now))
      if (Object.keys(receipts).length >= ANNIVERSARY_EDIT_RECEIPT_LIMIT) {
        throw new Error('空间近期的修改确认较多，请稍后重试')
      }
      receipts[key] = { fingerprint, expiresAt }
      coupleChanges.anniversaryEditReceipts = _.set(receipts)
    }
    if (Object.keys(updates).length) {
      updates.version = (record.version ?? 0) + 1
      if (!Number.isSafeInteger(updates.version)) throw new Error('纪念日版本无效，请联系管理员')
      // Preserve the first add fingerprint even after a partner edits this row.
      if (!record.addRequestFingerprint && /^[a-f0-9]{32}$/.test(anniversaryId)) {
        updates.addRequestFingerprint = anniversaryAddFingerprint(record)
      }
      await collection.doc(anniversaryId).update({ data: updates })
      coupleChanges.anniversaryRevision = randomToken(12)
      coupleChanges.anniversaryVersion = integerOr(couple.anniversaryVersion, 0) + 1
    }
    if (Object.keys(coupleChanges).length) await couples.doc(coupleId).update({ data: coupleChanges })
    const saved = anniversaryResponse(anniversaryId, { ...record, ...updates })
    return once ? { requestId, saved } : saved
  }))
  if (!once) return commit()
  // Confirmed retries return above. Any request that may modify the space takes its usual ticket.
  const lease = await acquireSpaceLease(openid, coupleId)
  try {
    return await commit()
  } finally {
    await safelyReleaseSpaceLease(lease)
  }
}

async function deleteAnniversary(openid, payload = {}) {
  const { coupleId, anniversaryId, expected } = payload
  await requireMember(openid, coupleId)
  if (expected !== undefined && (!expected || typeof expected.title !== 'string' ||
      typeof expected.date !== 'string' || typeof expected.yearly !== 'boolean' || typeof expected.remind !== 'boolean' ||
      (expected.version !== undefined && (!Number.isSafeInteger(expected.version) || expected.version < 0)))) {
    throw new Error('纪念日删除确认无效，请刷新列表后重新确认')
  }
  return anniversaryWrite(() => db.runTransaction(async transaction => {
    const couple = await optionalDoc(transaction.collection('couples'), coupleId)
    if (!couple) throw new Error('空间不存在')
    if (!roleOf(openid, couple)) throw new Error('无权访问该空间')
    assertAccessActive(couple)
    const collection = transaction.collection('anniversaries')
    const record = await optionalDoc(collection, anniversaryId)
    if (!record || isDeletedRequest(record, coupleId)) return { ok: true }
    if (record.coupleId !== coupleId) throw new Error('纪念日不存在')
    if (expected && ((expected.version !== undefined && expected.version !== (record.version ?? 0)) ||
        expected.title !== (typeof record.title === 'string' ? record.title : '') ||
        expected.date !== (typeof record.date === 'string' ? record.date : '') ||
        expected.yearly !== (record.yearly !== false) || expected.remind !== (record.remind === true))) {
      throw Object.assign(new Error('纪念日已被修改，请刷新列表后重新确认删除'), { anniversaryDeleteConflict: true })
    }
    const document = collection.doc(anniversaryId)
    if (/^[a-f0-9]{32}$/.test(anniversaryId)) await document.set({ data: requestDeletionMarker(coupleId) })
    else await document.remove()
    await transaction.collection('couples').doc(coupleId).update({ data: {
      anniversaryRevision: randomToken(12),
      anniversaryVersion: integerOr(couple.anniversaryVersion, 0) + 1,
    } })
    return { ok: true }
  }))
}

const NEXT_ANNIVERSARY_CACHE_LIMIT = 256
const NEXT_ANNIVERSARY_CACHE_MS = 5 * 60 * 1000
const nextAnniversaryCache = new Map()

async function getNextAnniversary(openid, payload = {}, retryOnChange = true) {
  const { coupleId } = payload
  const { couple } = await requireMember(openid, coupleId)
  const now = new Date()
  const day = todayKey(now)
  const revision = couple.anniversaryRevision || ''
  const cached = nextAnniversaryCache.get(coupleId)
  if (cached?.day === day && cached.revision === revision && cached.expiresAt > now.getTime()) return cached.value

  const records = await getAllByWhere('anniversaries', { coupleId }, { field: { title: true, date: true, yearly: true } }).catch(error => {
    if (isAnniversaryCollectionMissing(error)) return null
    throw error
  })
  if (!records) return null
  let next = null
  let nextRecord = null
  for (const record of records) {
    const item = anniversaryResponse(record._id, record, now)
    if (!Number.isFinite(item.daysLeft) || item.daysLeft < 0) continue
    if (!next || item.daysLeft < next.daysLeft ||
        (item.daysLeft === next.daysLeft && compareAnniversaryDateAndId(record, nextRecord) < 0)) {
      next = item
      nextRecord = record
    }
  }
  const value = next ? {
    id: next.id,
    title: next.title,
    date: next.date,
    daysLeft: next.daysLeft,
    label: next.daysLeft === 0 ? '就是今天' : `还有 ${next.daysLeft} 天`,
  } : null
  const currentRevision = await readCoupleVersion(coupleId, 'anniversaryRevision')
  if ((currentRevision || '') !== revision || todayKey() !== day) {
    if (retryOnChange) return getNextAnniversary(openid, payload, false)
    throw Object.assign(new Error('纪念日刚更新，请稍后重试'), { code: 'UNAVAILABLE' })
  }
  // This read stays free of database writes. Cold instances rebuild at their first request.
  nextAnniversaryCache.delete(coupleId)
  if (nextAnniversaryCache.size >= NEXT_ANNIVERSARY_CACHE_LIMIT) {
    nextAnniversaryCache.delete(nextAnniversaryCache.keys().next().value)
  }
  nextAnniversaryCache.set(coupleId, { day, revision, value, expiresAt: now.getTime() + NEXT_ANNIVERSARY_CACHE_MS })
  return value
}

async function updateBackupJob(coupleId, key, decide) {
  return db.runTransaction(async transaction => {
    const collection = transaction.collection('couples')
    const couple = await optionalDoc(collection, coupleId)
    if (!couple) throw new Error('空间不存在')
    const now = Date.now()
    const existing = couple.backupJobs?.[key]
    const decision = decide(existing?.expiresAt > now ? existing : undefined, couple, now)
    if ('job' in decision) {
      const jobs = Object.fromEntries(Object.entries(couple.backupJobs || {}).filter(([, job]) => job.expiresAt > now))
      if (decision.job) jobs[key] = decision.job
      else delete jobs[key]
      const data = { backupJobs: _.set(jobs) }
      if (decision.releaseCapture) {
        const captures = { ...couple.backupCaptures }
        delete captures[decision.releaseCapture]
        data.backupCaptures = _.set(captures)
      }
      if (decision.cleanup) {
        const { fileID, readyAt, snapshot, staged } = decision.cleanup
        const field = `mediaCleanup.${hashSecret(staged?.path || fileID).slice(0, 32)}`
        const pinsFileID = staged && `${staged.prefix}${staged.path}pins.json`
        data[field] = staged ? _.set({
          backupArtifacts: { id: staged.id, batches: staged.batches, prefix: staged.prefix },
          fileIDs: [fileID, pinsFileID], readyAt, retainUntil: readyAt, snapshotFileID: fileID, backupPinsFileID: pinsFileID,
        }) : {
          fileIDs: [fileID], readyAt, ...(snapshot ? { snapshotFileID: fileID, retainUntil: readyAt } : {}),
        }
      }
      enforceCleanupCapacity(data, couple)
      await collection.doc(coupleId).update({ data })
    } else if (decision.staged) {
      const { id, batches, path, prefix } = decision.staged
      const data = {
        [`mediaCleanup.${hashSecret(path).slice(0, 32)}`]: {
          backupArtifacts: { id, batches, prefix }, readyAt: decision.readyAt,
          // Keep the task queued if a rollback worker encounters it before expiry cleanup.
          fileIDs: [`${prefix}${path}pins.json`],
        },
      }
      enforceCleanupCapacity(data, couple)
      await collection.doc(coupleId).update({ data })
    }
    return decision.value
  })
}

async function readBackupRecords(coupleId, range) {
  const read = (name, filters = {}) => getAllByWhere(name, { coupleId, ...filters }).catch(error => {
    if (isCollectionMissingError(error)) return []
    throw error
  })
  const parents = ['moments', 'anniversaries', 'checkins', 'notes', 'rants']
  const interactions = ['moment_comments', 'moment_likes']
  const ordered = rows => [...new Map(rows.map(row => [row._id, row])).values()]
    .sort((a, b) => a._id < b._id ? -1 : a._id > b._id ? 1 : 0)
  const normalize = moment => {
    const { momentDate } = moment
    return normalizeMomentFields({
      ...moment, momentDate: typeof momentDate === 'string' && Number.isFinite(dateKeyEpoch(momentDate)) ? momentDate : undefined,
    })
  }
  if (!range) {
    const names = [...parents, ...interactions]
    const rows = await Promise.all(names.map(name => read(name)))
    rows[0] = rows[0].filter(record => !isDeletedRequest(record, coupleId)).map(normalize)
    return Object.fromEntries(names.map((name, index) => [name, rows[index]]))
  }

  const from = Date.parse(`${range.from}T00:00:00+08:00`)
  const until = Date.parse(`${range.to}T00:00:00+08:00`) + 86400000
  const dates = _.gte(range.from).and(_.lte(range.to))
  const timestamps = _.gte(from).and(_.lt(until))
  const dateValues = _.gte(new Date(from)).and(_.lt(new Date(until)))
  const rows = await Promise.all(parents.map(async name => {
    const dayField = name === 'moments' ? 'momentDate' : 'date'
    const queries = [read(name, { [dayField]: dates }), read(name, { createdAt: timestamps })]
    if (name === 'moments') {
      // Cloud queries distinguish Date fields from numeric timestamps. Keep each read in range.
      queries.push(read(name, { createdAt: dateValues }))
      for (const field of ['sortAt', 'time']) {
        queries.push(read(name, { [field]: timestamps }), read(name, { [field]: dateValues }))
      }
    }
    const candidates = ordered((await Promise.all(queries)).flat())
    return name === 'moments' ? candidates.filter(record => !isDeletedRequest(record, coupleId)).map(normalize) : candidates
  }))
  const { selectBackupRecords } = require('./backup')
  const records = selectBackupRecords({
    ...Object.fromEntries(parents.map((name, index) => [name, rows[index]])),
    moment_comments: [], moment_likes: [],
  }, range)
  const ids = records.moments.map(moment => moment._id)
  const interactionRows = interactions.map(() => [])
  const groupSize = 100
  const groupsPerWave = 4
  for (let offset = 0; offset < ids.length; offset += groupSize * groupsPerWave) {
    const queries = []
    for (let start = offset; start < Math.min(offset + groupSize * groupsPerWave, ids.length); start += groupSize) {
      const group = ids.slice(start, start + groupSize)
      for (const [index, name] of interactions.entries()) {
        queries.push(read(name, { momentId: _.in(group) }).then(rows => interactionRows[index].push(...rows)))
      }
    }
    // Drain the wave before releasing the capture lease, including on failure.
    const results = await Promise.allSettled(queries)
    const failure = results.find(result => result.status === 'rejected')
    if (failure) throw failure.reason
  }
  for (const [index, name] of interactions.entries()) records[name] = ordered(interactionRows[index])
  return records
}

async function captureBackup(openid, coupleId, key, lease, range) {
  // The three space-wide lists are included only in an unrestricted export.
  const { couple } = await requireMember(openid, coupleId, ['curatedBooks', 'backupJobs', 'backupCaptures',
    ...(range ? [] : ['wishes', 'loverNotes', 'picks'])])
  const now = Date.now()
  const saved = couple.backupJobs?.[key]
  if (saved?.expiresAt > now) return { receipt: saved.receipt }
  if (couple.backupCaptures?.[key]?.expiresAt > now) throw new Error('备份正在规划，请稍后重试领取')
  const records = await readBackupRecords(coupleId, range)
  const today = todayKey()
  if (records.moments.some(moment => isLockedCapsule(moment, today))) {
    throw new Error('所选备份范围含尚未解锁的时光胶囊，请在解锁后备份')
  }
  // Capture the same logical fields whether browsing has migrated the record or not.
  records.moments = records.moments.map(moment => moment.kind === 'post' && moment.locationKey === undefined
    ? { ...moment, ...momentQueryFields(moment) } : moment)
  await db.runTransaction(async transaction => {
    const couples = transaction.collection('couples')
    const latest = await optionalDoc(couples, coupleId)
    assertExclusiveLease(latest, lease)
    const captures = Object.fromEntries(Object.entries(latest.backupCaptures || {}).filter(([, capture]) => capture.expiresAt > Date.now()))
    captures[key] = { token: lease.token, expiresAt: latest.spaceGate.backup.expiresAt }
    // The protection marker and lock release must become visible together.
    await couples.doc(coupleId).update({ data: {
      backupCaptures: _.set(captures), spaceGate: _.set({ ...latest.spaceGate, backup: null }),
    } })
  })
  return { couple, records, createdAt: now }
}

async function stageBackupArtifacts(coupleId, key, token, staged) {
  await updateBackupJob(coupleId, key, (_, latest, now) => {
    const pin = latest.backupCaptures?.[key]
    if (pin?.token !== token || pin.expiresAt <= now) throw new Error('备份生成窗口已结束，请重试')
    return { staged, readyAt: pin.expiresAt + BACKUP_GRACE_MS }
  })
}

async function uploadBackupArtifact(staged, name, data) {
  const cloudPath = `${staged.path}${name}`
  const { fileID } = await cloud.uploadFile({ cloudPath, fileContent: Buffer.from(JSON.stringify(data)) })
  if (fileID === `${staged.prefix}${cloudPath}`) return fileID
  // A same-environment bucket mismatch can occur before the first write is verified.
  const actualPrefix = typeof fileID === 'string' && fileID.endsWith(cloudPath) ? fileID.slice(0, -cloudPath.length) : null
  if (actualPrefix && uploadPathPrefix(actualPrefix)) {
    await enqueueMediaCleanup(staged.coupleId, [[hashSecret(fileID).slice(0, 32), {
      backupArtifacts: { id: staged.id, batches: staged.batches, prefix: actualPrefix },
      fileIDs: [`${actualPrefix}${staged.path}pins.json`], readyAt: Date.now() + BACKUP_GRACE_MS,
    }]])
    if (name === 'pins.json') return null
  }
  throw new Error('云存储返回的备份路径不一致，请重试')
}

async function releaseFailedBackupCapture(coupleId, key, token, fileID) {
  try {
    return await db.runTransaction(async transaction => {
      const couples = transaction.collection('couples')
      const couple = await optionalDoc(couples, coupleId)
      if (!couple) return false
      const data = {}
      if (couple.backupCaptures?.[key]?.token === token) {
        const captures = { ...couple.backupCaptures }
        delete captures[key]
        data.backupCaptures = _.set(captures)
      }
      if (Object.keys(data).length) await couples.doc(coupleId).update({ data })
      return !!fileID && !isBackupFileRegistered(couple, fileID)
    })
  } catch (error) {
    console.warn('backup capture release', error.message)
    return false
  }
}

async function startBackup(openid, payload = {}) {
  const { coupleId, requestId, dateRange } = payload
  const { couple: current } = await requireMember(openid, coupleId, ['backupJobs', 'backupCaptures'])
  let range
  if (dateRange !== undefined) {
    if (typeof dateRange?.from !== 'string' || typeof dateRange?.to !== 'string') throw new Error('请选择备份的开始和结束日期')
    const from = assertValidDateKey(dateRange.from, '备份开始日期')
    const to = assertValidDateKey(dateRange.to, '备份结束日期')
    if (from > to || to > todayKey()) throw new Error('请选择有效的备份日期范围')
    range = { from, to }
  }
  const requestKey = typeof requestId === 'string' && /^[a-z0-9-]{16,80}$/i.test(requestId)
    ? hashSecret(JSON.stringify(['startBackup', openid, requestId, ...(range ? [range.from, range.to] : [])])) : null
  const now = Date.now()
  const saved = requestKey && current.backupJobs?.[requestKey]
  if (saved?.expiresAt > now) return saved.receipt
  if (requestKey && current.backupCaptures?.[requestKey]?.expiresAt > now) {
    throw new Error('备份正在规划，请稍后重试领取')
  }
  const key = requestKey || randomToken(16)
  const lease = await acquireSpaceLease(openid, coupleId, { exclusive: true })
  let capture
  try {
    capture = await captureBackup(openid, coupleId, key, lease, range)
  } finally {
    if (!capture || capture.receipt) await safelyReleaseSpaceLease(lease)
  }
  if (capture.receipt) return capture.receipt
  const { couple, createdAt } = capture
  const { planFiles, planBackupBatches, mediaEntry, selectBackupRecords, backupBatchSummary, backupCoverForMoments } = require('./backup')
  // The verified bucket prefix allows pre-registration before any child upload.
  // An environment can pause new V6 writes while keeping existing V6 receipts usable.
  const artifactPrefix = process.env.OURS_BACKUP_SNAPSHOT_V6 === '0' ? null : uploadPathPrefix()
  let snapshotFileID, staged
  try {
    const records = selectBackupRecords(capture.records, range)
    const inMediaPath = id => cloudFileInPath(id, 'moments/' + coupleId + '/')
    const inAvatarPath = id => cloudFileInPath(id, 'avatars/' + coupleId + '/')
    const foreignCloudFile = (id, belongs) => typeof id === 'string' && id.startsWith('cloud://') && !belongs(id)
    const backupRecord = ({ imagePreviews, editVersions, ...record }) => {
      for (const [key, references] of [['images', []], ['videos', []], ['voices', ['fileID']], ['livePhotos', ['cover', 'video']]]) {
        if (!Array.isArray(record[key])) continue
        record[key] = record[key].filter(item => references.length
          ? !references.some(field => foreignCloudFile(item?.[field], inMediaPath)) : !foreignCloudFile(item, inMediaPath))
      }
      if (foreignCloudFile(record.videoCover, inMediaPath)) record.videoCover = ''
      // This quota total includes preview bytes and cannot describe the archived originals.
      if (imagePreviews?.length) delete record.mediaBytes
      return record
    }
    const backupMember = member => foreignCloudFile(member?.avatarUrl, inAvatarPath) ? { ...member, avatarUrl: '' } : member
    records.moments = records.moments.map(backupRecord)
    records.rants = records.rants.map(backupRecord)
    const collectBackupFileIDs = record => collectStoredMedia(record).filter(inMediaPath)
    const includedMoments = new Set(records.moments.map(row => row._id))
    const cover = couple.cover && backupCoverForMoments(publicCover(couple.cover, coupleId), includedMoments)
    const businessFields = (items, keys) => (Array.isArray(items) ? items : []).filter(item => item && typeof item === 'object')
      .map(item => Object.fromEntries(keys.filter(key => Object.hasOwn(item, key)).map(key => [key, item[key]])))
    const spaceArchive = range ? {} : {
      wishes: businessFields(couple.wishes, ['id', 'title', 'category', 'note', 'fulfilled', 'fulfilledAt', 'fulfilledDate',
        'fulfilledByRole', 'momentId', 'createdAt', 'createdByRole', 'updatedAt']),
      loverNotes: businessFields(couple.loverNotes, ['id', 'aboutRole', 'category', 'label', 'value', 'pinned',
        'updatedBy', 'createdAt', 'updatedAt']),
      picks: businessFields(couple.picks, ['id', 'category', 'title', 'address', 'latitude', 'longitude', 'note',
        'photoFileId', 'pickedCount', 'lastPickedAt', 'createdBy', 'createdAt', 'updatedAt']).map(item => ({
        ...item, photoFileId: backupPickPhotoInSpace(item.photoFileId, coupleId) ? item.photoFileId : '',
      })),
    }
    const fileIDs = [...new Set([
      ...records.moments.flatMap(collectBackupFileIDs), ...records.rants.flatMap(collectBackupFileIDs),
      ...(spaceArchive.picks || []).map(item => item.photoFileId).filter(Boolean),
      ...[couple.memberA?.avatarUrl, couple.memberB?.avatarUrl].filter(inAvatarPath),
      ...(cover ? [cover.fileID] : []),
    ])]
    let id = randomToken(12)
    const files = fileIDs.map(mediaEntry)
    const curatedBooks = (couple.curatedBooks || []).map(({ id, title, ids }) => ({ id, title,
      ids: ids.filter(source => includedMoments.has(source)),
    })).filter(book => !range || book.ids.length)
    const archiveRecords = {
      exportedAt: createdAt,
      space: { startDate: couple.startDate, memberA: backupMember(couple.memberA), memberB: backupMember(couple.memberB),
        ...(cover ? { cover } : {}), ...(curatedBooks.length ? { curatedBooks } : {}), ...spaceArchive },
      ...records,
    }
    let snapshot
    if (payload.splitBatches === true) {
      const planned = await planBackupBatches(cloud, archiveRecords, collectBackupFileIDs, files)
      const batches = planned.map(({ groups, deliveryPlan, files, records }, index) => ({
        version: 5, id: index === 0 ? id : randomToken(12), coupleId,
        batch: index + 1, batches: planned.length, parts: groups.length, files, groups, records, deliveryPlan,
      }))
      if (artifactPrefix) {
        staged = { id, coupleId, path: backupArtifactPath(coupleId, id), prefix: artifactPrefix, batches: batches.length }
        await stageBackupArtifacts(coupleId, key, lease.token, staged)
        const pinsFileID = await uploadBackupArtifact(staged, 'pins.json', { coupleId, exportedAt: createdAt, fileIDs })
        if (!pinsFileID) {
          // Abandoned artifacts have their own cleanup tasks. Use a new directory for the V5 fallback.
          staged = undefined
          id = batches[0].id = randomToken(12)
        }
      }
      if (staged) {
        const references = []
        for (const batch of batches) {
          const { id, batch: number } = batch
          const fileID = await uploadBackupArtifact(staged, backupBatchFilename(number), { ...batch, version: 6, rootId: staged.id })
          references.push({ id, fileID, ...backupBatchSummary(batch) })
        }
        snapshot = { version: 6, id, coupleId, exportedAt: createdAt, batches: references, dateRange: range }
      } else {
        snapshot = { version: 5, id, coupleId, files, records: { exportedAt: createdAt }, batches, dateRange: range }
      }
    } else {
      // Callers that predate batch receipts still receive their original archive format.
      const { groups, deliveryPlan } = await planFiles(cloud, files, archiveRecords)
      const legacyNames = requestId === undefined && !range && payload.backupProtocol === undefined
      snapshot = { version: 4, id, coupleId, parts: groups.length, files: groups.flat(), groups, records: archiveRecords, deliveryPlan, dateRange: range, legacyNames }
    }
    if (staged) {
      snapshotFileID = await uploadBackupArtifact(staged, 'snapshot.json', snapshot)
    } else {
      const result = await cloud.uploadFile({
        cloudPath: `${backupArtifactPath(coupleId, id)}snapshot.json`, fileContent: Buffer.from(JSON.stringify(snapshot)),
      })
      snapshotFileID = result?.fileID
      if (!snapshotFileID) throw new Error('云存储未返回备份快照 ID，请重试')
    }
    const generateUntil = createdAt + BACKUP_LIFETIME_MS
    const receipt = backupBatchReceipt(snapshot, snapshotFileID, 1)
    return await updateBackupJob(coupleId, key, (_, latest, now) => {
      const pin = latest.backupCaptures?.[key]
      if (pin?.token !== lease.token || pin.expiresAt <= now) throw new Error('备份生成窗口已结束，请重试')
      return {
        job: requestKey ? { expiresAt: generateUntil, receipt } : null,
        releaseCapture: key,
        cleanup: { fileID: snapshotFileID, readyAt: generateUntil + BACKUP_GRACE_MS, snapshot: true, staged }, value: receipt,
      }
    })
  } catch (error) {
    // Even if a storage or transaction response was lost, the staged cleanup
    // task already covers every artifact through the end of the lease and grace.
    if (await releaseFailedBackupCapture(coupleId, key, lease.token, staged ? undefined : snapshotFileID)) {
      await discardUnregisteredBackup(coupleId, snapshotFileID)
    }
    throw error
  }
}

function isBackupFileRegistered(couple, fileID) {
  const cleanupKey = hashSecret(fileID).slice(0, 32)
  return Boolean(couple.mediaCleanup?.[cleanupKey]) ||
    Object.values(couple.mediaCleanup || {}).some(task => task?.fileIDs?.includes(fileID) || task?.snapshotFileID === fileID) ||
    Object.values(couple.backupJobs || {}).some(job => [job?.receipt, job?.previous].some(receipt =>
      receipt?.fileID === fileID || receipt?.snapshotFileID === fileID))
}

async function discardUnregisteredBackup(coupleId, fileID) {
  try {
    const [failed] = await deleteCloudFiles([fileID])
    if (!failed) return
    const cleanupKey = hashSecret(fileID).slice(0, 32)
    await db.runTransaction(async transaction => {
      const couples = transaction.collection('couples')
      const latest = await optionalDoc(couples, coupleId)
      if (!latest || isBackupFileRegistered(latest, fileID)) return
      const readyAt = Date.now()
      const snapshot = fileID.endsWith('/snapshot.json')
      const data = {
        [`mediaCleanup.${cleanupKey}`]: {
          fileIDs: [fileID], readyAt, ...(snapshot ? { snapshotFileID: fileID, retainUntil: readyAt } : {}),
        },
      }
      enforceCleanupCapacity(data, latest)
      await couples.doc(coupleId).update({ data })
    })
  } catch (error) {
    console.warn('backup cleanup', error.message)
  }
}

function backupSnapshotRequest(coupleId, snapshotFileID, batch) {
  if (!cloudFileInPath(snapshotFileID, `backups/${coupleId}/`) || !snapshotFileID.endsWith('/snapshot.json')) throw new Error('备份无效')
  if (!Number.isSafeInteger(batch) || batch < 1) throw new Error('备份批次无效')
}

async function loadBackupSnapshot(snapshotFileID) {
  const source = await cloud.downloadFile({ fileID: snapshotFileID }).catch(error => {
    if (error?.errCode === -503003 || /STORAGE_FILE_NONEXIST|storage file not exists?/i.test(`${error?.message} ${error?.errMsg}`)) {
      throw new Error('备份快照已过期或不可用，且没有可领取的备份卷')
    }
    throw error
  })
  return JSON.parse(source.fileContent.toString('utf8'))
}

function backupBatch(snapshot, batch) {
  const selected = snapshot.version === 5 ? snapshot.batches?.[batch - 1] : batch === 1 ? snapshot : undefined
  if (!selected) throw new Error('备份批次无效')
  return selected
}

function backupExportedAt(snapshot) {
  return snapshot.version === 6 ? snapshot.exportedAt : snapshot.records?.exportedAt
}

function backupBatchReference(root, snapshotFileID, batch) {
  const selected = root.batches?.[batch - 1]
  const path = backupArtifactPath(root.coupleId, root.id)
  const separator = snapshotFileID.indexOf('/', 'cloud://'.length)
  const base = `${snapshotFileID.slice(0, separator + 1)}${path}`
  if (!Array.isArray(root.batches) || !/^[a-f0-9]{24}$/.test(root.id) ||
      !selected || !/^[a-f0-9]{24}$/.test(selected.id) || snapshotFileID !== `${base}snapshot.json` ||
      selected.fileID !== `${base}${backupBatchFilename(batch)}`) throw new Error('备份批次无效')
  return selected
}

async function loadBackupBatch(root, snapshotFileID, batch, part) {
  if (root.version !== 6) return backupBatch(root, batch)
  const reference = backupBatchReference(root, snapshotFileID, batch)
  if (part >= reference.parts) throw new Error('备份分卷无效')
  const selected = await loadBackupSnapshot(reference.fileID)
  if (selected.version !== 6 || selected.coupleId !== root.coupleId || selected.rootId !== root.id ||
      selected.id !== reference.id || selected.batch !== batch || selected.batches !== root.batches.length ||
      selected.parts !== reference.parts || selected.records?.exportedAt !== root.exportedAt) throw new Error('备份批次无效')
  return selected
}

function backupBatchReceipt(snapshot, snapshotFileID, batch) {
  const selected = snapshot.version === 6 ? backupBatchReference(snapshot, snapshotFileID, batch) : backupBatch(snapshot, batch)
  const createdAt = backupExportedAt(snapshot)
  const { parts, files, moments, deliveryPlan, migration } = snapshot.version === 6 ? selected : require('./backup').backupBatchSummary(selected)
  return {
    snapshotFileID, parts, files, moments, createdAt, generateUntil: createdAt + BACKUP_LIFETIME_MS, deliveryPlan, migration,
    ...(snapshot.dateRange ? { dateRange: snapshot.dateRange } : {}),
    ...(snapshot.batches ? { batch, batches: snapshot.batches.length, batchId: selected.id } : {}),
  }
}

async function claimBackupBatch(openid, payload = {}) {
  const { coupleId, snapshotFileID, batch } = payload
  await requireMember(openid, coupleId)
  if (payload.capabilitiesOnly === true) return { backupProtocol: 2 }
  backupSnapshotRequest(coupleId, snapshotFileID, batch)
  const snapshot = await loadBackupSnapshot(snapshotFileID)
  if (snapshot.coupleId !== coupleId || !Array.isArray(snapshot.batches)) throw new Error('备份批次无效')
  const exportedAt = backupExportedAt(snapshot)
  if (!Number.isFinite(exportedAt) || Date.now() >= exportedAt + BACKUP_LIFETIME_MS) throw new Error('备份快照已过期，无法领取后续批次')
  return backupBatchReceipt(snapshot, snapshotFileID, batch)
}

function assertBackupMediaOwnership(snapshot, coupleId, partFiles = []) {
  const coverID = snapshot.records?.space?.cover?.fileID
  const owned = file => ['moments', 'avatars', 'covers'].some(directory => directory === 'covers'
    ? file?.fileID === coverID && sameEnvCoverFileInSpace(coverID, coupleId)
    : cloudFileInPath(file?.fileID, `${directory}/${coupleId}/`))
  const unsafePick = snapshot.records?.space?.picks?.some(item => item.photoFileId && !backupPickPhotoInSpace(item.photoFileId, coupleId))
  if (unsafePick || (coverID && !sameEnvCoverFileInSpace(coverID, coupleId)) ||
      [...(snapshot.files || []), ...partFiles].some(file => !owned(file))) {
    throw new Error('备份包含非本空间的媒体，请重新生成备份')
  }
}

async function exportBackupPart(openid, payload = {}) {
  const { coupleId, snapshotFileID, replaceFileID, batch = 1 } = payload
  await requireMember(openid, coupleId)
  backupSnapshotRequest(coupleId, snapshotFileID, batch)
  const part = integerOr(payload.part, -1, -1)
  if (part < 0) throw new Error('备份分卷无效')
  const key = hashSecret(JSON.stringify(['exportBackupPart', snapshotFileID, part, ...(batch === 1 ? [] : [batch])]))
  const token = randomToken(16)
  const respond = async ({ checkedMediaOwnership, ...receipt }) => {
    if (!checkedMediaOwnership) {
      const root = await loadBackupSnapshot(snapshotFileID)
      if (root.coupleId !== coupleId) throw new Error('备份无效')
      assertBackupMediaOwnership(await loadBackupBatch(root, snapshotFileID, batch, part), coupleId)
    }
    // The client can download by file ID if the optional URL signer is slow.
    const urls = await resolveFileUrls([receipt.fileID], 2000)
    return { ...receipt, url: urls[receipt.fileID] }
  }
  const waitUntil = Date.now() + 8000
  for (;;) {
    const state = await updateBackupJob(coupleId, key, (job, couple, now) => {
      assertAccessActive(couple)
      if (!roleOf(openid, couple)) throw new Error('无权访问该空间')
      if (job?.token) return { value: 'pending' }
      if (job?.receipt && job.receipt.fileID !== replaceFileID) return { value: job.receipt }
      return { job: { token, expiresAt: now + SPACE_LEASE_MS, ...(job?.receipt ? { previous: job.receipt } : {}) }, value: 'claimed' }
    })
    if (state === 'claimed') break
    if (state !== 'pending') return respond(state)
    if (Date.now() >= waitUntil) throw new Error('此备份卷正在生成，请稍后重试领取')
    await new Promise(resolve => setTimeout(resolve, 750))
  }
  let result
  try {
    const root = await loadBackupSnapshot(snapshotFileID)
    const exportedAt = backupExportedAt(root)
    if (root.coupleId !== coupleId || !Number.isFinite(exportedAt) || Date.now() >= exportedAt + BACKUP_LIFETIME_MS) throw new Error('备份快照已过期，无法生成新卷')
    const snapshot = await loadBackupBatch(root, snapshotFileID, batch, part)
    const files = snapshot.version === 1 ? snapshot.files.slice(part * 10, (part + 1) * 10) : snapshot.groups?.[part]
    if (part >= snapshot.parts || !Array.isArray(files)) throw new Error('备份分卷无效')
    assertBackupMediaOwnership(snapshot, coupleId, files)
    const { zipBackupPart } = require('./backup')
    const date = todayKey(new Date(exportedAt))
    const batchSuffix = snapshot.version >= 4 && !snapshot.legacyNames ? `-${snapshot.id}` : ''
    const name = `Ours-${date}${batchSuffix}-${part + 1}.zip`
    result = await zipBackupPart(cloud, snapshot, part, files, token, name)
    const receipt = await updateBackupJob(coupleId, key, (job, _, now) => {
      if (job?.token !== token) throw new Error('备份卷的生成已被更新，请重试领取')
      const expiresAt = now + BACKUP_ZIP_LIFETIME_MS
      const receipt = { ...result, name, expiresAt, checkedMediaOwnership: true }
      return { job: { expiresAt, receipt }, cleanup: { fileID: result.fileID, readyAt: expiresAt + BACKUP_GRACE_MS }, value: receipt }
    })
    return respond(receipt)
  } catch (error) {
    let unregistered = false
    try {
      // Fence a pending commit before deleting its upload, even if its lease has expired.
      unregistered = await updateBackupJob(coupleId, key, (_, latest, now) => {
        const value = !!result?.fileID && !isBackupFileRegistered(latest, result.fileID)
        const claim = latest.backupJobs?.[key]
        if (claim?.token !== token) return { value }
        const previous = claim.previous
        return { job: previous?.expiresAt > now ? { expiresAt: previous.expiresAt, receipt: previous } : null, value }
      })
    } catch (releaseError) { console.warn('backup part release', releaseError.message) }
    if (unregistered) await discardUnregisteredBackup(coupleId, result.fileID)
    throw error
  }
}

function assertReadSucceeded(result, collection) {
  const code = result?.errCode || result?.code
  if (code && String(code) !== '0') {
    throw Object.assign(new Error(result.message || result.errMsg || `无法读取集合 ${collection}`), { code })
  }
}

function isCollectionMissingError(e) {
  const code = String(e?.errCode || e?.code || '')
  if (['-502005', 'TCB_DB_COLLECTION_NOT_EXISTS', 'DATABASE_COLLECTION_NOT_EXIST'].includes(code)) return true
  const msg = `${e?.message || ''}${e?.errMsg || ''}`
  return /DATABASE_COLLECTION_NOT_EXIST|collection not exist|集合不存在|ResourceNotFound/i.test(msg)
}

function mapDocsWithId(data) {
  return (data || []).map(doc => {
    const { _id, ...rest } = doc
    return { id: _id, ...rest }
  })
}

async function listRants(openid, payload = {}) {
  const { coupleId, limit = 50 } = payload
  await requireMember(openid, coupleId)
  const cap = Math.min(limit, 100)
  try {
    const res = await db
      .collection('rants')
      .where({ coupleId })
      .orderBy('createdAt', 'desc')
      .limit(cap)
      .get()
    return mapDocsWithId(res.data)
  } catch (e) {
    if (isCollectionMissingError(e)) return []
    try {
      const rows = await getAllByWhere('rants', { coupleId }, { orderBy: [['createdAt', 'desc']] })
      return mapDocsWithId(rows.slice(0, cap))
    } catch (e2) {
      if (isCollectionMissingError(e2)) return []
      throw e2
    }
  }
}

async function addRant(openid, payload = {}) {
  const { coupleId, content, images = [] } = payload
  const { role, couple } = await requireMember(openid, coupleId)
  await assertTextSafe(openid, content, '吐槽')
  const imgs = (images || []).slice(0, 3)
  if (!String(content || '').trim() && !imgs.length) throw new Error('请填写文字或添加图片')
  assertMomentMediaBelongsToCouple(coupleId, { images: imgs })
  const mediaItems = imgs.length
  const usage = await usageForWrite(coupleId, couple)
  const quota = normalizeQuota(couple.quota || {})
  if (usage.mediaItems + mediaItems > quota.maxMediaItems) {
    throw new Error('已达到媒体数量额度，请联系管理员')
  }
  const mediaBytes = await measureCloudFileBytes(imgs)
  if (usage.storageBytes + mediaBytes > quota.maxStorageBytes) {
    throw new Error('已达到存储空间额度，请联系管理员')
  }
  const data = {
    coupleId,
    content: (content || '').trim(),
    images: imgs,
    mediaItems,
    mediaBytes,
    authorOpenid: openid,
    authorRole: role,
    createdAt: Date.now(),
  }
  const legacyUsage = hasValidUsage(couple) ? null : usage
  let res
  await db.runTransaction(async transaction => {
    const coupleRes = await transaction.collection('couples').doc(coupleId).get()
    const freshCouple = coupleRes.data
    if (!freshCouple) throw new Error('空间不存在')
    assertAccessActive(freshCouple)
    if (!roleOf(openid, freshCouple)) throw new Error('无权访问该空间')
    const usageCurrent = hasValidUsage(freshCouple)
    if (!usageCurrent && freshCouple.usageRevision !== couple.usageRevision) {
      throw new Error('空间用量已更新，请重试保存')
    }
    const freshUsage = usageCurrent ? usageOf(freshCouple) : legacyUsage
    if (!freshUsage) throw new Error('空间用量已更新，请重试保存')
    const freshQuota = normalizeQuota(freshCouple.quota || {})
    if (freshUsage.mediaItems + mediaItems > freshQuota.maxMediaItems) {
      throw new Error('已达到媒体数量额度，请联系管理员')
    }
    if (freshUsage.storageBytes + mediaBytes > freshQuota.maxStorageBytes) {
      throw new Error('已达到存储空间额度，请联系管理员')
    }
    res = await transaction.collection('rants').add({ data })
    const coupleUpdate = {
      usage: {
        ...freshUsage,
        mediaItems: freshUsage.mediaItems + mediaItems,
        storageBytes: freshUsage.storageBytes + mediaBytes,
      },
      usageVersion: USAGE_VERSION,
    }
    settleUploadIntents(coupleUpdate, freshCouple, coupleId, imgs)
    await transaction.collection('couples').doc(coupleId).update({
      data: coupleUpdate,
    })
  })
  return { id: res._id, ...data }
}

async function deleteRant(openid, payload, lease, { couple: memberCouple, record }) {
  const { coupleId, rantId } = payload
  const fileIDs = collectMomentFileIDs(record)
  const mediaBytes = Number.isFinite(record.mediaBytes)
    ? record.mediaBytes : await measureCloudFileBytes(fileIDs).catch(() => null)
  const remainingUsage = mediaBytes === null || !hasValidUsage(memberCouple)
    ? await rebuildUsage(coupleId, { excludeRantId: rantId }) : null
  await db.runTransaction(async transaction => {
    const rant = await optionalDoc(transaction.collection('rants'), rantId)
    if (!rant) return
    if (rant.coupleId !== coupleId) throw new Error('吐槽不存在')
    const coupleRes = await transaction.collection('couples').doc(coupleId).get()
    const couple = coupleRes.data
    if (!couple) throw new Error('空间不存在')
    assertAccessActive(couple)
    if (!roleOf(openid, couple)) throw new Error('无权访问该空间')
    assertExclusiveLease(couple, lease)
    const usage = remainingUsage || usageOf(couple)
    await transaction.collection('rants').doc(rantId).remove()
    const data = {
        usage: remainingUsage ?? {
          ...usage,
          mediaItems: Math.max(0, usage.mediaItems - integerOr(rant.mediaItems, (rant.images || []).length, 0)),
          storageBytes: Math.max(0, usage.storageBytes - mediaBytes),
        },
        ...(hasValidUsage(couple) ? {} : { usageVersion: USAGE_VERSION }),
        [`mediaCleanup.${hashSecret(rantId).slice(0, 32)}`]: { fileIDs, readyAt: Date.now() },
    }
    enforceCleanupCapacity(data, couple)
    await transaction.collection('couples').doc(coupleId).update({ data })
  })
  return { ok: true }
}

async function listNotes(openid, payload = {}) {
  const { coupleId } = payload
  const { role } = await requireMember(openid, coupleId)
  const mapNotes = data => (data || []).map(row => noteResponse(row, role))
  try {
    const res = await db
      .collection('notes')
      .where({ coupleId })
      .orderBy('createdAt', 'desc')
      .limit(100)
      .get()
    return mapNotes(res.data)
  } catch (e) {
    if (isCollectionMissingError(e)) return []
    try {
      const rows = await getAllByWhere('notes', { coupleId }, { orderBy: [['createdAt', 'desc']] })
      return mapNotes(rows.slice(0, 100))
    } catch (e2) {
      if (isCollectionMissingError(e2)) return []
      throw e2
    }
  }
}

function noteResponse(row, role) {
  const { _id, ...rest } = row
  if (!role) return { id: _id, ...rest }
  return { id: _id, ...rest, isMine: row.fromRole === role, isUnread: row.toRole === role && !row.readAt }
}

async function getLatestNote(openid, { coupleId }) {
  const { role, couple } = await requireMember(openid, coupleId)
  try {
    const unreadWhere = { coupleId, toRole: role, readAt: null }
    const readNewest = async (where, limit, countAll = false) => {
      try {
        const res = await db.collection('notes').where(where).orderBy('createdAt', 'desc').limit(limit).get()
        assertReadSucceeded(res, 'notes')
        if (!countAll || res.data.length < limit) return { rows: res.data, total: res.data.length }
        const count = await db.collection('notes').where(where).count()
        assertReadSucceeded(count, 'notes')
        return { rows: res.data, total: count.total }
      } catch (error) {
        if (isCollectionMissingError(error)) throw error
        const rows = await getAllByWhere('notes', where, { orderBy: [['createdAt', 'desc']] })
        return { rows: rows.slice(0, limit), total: rows.length }
      }
    }
    const [unread, latest] = await Promise.all([readNewest(unreadWhere, 20, true), readNewest({ coupleId }, 1)])
    const first = unread.rows[0] ? noteResponse(unread.rows[0], role) : null
    const from = first?.fromRole === 'A' ? couple.memberA : couple.memberB
    return { unread: first ? { ...first, fromNickname: from?.nickname || '对方' } : null,
      latest: latest.rows[0] ? noteResponse(latest.rows[0], role) : null, unreadCount: unread.total }
  } catch (error) {
    if (isCollectionMissingError(error)) return { unread: null, latest: null, unreadCount: 0 }
    throw error
  }
}

async function sendNote(openid, payload = {}) {
  const { coupleId, content, requestId } = payload
  const { couple, role } = await requireMember(openid, coupleId)
  if (!couple.memberB) throw new Error('她加入后才能发小纸条')
  const text = typeof content === 'string' ? content.trim() : ''
  if (!text) throw new Error('请填写小纸条内容')
  if (Array.from(text).length > 120) throw new Error('小纸条最多 120 个字')
  let id
  if (requestId !== undefined) {
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(requestId)) throw new Error('小纸条请求编号无效')
    id = hashSecret(JSON.stringify(['note', coupleId, openid, requestId])).slice(0, 32)
    const existing = await optionalDoc(db.collection('notes'), id)
    if (existing) return noteResponse(existing)
  }
  await assertTextSafe(openid, content, '小纸条')
  const toRole = role === 'A' ? 'B' : 'A'
  const data = {
    coupleId,
    content: text,
    fromRole: role,
    toRole,
    readAt: null,
    createdAt: Date.now(),
  }
  if (id) return db.runTransaction(async tx => {
    const notes = tx.collection('notes')
    const existing = await optionalDoc(notes, id)
    if (existing) return noteResponse(existing)
    const result = await notes.doc(id).set({ data })
    assertReadSucceeded(result, 'notes')
    return { id, ...data }
  })
  const res = await db.collection('notes').add({ data })
  return { id: res._id, ...data }
}

async function markNoteRead(openid, payload = {}) {
  const { coupleId, noteId } = payload
  const { role } = await requireMember(openid, coupleId)
  const res = await db.collection('notes').doc(noteId).get()
  if (!res.data || res.data.coupleId !== coupleId) throw new Error('小纸条不存在')
  if (res.data.toRole !== role) throw new Error('这不是发给你的纸条')
  await db.collection('notes').doc(noteId).update({ data: { readAt: Date.now() } })
  return { ok: true }
}

function commentResponse(record, id) {
  const { _id, replyRequestHash, ...comment } = record
  return { ...comment, id }
}

async function getCommentDeleteStatus(openid, payload = {}) {
  const { coupleId, momentId, commentId } = payload
  await requireMember(openid, coupleId)
  if (typeof momentId !== 'string' || !momentId || typeof commentId !== 'string' || !/^[\w-]{1,128}$/.test(commentId)) {
    throw new Error('评论位置无效')
  }
  const moment = await optionalDoc(db.collection('moments'), momentId)
  if (!moment || moment.coupleId !== coupleId || moment.kind === 'system') throw new Error('动态不存在')
  const record = await optionalDoc(db.collection('moment_comments'), commentId)
  if (!record) return { status: 'deleted' }
  if (isDeletedRequest(record, coupleId) &&
      (!record.deletedMomentScope || record.deletedMomentScope === hashSecret(momentId))) return { status: 'deleted' }
  if (record.coupleId !== coupleId || record.momentId !== momentId) throw new Error('评论不可读')
  return { status: 'present', comment: commentResponse(record, commentId) }
}

async function listComments(openid, payload = {}) {
  const { coupleId, momentId } = payload
  await requireMember(openid, coupleId)
  const records = await getAllByWhere('moment_comments', { coupleId, momentId })
  records.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || String(a._id).localeCompare(String(b._id)))
  return records.map(comment => commentResponse(comment, comment._id))
}

async function listCommentsPage(openid, payload = {}, latest = false) {
  await requireMember(openid, payload.coupleId)
  return readCommentsPage(payload, latest)
}

async function readCommentsPage({ coupleId, momentId, cursor = null }, latest, pageSize = 20) {
  if (typeof momentId !== 'string' || !momentId) throw new Error('动态不存在')
  const where = { coupleId, momentId }
  let pageWhere = where
  if (cursor !== null) {
    const { createdAt, id } = cursor
    if (!Number.isFinite(createdAt) || typeof id !== 'string' || !id) throw new Error('评论分页位置无效')
    pageWhere = _.and([where, _.or([
      { createdAt: _.gt(createdAt) },
      { createdAt, _id: _.gt(id) },
    ])])
  }
  const direction = latest ? 'desc' : 'asc'
  const { data } = await db.collection('moment_comments').where(pageWhere)
    .orderBy('createdAt', direction).orderBy('_id', direction).limit(pageSize + 1).get()
  const rows = data.slice(0, pageSize)
  const hasMore = data.length > pageSize
  const last = rows[rows.length - 1]
  const items = (latest ? rows.reverse() : rows).map(comment => commentResponse(comment, comment._id))
  if (latest) return { items, hasGap: hasMore }
  return { items, nextCursor: hasMore ? { createdAt: last.createdAt, id: last._id } : null }
}

const COMMENT_STAMPS = new Set(['hug', 'pretty', 'again', 'noted', 'cuddle', 'yummy', 'miss', 'perfect'])

async function addComment(openid, payload = {}, requireRequestId = false) {
  const { coupleId, momentId, content, requestId, replyToCommentId, stampId } = payload
  const { role } = await requireMember(openid, coupleId)
  const reject = message => { throw Object.assign(new Error(message), { commentRejected: true }) }
  if (stampId !== undefined && !COMMENT_STAMPS.has(stampId)) reject('评论印章无效')
  const text = typeof content === 'string' ? content.trim() : ''
  const validMomentId = typeof momentId === 'string' && !!momentId
  const validRequestId = typeof requestId === 'string' && /^[a-zA-Z0-9_-]{8,100}$/.test(requestId)
  const assertCommentable = moment => {
    if (!moment || moment.coupleId !== coupleId) reject('动态不存在')
    if (moment.kind === 'system') reject('系统卡片暂不支持评论')
    if (isLockedCapsule(moment, todayKey())) reject('这封时光胶囊还没到拆封日')
  }
  const comments = db.collection('moment_comments')
  const id = requireRequestId && validMomentId && validRequestId
    ? hashSecret(JSON.stringify([coupleId, momentId, openid, requestId])).slice(0, 32) : null
  const validReplyId = typeof replyToCommentId === 'string' && /^[\w-]{1,128}$/.test(replyToCommentId) && replyToCommentId !== id
  const replyRequestHash = hashSecret(JSON.stringify(validReplyId ? replyToCommentId : null))
  const replyLink = async collection => {
    if (!validReplyId) return {}
    const source = await optionalDoc(collection, replyToCommentId)
    // A deleted or out-of-scope source must not prevent the response itself from being sent.
    return source?.coupleId === coupleId && source.momentId === momentId ? { replyToCommentId } : {}
  }
  const canonical = async (record, collection) => {
    const mismatch = () => reject('评论请求编号与原评论不匹配')
    if (record.content !== text || record.authorOpenid !== openid || record.coupleId !== coupleId ||
        record.momentId !== momentId || record.stampId !== stampId) mismatch()
    if (record.replyRequestHash) {
      if (record.replyRequestHash !== replyRequestHash) mismatch()
    } else if (record.replyToCommentId) {
      if (record.replyToCommentId !== replyToCommentId) mismatch()
    } else if (validReplyId) {
      // Old writes omitted the link when the source had already disappeared.
      const source = await optionalDoc(collection, replyToCommentId)
      if (source && !(isDeletedRequest(source, coupleId) &&
        (!source.deletedMomentScope || source.deletedMomentScope === hashSecret(momentId)))) mismatch()
    }
    return commentResponse(record, id)
  }
  const assertCommentNotDeleted = record => {
    if (isDeletedRequest(record, coupleId)) rejectDeletedRequest('这条评论已发送，后来被删除')
  }
  const existing = id ? await optionalDoc(comments, id) : null
  assertCommentNotDeleted(existing)
  if (existing) return canonical(existing, comments)
  if (!text) reject('请填写评论内容')
  if ([...text].length > 500) reject('留言最多 500 个字哦')
  if (!validMomentId) reject('动态不存在')
  if (requireRequestId && !validRequestId) reject('缺少有效的评论请求编号')
  assertCommentable(await optionalDoc(db.collection('moments'), momentId))
  try {
    await assertTextSafe(openid, text, '评论')
  } catch (error) {
    if (error.message === '评论含有不合适的信息，请修改后重试') reject(error.message)
    throw error
  }
  const data = { coupleId, momentId, content: text, authorOpenid: openid, authorRole: role, createdAt: Date.now(),
    ...(stampId !== undefined && { stampId }) }
  if (!id) {
    const record = { ...data, ...await replyLink(comments) }
    const res = await comments.add({ data: record })
    return { id: res._id, ...record }
  }
  return db.runTransaction(async transaction => {
    const couple = await optionalDoc(transaction.collection('couples'), coupleId)
    if (!couple) reject('空间不存在')
    const authorRole = roleOf(openid, couple)
    if (!authorRole) reject('无权访问该空间')
    assertAccessActive(couple)
    const collection = transaction.collection('moment_comments')
    const existing = await optionalDoc(collection, id)
    assertCommentNotDeleted(existing)
    if (existing) return canonical(existing, collection)
    assertCommentable(await optionalDoc(transaction.collection('moments'), momentId))
    const record = { ...data, authorRole, ...await replyLink(collection) }
    await collection.doc(id).set({ data: { ...record, replyRequestHash } })
    return commentResponse(record, id)
  })
}

async function deleteComment(openid, payload = {}) {
  const { coupleId, commentId } = payload
  if (typeof commentId !== 'string' || !commentId) throw new Error('评论不存在')
  await requireMember(openid, coupleId)
  return db.runTransaction(async transaction => {
    const couple = await optionalDoc(transaction.collection('couples'), coupleId)
    if (!couple) throw new Error('空间不存在')
    const role = roleOf(openid, couple)
    if (!role) throw new Error('无权访问该空间')
    assertAccessActive(couple)
    const collection = transaction.collection('moment_comments')
    const record = await optionalDoc(collection, commentId)
    if (!record || isDeletedRequest(record, coupleId)) return { ok: true }
    if (record.coupleId !== coupleId) throw new Error('评论不存在')
    if (record.authorRole !== role || (record.authorOpenid && record.authorOpenid !== openid)) {
      throw new Error('只能删除自己的评论')
    }
    const document = collection.doc(commentId)
    if (/^[a-f0-9]{32}$/.test(commentId)) {
      const marker = requestDeletionMarker(coupleId)
      if (record.momentId) marker.deletedMomentScope = hashSecret(record.momentId)
      await document.set({ data: marker })
    } else await document.remove()
    return { ok: true }
  })
}

function summarizeMomentLikes(rows, couple) {
  const legacy = new Set()
  const current = new Map()
  for (const row of rows) {
    const role = row.openid ? roleOf(row.openid, couple) : row.role
    if (role !== 'A' && role !== 'B') continue
    if (typeof row.liked === 'boolean') current.set(role, row.liked)
    else legacy.add(role)
  }
  const likedByA = current.get('A') ?? legacy.has('A')
  const likedByB = current.get('B') ?? legacy.has('B')
  return { likedByA, likedByB, count: Number(likedByA) + Number(likedByB) }
}

async function readMomentLikes(coupleId, momentId, couple) {
  const rows = await getAllByWhere('moment_likes', { coupleId, momentId })
  return summarizeMomentLikes(rows, couple)
}

async function getMomentLikes(openid, payload = {}) {
  const { coupleId, momentId } = payload
  const { couple } = await requireMember(openid, coupleId)
  const rows = await readListLikes({ coupleId, momentId }, couple)
  return summarizeMomentLikes(rows, couple)
}

async function toggleMomentLike(openid, payload = {}) {
  return writeMomentLike(openid, payload)
}

async function setMomentLike(openid, payload = {}) {
  return writeMomentLike(openid, payload, Boolean(payload.liked))
}

async function writeMomentLike(openid, { coupleId, momentId }, desired) {
  if (typeof momentId !== 'string' || !momentId) throw new Error('动态不存在')
  await requireMember(openid, coupleId)
  const id = hashSecret(`${coupleId}:${momentId}:${openid}`).slice(0, 32)
  // Legacy toggles need a baseline only until the member has a canonical row.
  const legacyLiked = desired === undefined && !await optionalDoc(db.collection('moment_likes'), id)
    && (await db.collection('moment_likes').where({ coupleId, momentId, openid }).limit(1).get()).data.length > 0
  const reject = error => { throw Object.assign(error, { definiteLikeRejection: true }) }
  let receipt
  await db.runTransaction(async transaction => {
    receipt = undefined
    const fresh = await optionalDoc(transaction.collection('couples'), coupleId)
    try {
      assertAccessActive(fresh)
    } catch (error) {
      reject(error)
    }
    const freshRole = roleOf(openid, fresh)
    if (!freshRole) reject(new Error('无权访问该空间'))
    const likes = transaction.collection('moment_likes')
    const moment = await optionalDoc(transaction.collection('moments'), momentId)
    if (!moment || moment.coupleId !== coupleId || isDeletedRequest(moment, coupleId)) return
    if (moment.kind === 'system') reject(new Error('系统动态不能点赞'))
    if (isLockedCapsule(moment, todayKey())) reject(new Error('这封时光胶囊还没到拆封日'))
    const current = await optionalDoc(likes, id)
    const next = desired ?? !(current ? current.liked ?? true : legacyLiked)
    // An explicit false takes precedence over every old random-ID row for this member.
    await likes.doc(id).set({
      data: { coupleId, momentId, openid, role: freshRole, liked: next, createdAt: current?.createdAt || Date.now() },
    })
    receipt = { fresh, freshRole, liked: next }
  }).catch(error => {
    if (error?.definiteLikeRejection) throw error
    throw Object.assign(error, { resultUncertain: true })
  })
  if (!receipt) throw new Error('动态不存在')
  const { fresh, freshRole, liked } = receipt
  try {
    return await readMomentLikes(coupleId, momentId, fresh)
  } catch (error) {
    console.warn('writeMomentLike summary', error?.message)
    return { likedByA: freshRole === 'A' && liked, likedByB: freshRole === 'B' && liked, count: Number(liked), summaryUnavailable: true }
  }
}

function sameRemovableAttachment(field, left, right) {
  if (!left || !right || left.duration !== right.duration) return false
  return field === 'livePhotos' ? left.cover === right.cover && left.video === right.video : left.fileID === right.fileID
}

// Only removal is allowed. Keep the original objects (including legacy metadata) and their order.
function retainedMomentAttachments(field, current, requested) {
  if (!Array.isArray(requested) || requested.length > current.length) throw new Error('仅可移除原回忆中的实况或录音')
  const retained = []
  let next = 0
  for (const item of current) {
    if (next < requested.length && sameRemovableAttachment(field, item, requested[next])) {
      retained.push(item)
      next++
    }
  }
  if (next !== requested.length) throw new Error('仅可移除原回忆中的实况或录音')
  return retained
}

async function updateMoment(openid, payload = {}, compare = false, lease, removeAttachments = false) {
  const { coupleId, momentId, content, tag, momentDate, location, baseline, mood, unlockDate } = payload
  await requireMember(openid, coupleId)
  const attachmentFields = removeAttachments ? ['livePhotos', 'voices'].filter(field => payload[field] !== undefined) : []
  if (removeAttachments && !attachmentFields.length) throw new Error('请选择要移除的附件')
  const mediaEdit = compare && (payload.images !== undefined || payload.videoMedia !== undefined || attachmentFields.length > 0)
  let measuredMedia
  const needsMedia = Symbol('needsMedia')
  if (compare && !baseline?.fields) throw new Error('缺少编辑基线，请重新打开回忆')
  if (!compare && content !== undefined) await assertTextSafe(openid, content, '文字')
  const cleanLocation = location === undefined ? undefined : validateMomentLocation(location)

  const same = (field, a, b) => {
    if (field === 'images') {
      return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((id, index) => id === b[index])
    }
    if (field === 'livePhotos' || field === 'voices') {
      return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => sameRemovableAttachment(field, item, b[index]))
    }
    if (field === 'videoMedia') return !!b && a.videoCover === b.videoCover && same('images', a.videos, b.videos)
    if (field !== 'location' || !a || !b) return a === b
    return ['name', 'address', 'latitude', 'longitude', 'city'].every(key => a[key] === b[key]) &&
      a.addressComponent?.city === b.addressComponent?.city && a.address_component?.city === b.address_component?.city
  }
  const needsReview = Symbol('needsReview')
  const apply = reviewed => db.runTransaction(async transaction => {
    const freshCouple = await optionalDoc(transaction.collection('couples'), coupleId)
    assertAccessActive(freshCouple)
    const role = roleOf(openid, freshCouple)
    if (!role) throw new Error('无权访问该空间')
    const record = await optionalDoc(transaction.collection('moments'), momentId)
    if (!record || record.coupleId !== coupleId) throw new Error('动态不存在')
    if (record.authorRole !== role || record.kind === 'system') throw new Error('只能编辑自己发布的回忆')
    const normalized = normalizeMomentFields(record)
    const current = { content: record.content || '', tag: record.tag || '', location: record.location || null, momentDate: normalized.momentDate }
    const wanted = {}
    if (mood !== undefined) {
      current.mood = record.mood
      wanted.mood = validateMood(mood)
    }
    if (unlockDate !== undefined) {
      const today = todayKey()
      current.unlockDate = record.unlockDate || ''
      if (unlockDate !== '' || current.unlockDate !== '') {
        if (!record.unlockDate || record.unlockDate <= today) throw new Error('只能修改尚未解锁的胶囊日期')
        wanted.unlockDate = unlockDate === '' ? '' : validateUnlockDate(unlockDate, today)
      }
    }
    if (mediaEdit) {
      if (lease?.exclusive) assertExclusiveLease(freshCouple, lease)
      else if (!(freshCouple.spaceGate?.tickets?.[lease?.token] > Date.now())) throw new Error('空间操作窗口已结束，请重试')
      for (const field of attachmentFields) {
        current[field] = Array.isArray(record[field]) ? record[field] : []
        wanted[field] = payload[field]
      }
      current.images = record.images || []
      current.videoMedia = { videos: record.videos || [], videoCover: record.videoCover || '' }
      if (payload.images !== undefined) {
        if (!Array.isArray(payload.images) || payload.images.some(id => typeof id !== 'string' || !id) ||
            new Set(payload.images).size !== payload.images.length) throw new Error('照片清单无效')
        wanted.images = payload.images
      }
      if (payload.videoMedia !== undefined) {
        const { videos, videoCover } = payload.videoMedia || {}
        if (!Array.isArray(videos) || videos.some(id => typeof id !== 'string' || !id) ||
            typeof videoCover !== 'string' || (videoCover && !videos.length)) throw new Error('视频清单无效')
        wanted.videoMedia = { videos, videoCover }
      }
    }
    if (content !== undefined) wanted.content = String(content || '').trim()
    if (tag !== undefined) wanted.tag = normalizeMomentTag(tag)
    if (cleanLocation !== undefined) wanted.location = cleanLocation
    if (momentDate !== undefined) {
      wanted.momentDate = (momentDate || todayKey()).trim()
      assertValidDateKey(wanted.momentDate)
    }

    const patch = {}
    const versions = { ...record.editVersions }
    let timelineChanged = false
    for (const [field, value] of Object.entries(wanted)) {
      if (same(field, current[field], value)) {
        // 重放时已达到目标值，不写入，也不改变字段版本。
        if (!compare && field !== 'momentDate') patch[field] = value
        continue
      }
      if (compare && (!same(field, current[field], (field === 'unlockDate' ? baseline.fields[field] || '' : baseline.fields[field])) || versions[field] !== baseline.versions?.[field])) {
        throw new Error('回忆的同一字段已在别处修改，请重新打开后核对草稿')
      }
      patch[field] = attachmentFields.includes(field) ? retainedMomentAttachments(field, current[field], value) : value
      // 旧客户端的变更也记录版本，防止字段改走又改回后被旧基线覆盖。
      versions[field] = crypto.randomBytes(12).toString('hex')
      timelineChanged = true
    }
    const mediaChanged = patch.images !== undefined || patch.videoMedia !== undefined ||
      attachmentFields.some(field => patch[field] !== undefined)
    const couplePatch = {}
    if (patch.mood !== undefined) couplePatch.hasMomentMood = true
    // All edit actions reach this point after applying their own permissions and baseline checks.
    clearDetachedCover(couplePatch, freshCouple, coupleId, role, momentId, { ...record, ...patch })
    if (mediaChanged) {
      const images = [...current.images]
      for (const id of patch.images || []) {
        const index = images.indexOf(id)
        if (index >= 0) images.splice(index, 1)
        else if (!cloudFileInPath(id, `moments/${coupleId}/images/`) || momentFileIDs(record).includes(id)) {
          throw new Error('只能追加本空间的普通照片')
        }
      }
      if (patch.videoMedia) {
        const original = current.videoMedia
        const { videos, videoCover } = patch.videoMedia
        if (original.videos.length > 1 || videos.length > 1) {
          let retained = 0
          for (const id of original.videos) {
            if (id === videos[retained]) retained++
          }
          const retainedCover = videos.length && videos[0] === original.videos[0] ? original.videoCover : ''
          if (original.videos.length <= 1 || retained !== videos.length || videoCover !== retainedCover) {
            throw new Error('仅可按原顺序保留历史视频，首段移除后须清除原封面')
          }
        }
        Object.assign(patch, patch.videoMedia)
        delete patch.videoMedia
      }
      if (patch.images && record.imagePreviews?.length) {
        patch.imagePreviews = record.imagePreviews.filter(preview => patch.images.includes(preview.image))
      }
      const next = { ...record, ...patch }
      const nextCount = countMomentMedia(next)
      if (!next.content && !nextCount) throw new Error('请保留文字或媒体内容')
      const before = momentFileIDs(record)
      const after = momentFileIDs(next)
      const removed = before.filter(id => !after.includes(id))
      const added = after.filter(id => !before.includes(id))
      assertMomentMediaBelongsToCouple(coupleId, { images: added })
      const quota = normalizeQuota(freshCouple.quota || {})
      const countDelta = nextCount - countMomentMedia(record)
      if (countDelta > 0 && nextCount > quota.maxMediaPerMoment) {
        throw new Error(`一条动态最多添加 ${quota.maxMediaPerMoment} 个媒体文件`)
      }
      if (removed.length || added.length || countDelta) {
        const oldIDs = collectMomentFileIDs(record)
        const beforeBytes = oldIDs.length ? (hasRecordedMediaBytes({ bytes: record.mediaBytes }) ? record.mediaBytes : null) : 0
        const usageCurrent = hasValidUsage(freshCouple)
        const rebuild = !usageCurrent || beforeBytes === null
        const key = JSON.stringify([before, after, beforeBytes, rebuild])
        if (measuredMedia?.key !== key) {
          const addOnly = !rebuild && !removed.length
          return { [needsMedia]: true, key, after: addOnly ? added : collectMomentFileIDs(next),
            retainedBytes: addOnly ? beforeBytes : 0, rebuild }
        }
        const { afterBytes, otherUsage } = measuredMedia
        const usage = otherUsage || usageOf(freshCouple)
        const nextMediaItems = otherUsage ? usage.mediaItems + nextCount : Math.max(0, usage.mediaItems + countDelta)
        const releasedCover = couplePatch.cover === null ? coverBytes(freshCouple.cover) : 0
        const nextStorageBytes = Math.max(0, usage.storageBytes + afterBytes - (otherUsage ? 0 : beforeBytes) - releasedCover)
        if (countDelta > 0 && nextMediaItems > quota.maxMediaItems) {
          throw new Error('已达到媒体数量额度，请联系管理员')
        }
        const mayIncreaseStorage = beforeBytes === null ? added.length > 0 : afterBytes > beforeBytes + releasedCover
        if (mayIncreaseStorage && nextStorageBytes > quota.maxStorageBytes) {
          throw new Error('已达到存储空间额度，请联系管理员')
        }
        patch.mediaItems = nextCount
        patch.mediaBytes = afterBytes
        Object.assign(couplePatch, {
          'usage.momentCount': usage.momentCount + (otherUsage ? 1 : 0),
          'usage.mediaItems': nextMediaItems,
          'usage.storageBytes': nextStorageBytes,
          usageVersion: USAGE_VERSION,
        })
        if (added.length) settleUploadIntents(couplePatch, freshCouple, coupleId, added)
        const cleanupFiles = removed.filter(id => cloudFileInPath(id, `moments/${coupleId}/`))
        if (cleanupFiles.length) {
          const task = hashSecret(`edit:${momentId}:${JSON.stringify(cleanupFiles)}`).slice(0, 32)
          couplePatch[`mediaCleanup.${task}`] = { fileIDs: cleanupFiles, readyAt: Date.now() }
        }
      }
    } else if (couplePatch.cover === null && !hasValidUsage(freshCouple)) {
      if (measuredMedia?.key !== 'cover-detach-rebuild') {
        return { [needsMedia]: true, key: 'cover-detach-rebuild', after: [], retainedBytes: 0, rebuild: true }
      }
      const usage = measuredMedia.otherUsage
      delete couplePatch['usage.storageBytes']
      couplePatch.usage = { ...usage, storageBytes: Math.max(0, usage.storageBytes - coverBytes(freshCouple.cover)) }
      couplePatch.usageVersion = USAGE_VERSION
    }
    if (mediaChanged || couplePatch.cover === null) enforceCleanupCapacity(couplePatch, freshCouple)
    if (patch.content !== undefined && !patch.content && !countMomentMedia({ ...record, ...patch })) throw new Error('请保留文字或媒体内容')
    if (patch.momentDate !== undefined) {
      patch.momentDate = resolveMomentDate({ momentDate: patch.momentDate }, freshCouple)
      patch.sortAt = sortAtForMomentDate(patch.momentDate, record.createdAt)
    }
    if (!reviewed && patch.content !== undefined) return needsReview
    const updatedMoment = { ...record, ...patch }
    const activeCover = freshCouple.cover
    if (activeCover?.source === 'moment' && activeCover.sourceMomentId === momentId &&
        couplePatch.cover !== null && hasSourcePhoto(updatedMoment, activeCover.sourceImageFileID, coupleId)) {
      const created = momentTimestamp(updatedMoment.createdAt) ?? momentTimestamp(updatedMoment.time) ?? momentTimestamp(updatedMoment.sortAt)
      const nextSourceDate = typeof updatedMoment.momentDate === 'string' && Number.isFinite(dateKeyEpoch(updatedMoment.momentDate))
        ? updatedMoment.momentDate : created === undefined ? '' : dateKeyFromTs(created)
      const nextSourceExcerpt = coverExcerpt(updatedMoment.content)
      if ((nextSourceDate && nextSourceDate !== activeCover.sourceDate) ||
          nextSourceExcerpt !== (activeCover.sourceExcerpt ?? '')) {
        Object.assign(couplePatch, coverRevision(freshCouple, role, randomToken(16)), {
          cover: _.set({
            ...activeCover,
            ...(nextSourceDate ? { sourceDate: nextSourceDate } : {}),
            sourceExcerpt: nextSourceExcerpt,
          }),
        })
      }
    }
    if (!timelineChanged && Object.keys(couplePatch).length) {
      await transaction.collection('couples').doc(coupleId).update({ data: couplePatch })
    }
    if (Object.keys(patch).length) {
      patch.updatedAt = Date.now()
      if (patch.location !== undefined || mediaChanged || patch.content !== undefined) {
        Object.assign(patch, momentQueryFields({ ...record, ...patch }))
      }
      await transaction.collection('moments').doc(momentId).update({ data: { ...patch, editVersions: _.set(versions) } })
      if (timelineChanged) {
        const timelineVersion = timelineVersionOf(freshCouple) + 1
        if (record.kind === 'post' && !mediaChanged && patch.location === undefined && patch.momentDate === undefined &&
            !isLockedCapsule(record, todayKey()) && patch.unlockDate === undefined) {
          const story = Object.hasOwn(patch, 'content') && mapCoordinates(record.location)
            ? { id: momentId, content: mapSummary(patch.content, 56), date: normalized.momentDate } : { id: null }
          // Any unrecorded version, including a write by an older cloud function, breaks the chain.
          couplePatch.mapContentEdits = _.set([...mapEditHistory(freshCouple), {
            version: timelineVersion, ...story,
          }].slice(-MAP_EDIT_HISTORY_LIMIT))
        }
        await transaction.collection('couples').doc(coupleId).update({ data: { ...couplePatch, timelineVersion } })
      }
    }
    return maskLockedCapsule({ ...normalizeMomentFields({ ...record, ...patch }), editVersions: versions, id: momentId }, todayKey())
  })
  let reviewed = !compare
  let saved = await apply(reviewed)
  if (saved?.[needsMedia]) {
    const { key, after, retainedBytes, rebuild } = saved
    if (rebuild) {
      if (!lease?.token) throw new Error('空间操作窗口已结束，请重试')
      // Promote the caller's ticket before reading other records. A shared
      // ticket alone cannot protect the reconstructed totals from other writes.
      await db.runTransaction(async transaction => {
        const couples = transaction.collection('couples')
        const fresh = await optionalDoc(couples, coupleId)
        const now = Date.now()
        const gate = fresh?.spaceGate
        const expiresAt = gate?.tickets?.[lease.token]
        if (!(expiresAt > now)) throw new Error('空间操作窗口已结束，请重试')
        if (gate.backup?.expiresAt > now || Object.entries(gate.tickets).some(([token, expiry]) => token !== lease.token && expiry > now)) {
          throw new Error('空间正在备份或处理其他操作，请稍后重试')
        }
        await couples.doc(coupleId).update({ data: { spaceGate: _.set({ tickets: {}, backup: { token: lease.token, expiresAt } }) } })
      })
      lease.exclusive = true
    }
    const [sizes, otherUsage] = await Promise.all([
      measureCloudFileSizes(after),
      rebuild ? rebuildUsage(coupleId, {
        excludeMomentId: key === 'cover-detach-rebuild' ? undefined : momentId, preferRecordedBytes: true,
      }) : null,
    ])
    measuredMedia = { key, afterBytes: after.reduce((sum, id) => sum + sizes.get(id), retainedBytes), otherUsage }
    saved = await apply(reviewed)
  }
  if (saved === needsReview) {
    // 审核在事务外执行，写入前重新检查基线。
    await assertTextSafe(openid, content, '文字')
    reviewed = true
    saved = await apply(reviewed)
  }
  if (saved?.[needsMedia]) throw new Error('空间用量已更新，请重试保存')
  return saved
}

function mapCity(location) {
  for (const value of [location.city, location.addressComponent?.city, location.address_component?.city]) {
    const city = typeof value === 'string' ? value.trim() : ''
    if (city && !/^(?:未知(?:城市)?|其他|市辖区|县|省直辖县级行政区划)$/.test(city)) return city
  }
  const address = String(location.address || '').trim().replace(/^中国\s*/, '')
  const municipality = address.match(/^(北京市|上海市|天津市|重庆市)/)?.[1]
  if (municipality) return municipality
  if (/^香港(?:特別行政區|特别行政区|\s|$|九[龍龙]|新界|港島|港岛|中西[區区]|灣仔|湾仔|油尖旺|深水埗|觀塘|观塘|荃灣|荃湾)/.test(address)) return '香港'
  if (/^澳[門门](?:特別行政區|特别行政区|\s|$|半[島岛]|氹仔|路環|路环|路氹|花地瑪堂[區区]|花地玛堂区|花王堂[區区])/.test(address)) return '澳门'
  if (/^东莞市\s*(?:莞城|东城|南城|万江)街道/.test(address)) return '东莞市'
  const province = /^(?:[\u4e00-\u9fa5]{2,3}省|内蒙古自治区|广西壮族自治区|西藏自治区|宁夏回族自治区|新疆维吾尔自治区)\s*/
  const prefix = address.match(province)?.[0] || ''
  const match = address.slice(prefix.length).match(/^([\u4e00-\u9fa5]{2,10}?)(市|自治州|地区|盟)(.*)$/)
  if (!match) return ''
  const [, name, suffix, rest] = match
  if (/[区县街路]/.test(name) || (suffix === '市' && (/[超集夜菜]$/.test(name) || /^(?:场|辖区|广场)/.test(rest)))) return ''
  if (prefix || /^\s*[\u4e00-\u9fa5]{1,12}?(?:区|县|旗)/.test(rest)) return name + suffix
  return ''
}

const MAP_PROTOCOL = 2
const MAP_VISIT_LIMIT = 8
const summarySegmenter = typeof Intl !== 'undefined' && Intl.Segmenter
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null
const regionalIndicator = /^[\u{1F1E6}-\u{1F1FF}]$/u
const extendsCharacter = /^[\p{Grapheme_Extend}\p{Spacing_Mark}\p{Emoji_Modifier}\u200D]$/u
const pictograph = /^\p{Extended_Pictographic}$/u
const control = /^[\p{Control}\u2028\u2029]$/u
const hangulLead = /^[\u1100-\u115F\uA960-\uA97C]$/u
const hangulVowel = /^[\u1160-\u11A7\uD7B0-\uD7C6]$/u
const hangulTail = /^[\u11A8-\u11FF\uD7CB-\uD7FB]$/u

function joinsHangul(previous, current) {
  const syllable = previous.charCodeAt(0) - 0xAC00
  const followingSyllable = current.charCodeAt(0) - 0xAC00
  const vowel = hangulVowel.test(current)
  const tail = hangulTail.test(current)
  if (hangulLead.test(previous)) return hangulLead.test(current) || vowel || (followingSyllable >= 0 && followingSyllable < 11172)
  if (syllable >= 0 && syllable < 11172) return syllable % 28 === 0 ? vowel || tail : tail
  return (hangulVowel.test(previous) && (vowel || tail)) || (hangulTail.test(previous) && tail)
}

function truncateWithoutSegmenter(text, limit, suffix) {
  let previous = '', prefix = '', count = 0, indicators = 0
  for (const current of text) {
    const indicator = regionalIndicator.test(current)
    const joined = previous === '\r' && current === '\n' ||
      (previous !== '' && !control.test(previous) && !control.test(current) &&
        (extendsCharacter.test(current) || (previous === '\u200D' && pictograph.test(current)) ||
          (indicator && indicators % 2 === 1) || joinsHangul(previous, current)))
    if (!joined && count++ === limit) return prefix + suffix
    indicators = indicator ? indicators + 1 : 0
    prefix += current
    previous = current
  }
  return text
}

function truncateSummary(text, limit, suffix = '') {
  if (!summarySegmenter) return truncateWithoutSegmenter(text, limit, suffix)
  let prefix = ''
  let count = 0
  for (const { segment } of summarySegmenter.segment(text)) {
    if (count === limit) return prefix + suffix
    prefix += segment
    count++
  }
  return text
}

function mapSummary(value, limit) {
  return truncateSummary(String(value || '').trim(), limit, '…')
}

function mapMonthRange(month) {
  if (month === undefined) return undefined
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || Number(month.slice(0, 4)) < 1970) {
    throw new Error('足迹月份无效')
  }
  return _.gte(`${month}-01`).and(_.lte(`${month}-31`))
}

async function listMapPlaceVisits(openid, { coupleId, placeId, expectedTimelineVersion, month } = {}) {
  const monthRange = mapMonthRange(month)
  const { couple } = await requireMember(openid, coupleId)
  const timelineVersion = timelineVersionOf(couple)
  if (expectedTimelineVersion !== timelineVersion) throw new Error('足迹已有更新，请重试')
  const [latitude, longitude] = typeof placeId === 'string' ? placeId.split(',') : []
  const coordinates = mapCoordinates({ latitude, longitude })
  if (!coordinates || mapPlaceKey(coordinates, true) !== placeId) throw new Error('地点无效')

  // Location backfill preserves the map snapshot's timeline version. Historical sort keys
  // can still be normalized in memory, using only this station's rows.
  const indexedCouple = await ensureMomentQueryFields(coupleId, monthRange ? await ensureMomentDates(coupleId, couple) : couple)
  if (timelineVersion !== timelineVersionOf(indexedCouple)) throw new Error('足迹已有更新，请重试')
  const placeScope = { coupleId, kind: 'post', locationKey: placeId, ...(monthRange ? { momentDate: monthRange } : {}) }
  const scoped = couple.hasCapsules ? { ...placeScope, unlockDate: _.lte(todayKey()).or(_.exists(false)) } : placeScope
  let total, recent, oldest
  if (indexedCouple.momentOrderVersion === MOMENT_ORDER_VERSION &&
      indexedCouple.momentTimeVersion === MOMENT_TIME_VERSION) {
    const collection = db.collection('moments')
    const order = direction => collection.where(scoped)
      .orderBy('momentDate', direction).orderBy('createdAt', direction).orderBy('_id', direction).field(MOMENT_TEXT_FIELDS)
    const [count, head, tail] = await Promise.all([
      collection.where(scoped).count(), order('desc').limit(MAP_VISIT_LIMIT).get(), order('asc').limit(1).get(),
    ])
    total = count.total
    recent = head.data
    oldest = tail.data[0]
  } else {
    const visits = await getAllByWhere('moments', scoped, {
      field: { ...MOMENT_TEXT_FIELDS, sortAt: true, time: true },
    })
    visits.sort(compareMomentOrder)
    total = visits.length
    recent = visits.slice(0, MAP_VISIT_LIMIT)
    oldest = visits[total - 1]
  }
  if (timelineVersion !== integerOr(await readCoupleVersion(coupleId, 'timelineVersion'), 0)) {
    throw new Error('足迹已有更新，请重试')
  }
  const serialize = row => ({
    id: row._id, momentDate: normalizeMomentFields(row).momentDate, content: mapSummary(row.content, 48),
  })
  return { total, timelineVersion, recent: recent.map(serialize), first: oldest ? serialize(oldest) : null, ...(month ? { month } : {}) }
}

async function listMapPlaces(openid, payload = {}) {
  const { coupleId, deferCoverUrls, versioned, month } = payload
  const monthRange = mapMonthRange(month)
  const monthScope = month ? { month } : {}
  const mapProtocol = payload.mapProtocol === MAP_PROTOCOL ? MAP_PROTOCOL : undefined
  const includeMapEdits = versioned === true && mapProtocol && payload.acceptContentEdits === true && payload.expectedMapProtocol === mapProtocol
  let { couple } = await requireMember(openid, coupleId, includeMapEdits ? ['mapContentEdits'] : [])
  let timelineVersion = timelineVersionOf(couple)
  const today = todayKey()
  const capsuleToday = couple.hasCapsules ? today : undefined
  const sameDay = matchesExpectedDate(payload.expectedDate, today)
  if ((!capsuleToday || sameDay) && versioned === true && payload.expectedTimelineVersion === timelineVersion &&
      (payload.validateVersionOnly === true || mapProtocol === undefined || payload.expectedMapProtocol === mapProtocol)) {
    return { timelineVersion, unchanged: true, ...monthScope, ...(mapProtocol ? { mapProtocol } : {}) }
  }
  if (versioned === true && payload.validateVersionOnly === true) return { timelineVersion, unchanged: false, ...monthScope }
  if ((!capsuleToday || sameDay) && versioned === true && mapProtocol && payload.acceptContentEdits === true && payload.expectedMapProtocol === mapProtocol) {
    const previous = payload.expectedTimelineVersion
    const history = mapEditHistory(couple)
    if (Number.isSafeInteger(previous) && previous < timelineVersion && previous >= timelineVersion - history.length) {
      const contentEdits = history.filter(edit => edit.version > previous && edit.id && (!month || edit.date.startsWith(`${month}-`)))
        .map(({ id, content }) => ({ id, content }))
      return { timelineVersion, mapProtocol, contentEdits, ...monthScope }
    }
  }
  if (monthRange) {
    couple = await ensureMomentDates(coupleId, couple)
    timelineVersion = timelineVersionOf(couple)
  }
  const canonicalOrder = couple.momentOrderVersion === MOMENT_ORDER_VERSION && couple.momentTimeVersion === MOMENT_TIME_VERSION
  const cacheKey = deferCoverUrls === true
    ? JSON.stringify(['map', coupleId, timelineVersion, versioned === true, mapProtocol, month, canonicalOrder, capsuleToday])
    : undefined
  if (cacheKey) {
    const cached = readTimelineSummary(cacheKey)
    if (cached) return cached
  }
  const mapScope = {
    coupleId, kind: 'post', 'location.latitude': _.exists(true), 'location.longitude': _.exists(true),
    ...(monthRange ? { momentDate: monthRange } : {}),
  }
  const storyFields = { content: true, images: true, imagePreviews: true, 'livePhotos.cover': true, videoCover: true, videos: true }
  const moments = await getAllByWhere('moments', mapScope, { field: {
    momentDate: true, createdAt: true, ...(!canonicalOrder ? { sortAt: true, time: true } : {}),
    ...(!mapProtocol ? storyFields : {}),
    unlockDate: true,
    'location.latitude': true, 'location.longitude': true, 'location.name': true, 'location.address': true,
    'location.city': true, 'location.addressComponent.city': true, 'location.address_component.city': true,
  } })
  const placeMap = new Map()
  const cityMap = new Map()
  let unknownCityMomentCount = 0
  for (const m of moments) {
    if (isLockedCapsule(m, today)) continue
    const loc = m.location
    const coordinates = mapCoordinates(loc)
    if (!coordinates) continue
    const { latitude, longitude } = coordinates
    const key = momentLocationKey(loc)
    if (!placeMap.has(key)) {
      placeMap.set(key, {
        id: key,
        name: loc.name,
        address: loc.address,
        latitude,
        longitude,
        momentCount: 0,
        firstMomentDate: '',
        latestMomentId: '',
        latestMomentDate: '',
        latestMomentContent: '',
        latestMomentCoverId: '',
        latestMomentHasVideo: false,
      })
    }
    const place = placeMap.get(key)
    place.momentCount += 1
    const date = typeof m.momentDate === 'string' && Number.isFinite(dateKeyEpoch(m.momentDate)) ? m.momentDate : ''
    if (date && (!place.firstMomentDate || date < place.firstMomentDate)) place.firstMomentDate = date
    if (!place.latestMomentId || compareMomentOrder(m, place.latestRecord) < 0) {
      const normalized = normalizeMomentFields(m)
      place.latestRecord = m
      place.name = loc.name
      place.address = loc.address
      place.latestMomentId = m._id || m.id || ''
      place.latestMomentDate = normalized.momentDate || ''
      if (!mapProtocol) {
        place.latestMomentContent = String(normalized.content || '').trim()
        place.latestMomentCoverId = pickCoverFileID(normalized)
        place.latestMomentHasVideo = (normalized.videos || []).length > 0
      }
    }
    const city = mapCity(loc)
    if (city) {
      if (!cityMap.has(city)) cityMap.set(city, { name: city, count: 0, firstDate: '' })
      const summary = cityMap.get(city)
      summary.count++
      if (date && (!summary.firstDate || date < summary.firstDate)) summary.firstDate = date
    } else unknownCityMomentCount++
  }
  const places = [...placeMap.values()].sort((a, b) => compareMomentOrder(a.latestRecord, b.latestRecord))
  if (mapProtocol && places.length) {
    const byId = new Map(places.map(place => [place.latestMomentId, place]))
    const ids = [...byId.keys()]
    const batches = []
    for (let start = 0; start < ids.length; start += QUERY_BATCH_SIZE) {
      batches.push(ids.slice(start, start + QUERY_BATCH_SIZE))
    }
    await mapWithReadConcurrency(batches, async batch => {
      const { data } = await db.collection('moments').where({ coupleId, kind: 'post', _id: _.in(batch) })
        .field({ _id: true, ...storyFields }).limit(batch.length).get()
      for (const story of data) {
        const place = byId.get(story._id)
        place.latestMomentContent = mapSummary(story.content, 56)
        place.latestMomentCoverId = pickCoverFileID(story)
        place.latestMomentHasVideo = (story.videos || []).length > 0
      }
      if (data.length !== batch.length) throw new Error('足迹正在更新，请重试')
    })
  }
  // Existing clients still receive signed URLs, while the version check can run alongside signing.
  const [latest, urlMap] = await Promise.all([
    versioned === true || cacheKey ? readCoupleVersion(coupleId, 'timelineVersion') : undefined,
    deferCoverUrls === true ? {} : resolveFileUrls(places.map(p => p.latestMomentCoverId)),
  ])
  if ((versioned === true || cacheKey) && timelineVersion !== integerOr(latest, 0)) throw new Error('足迹正在更新，请重试')
  const response = {
    places: places.map(place => {
      const { latestMomentCoverId, latestRecord, ...rest } = place
      return {
        ...rest,
        latestMomentCoverFileID: latestMomentCoverId,
        latestMomentCover:
          latestMomentCoverId && latestMomentCoverId.startsWith('cloud://')
            ? urlMap[latestMomentCoverId] || ''
            : latestMomentCoverId || '',
      }
    }),
    cities: [...cityMap.values()].sort((a, b) => b.count - a.count),
    unknownCityMomentCount,
    ...monthScope,
    ...(versioned === true ? { timelineVersion } : {}),
    ...(mapProtocol ? { mapProtocol } : {}),
  }
  if (cacheKey && response.places.every(place => !place.latestMomentCover)) storeTimelineSummary(cacheKey, response)
  return response
}

async function seedDemoData(openid, payload = {}) {
  const { coupleId } = payload
  if (process.env.OURS_ENABLE_DEMO_SEED !== '1') {
    throw new Error('当前云环境未启用演示数据')
  }
  const { couple, role } = await requireMember(openid, coupleId)
  // Demo data is still real data in the database, so it must not silently
  // create more records than the space's configured quota. This operation only
  // appends demo records; it never clears existing memories or media.
  const quota = normalizeQuota(couple.quota || {})
  const existingUsage = await usageForWrite(coupleId, couple)
  if (existingUsage.momentCount + 22 + 1 > quota.maxMoments) {
    throw new Error('当前动态额度不足以生成演示数据，请先提高额度')
  }

  const annList = [
    { title: '在一起', date: couple.startDate, yearly: true },
    { title: '她的生日', date: '2000-08-15', yearly: true },
    { title: '第一次旅行', date: '2024-10-01', yearly: true },
  ]
  let annCount = 0
  for (const a of annList) {
    try {
      const id = randomToken(12)
      await db.runTransaction(async transaction => {
        const couples = transaction.collection('couples')
        const current = await optionalDoc(couples, coupleId)
        if (!current || !roleOf(openid, current)) throw new Error('无权访问该空间')
        assertAccessActive(current)
        await transaction.collection('anniversaries').doc(id).set({
          data: { coupleId, ...a, remind: true, createdAt: Date.now(), version: 1 },
        })
        await couples.doc(coupleId).update({ data: {
          anniversaryRevision: randomToken(12),
          anniversaryVersion: integerOr(current.anniversaryVersion, 0) + 1,
        } })
      })
      annCount++
    } catch (e) {
      console.warn('seed anniversaries', e.message)
    }
  }

  const partnerRole = role === 'A' ? 'B' : 'A'
  let momentCount = 0
  const addDemoMoment = (data) => db.runTransaction(async transaction => {
    const spaces = transaction.collection('couples')
    const current = await optionalDoc(spaces, coupleId)
    assertAccessActive(current)
    if (!roleOf(openid, current)) throw new Error('无权访问该空间')
    await transaction.collection('moments').doc(randomToken(16)).set({ data })
    await spaces.doc(coupleId).update({ data: { timelineVersion: timelineVersionOf(current) + 1 } })
  })

  for (let i = 0; i < 22; i++) {
    const d = new Date()
    d.setDate(d.getDate() - Math.floor(i / 2))
    d.setHours(10 + (i % 8), 30, 0, 0)
    let authorRole = role
    let authorOpenid = openid
    if (couple.memberB && i % 3 === 0) {
      authorRole = partnerRole
      authorOpenid =
        authorRole === 'A' ? couple.memberA.openid : couple.memberB.openid
    }
    const tags = ['daily', 'travel', 'rant', '']
    const tag = tags[i % tags.length]
    const loc =
      i % 5 === 0
        ? {
            name: `演示地点 ${i}`,
            address: '演示市演示区',
            latitude: 31.23 + i * 0.01,
            longitude: 121.47 + i * 0.01,
          }
        : null
    const content = `【演示 #${22 - i}】测试回忆分页与时间轴（纯文字）。`
    await addDemoMoment({
      coupleId,
      kind: 'post',
      systemKind: null,
      content,
      images: [],
      videos: [],
      livePhotos: [],
      voices: [],
      location: loc,
      ...momentQueryFields({ location: loc, content }),
      tag,
      authorOpenid,
      authorRole,
      createdAt: d.getTime(),
      momentDate: todayKey(d),
      sortAt: sortAtForMomentDate(todayKey(d), d.getTime()),
    })
    momentCount++
  }

  const otd = new Date()
  const content = '【演示 · 那年今日】一年前的今天，适合测横滑条。'
  otd.setFullYear(otd.getFullYear() - 1)
  otd.setHours(18, 0, 0, 0)
  await addDemoMoment({
    coupleId,
    kind: 'post',
    systemKind: null,
    content,
    images: [],
    videos: [],
    livePhotos: [],
    voices: [],
    location: null,
    ...momentQueryFields({ content }),
    tag: 'daily',
    authorOpenid: openid,
    authorRole: role,
    createdAt: otd.getTime(),
    momentDate: todayKey(otd),
    sortAt: sortAtForMomentDate(todayKey(otd), otd.getTime()),
  })
  momentCount++

  const firstMoment = await db
    .collection('moments')
    .where({ coupleId, kind: 'post' })
    .orderBy('createdAt', 'desc')
    .limit(1)
    .get()
  const mid = firstMoment.data[0]?._id
  if (mid) {
    await db.collection('moment_comments').add({
      data: {
        coupleId,
        momentId: mid,
        content: '演示评论：这条回忆真不错',
        authorOpenid: openid,
        authorRole: role,
        createdAt: Date.now(),
      },
    })
    await db.collection('moment_likes').add({
      data: { coupleId, momentId: mid, openid, role, createdAt: Date.now() },
    })
  }

  let rantCount = 0
  for (let r = 0; r < 5; r++) {
    try {
      await db.collection('rants').add({
        data: {
          coupleId,
          content: `【演示吐槽 #${r + 1}】今天也要开心呀`,
          images: [],
          authorOpenid: openid,
          authorRole: role,
          createdAt: Date.now() - r * 600000,
        },
      })
      rantCount++
    } catch (e) {
      console.warn('seed rants', e.message)
      break
    }
  }

  let noteCount = 0
  if (couple.memberB) {
    try {
      await db.collection('notes').add({
        data: {
          coupleId,
          content: '演示小纸条：晚安',
          fromRole: role,
          toRole: partnerRole,
          readAt: null,
          createdAt: Date.now(),
        },
      })
      noteCount = 1
    } catch (e) {
      console.warn('seed notes', e.message)
    }
  }

  const finalUsage = await rebuildUsage(coupleId)
  await db.collection('couples').doc(coupleId).update({
    data: {
      usage: finalUsage,
      usageVersion: USAGE_VERSION,
    },
  })

  return {
    moments: momentCount,
    anniversaries: annCount,
    rants: rantCount,
    notes: noteCount,
  }
}

let getAnnualZine

exports.main = async (event = {}) => {
  const { action, payload = {} } = event
  const wxContext = cloud.getWXContext()
  const openid = wxContext.OPENID
  let lease
  try {
    if (!openid) {
      if (process.env.OURS_ENABLE_MEDIA_CLEANUP_TIMER === '1' && !action && event.Type === 'Timer' && event.TriggerName === CLEANUP_TRIGGER) {
        return { ok: true, data: await runScheduledMediaCleanup() }
      }
      return { ok: false, error: '未获取到 openid，请用真机或开发者工具登录' }
    }
    if (typeof action !== 'string') return { ok: false, error: '未知 action' }
    if (SPACE_WRITE_ACTIONS.has(action) && !SPACE_SELF_COORDINATED_ACTIONS.has(action)) {
      lease = await acquireSpaceLease(openid, payload.coupleId)
    }
    let data
    switch (action) {
      case 'bootstrap':
        data = { ...await bootstrap(openid, payload), capabilities: { coupleCover: Boolean(uploadPathPrefix()) } }
        break
      case 'createCouple':
        data = await createCouple(openid, payload)
        break
      case 'redeemAccessCode':
        data = await redeemAccessCode(openid, payload)
        break
      case 'createPartnerInvite':
        data = await createPartnerInvite(openid, payload)
        break
      case 'createPartnerInviteOnce':
        data = await createPartnerInvite(openid, payload, true)
        break
      case 'getPartnerInviteBaseline':
        data = await getPartnerInviteBaseline(openid, payload)
        break
      case 'validatePartnerInvite':
        data = await validatePartnerInvite(openid, payload)
        break
      case 'joinCouple':
        data = await joinCouple(openid, payload)
        break
      case 'updateStartDate':
        data = await updateStartDate(openid, payload)
        break
      case 'updateCoupleCover':
        data = await updateCoupleCover(openid, payload)
        break
      case 'updateProfile':
        data = await updateProfile(openid, payload)
        break
      case 'listMoments':
        data = await listMoments(openid, payload)
        break
      case 'searchMoments':
        data = await searchMoments(openid, payload)
        break
      case 'listRandomOldMomentPreviews':
        data = await listRandomOldMomentPreviews(openid, payload)
        break
      case 'getOnThisDayPage':
        data = await getOnThisDay(openid, { ...payload, historyPreview: true })
        break
      case 'getCapsuleSummary':
        data = await getCapsuleSummary(openid, payload)
        break
      case 'getYearHeatmap':
        data = await getYearHeatmap(openid, payload)
        break
      case 'getOnThisDay':
        data = await getOnThisDay(openid, payload)
        break
      case 'getMomentsStats':
        data = await getMomentsStats(openid, payload)
        break
      case 'getCollectionCovers':
        data = await getCollectionCovers(openid, payload)
        break
      case 'listMomentCollections':
        data = await listMomentCollections(openid, payload)
        break
      case 'getMomentNeighbors':
        data = await getMomentNeighbors(openid, payload)
        break
      case 'getMomentsBriefStats':
        data = await getMomentsBriefStats(openid, payload)
        break
      case 'getMoment':
        data = await getMoment(openid, payload)
        break
      case 'getMomentDetail':
        data = await getMomentDetail(openid, payload)
        break
      case 'startBackup':
        data = await startBackup(openid, payload)
        break
      case 'claimBackupBatch':
        data = await claimBackupBatch(openid, payload)
        break
      case 'exportBackupPart':
        data = await exportBackupPart(openid, payload)
        break
      case 'getPublishedMoment': {
        await requireMember(openid, payload.coupleId)
        const id = requestMomentId(openid, payload.coupleId, payload.requestId)
        const record = await optionalDoc(db.collection('moments'), id)
        data = record ? publishedMoment(record, payload.coupleId, id) : null
        break
      }
      case 'validateMoment':
        data = await validateMoment(openid, payload)
        break
      case 'addMoment':
        data = await addMoment(openid, payload)
        break
      case 'updateMoment':
      case 'updateMomentFields':
        data = await updateMoment(openid, payload, false, lease)
        break
      case 'compareAndUpdateMomentFields':
        data = await updateMoment(openid, payload, true, lease)
        break
      case 'compareAndRemoveMomentAttachments':
        data = await updateMoment(openid, payload, true, lease, true)
        break
      case 'setMomentLike':
        data = await setMomentLike(openid, payload)
        break
      case 'registerUploadIntent':
        data = await registerUploadIntent(openid, payload)
        break
      case 'reportFailedUpload':
      case 'cleanupUploadedFiles':
        data = await cleanupUploadedFiles(openid, payload)
        break
      case 'runMediaCleanup':
        data = await runMediaCleanup(openid, payload.coupleId, false, payload.background === true)
        break
      case 'deleteMoment':
        data = await deleteRecord(openid, payload, 'moments', payload.momentId, deleteMoment)
        break
      case 'listCheckins':
        data = await listCheckins(openid, payload)
        break
      case 'seedDemoData':
        data = await seedDemoData(openid, payload)
        break
      case 'addCheckin':
        data = await addCheckin(openid, payload, lease)
        break
      case 'getCheckinState':
        data = await getCheckinState(openid, payload)
        break
      case 'readCuratedBooks':
      case 'editCuratedBook': {
        const curated = require('./curated').curatedService({ db, requireMember, optionalDoc, assertSpaceWriteMember,
          assertTextSafe, assertReadSucceeded, momentTextPreview, todayKey })
        data = action === 'readCuratedBooks' ? await curated.read(openid, payload) : await curated.write(openid, payload)
        break
      }
      case 'listAnniversaries':
        data = await listAnniversaries(openid, payload)
        break
      case 'addAnniversary':
        data = await addAnniversary(openid, payload)
        break
      case 'addAnniversaryOnce':
        data = await addAnniversary(openid, payload, true)
        break
      case 'updateAnniversary':
        data = await updateAnniversary(openid, payload)
        break
      case 'updateAnniversaryOnce':
        data = await updateAnniversary(openid, payload, true)
        break
      case 'deleteAnniversary':
        data = await deleteAnniversary(openid, payload)
        break
      case 'getNextAnniversary':
        data = await getNextAnniversary(openid, payload)
        break
      case 'listRants':
        data = await listRants(openid, payload)
        break
      case 'addRant':
        data = await addRant(openid, payload)
        break
      case 'deleteRant':
        data = await deleteRecord(openid, payload, 'rants', payload.rantId, deleteRant)
        break
      case 'listWishes':
      case 'addWish':
      case 'updateWish':
      case 'fulfillWish':
      case 'deleteWish': {
        const wishes = require('./wishes').wishesService({ db, requireMember, optionalDoc, assertSpaceWriteMember,
          assertTextSafe, assertReadSucceeded, assertValidDateKey, todayKey, isLockedCapsule, pickCoverFileID, cloudFileInPath, resolveFileUrls })
        data = action === 'listWishes' ? await wishes.listWishes(openid, payload) : await wishes.write(openid, payload, action)
        break
      }
      case 'listLoverNotes':
      case 'addLoverNote':
      case 'updateLoverNote':
      case 'deleteLoverNote': {
        const notes = require('./lover-notes').loverNotesService({ db, requireMember, optionalDoc, assertSpaceWriteMember,
          assertTextSafe, assertReadSucceeded })
        data = action === 'listLoverNotes' ? await notes.listLoverNotes(openid, payload) : await notes.write(openid, payload, action)
        break
      }
      case 'listPicks':
      case 'addPick':
      case 'updatePick':
      case 'deletePick':
      case 'recordPickDraw': {
        let pickCoupleSnapshot = null
        const wrapCoupleDoc = (doc, coupleId) => ({
          ...doc,
          ...(doc.field ? { field: fields => wrapCoupleDoc(doc.field(fields), coupleId) } : {}),
          async get() {
            const res = await doc.get()
            if (res?.data) pickCoupleSnapshot = res.data
            return res
          },
          async update({ data, ...rest }) {
            if (data?.picks && payload.photoFileId && pickCoupleSnapshot) {
              settleUploadIntents(data, pickCoupleSnapshot, coupleId, [payload.photoFileId])
            }
            return doc.update({ data, ...rest })
          },
        })
        const picksDb = {
          command: db.command,
          collection: name => name === 'couples' ? { doc: id => wrapCoupleDoc(db.collection(name).doc(id), id) } : db.collection(name),
          runTransaction: fn => db.runTransaction(tx => fn({
            collection: name => name === 'couples' ? { doc: id => wrapCoupleDoc(tx.collection(name).doc(id), id) } : tx.collection(name),
          })),
        }
        const picksRequireMember = async (id, coupleId, fields) => {
          const result = await requireMember(id, coupleId, fields)
          if (result?.couple && !hasValidUsage(result.couple)) result.couple.usageVersion = 0
          return result
        }
        const picksAddCleanup = (data, couple, fileIDs, readyAt, kind) => {
          if (payload.photoFileId) settleUploadIntents(data, couple, payload.coupleId, [payload.photoFileId])
          return addMediaCleanupToUpdate(data, couple, fileIDs, readyAt, kind)
        }
        const picks = require('./picks').picksService({ db: picksDb, requireMember: picksRequireMember, optionalDoc, roleOf, assertAccessActive, assertSpaceWriteMember,
          assertTextSafe, assertReadSucceeded, cloudFileInPath, resolveSpaceMediaUrls, addMediaCleanupToUpdate: picksAddCleanup,
          acquireSpaceLease, safelyReleaseSpaceLease, assertExclusiveLease,
          measureCloudFileBytes, rebuildUsage, usageOf, usageVersion: USAGE_VERSION, normalizeQuota })
        data = action === 'listPicks' ? await picks.listPicks(openid, payload) : await picks.write(openid, payload, action)
        break
      }
      case 'getAnnualZine': {
        getAnnualZine ??= require('./annual-zine').annualZineService({ db, requireMember, getAllByWhere,
          isAnniversaryCollectionMissing, todayKey, dateKeyEpoch, daysBetween, normalizeMomentFields, momentTimestamp,
          isLockedCapsule, mapCity, roleOf, collectStoredMedia, cloudFileInPath, resolveFileUrls,
          aggregationRows, momentLikesAggregation })
        data = await getAnnualZine(openid, payload)
        break
      }
      case 'getLatestNote':
        data = await getLatestNote(openid, payload)
        break
      case 'listNotes':
        data = await listNotes(openid, payload)
        break
      case 'sendNote':
        data = await sendNote(openid, payload)
        break
      case 'markNoteRead':
        data = await markNoteRead(openid, payload)
        break
      case 'listComments':
        data = await listComments(openid, payload)
        break
      case 'listCommentsPage':
        data = await listCommentsPage(openid, payload)
        break
      case 'getCommentDeleteStatus':
        data = await getCommentDeleteStatus(openid, payload)
        break
      case 'listLatestComments':
        data = await listCommentsPage(openid, payload, true)
        break
      case 'addComment':
        data = await addComment(openid, payload)
        break
      case 'addCommentOnce':
        data = await addComment(openid, payload, true)
        break
      case 'deleteComment':
        data = await deleteComment(openid, payload)
        break
      case 'getMomentInteractions':
        data = await getMomentInteractions(openid, payload)
        break
      case 'getMomentLikes':
        data = await getMomentLikes(openid, payload)
        break
      case 'toggleMomentLike':
        data = await toggleMomentLike(openid, payload)
        break
      case 'getTempFileURLs':
      case 'resolveMediaUrls':
        data = await resolveMediaUrls(openid, payload)
        break
      case 'listMapPlaces':
        data = await listMapPlaces(openid, payload)
        break
      case 'listMapPlaceVisits':
        data = await listMapPlaceVisits(openid, payload)
        break
      default:
        return { ok: false, error: `未知 action: ${action}` }
    }
    return { ok: true, data }
  } catch (err) {
    if (err.creationDeleted) return { ok: false, error: err.message, creationDeleted: true }
    if ((action === 'addComment' || action === 'addCommentOnce') && err.commentRejected) {
      return { ok: false, error: err.message, commentRejected: true }
    }
    if ((action === 'addMoment' || action === 'setMomentLike') && err.resultUncertain) return { ok: false, error: err.message, resultUncertain: true }
    if ((action === 'updateProfile' || action === 'updateStartDate') && !(err instanceof ProfileWriteRejection)) {
      return { ok: false, error: err.message || String(err), resultUncertain: true }
    }
    if (err.anniversaryDeleteConflict) return { ok: false, error: err.message, anniversaryDeleteConflict: true }
    if (['addAnniversaryOnce', 'updateAnniversaryOnce', 'updateAnniversary'].includes(action) && err.anniversaryRejected) {
      return { ok: false, error: err.message, anniversaryRejected: true }
    }
    const transientCode = /^(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENETUNREACH|UNAVAILABLE|DEADLINE_EXCEEDED|INTERNAL_SERVER_ERROR)$/i
    const transientMessage = /\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENETUNREACH)\b|timed?\s*out|temporary failure|temporarily unavailable|service unavailable|internal server error|socket hang up|网络超时|服务暂时不可用/i
    const transient = [err.code, err.errCode].some(code => transientCode.test(code)) ||
      transientMessage.test([err.errMsg, err.message].join(' '))
    const uncertainCover = action === 'updateCoupleCover' && !(err instanceof BusinessRejection)
    return { ok: false, error: err.message || String(err), ...(transient ? { transient: true } : {}),
      ...(uncertainCover ? { resultUncertain: true } : {}) }
  } finally {
    await safelyReleaseSpaceLease(lease)
  }
}
