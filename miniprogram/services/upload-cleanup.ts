// 按成员和空间保存待清理文件。服务端负责延迟删除和引用检查。
import { callOurs } from './cloud-api'
import { getSession, getVerifiedReadySession } from './session'

type Owner = { openid: string; coupleId: string }
type Entry = Owner & { fileID: string }
const KEY = 'OURS_UPLOAD_CLEANUP_V1'
const QUARANTINE_KEY = 'OURS_UPLOAD_CLEANUP_QUARANTINE_V1'
type CleanupReceipt = { queued: number; acceptedFileIDs?: string[] }
const active = new Set<string>()
// 仅在当前进程有效；存储恢复后合并到持久队列。
const emergency = new Map<string, Entry>()
const generations = new Map<string, number>()
let running = false
const failures = new Map<string, { count: number; retryAt: number }>()
const BATCH_SIZE = 50
const BATCH_DELAY = 100
const RETRY_BASE = 30000
const RETRY_MAX = 30 * 60 * 1000
let timer: ReturnType<typeof setTimeout> | undefined
let timerOwner: Owner | undefined
let rerun = false
const DRAIN_INTERVAL = 60 * 1000
const drains = new Map<string, { nextAt: number; running: boolean }>()

export function scheduleColdUploadCleanup(owner: Owner, onElapsed: () => void): () => void {
  const scheduled = setTimeout(() => {
    onElapsed()
    const verified = getVerifiedReadySession()
    if (verified?.openid === owner.openid && verified.coupleId === owner.coupleId && current(owner)) {
      void retryUploadCleanup()
    }
  }, 3500)
  ;(scheduled as unknown as { unref?: () => void }).unref?.()
  return () => clearTimeout(scheduled)
}

function scheduleCloudDrain(owner: Owner): void {
  const verified = getVerifiedReadySession()
  if (verified?.openid !== owner.openid || verified.coupleId !== owner.coupleId) return
  const previous = drains.get(owner.coupleId)
  const now = Date.now()
  if (previous && (previous.running || previous.nextAt > now)) return
  for (const [id, drain] of drains) if (!drain.running && drain.nextAt <= now) drains.delete(id)
  const drain = { nextAt: now + DRAIN_INTERVAL, running: true }
  drains.set(owner.coupleId, drain)
  // Yield to the caller and recheck identity immediately before sending.
  void Promise.resolve().then(async () => {
    const session = getVerifiedReadySession()
    if (session?.openid !== owner.openid || session.coupleId !== owner.coupleId || !current(owner)) {
      drains.delete(owner.coupleId)
      return
    }
    await callOurs('runMediaCleanup', { coupleId: owner.coupleId, background: true })
  }).catch(() => {}).finally(() => { drain.running = false })
}

function schedule(owner: Owner, delay: number): void {
  if (!current(owner)) return
  if (timer) clearTimeout(timer)
  timerOwner = owner
  timer = setTimeout(() => {
    timer = undefined
    timerOwner = undefined
    if (current(owner)) void retryUploadCleanup()
  }, delay)
}

function failed(id: string): void {
  const count = Math.min((failures.get(id)?.count || 0) + 1, 16)
  failures.set(id, { count, retryAt: Date.now() + Math.min(RETRY_MAX, RETRY_BASE * Math.pow(2, count - 1)) })
}

export function forgetUploadHolds(owner: Owner, fileIDs: string[]): void {
  for (const id of fileIDs) active.delete(identity(owner, id))
}

function identity(owner: Owner, fileID: string): string {
  return JSON.stringify([owner.openid, owner.coupleId, fileID])
}
function current(owner: Owner): boolean {
  const session = getSession()
  return !!session && session.status === 'ready' && session.openid === owner.openid && session.coupleId === owner.coupleId
}
function validEntry(value: unknown): value is Entry {
  if (!value || typeof value !== 'object') return false
  const { openid, coupleId, fileID } = value as Partial<Entry>
  if (typeof openid !== 'string' || !openid.trim() || typeof coupleId !== 'string' || !/^[\w-]+$/.test(coupleId)) return false
  if (typeof fileID !== 'string' || !/^cloud:\/\/[^/\s]+\//.test(fileID)) return false
  const path = fileID.slice(fileID.indexOf('/', 'cloud://'.length) + 1)
  const prefixes = [`moments/${coupleId}/`, `avatars/${coupleId}/`, `covers/${coupleId}/`]
  return prefixes.some(prefix => path.startsWith(prefix) && path.length > prefix.length) &&
    !path.split('/').some(part => !part || part === '.' || part === '..')
}

function read(): Entry[] {
  const value = wx.getStorageSync(KEY)
  if (value === '' || value == null) return []
  const rows: unknown[] = Array.isArray(value) ? value : [value]
  const valid: Entry[] = []
  const invalid: unknown[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (!validEntry(row)) { invalid.push(row); continue }
    const id = identity(row, row.fileID)
    if (!seen.has(id)) { seen.add(id); valid.push(row) }
  }
  if (invalid.length) {
    const saved = wx.getStorageSync(QUARANTINE_KEY)
    const quarantine: unknown[] = Array.isArray(saved) ? saved : []
    const encoded = new Set(quarantine.map(row => JSON.stringify(row)))
    wx.setStorageSync(QUARANTINE_KEY, [...quarantine, ...invalid.filter(row => !encoded.has(JSON.stringify(row)))])
    write(valid)
  }
  return valid
}
function write(entries: Entry[]): void { wx.setStorageSync(KEY, entries) }

async function sendBatch(owner: Owner, entries: Entry[], acknowledge: (ids: Set<string>) => void): Promise<void> {
  const batch = entries.filter(e => !active.has(identity(e, e.fileID))).slice(0, BATCH_SIZE)
  if (!batch.length || !current(owner)) return
  const sent = new Map(batch.map(e => [identity(e, e.fileID), generations.get(identity(e, e.fileID))]))
  const fileIDs = batch.map(e => e.fileID)
  try {
    const result = await callOurs<CleanupReceipt>('cleanupUploadedFiles', { coupleId: owner.coupleId, fileIDs })
    if (!current(owner)) return
    const accepted = new Set(Array.isArray(result?.acceptedFileIDs) ? result.acceptedFileIDs : result?.queued === fileIDs.length ? fileIDs : [])
    const removable = new Set<string>()
    for (const e of batch) {
      const id = identity(e, e.fileID)
      if (active.has(id) || generations.get(id) !== sent.get(id)) continue
      if (accepted.has(e.fileID)) removable.add(id)
      else failed(id)
    }
    if (removable.size) acknowledge(removable)
    for (const id of removable) { failures.delete(id); generations.delete(id) }
  } catch (err) {
    for (const [id, generation] of sent) {
      if (current(owner) && !active.has(id) && generations.get(id) === generation) failed(id)
    }
    console.warn('待清理文件将在下次重试', err)
  }
}

export function holdUpload(owner: Owner, fileID: string): void {
  const id = identity(owner, fileID)
  generations.set(id, (generations.get(id) || 0) + 1)
  active.add(id)
  const entries = read()
  if (!entries.some(e => identity(e, e.fileID) === identity(owner, fileID))) {
    write([...entries, { ...owner, fileID }])
  }
}

export function releaseUploads(owner: Owner, fileIDs: string[], published: Set<string>): void {
  // Never remove an active hold until the storage update succeeds.
  const entries = read()
  const ids = new Set(fileIDs.filter(id => published.has(id)))
  write(entries.filter(e => !(e.openid === owner.openid && e.coupleId === owner.coupleId && ids.has(e.fileID))))
  for (const id of fileIDs) active.delete(identity(owner, id))
}

export function releaseUpload(owner: Owner, fileID: string, published = true): void {
  releaseUploads(owner, [fileID], new Set(published ? [fileID] : []))
}

export { retryUploadCleanup as scheduleCleanup }

export async function retryUploadCleanup(): Promise<void> {
  const session = getSession()
  if (timer && (!session || !timerOwner || !current(timerOwner))) {
    clearTimeout(timer)
    timer = undefined
    timerOwner = undefined
  }
  if (running) { rerun = true; return }
  if (!session || session.status !== 'ready' || !session.openid || !session.coupleId) return
  if (timer) { clearTimeout(timer); timer = undefined; timerOwner = undefined }
  const owner: Owner = { openid: session.openid, coupleId: session.coupleId }
  running = true
  try {
    // 合并所有所属账号的应急记录，但只提交当前会话的记录。
    if (emergency.size) {
      const entries = read()
      const existing = new Set(entries.map(e => identity(e, e.fileID)))
      for (const [id, entry] of emergency) if (!existing.has(id)) entries.push(entry)
      write(entries)
      emergency.clear()
    }
    const eligible = read().filter(e => e.openid === owner.openid && e.coupleId === owner.coupleId && !active.has(identity(e, e.fileID)))
    const now = Date.now()
    const pending = eligible.filter(e => (failures.get(identity(e, e.fileID))?.retryAt || 0) <= now).slice(0, BATCH_SIZE)
    await sendBatch(owner, pending, ids => write(read().filter(e => !ids.has(identity(e, e.fileID)))))
    if (current(owner)) {
      const remaining = read().filter(e => e.openid === owner.openid && e.coupleId === owner.coupleId && !active.has(identity(e, e.fileID)))
      if (remaining.length) {
        const earliest = remaining.reduce((min, e) => Math.min(min, failures.get(identity(e, e.fileID))?.retryAt || 0), Infinity)
        schedule(owner, Math.max(BATCH_DELAY, earliest - Date.now()))
      }
    }
  } catch (err) {
    console.warn('无法读取待清理文件', err)
    // 存储仍不可用时也尝试服务端登记；失败后按退避时间重试。
    const pending = [...emergency.values()].filter(entry => entry.openid === owner.openid && entry.coupleId === owner.coupleId &&
      (failures.get(identity(entry, entry.fileID))?.retryAt || 0) <= Date.now())
    await sendBatch(owner, pending, ids => { for (const id of ids) emergency.delete(id) })
    if (current(owner)) schedule(owner, RETRY_BASE)
  } finally {
    running = false
    if (rerun) { rerun = false; void retryUploadCleanup() }
    else scheduleCloudDrain(owner)
  }
}

// Storage can fail (quota/device errors). Try server registration while the ID is
// still in memory, and tell the user if durable recording could not be assured.
export async function fallbackUploadCleanup(owner: Owner, fileIDs: string[]): Promise<boolean> {
  const entries = [...new Set(fileIDs)].map(fileID => ({ ...owner, fileID }))
  for (const entry of entries) emergency.set(identity(entry, entry.fileID), entry)
  forgetUploadHolds(owner, fileIDs)
  for (let i = 0; i < entries.length && current(owner); i += BATCH_SIZE) {
    await sendBatch(owner, entries.slice(i, i + BATCH_SIZE), ids => { for (const id of ids) emergency.delete(id) })
  }
  const recorded = entries.every(e => !emergency.has(identity(e, e.fileID)))
  if (!recorded) schedule(owner, RETRY_BASE)
  return recorded
}
