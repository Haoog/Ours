import { callOurs } from '../../services/cloud-api'
import { captureCoupleWriteSession, captureSessionAccount, coupleId, getSession, requireSession } from '../../services/session'
import { ensureCloudReady } from '../../services/page-boot'
import { getThemeStyle, syncTheme } from '../../services/theme'
import { msUntilNextBusinessDay, todayKey } from '../../services/date'

interface BackupDateRange {
  from: string
  to: string
}

interface BackupInfo {
  snapshotFileID: string
  parts: number
  files: number
  moments: number
  createdAt: number
  dateRange?: BackupDateRange
  generateUntil?: number
  batch?: number
  batches?: number
  batchId?: string
  archiveOnly?: boolean
  deliveryPlan?: { targetBytes: number; oversizedParts: number; unknownSizeFiles: number }
  migration?: { textOnly: number; preview: number; excluded: { key: string; label: string; count: number }[] }
}

const LAST_BACKUP_META_KEY = 'OURS_LAST_BACKUP_META_V1'
type LastBackupMeta = { exportedAt: number; momentCount?: number }

function recordBackupSuccess(space?: string | null, info?: BackupInfo | null) {
  if (!space) return
  const momentCount = info && !info.dateRange && (!info.batches || info.batches <= 1) ? info.moments : undefined
  let stored: unknown
  try { stored = wx.getStorageSync(LAST_BACKUP_META_KEY) }
  catch { return }
  if (typeof stored === 'string') {
    try { stored = stored.trim() ? JSON.parse(stored) : undefined }
    catch { stored = undefined }
  }
  const meta: Record<string, LastBackupMeta> = Object.create(null)
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    for (const [id, value] of Object.entries(stored)) {
      if (!value || typeof value.exportedAt !== 'number' || !Number.isFinite(value.exportedAt) || value.exportedAt <= 0) continue
      meta[id] = { exportedAt: value.exportedAt, ...(Number.isSafeInteger(value.momentCount) && value.momentCount >= 0
        ? { momentCount: value.momentCount } : {}) }
    }
  }
  meta[space] = { exportedAt: Date.now(), ...(typeof momentCount === 'number' && Number.isSafeInteger(momentCount) && momentCount >= 0
    ? { momentCount } : {}) }
  try { wx.setStorageSync(LAST_BACKUP_META_KEY, { ...meta }) } catch { /* This summary is optional. */ }
}

type ZipVerification = 'verified' | 'mismatch' | 'unavailable'

interface ZipIntegrity {
  bytes: number
  sha256: string
}

type BackupRetry = 'url' | 'file'

interface BackupPart extends ZipIntegrity {
  fileID: string
  url?: string
  expiresAt: number
  retry?: BackupRetry
  checksumMismatch?: true
  attemptedRecovery?: Partial<Record<BackupRetry, number | true>>
  name: string
  missing: number
}

interface BackupVolume extends Partial<ZipIntegrity> {
  part: number
  name: string
  path: string
  missing: number
  replaces?: string[]
}

type LocalFileStatus = 'mismatch' | 'replaced' | 'unavailable'
type LocalExportBlock = '' | LocalFileStatus | 'unreadable' | 'file-unreadable'

interface LocalBackupVolume {
  name: string
  path: string
  exportName: string
  batch: string
  batchId: string
  volume: number
  exportBlock: LocalExportBlock
  fileUnreadable: boolean
  canRecheck?: boolean
}

interface SavedBackupProgress {
  info: BackupInfo
  nextPart: number
  packages: BackupVolume[]
  pending?: BackupVolume
  repairPending?: BackupVolume
  rejectedPaths?: string[]
  replacedPaths?: string[]
  deletedParts?: unknown
  receipts?: Record<number, { key: string; result: BackupPart }>
}

function clearReceiptRecovery(progress: SavedBackupProgress, part: number) {
  const receipt = progress.receipts?.[part]
  if (!receipt?.result || (!receipt.result.attemptedRecovery && !receipt.result.retry && !receipt.result.checksumMismatch)) return
  const result = { ...receipt.result }
  delete result.attemptedRecovery
  delete result.retry
  delete result.checksumMismatch
  progress.receipts = { ...progress.receipts, [part]: { ...receipt, result } }
}

const PROGRESS_READ_ERROR = '无法读取备份进度，请检查存储后重试'
const LOCAL_BACKUP_READ_ERROR = '无法读取本地备份，请稍后重试'
const PROGRESS_FORMAT_ERROR = '备份进度格式无效，可清除进度后重新生成。已下载的 ZIP 会保留。'
const PROGRESS_CLEAR_ERROR = '无法清除备份进度，请重试'
const GENERATION_EXPIRED_ERROR = '备份快照已过期，无法生成新卷'
const LOCAL_STORAGE_FULL = '本地存储空间不足，请释放小程序或设备的存储空间，再下载或补领当前卷。'

function backupErrorMessage(error: unknown, fallback: string): string {
  const errMsg = (error as { errMsg?: unknown } | null)?.errMsg
  if (typeof errMsg === 'string' && errMsg.trim()) return errMsg.trim()
  return (error instanceof Error && error.message) || fallback
}

const BACKUP_UPGRADE_REQUIRED = '当前云服务版本不支持这项备份操作，请联系管理员升级云函数后重试。'

async function requireBackupProtocol(space: string) {
  const capability = await callOurs<{ backupProtocol?: number }>('claimBackupBatch', { coupleId: space, capabilitiesOnly: true })
    .catch((error: unknown) => {
      if (/未知 action|unknown action|备份批次无效|备份无效/i.test(backupErrorMessage(error, ''))) throw new Error(BACKUP_UPGRADE_REQUIRED)
      throw error
    })
  if (capability?.backupProtocol !== 2) throw new Error(BACKUP_UPGRADE_REQUIRED)
}

function sameBackupRange(left?: BackupDateRange, right?: BackupDateRange) {
  return left?.from === right?.from && left?.to === right?.to && Boolean(left) === Boolean(right)
}

function isLocalStorageFull(error: unknown): boolean {
  return /\b(?:ENOSPC|EDQUOT|no space left on device|disk quota exceeded|(?:not enough|insufficient) (?:disk|storage) space|file storage limit (?:is )?exceeded)\b|(?:磁盘|存储)空间不足|磁盘已满/i.test(backupErrorMessage(error, ''))
}

const ZIP_STEM = String.raw`Ours-\d{4}-\d{2}-\d{2}-(?:([a-f0-9]{24})-)?\d+`
const ZIP_NAME = new RegExp(`^${ZIP_STEM}\\.zip$`)
const LOCAL_ZIP_NAME = new RegExp(`^(\\d+)-(${ZIP_STEM})(?:-[a-z0-9]+)?\\.zip$`)
const GENERATION_WINDOW = 86400000
const MINUTE_MS = 60000
const RECEIPT_RECOVERY_COOLDOWN_MS = MINUTE_MS
const DOWNLOAD_PROGRESS_INTERVAL_MS = 250
const TEMP_NAME = /^\.ours-backup-(\d{13})-[a-z0-9]+\.tmp$/
const TEMP_MAX_PER_RELOAD = 16
const VOLUME_TARGET_BYTES = 64 * 1024 * 1024
// The API documents 200 MB. Only skip HTTPS when the ZIP exceeds even 200 MiB.
const HTTPS_DOWNLOAD_MAX_BYTES = 200 * 1024 * 1024
const PROGRESS_WRITE_ERROR = 'ZIP 已下载并保留，但备份进度未能保存。请重试补写进度。'
const INVALID_ZIP = '备份卷内容校验失败，请重试领取此卷'
const ZIP_VERIFICATION_UNAVAILABLE = '暂时无法校验备份卷，ZIP 已留在本机。请重试校验，或更新微信后重新打开此页。'
const ZIP_VERIFICATION_LEGACY = '此卷缺少校验信息，暂时无法校验。请重新领取此卷。'
const LOCAL_STATUS_WRITE_ERROR = '无法保存本机校验或替换状态，请重试此操作'
const LOCAL_EXPORT_BLOCKED = '此文件不能作为备份卷导出，仍可在本机管理。'

function recoveryWaitMessage(attemptedAt: number | true | undefined, now: number): string {
  if (typeof attemptedAt !== 'number' || now < attemptedAt) return ''
  const remaining = RECEIPT_RECOVERY_COOLDOWN_MS - (now - attemptedAt)
  return remaining > 0 ? `请在约 ${Math.ceil(remaining / 1000)} 秒后再试重领此卷。` : ''
}

function hasIntegrity<T extends Partial<ZipIntegrity>>(value: T): value is T & ZipIntegrity {
  return typeof value.bytes === 'number' && Number.isSafeInteger(value.bytes) && value.bytes > 0 &&
    typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.sha256)
}

function canExportWith(api: 'shareFileMessage' | 'saveFileToDisk') {
  return typeof wx[api] === 'function' && (typeof wx.canIUse !== 'function' || wx.canIUse(api))
}

function canSaveToDesktop() {
  if (!canExportWith('saveFileToDisk')) return false
  const platform = typeof wx.getDeviceInfo === 'function' ? wx.getDeviceInfo().platform : wx.getSystemInfoSync?.().platform
  return platform === 'windows' || platform === 'mac'
}

function captureLocalExportScope() {
  const sameAccount = captureSessionAccount()
  const sessionBefore = getSession()
  let session: ReturnType<typeof captureCoupleWriteSession> | undefined
  try { session = captureCoupleWriteSession() }
  catch { /* 本机备份也可在空间未就绪时导出。 */ }
  return () => sameAccount() && (session ? !!session.getCurrent() : getSession() === sessionBefore)
}

type LocalFileKind = 'file' | 'missing' | 'unreadable'

function localFileKind(fs: WechatMiniprogram.FileSystemManager, path: string, names?: ReadonlySet<string>): LocalFileKind {
  try {
    return (fs.statSync(path, false) as WechatMiniprogram.Stats).isFile() ? 'file' : 'missing'
  } catch {
    try {
      const name = path.slice(path.lastIndexOf('/') + 1)
      const listed = names ? names.has(name) : fs.readdirSync(wx.env.USER_DATA_PATH).includes(name)
      return listed ? 'unreadable' : 'missing'
    } catch { return 'unreadable' }
  }
}

function checkZip(path: string, expected: ZipIntegrity, done: (value: ZipVerification) => void) {
  let settled = false
  const finish = (value: ZipVerification) => {
    if (settled) return
    settled = true
    done(value)
  }
  const unavailable = () => finish('unavailable')
  try {
    wx.getFileSystemManager().getFileInfo({
      filePath: path, digestAlgorithm: 'sha256',
      success: ({ size, digest }) => {
        if (!Number.isSafeInteger(size) || size < 0 || typeof digest !== 'string' || !/^[a-f0-9]{64}$/i.test(digest)) return unavailable()
        finish(size === expected.bytes && digest.toLowerCase() === expected.sha256 ? 'verified' : 'mismatch')
      },
      fail: unavailable,
      complete: unavailable,
    })
  } catch { unavailable() }
}

function isVolumeName(info: BackupInfo, name: unknown, part: number) {
  return typeof name === 'string' && ZIP_NAME.test(name) &&
    name.endsWith(`-${info.batchId ? `${info.batchId}-` : ''}${part + 1}.zip`)
}

function sameBackupBatch(left?: BackupInfo | null, right?: BackupInfo | null) {
  return !!left && !!right && left.snapshotFileID === right.snapshotFileID && left.createdAt === right.createdAt &&
    left.batch === right.batch && left.batchId === right.batchId
}

function hasNextBackupBatch(info?: BackupInfo | null) {
  return !!info?.batch && !!info.batches && info.batch < info.batches
}

function isVolumePath(info: BackupInfo, volume: BackupVolume) {
  if (!isVolumeName(info, volume.name, volume.part)) return false
  const prefix = `${wx.env.USER_DATA_PATH}/${info.createdAt}-${volume.name.slice(0, -4)}`
  if (typeof volume.path !== 'string' || !volume.path.startsWith(prefix)) return false
  return /^(?:-[a-z0-9]+)?\.zip$/.test(volume.path.slice(prefix.length))
}

interface PendingBackupStart {
  requestId: string
  dateRange?: BackupDateRange
  archiveOnly?: boolean
  archiveFallbackReason?: string
}

function pendingBackupStart(value: unknown): PendingBackupStart | undefined {
  const request = value as PendingBackupStart | null | undefined
  return typeof request?.requestId === 'string' && /^[a-z0-9-]{16,80}$/.test(request.requestId) ? request : undefined
}

function sameBackupStart(saved: PendingBackupStart | undefined, request: PendingBackupStart) {
  return saved?.requestId === request.requestId && sameBackupRange(saved.dateRange, request.dateRange) &&
    (saved.archiveOnly === true) === (request.archiveOnly === true)
}

// Backup pages share the local files and persisted progress, even across reopen.
let activeOperation: { page: object; done: Promise<void>; session?: ReturnType<typeof captureCoupleWriteSession> } | undefined
let activeShare: (() => void) | undefined
let lastTemporaryChecked = ''

// Keep file status across batch and account changes. Legacy entries are exact paths of bad ZIPs.
const LOCAL_REJECTIONS_KEY = 'OURS_BACKUP_LOCAL_REJECTIONS_V1'
let localFileStatus = new Map<string, LocalFileStatus>()
let localRejectionsReadFailed = false
const pendingLocalStatus = new Map<string, LocalFileStatus | null>()

function syncLocalFileStatus(names?: ReadonlySet<string>, added: string[] = [], removed?: string,
  statusUpdates: [string, LocalFileStatus | null][] = []) {
  for (const [path, status] of statusUpdates) pendingLocalStatus.set(path, status)
  for (const path of added) pendingLocalStatus.set(path, 'mismatch')
  if (removed) pendingLocalStatus.set(removed, null)
  let stored = localFileStatus
  try {
    const value: unknown = wx.getStorageSync(LOCAL_REJECTIONS_KEY)
    stored = new Map()
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === 'string') stored.set(entry, 'mismatch')
        else if (typeof entry?.path === 'string' && (entry.status === 'replaced' || entry.status === 'unavailable')) {
          stored.set(entry.path, entry.status)
        }
      }
    }
    localRejectionsReadFailed = false
  } catch { localRejectionsReadFailed = true }
  if (names) {
    const root = `${wx.env.USER_DATA_PATH}/`
    for (const path of [...stored.keys(), ...pendingLocalStatus.keys()]) {
      const name = path.slice(root.length)
      if (path.startsWith(root) && LOCAL_ZIP_NAME.test(name) && !names.has(name)) pendingLocalStatus.set(path, null)
    }
  }
  localFileStatus = new Map(stored)
  for (const [path, status] of pendingLocalStatus) {
    if (status === 'mismatch' || (status && stored.get(path) !== 'mismatch')) localFileStatus.set(path, status)
    else if (!status) localFileStatus.delete(path)
  }
  if (localRejectionsReadFailed || !pendingLocalStatus.size) return
  try {
    if (localFileStatus.size !== stored.size || [...localFileStatus].some(([path, status]) => stored.get(path) !== status)) {
      wx.setStorageSync(LOCAL_REJECTIONS_KEY, [...localFileStatus].map(([path, status]) =>
        status === 'mismatch' ? path : { path, status }))
    }
    pendingLocalStatus.clear()
  } catch { /* A failed cache write must leave the in-process block intact. */ }
}

// Each record belongs to one exact ZIP path and survives removal of the batch journal.
const LOCAL_INTEGRITY_PREFIX = 'OURS_BACKUP_LOCAL_INTEGRITY_V1:'
type LocalIntegrity = ZipIntegrity & { verified: boolean; modified?: number }

function zipModifiedTime(path: string) {
  try {
    const stat = wx.getFileSystemManager().statSync(path, false) as WechatMiniprogram.Stats
    const modified = stat.lastModifiedTime
    return Number.isFinite(modified) ? modified : undefined
  } catch { return undefined }
}

function readLocalIntegrity(path: string): LocalIntegrity | 'unreadable' | undefined {
  try {
    const value = wx.getStorageSync(`${LOCAL_INTEGRITY_PREFIX}${path}`) as Partial<LocalIntegrity> | '' | undefined
    if (value === undefined || value === '') return
    if (!value || !hasIntegrity(value) || typeof value.verified !== 'boolean') return 'unreadable'
    return { bytes: value.bytes, sha256: value.sha256, verified: value.verified, modified: value.modified }
  } catch { return 'unreadable' }
}

function localBackupInventory() {
  const kinds = new Map<string, LocalFileKind>()
  const integrity = new Map<string, ReturnType<typeof readLocalIntegrity>>()
  return {
    kind(fs: WechatMiniprogram.FileSystemManager, path: string, names: ReadonlySet<string>) {
      if (!kinds.has(path)) kinds.set(path, localFileKind(fs, path, names))
      return kinds.get(path)!
    },
    integrity(path: string) {
      if (!integrity.has(path)) integrity.set(path, readLocalIntegrity(path))
      return integrity.get(path)
    },
    forgetIntegrity(path: string) { integrity.delete(path) },
  }
}

type LocalBackupInventory = ReturnType<typeof localBackupInventory>

function saveLocalIntegrity(path: string, expected: ZipIntegrity, verified: boolean, modified?: number) {
  const { bytes, sha256 } = expected
  try {
    wx.setStorageSync(`${LOCAL_INTEGRITY_PREFIX}${path}`, { bytes, sha256, verified, ...(modified === undefined ? {} : { modified }) })
    return true
  } catch { return false }
}

function forgetLocalIntegrity(path: string) {
  try { wx.removeStorageSync(`${LOCAL_INTEGRITY_PREFIX}${path}`) }
  catch { /* A stale record still requires a matching digest. */ }
}

function sweepTemporaryBackups(fs: WechatMiniprogram.FileSystemManager, names: string[]) {
  const cutoff = Date.now() - GENERATION_WINDOW
  const stale = names.filter(name => {
    const match = TEMP_NAME.exec(name)
    return match && Number(match[1]) <= cutoff
  }).sort()
  const remaining = stale.filter(name => name > lastTemporaryChecked)
  const batch = (remaining.length ? remaining : stale).slice(0, TEMP_MAX_PER_RELOAD)
  for (const name of batch) {
    lastTemporaryChecked = name
    const path = `${wx.env.USER_DATA_PATH}/${name}`
    try {
      const stat = fs.statSync(path, false) as WechatMiniprogram.Stats
      const modified = stat.lastModifiedTime < 1e12 ? stat.lastModifiedTime * 1000 : stat.lastModifiedTime
      if (stat.isFile() && modified > 0 && modified <= cutoff) fs.unlinkSync(path)
    } catch { /* A later page visit can retry an inaccessible file. */ }
  }
}

function beginOperation(page: { unloaded?: boolean; setData(data: { working: boolean }): void }) {
  if (activeOperation) return
  let finish!: () => void
  const done = new Promise<void>(resolve => { finish = resolve })
  let session: ReturnType<typeof captureCoupleWriteSession> | undefined
  try { session = captureCoupleWriteSession() }
  catch { /* Progress reload also handles a missing session. */ }
  activeOperation = { page, done, session }
  page.setData({ working: true })
  return () => {
    activeOperation = undefined
    if (!page.unloaded) page.setData({ working: false })
    finish()
  }
}

function confirmedParts(parts: unknown, nextPart: number): number[] {
  return Array.isArray(parts) ? parts.filter(part => Number.isSafeInteger(part) && part >= 0 && part < nextPart) : []
}

class ProgressReadError extends Error {}
class LocalInventoryReadError extends Error {}

function isEmptyProgress(saved: unknown): boolean {
  return saved === undefined || saved === ''
}

function isSavedProgress(value: unknown): value is SavedBackupProgress {
  const saved = value as SavedBackupProgress | null | undefined
  const info = saved?.info
  return !!saved && !!info && Number.isSafeInteger(info.createdAt) && Number.isSafeInteger(info.parts) && info.parts >= 1 &&
    (info.batch === undefined && info.batches === undefined && info.batchId === undefined ||
      typeof info.batch === 'number' && Number.isSafeInteger(info.batch) && info.batch >= 1 &&
      typeof info.batches === 'number' && Number.isSafeInteger(info.batches) && info.batches >= info.batch &&
      typeof info.batchId === 'string' && /^[a-f0-9]{24}$/.test(info.batchId) && info.parts <= 128) &&
    typeof info.snapshotFileID === 'string' && Number.isSafeInteger(saved.nextPart) && saved.nextPart >= 0 && saved.nextPart <= info.parts &&
    Array.isArray(saved.packages) && saved.packages.every(item => item && Number.isSafeInteger(item.part) && typeof item.name === 'string' && typeof item.path === 'string')
}

Page({
  loading: false,
  unloaded: false,
  waitingToReload: false,
  hidden: false,
  dateLimitTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  generationTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  expiredSnapshot: undefined as string | undefined,
  finishShare: undefined as (() => boolean) | undefined,
  cancelExportCheck: undefined as (() => void) | undefined,
  exportScope: undefined as (() => boolean) | undefined,
  cancelConfirmation: undefined as (() => void) | undefined,
  cancelDownload: undefined as (() => void) | undefined,
  stopCloudDownloadWait: undefined as (() => void) | undefined,
  flushDownloadProgress: undefined as (() => void) | undefined,
  cancelZipVerification: undefined as (() => void) | undefined,
  journalVolumes: [] as BackupVolume[],
  verifiedPending: undefined as BackupVolume | undefined,
  pendingStart: undefined as PendingBackupStart | undefined,
  unavailableExports: {} as Record<string, true>,
  verifiedForExport: {} as Record<string, ZipIntegrity & { modified?: number }>,
  data: {
    themeStyle: getThemeStyle(),
    working: false,
    helpVisible: false,
    exporting: false,
    canRecoverCloudDownload: false,
    canRecoverExportWait: false,
    dateMode: false,
    dateFrom: '',
    dateTo: '',
    dateRevision: 0,
    today: '',
    waitingForVerification: false,
    waitingPath: '',
    mediaRetryPart: null as number | null,
    error: '',
    hint: '',
    info: null as BackupInfo | null,
    nextPart: 0,
    packages: [] as BackupVolume[],
    localPackages: [] as LocalBackupVolume[],
    rejectedPaths: [] as string[],
    blockedPackageExports: {} as Record<string, LocalExportBlock>,
    localRejectionsReadFailed: false,
    localInventoryUnavailable: false,
    checkingLocalInventory: false,
    cleanupError: '',
    progressOwner: '',
    deletedParts: [] as number[],
    missingParts: [] as number[],
    startPending: false,
    archiveFallback: '',
    progressBlocked: false,
    batchComplete: false,
    generationStatus: '',
    canFillMedia: false,
    progressIssue: '' as '' | 'invalid' | 'read' | 'write',
    exportError: '',
    exportPath: '',
    exportStatus: '',
    exportReceipts: {} as Record<string, string>,
    exportChecked: false,
    desktopExportAvailable: false,
    chatExportAvailable: false,
  },
  async onLoad() {
    this.loading = true
    try {
      syncTheme(this)
      this.setData({ working: true, today: todayKey() })
      await ensureCloudReady()
      while (activeOperation && !this.unloaded) await activeOperation.done
    } finally {
      this.loading = false
      if (!this.unloaded) this.setData({ working: false })
    }
    await this.reloadProgress()
  },
  onShow() {
    syncTheme(this)
    const returned = this.hidden
    this.hidden = false
    if (returned) this.flushDownloadProgress?.()
    if (returned && !this.unloaded && this.stopCloudDownloadWait && !this.data.canRecoverCloudDownload) {
      this.setData({ canRecoverCloudDownload: true })
    }
    this.refreshDateLimit()
    if (returned && !this.unloaded && this.finishShare && !this.cancelExportCheck && !this.data.canRecoverExportWait) {
      this.setData({ canRecoverExportWait: true })
    }
    this.updateGenerationStatus()
    return this.reloadProgress()
  },
  onHide() {
    this.hidden = true
    this.stopDateLimitTimer()
    this.stopGenerationTimer()
    this.cancelConfirmation?.()
    this.cancelExportCheck?.()
  },
  stopDateLimitTimer() {
    if (this.dateLimitTimer === undefined) return
    clearTimeout(this.dateLimitTimer)
    this.dateLimitTimer = undefined
  },
  refreshDateLimit(now = new Date()) {
    this.stopDateLimitTimer()
    if (this.hidden || this.unloaded || !this.data.dateMode) return
    const today = todayKey(now)
    if (today !== this.data.today) this.setData({ today })
    this.dateLimitTimer = setTimeout(() => this.refreshDateLimit(), msUntilNextBusinessDay(now))
  },
  stopGenerationTimer() {
    if (this.generationTimer === undefined) return
    clearTimeout(this.generationTimer)
    this.generationTimer = undefined
  },
  updateGenerationStatus() {
    this.stopGenerationTimer()
    if (this.hidden || this.unloaded) return
    const { info, nextPart, missingParts, progressIssue } = this.data
    let generationStatus = ''
    let canFillMedia = false
    const hasIncompleteMedia = this.data.packages.some(item => item.missing > 0)
    if (info && !progressIssue && (nextPart < info.parts || missingParts.length || hasIncompleteMedia || hasNextBackupBatch(info))) {
      const { createdAt, generateUntil } = info
      const deadline = typeof generateUntil === 'number' && Number.isFinite(generateUntil) ? generateUntil : createdAt + GENERATION_WINDOW
      const remaining = deadline - Date.now()
      const confirmedExpired = this.expiredSnapshot === info.snapshotFileID
      canFillMedia = hasIncompleteMedia && !confirmedExpired && remaining > 0
      if (confirmedExpired || remaining <= 0) {
        const expired = this.data.batchComplete ? '快照已过期，无法领取后续批次。' : '快照已过期，无法生成新卷。仍可尝试领取已生成且有效的卷。'
        generationStatus = `${confirmedExpired ? '' : '按本机时间估算，'}${expired}`
      } else if (remaining < MINUTE_MS) {
        generationStatus = '还可生成新卷不足 1 分钟。'
        this.generationTimer = setTimeout(() => this.updateGenerationStatus(), remaining)
      } else {
        const minutes = Math.floor(remaining / MINUTE_MS)
        const hours = Math.floor(minutes / 60)
        const duration = [hours ? `${hours} 小时` : '', minutes % 60 ? `${minutes % 60} 分钟` : ''].filter(Boolean).join(' ')
        generationStatus = `还可生成新卷约 ${duration}。`
        this.generationTimer = setTimeout(() => this.updateGenerationStatus(), remaining % MINUTE_MS + 1)
      }
    }
    if (this.data.generationStatus !== generationStatus || this.data.canFillMedia !== canFillMedia) this.setData({ generationStatus, canFillMedia })
  },
  async reloadProgress() {
    if (this.unloaded || this.loading) return
    this.clearStaleExport()
    const operation = activeOperation
    if (operation) {
      if (this.waitingToReload) return
      this.waitingToReload = true
      void operation.done.then(() => {
        this.waitingToReload = false
        if (this.unloaded) return
        if (operation.page === this && operation.session?.getCurrent()) {
          // Only the same page and session can have handled the result already.
          try { if (this.progressKey() === this.data.progressOwner) return }
          catch { /* Clear the previous scope when the session is no longer ready. */ }
        }
        void this.reloadProgress()
      })
      return
    }
    const finish = beginOperation(this)
    if (!finish) return
    const recheckingInventory = this.data.localInventoryUnavailable
    if (recheckingInventory) this.setData({ checkingLocalInventory: true })
    try {
      this.refreshExportOptions()
      const inventory = localBackupInventory()
      await this.restoreProgress(this.refreshLocalPackages(true, undefined, inventory), inventory)
    } finally {
      if (recheckingInventory && !this.unloaded) this.setData({ checkingLocalInventory: false })
      finish()
    }
  },
  onUnload() {
    this.unloaded = true
    this.stopDateLimitTimer()
    this.stopGenerationTimer()
    this.cancelConfirmation?.()
    this.cancelDownload?.()
    this.cancelZipVerification?.()
    this.finishShare?.()
  },
  async verifyZip(path: string, expected: Partial<ZipIntegrity>): Promise<ZipVerification> {
    if (!hasIntegrity(expected)) return 'unavailable'
    try {
      return await new Promise<ZipVerification>((resolve, reject) => {
        // getFileInfo is read-only. Rejecting the wait makes late callbacks inert.
        this.cancelZipVerification = () => reject(new Error('备份页面已关闭'))
        checkZip(path, expected, resolve)
      })
    } finally { this.cancelZipVerification = undefined }
  },
  confirmAction(options: Pick<WechatMiniprogram.ShowModalOption, 'title' | 'content' | 'confirmText'>) {
    if (this.hidden || this.unloaded) return Promise.resolve(false)
    return new Promise<boolean>((resolve, reject) => {
      const settle = (complete: () => void) => {
        if (this.cancelConfirmation !== cancel) return
        this.cancelConfirmation = undefined
        complete()
      }
      const cancel = () => settle(() => resolve(false))
      const fail = (error: unknown) => settle(() => reject(error))
      this.cancelConfirmation = cancel
      try {
        wx.showModal({ ...options, success: res => settle(() => resolve(res.confirm)), fail, complete: cancel })
      } catch (error) { fail(error) }
    })
  },
  progressKey() {
    const session = requireSession()
    return `OURS_BACKUP_PROGRESS_V1:${encodeURIComponent(session.coupleId!)}:${encodeURIComponent(session.openid)}`
  },
  requireProgressOwner(owner: string) {
    try { if (this.progressKey() === owner) return }
    catch { /* session ended */ }
    throw new Error('会话已失效或用户、空间已切换，请重新打开备份页面')
  },
  readProgress(owner: string) {
    try { return wx.getStorageSync(owner) }
    catch { throw new ProgressReadError(PROGRESS_READ_ERROR) }
  },
  saveProgress(info: BackupInfo, nextPart: number, packages: BackupVolume[], pending?: BackupVolume, repair = false, replacedPaths: string[] = []) {
    const key = this.progressKey()
    if (this.data.progressOwner && this.data.progressOwner !== key) throw new Error('用户或空间已切换，请重新打开备份页面')
    const saved: unknown = this.readProgress(key)
    const current = isSavedProgress(saved) && sameBackupBatch(saved.info, info) ? saved : undefined
    const journal = repair ? 'repairPending' : 'pending'
    const progress = { ...current, info, nextPart, packages, [journal]: pending, deletedParts: this.data.deletedParts }
    const completed = current?.[journal]
    if (replacedPaths.length) progress.replacedPaths = [...new Set([...(current?.replacedPaths ?? []), ...replacedPaths])]
    if (current && this.data.rejectedPaths.length) {
      // Preserve rejected paths before a retry replaces the journal entry.
      progress.rejectedPaths = this.data.rejectedPaths.filter(path => path !== pending?.path)
    }
    if (!pending && completed) clearReceiptRecovery(progress, completed.part)
    wx.setStorageSync(key, progress)
  },
  resetProgress(progressIssue: '' | 'invalid' = '', inventory?: LocalBackupInventory) {
    this.stopGenerationTimer()
    this.journalVolumes = []
    this.verifiedPending = undefined
    this.pendingStart = undefined
    this.updateLocalExportBlocks([], [], undefined, progressIssue === 'invalid', inventory)
    this.setData({
      waitingPath: '', mediaRetryPart: null, info: null, nextPart: 0, packages: [], deletedParts: [], missingParts: [], startPending: false, archiveFallback: '',
      progressBlocked: false, batchComplete: false, generationStatus: '', canFillMedia: false, progressIssue, waitingForVerification: false,
      error: progressIssue ? PROGRESS_FORMAT_ERROR : '',
      cleanupError: this.data.cleanupError === LOCAL_BACKUP_READ_ERROR ? LOCAL_BACKUP_READ_ERROR : '',
    })
  },
  async restoreProgress(localNames?: string[] | null, inventory = localBackupInventory()) {
    let key = ''
    try {
      key = this.progressKey()
      if (this.data.progressOwner !== key) this.resetProgress('', inventory)
      this.setData({ progressOwner: key })
      // null means the inventory read failed; undefined means this caller has not listed it yet.
      if (localNames === null || (localNames === undefined && this.data.localInventoryUnavailable)) throw new LocalInventoryReadError()
      const saved: unknown = this.readProgress(key)
      const request = pendingBackupStart(saved)
      if (isEmptyProgress(saved) || request) {
        this.resetProgress('', inventory)
        if (request) {
          this.pendingStart = request
          const { dateRange: range, archiveFallbackReason } = request
          const archiveFallback = request.archiveOnly !== true && typeof archiveFallbackReason === 'string' ? archiveFallbackReason : ''
          this.setData({ startPending: true, dateMode: !!range, dateFrom: range?.from ?? '', dateTo: range?.to ?? '', archiveFallback, error: archiveFallback })
          this.refreshDateLimit()
        }
        return true
      }
      if (!isSavedProgress(saved)) {
        this.resetProgress('invalid', inventory)
        return false
      }
      const { info } = saved
      const { info: previousInfo, cleanupError } = this.data
      const sameBatch = sameBackupBatch(previousInfo, info)
      const fs = wx.getFileSystemManager()
      let names: Set<string>
      try { names = new Set(localNames ?? fs.readdirSync(wx.env.USER_DATA_PATH)) }
      catch { throw new LocalInventoryReadError() }
      const root = `${wx.env.USER_DATA_PATH}/`
      const present = (path: unknown): path is string => typeof path === 'string' && path.startsWith(root) &&
        LOCAL_ZIP_NAME.test(path.slice(root.length)) && names.has(path.slice(root.length))
      const kind = (item: BackupVolume) => isVolumePath(info, item) && present(item.path)
        ? inventory.kind(fs, item.path, names) : 'missing'
      this.verifiedPending = undefined
      this.journalVolumes = [...saved.packages, saved.pending, saved.repairPending]
        .filter((item): item is BackupVolume => !!item && isVolumePath(info, item))
      for (const item of this.journalVolumes) {
        if (!hasIntegrity(item)) continue
        const stored = inventory.integrity(item.path)
        if (!present(item.path)) {
          if (stored && stored !== 'unreadable') {
            forgetLocalIntegrity(item.path)
            inventory.forgetIntegrity(item.path)
          }
        } else if (stored === undefined && kind(item) !== 'missing') {
          saveLocalIntegrity(item.path, item, saved.packages.includes(item))
          inventory.forgetIntegrity(item.path)
        }
      }
      const deletedParts = confirmedParts(saved.deletedParts, saved.nextPart)
      const deleted = new Set(deletedParts)
      let nextPart = saved.nextPart
      const recovered = { ...saved }
      const savedRejections = Array.isArray(saved.rejectedPaths) ? saved.rejectedPaths : []
      const rejectedPaths = new Set(savedRejections.filter(present))
      if (sameBatch) {
        for (const path of this.data.rejectedPaths.filter(present)) rejectedPaths.add(path)
      }
      // Earlier versions recorded explicit mismatches in the batch journal only.
      const savedReplacements = Array.isArray(saved.replacedPaths) ? saved.replacedPaths : []
      const replacements: [string, LocalFileStatus][] = savedReplacements.filter(present).map(path => [path, 'replaced'])
      syncLocalFileStatus(names, [...rejectedPaths], undefined, replacements)
      const isPresentPackage = (item: BackupVolume) => kind(item) !== 'missing' &&
        !rejectedPaths.has(item.path) && localFileStatus.get(item.path) !== 'mismatch'
      const packages = saved.packages.filter(item => item.part >= 0 && item.part < saved.nextPart &&
        !deleted.has(item.part) && isPresentPackage(item))
      const found = new Set(packages.map(item => item.part))
      const previousPackages = packages.slice()
      let rescanned = false
      const verificationByPart = new Map<number, 'mismatch' | 'unavailable' | 'legacy'>()
      const waitingPaths = new Map<number, string>()
      for (const field of ['pending', 'repairPending'] as const) {
        const pending = saved[field]
        if (!pending || !Number.isSafeInteger(pending.part) || pending.part < 0 || pending.part > nextPart || pending.part >= info.parts || deleted.has(pending.part)) continue
        const previousIndex = found.has(pending.part) ? packages.findIndex(item => item.part === pending.part) : -1
        if (previousIndex >= 0 && (field !== 'repairPending' || !packages[previousIndex].missing || pending.missing !== 0 || pending.path === packages[previousIndex].path)) continue
        const fileKind = kind(pending)
        if (fileKind === 'missing') continue
        if (fileKind === 'unreadable') {
          verificationByPart.set(pending.part, 'unavailable')
          continue
        }
        const session = captureCoupleWriteSession()
        let verification: ZipVerification = 'mismatch'
        const alreadyMismatched = localFileStatus.get(pending.path) === 'mismatch'
        if (!alreadyMismatched) verification = await this.verifyZip(pending.path, pending)
        if (this.unloaded || !session.getCurrent()) return false
        if (JSON.stringify(this.readProgress(key)) !== JSON.stringify(saved)) throw new ProgressReadError(PROGRESS_READ_ERROR)
        if (!alreadyMismatched) {
          inventory = localBackupInventory()
          const currentNames = this.refreshLocalPackages(false, undefined, inventory)
          if (currentNames === null) throw new LocalInventoryReadError()
          names = new Set(currentNames)
          // Keep the journal intact for files that disappeared while checking another volume.
          rescanned = true
          const currentKind = kind(pending)
          if (currentKind === 'missing') continue
          if (currentKind === 'unreadable') verification = 'unavailable'
        }
        if (verification === 'verified') {
          if (hasIntegrity(pending)) {
            saveLocalIntegrity(pending.path, pending, true, zipModifiedTime(pending.path))
            inventory.forgetIntegrity(pending.path)
          }
          this.verifiedPending = pending
          const replaces = Array.isArray(pending.replaces) ? pending.replaces.filter(path => path !== pending.path && present(path)) : []
          if (replaces.length) recovered.replacedPaths = [...new Set([...(recovered.replacedPaths ?? []), ...replaces])]
          if (previousIndex >= 0) packages[previousIndex] = pending
          else packages.push(pending)
          found.add(pending.part)
          nextPart = Math.max(nextPart, pending.part + 1)
          recovered[field] = undefined
          clearReceiptRecovery(recovered, pending.part)
        } else if (verification === 'mismatch') {
          this.verifiedPending = undefined
          rejectedPaths.add(pending.path)
          syncLocalFileStatus(undefined, [pending.path])
          verificationByPart.set(pending.part, 'mismatch')
        } else {
          this.verifiedPending = undefined
          syncLocalFileStatus(undefined, [], undefined, [[pending.path, 'unavailable']])
          verificationByPart.set(pending.part, hasIntegrity(pending) ? 'unavailable' : 'legacy')
          if (hasIntegrity(pending)) waitingPaths.set(pending.part, pending.path)
        }
      }
      if (recovered.pending !== saved.pending || recovered.repairPending !== saved.repairPending) {
        packages.sort((left, right) => left.part - right.part)
        try {
          if (saved.rejectedPaths || rejectedPaths.size) recovered.rejectedPaths = [...rejectedPaths]
          wx.setStorageSync(key, { ...recovered, nextPart, packages, deletedParts })
          recordBackupSuccess(getSession()?.coupleId, info)
          if (recovered.replacedPaths !== saved.replacedPaths) {
            syncLocalFileStatus(undefined, [], undefined, recovered.replacedPaths?.filter(present).map(path => [path, 'replaced']))
          }
        } catch {
          const displayPackages = rescanned ? previousPackages.filter(isPresentPackage) : previousPackages
          this.updateLocalExportBlocks(displayPackages, [...rejectedPaths], info, undefined, inventory)
          this.setData({ info, nextPart: saved.nextPart, packages: displayPackages, deletedParts, startPending: false, batchComplete: false, waitingForVerification: false, waitingPath: '', progressIssue: 'write', error: PROGRESS_WRITE_ERROR })
          return false
        }
      }
      if (recovered.pending === saved.pending && recovered.repairPending === saved.repairPending &&
          (savedRejections.some(path => !present(path)) || savedReplacements.length !== replacements.length)) {
        try { wx.setStorageSync(key, {
          ...saved,
          ...(saved.rejectedPaths ? { rejectedPaths: savedRejections.filter(present) } : {}),
          ...(saved.replacedPaths ? { replacedPaths: replacements.map(([path]) => path) } : {}),
        }) }
        catch { /* Inventory cleanup can retry after a failed journal write. */ }
      }
      const displayPackages = rescanned ? packages.filter(isPresentPackage) : packages
      const presentParts = rescanned ? new Set(displayPackages.map(item => item.part)) : found
      const missingParts = Array.from({ length: nextPart }, (_, part) => part).filter(part => !deleted.has(part) && !presentParts.has(part))
      const batchComplete = nextPart === info.parts && !missingParts.length && !recovered.pending && !recovered.repairPending
      const repairPending = recovered.repairPending
      // The journal outlives unlink and download failures. An incomplete original still counts as present.
      const mediaRetryPart = repairPending?.missing === 0 && isVolumePath(info, repairPending) && kind(repairPending) === 'missing' &&
        displayPackages.some(item => item.part === repairPending.part && item.missing > 0) ? repairPending.part : null
      const repairPart = repairPending?.part
      const currentPart = mediaRetryPart ?? (repairPart !== undefined && verificationByPart.has(repairPart) ? repairPart : missingParts[0] ?? nextPart)
      const receipt = recovered.receipts?.[currentPart]?.result
      const verification = verificationByPart.get(currentPart) ?? (receipt?.checksumMismatch ? 'mismatch' : undefined)
      const verificationMessage = verification === 'unavailable' ? ZIP_VERIFICATION_UNAVAILABLE
        : verification === 'legacy' ? ZIP_VERIFICATION_LEGACY : verification === 'mismatch' ? INVALID_ZIP : ''
      this.updateLocalExportBlocks(displayPackages, [...rejectedPaths], info, false, inventory)
      this.pendingStart = undefined
      this.setData({
        ...this.pruneExportReceipts(present),
        info, nextPart, packages: displayPackages, deletedParts, missingParts, mediaRetryPart, startPending: false, archiveFallback: '', progressIssue: '',
        progressBlocked: missingParts.length > 0, batchComplete, error: verificationMessage,
        waitingForVerification: verification === 'unavailable', waitingPath: waitingPaths.get(currentPart) ?? '',
        cleanupError: cleanupError === LOCAL_BACKUP_READ_ERROR || (sameBatch && missingParts.length > 0) ? cleanupError : '',
      })
      return true
    } catch (error) {
      if (!this.unloaded) {
        if (!key && this.data.progressOwner) {
          this.resetProgress()
          this.setData({ progressOwner: '' })
        }
        if (error instanceof LocalInventoryReadError) {
          this.markLocalInventoryUnavailable()
        } else {
          this.setData({ progressIssue: 'read', error: PROGRESS_READ_ERROR })
          this.updateLocalExportBlocks(this.data.packages, this.data.rejectedPaths, this.data.info ?? undefined)
        }
      }
      return false
    } finally {
      if (!this.unloaded && localRejectionsReadFailed !== this.data.localRejectionsReadFailed) {
        this.updateLocalExportBlocks(this.data.packages, this.data.rejectedPaths, this.data.info ?? undefined)
      }
      this.updateGenerationStatus()
    }
  },
  async onAbandon() {
    const { progressOwner: owner, info, nextPart, progressIssue, startPending } = this.data
    const invalid = progressIssue === 'invalid'
    if (this.unloaded || this.loading || activeShare || this.data.localInventoryUnavailable || (progressIssue && !invalid) || (!info && !invalid && !startPending)) return
    const finish = beginOperation(this)
    if (!finish) return
    const changed = '备份进度已变化，请重新打开页面'
    try {
      this.requireProgressOwner(owner)
      const session = captureCoupleWriteSession()
      const saved: unknown = this.readProgress(owner)
      const matches = invalid
        ? !isEmptyProgress(saved) && !pendingBackupStart(saved) && !isSavedProgress(saved)
        : startPending ? !!pendingBackupStart(saved)
          : info && isSavedProgress(saved) && sameBackupBatch(saved.info, info) && saved.nextPart === nextPart
      if (!matches) throw new Error(changed)
      const savedAtOpen = JSON.stringify(saved)
      const confirmed = await this.confirmAction({
        title: invalid ? '清除损坏的备份进度？' : startPending ? '放弃待确认的备份？' : '放弃本次备份进度？',
        content: startPending ? '放弃后可以重新生成备份，现有本地备份包会保留。' : '尚未下载的卷将无法继续，已下载的本地备份包不会删除。可以重新生成新备份。',
        confirmText: invalid ? '清除进度' : '放弃进度',
      })
      if (!confirmed || this.unloaded) return
      this.requireProgressOwner(owner)
      if (!session.getCurrent()) throw new Error('用户或空间已切换，请重新打开备份页面')
      if (this.data.progressOwner !== owner || this.data.info !== info || this.data.nextPart !== nextPart || this.data.progressIssue !== progressIssue || this.data.startPending !== startPending) throw new Error(changed)
      if (JSON.stringify(this.readProgress(owner)) !== savedAtOpen) throw new Error(changed)
      this.requireSavedLocalFileStatus()
      try { wx.removeStorageSync(owner) }
      catch { throw new Error(PROGRESS_CLEAR_ERROR) }
      this.resetProgress()
    } catch (error) {
      if (this.unloaded || this.data.progressOwner !== owner) return
      if (error instanceof ProgressReadError) this.setData({ progressIssue: 'read', error: PROGRESS_READ_ERROR })
      else this.setData({ error: error instanceof Error ? error.message : PROGRESS_CLEAR_ERROR })
    } finally { finish() }
  },
  onStart() {
    return this.startBackup()
  },
  onStartArchiveOnly() {
    if (this.data.archiveFallback && this.pendingStart) return this.startBackup(undefined, this.pendingStart)
  },
  onStartNewBatch() {
    if (this.data.batchComplete && !hasNextBackupBatch(this.data.info)) return this.startBackup(this.data.info ?? undefined)
  },
  async onClaimNextBatch() {
    const { info, progressOwner: owner } = this.data
    if (this.unloaded || this.loading || activeShare || this.data.localInventoryUnavailable || this.data.progressIssue || !this.data.batchComplete ||
        !info?.batch || !hasNextBackupBatch(info)) return
    const finish = beginOperation(this)
    if (!finish) return
    const batch = info.batch + 1
    this.setData({ error: '', hint: `领取第 ${batch} 批…` })
    try {
      this.requireProgressOwner(owner)
      if (!await this.restoreProgress() || this.unloaded || !this.data.batchComplete || !sameBackupBatch(this.data.info, info)) return
      this.requireProgressOwner(owner)
      this.requireSavedLocalFileStatus()
      const session = captureCoupleWriteSession()
      const saved = JSON.stringify(this.readProgress(owner))
      const space = coupleId()
      await requireBackupProtocol(space)
      if (this.unloaded || !session.getCurrent()) return
      const next = await callOurs<BackupInfo>('claimBackupBatch', { coupleId: space, snapshotFileID: info.snapshotFileID, batch })
      const progress = { info: next, nextPart: 0, packages: [], deletedParts: [] }
      if (!isSavedProgress(progress) || next.snapshotFileID !== info.snapshotFileID || next.createdAt !== info.createdAt ||
          next.batch !== batch || next.batches !== info.batches || next.batchId === info.batchId || !sameBackupRange(info.dateRange, next.dateRange)) throw new Error('备份批次回执无效，请重试领取')
      if (JSON.stringify(this.readProgress(owner)) !== saved) throw new Error('备份进度已变化，请重新打开页面')
      // Persist the new selection in one write. A lost reply leaves the previous
      // completed batch selected and the exact same next batch can be reclaimed.
      wx.setStorageSync(owner, progress)
      if (this.unloaded || !session.getCurrent()) return
      await this.restoreProgress(this.refreshLocalPackages())
    } catch (error) {
      if (!this.unloaded) this.setData({ error: backupErrorMessage(error, '领取后续批次失败，请重试') })
    } finally {
      if (!this.unloaded) this.setData({ hint: '' })
      finish()
    }
  },
  onOpenHelp() { this.setData({ helpVisible: true }) },
  onCloseHelp() { this.setData({ helpVisible: false }) },
  onFindLocal() {
    wx.pageScrollTo({ selector: '#local-backups', duration: 0 })
  },
  async onToggleDateMode() {
    if (this.unloaded || this.loading || activeOperation || activeShare || this.data.startPending) return
    if (this.data.dateMode) {
      this.stopDateLimitTimer()
      this.setData({ dateMode: false, dateRevision: this.data.dateRevision + 1, error: '' })
      return
    }
    const finish = beginOperation(this)
    if (!finish) return
    try {
      const session = captureCoupleWriteSession()
      await requireBackupProtocol(coupleId())
      if (this.unloaded || !session.getCurrent()) return
      const now = new Date()
      const today = todayKey(now)
      this.setData({ today, dateMode: true, dateFrom: this.data.dateFrom || today, dateTo: this.data.dateTo || today, error: '' })
      this.refreshDateLimit(now)
    } catch (error) {
      if (!this.unloaded) this.setData({ error: backupErrorMessage(error, '无法确认云服务版本，请重试') })
    } finally { finish() }
  },
  canEditBackupDates() {
    const { info, dateMode, startPending, batchComplete, progressIssue } = this.data
    return dateMode && !startPending && !progressIssue && (!info || (batchComplete && !hasNextBackupBatch(info))) &&
      !this.unloaded && !this.loading && !activeOperation && !activeShare
  },
  onSelectThisMonth() {
    if (this.hidden || !this.canEditBackupDates()) return
    const now = new Date()
    const today = todayKey(now)
    this.setData({ today, dateFrom: `${today.slice(0, 7)}-01`, dateTo: today, dateRevision: this.data.dateRevision + 1, error: '' })
    this.refreshDateLimit(now)
  },
  onDateFrom(e: WechatMiniprogram.CustomEvent<{ value: string }>) {
    if (this.canEditBackupDates() && e.currentTarget.dataset.revision === this.data.dateRevision) this.setData({ dateFrom: e.detail.value })
  },
  onDateTo(e: WechatMiniprogram.CustomEvent<{ value: string }>) {
    if (this.canEditBackupDates() && e.currentTarget.dataset.revision === this.data.dateRevision) this.setData({ dateTo: e.detail.value })
  },
  async startBackup(completed?: BackupInfo, switchToArchive?: PendingBackupStart) {
    if (this.unloaded || this.loading || activeShare || this.data.localInventoryUnavailable || this.data.progressIssue || (!!this.data.info !== !!completed)) return
    const finish = beginOperation(this)
    if (!finish) return
    this.setData({ error: '', hint: '整理回忆…' })
    try {
      const owner = this.progressKey()
      if (completed || switchToArchive) this.requireProgressOwner(this.data.progressOwner)
      if (!await this.restoreProgress() || this.unloaded) return
      this.requireProgressOwner(owner)
      const current = this.data.info
      if (completed ? !this.data.batchComplete || hasNextBackupBatch(current) || !sameBackupBatch(current, completed) : current) return
      const pending = this.pendingStart
      if (switchToArchive && (!sameBackupStart(pending, switchToArchive) || !this.data.archiveFallback)) return
      const session = captureCoupleWriteSession()
      const space = coupleId()
      const { dateMode, dateFrom: from, dateTo: to } = this.data
      const dateRange = pending ? pending.dateRange : dateMode ? { from, to } : undefined
      if (dateRange && (!dateRange.from || !dateRange.to || dateRange.from > dateRange.to || dateRange.to > todayKey())) {
        throw new Error('请选择有效的备份开始和结束日期')
      }
      if (completed) this.requireSavedLocalFileStatus()
      const rangePayload = dateRange ? { dateRange } : {}
      const readPending = () => pendingBackupStart(this.readProgress(owner))
      await requireBackupProtocol(space)
      if (this.unloaded || !session.getCurrent()) return
      if (pending && !sameBackupStart(readPending(), pending)) throw new Error('备份进度已变化，请重新打开页面')
      const request: PendingBackupStart = !switchToArchive && pending ? pending : {
        requestId: `${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`,
        ...rangePayload,
        ...(switchToArchive ? { archiveOnly: true } : {}),
      }
      const { requestId } = request
      const archiveOnly = request.archiveOnly === true
      wx.setStorageSync(owner, request)
      if (completed) this.resetProgress()
      this.pendingStart = request
      this.setData({ startPending: true, error: '', archiveFallback: archiveOnly ? '' : this.data.archiveFallback })
      const receipt = await callOurs<BackupInfo>('startBackup', { coupleId: space, backupProtocol: 2, requestId, splitBatches: !archiveOnly, ...rangePayload })
        .catch((error: unknown) => {
          const reason = backupErrorMessage(error, '')
          if (!archiveOnly && /无法拆分|无法按回忆拆分/.test(reason) && sameBackupStart(readPending(), request)) {
            const fallback = { ...request, archiveFallbackReason: reason }
            wx.setStorageSync(owner, fallback)
            if (!this.unloaded && session.getCurrent()) {
              this.pendingStart = fallback
              this.setData({ archiveFallback: reason })
            }
          }
          throw error
        })
      const info = archiveOnly ? { ...receipt, archiveOnly } : receipt
      if (!sameBackupStart(readPending(), request)) throw new Error('备份进度已变化，请重新打开页面')
      const progress = { info, nextPart: 0, packages: [], deletedParts: [] }
      if (!sameBackupRange(dateRange, info.dateRange)) throw new Error(BACKUP_UPGRADE_REQUIRED)
      if (!isSavedProgress(progress) || (info.batch !== undefined && info.batch !== 1)) throw new Error('快照回执无效，请重试领取')
      wx.setStorageSync(owner, progress)
      if (this.unloaded || !session.getCurrent()) return
      this.pendingStart = undefined
      this.setData({ info, packages: [], deletedParts: [], missingParts: [], startPending: false, archiveFallback: '', progressBlocked: false, nextPart: 0, hint: '' })
      this.updateGenerationStatus()
      // Keep the existing one-tap flow for legacy receipts that provide no preview.
      if (!info.migration && info.batch === undefined && !archiveOnly) await this.downloadNext()
    } catch (error) {
      if (!this.unloaded) this.setData({ error: backupErrorMessage(error, '备份失败，请重试') })
    } finally {
      if (!this.unloaded) this.setData({ hint: '' })
      finish()
    }
  },
  async downloadNext(repair = false, mediaPart?: number): Promise<void> {
    const { info, progressOwner: owner, nextPart, missingParts } = this.data
    if (!info) return
    const session = captureCoupleWriteSession()
    const space = coupleId()
    const part = mediaPart ?? (repair ? missingParts[0] : nextPart)
    const packagesBefore = this.data.packages.slice()
    const checkOwner = () => {
      if (this.unloaded) throw new Error('备份页面已关闭')
      this.requireProgressOwner(owner)
      if (!session.getCurrent() || this.data.progressOwner !== owner || this.data.info !== info || this.data.nextPart !== nextPart) throw new Error('用户、空间或备份进度已变化，请重新打开页面')
    }
    const currentProgress = () => {
      const saved: unknown = this.readProgress(owner)
      if (!isSavedProgress(saved) || !sameBackupBatch(saved.info, info) || saved.nextPart !== nextPart) {
        throw new Error('备份进度已变化，请重新打开页面')
      }
      return saved
    }
    if (part === undefined || part >= info.parts) return
    checkOwner()
    const receiptKey = JSON.stringify([owner, info.snapshotFileID, info.createdAt, part, ...(info.batchId ? [info.batchId] : [])])
    const saveReceipt = (receipt: BackupPart) => {
      const saved = currentProgress()
      wx.setStorageSync(owner, { ...saved, receipts: { ...saved.receipts, [part]: { key: receiptKey, result: receipt } } })
    }
    const validReceipt = (receipt?: BackupPart): receipt is BackupPart => !!receipt && hasIntegrity(receipt) &&
      isVolumeName(info, receipt.name, part) && typeof receipt.fileID === 'string' && !!receipt.fileID && Number.isFinite(receipt.expiresAt) &&
      Number.isSafeInteger(receipt.missing) && receipt.missing >= 0
    const cached = currentProgress().receipts?.[part]
    let result = cached?.key === receiptKey && validReceipt(cached.result) ? cached.result : undefined
    const now = Date.now()
    const incompleteMedia = mediaPart !== undefined && !!result?.missing
    const retry = incompleteMedia ? 'file' : result?.retry
    const waitMessage = retry && recoveryWaitMessage(result?.attemptedRecovery?.[retry], now)
    if (incompleteMedia && waitMessage) throw new Error(waitMessage)
    const recovery = retry && !waitMessage ? retry : undefined
    if (result && hasIntegrity(result) && waitMessage && !(now < result.expiresAt)) {
      throw new Error(`此卷的领取回执已过期。${waitMessage}`)
    }
    if (!result || !hasIntegrity(result) || recovery || !(now < result.expiresAt)) {
      const checksumMismatch = result?.checksumMismatch
      let attemptedRecovery = result?.attemptedRecovery
      this.setData({ hint: `领取备份 ${part + 1}/${info.parts}` })
      try {
        if (info.batch) {
          await requireBackupProtocol(space)
          checkOwner()
        }
        // Only a replacement or re-signing request that is about to be sent counts as an attempt.
        if (result && recovery) {
          attemptedRecovery = { ...attemptedRecovery, [recovery]: Date.now() }
          saveReceipt({ ...result, attemptedRecovery })
        }
        result = await callOurs<BackupPart>('exportBackupPart', {
          coupleId: space, snapshotFileID: info.snapshotFileID, part,
          ...(info.batch ? { batch: info.batch } : {}),
          ...(result && recovery === 'file' ? { replaceFileID: result.fileID } : {}),
        })
      } catch (error) {
        if (error instanceof Error && error.message === GENERATION_EXPIRED_ERROR && !this.unloaded && session.getCurrent()) {
          this.expiredSnapshot = info.snapshotFileID
          this.updateGenerationStatus()
        }
        throw error
      }
      if (!validReceipt(result)) {
        if (!info.batch && result && !hasIntegrity(result)) throw new Error(BACKUP_UPGRADE_REQUIRED)
        throw new Error('备份卷回执无效，请重试领取')
      }
      if (attemptedRecovery || checksumMismatch) result = { ...result, attemptedRecovery, checksumMismatch }
      // A signing timeout can return the same usable file ID without an HTTPS link.
      if (recovery === 'url' && !result.url && result.bytes <= HTTPS_DOWNLOAD_MAX_BYTES) result = { ...result, retry: 'url' }
      saveReceipt(result)
      checkOwner()
    }
    if (mediaPart !== undefined && result.missing) {
      if (!recovery) return this.downloadNext(true, mediaPart)
      throw new Error(`此卷仍缺少 ${result.missing} 个媒体，已保留原卷。请确认源文件可用后重试补齐。`)
    }
    const { fileID, url, name, missing, bytes, sha256 } = result
    const largeVolume = bytes > (info.deliveryPlan?.targetBytes ?? VOLUME_TARGET_BYTES)
    const size = `${(bytes / 1024 ** 2).toFixed(1)} MiB`
    const volumeLabel = `${part + 1}/${info.parts}（${size}）`
    const downloadHint = `下载备份 ${volumeLabel}${largeVolume ? '，请预留额外存储空间' : ''}`
    const fs = wx.getFileSystemManager()
    const base = `${wx.env.USER_DATA_PATH}/${info.createdAt}-${name.slice(0, -4)}`
    const exists = (path: string) => fs.readdirSync(wx.env.USER_DATA_PATH).includes(path.slice(wx.env.USER_DATA_PATH.length + 1))
    const saved = currentProgress()
    const pending = repair ? saved.repairPending : saved.pending
    const matchingPending = pending?.part === part && pending.name === name && isVolumePath(info, pending) ? pending : undefined
    let destination = `${base}.zip`
    if (matchingPending && !exists(matchingPending.path)) {
      destination = matchingPending.path
    } else if ((repair || matchingPending) && exists(destination)) {
      destination = `${base}-${Math.random().toString(36).slice(2) || '0'}.zip`
    }
    const previousPath = repair ? saved.packages.find(item => item.part === part)?.path : undefined
    const previousReplacements = Array.isArray(matchingPending?.replaces) ? matchingPending.replaces : []
    const replacedPaths = [...new Set([matchingPending?.path, previousPath, `${base}.zip`, ...previousReplacements])]
      .filter((path): path is string => !!path && path !== destination && isVolumePath(info, { part, name, path, missing }) && exists(path))
    const volume = { part, name, path: destination, missing, bytes, sha256, ...(replacedPaths.length ? { replaces: replacedPaths } : {}) }
    const temporaryBase = `${wx.env.USER_DATA_PATH}/.ours-backup-${Date.now()}-${Math.random().toString(36).slice(2) || '0'}`
    let temporary = `${temporaryBase}.tmp`
    const removeTemporary = (path = temporary) => { try { fs.unlinkSync(path) } catch { /* absent or already removed */ } }
    const ensureDestinationAvailable = () => {
      if (exists(destination)) throw new Error('备份包已存在，请先导出或删除原文件')
    }
    const rejectWrite = (reject: (reason: unknown) => void) => (error: unknown) => {
      reject(isLocalStorageFull(error) ? new Error(LOCAL_STORAGE_FULL) : error)
    }
    const receipt = result
    const scheduleRecovery = (retry: BackupRetry, mismatch = false) => {
      if (receipt.retry !== retry || (mismatch && !receipt.checksumMismatch)) {
        saveReceipt({ ...receipt, retry, ...(mismatch ? { checksumMismatch: true } : {}) })
      }
    }
    let verification: ZipVerification | undefined
    let keepTemporary = false
    let httpsUnconfirmed = false
    try {
      ensureDestinationAvailable()
      this.saveProgress(info, nextPart, packagesBefore, volume, repair)
      let refreshURL = false
      try {
        if (!url || bytes > HTTPS_DOWNLOAD_MAX_BYTES) throw new Error('需通过云存储下载此卷')
        this.setData({ hint: downloadHint })
        let task: WechatMiniprogram.DownloadTask | undefined
        const httpsTemporary = temporary
        let receiving = true
        let discardLateFile = false
        let lastProgress = 0
        let shownProgress = 0
        let lastUpdateAt: number | undefined
        const canReportProgress = () => receiving && !this.unloaded && !!session.getCurrent()
        const publishProgress = (now: number) => {
          shownProgress = lastProgress
          lastUpdateAt = now
          this.setData({ hint: `${downloadHint} · ${shownProgress}%` })
        }
        this.flushDownloadProgress = () => {
          if (canReportProgress() && lastProgress > shownProgress) publishProgress(Date.now())
        }
        const onProgress = ({ progress }: WechatMiniprogram.DownloadTaskOnProgressUpdateListenerResult) => {
          if (!canReportProgress() || !Number.isInteger(progress) || progress <= lastProgress || progress > 100) return
          lastProgress = progress
          if (this.hidden) return
          const now = Date.now()
          if (progress < 100 && lastUpdateAt !== undefined && now >= lastUpdateAt && now - lastUpdateAt < DOWNLOAD_PROGRESS_INTERVAL_MS) return
          publishProgress(now)
        }
        try {
          await new Promise<void>((resolve, reject) => {
            const fail = (error: unknown) => {
              if (!receiving) return
              receiving = false
              reject(error)
            }
            task = wx.downloadFile({
              url, filePath: httpsTemporary,
              success: ({ statusCode }) => {
                if (discardLateFile) return removeTemporary(httpsTemporary)
                if (!receiving) return
                if (statusCode === 200) {
                  receiving = false
                  return resolve()
                }
                refreshURL = [401, 403, 404, 410].includes(statusCode)
                fail(new Error('下载失败，请重试'))
              },
              fail,
              complete: result => {
                if (!receiving) return
                // Without success we have no HTTP status to validate. A late HTTPS
                // write must not touch the cloud fallback's separate temporary file.
                discardLateFile = httpsUnconfirmed = true
                fail(result?.errMsg && !/:ok$/i.test(result.errMsg) ? result : new Error('下载结果未确认，请重试'))
              },
            })
            task?.onProgressUpdate?.(onProgress)
            if (receiving && typeof task?.abort === 'function') {
              this.cancelDownload = () => {
                if (!receiving) return
                discardLateFile = true
                // Release the operation even if abort never delivers a callback.
                fail(new Error('备份页面已关闭'))
                try { task?.abort() } catch { /* The temporary path is unique to this attempt. */ }
              }
            }
          })
        } finally {
          this.cancelDownload = undefined
          this.flushDownloadProgress = undefined
          receiving = false
          task?.offProgressUpdate?.(onProgress)
        }
        checkOwner()
        this.setData({ hint: `校验备份 ${volumeLabel}` })
        verification = await this.verifyZip(temporary, volume)
        if (verification === 'mismatch') throw new Error(INVALID_ZIP)
      } catch (error) {
        checkOwner()
        if (isLocalStorageFull(error)) throw new Error(LOCAL_STORAGE_FULL)
        removeTemporary()
        if (httpsUnconfirmed) temporary = `${temporaryBase}cloud.tmp`
        this.setData({ hint: `通过云存储${downloadHint}` })
        const stopped = new Error('已停止等待。网络恢复后，请重试当前卷。')
        const downloaded = await new Promise<ICloud.DownloadFileResult>((resolve, reject) => {
          let cancelled = false
          const cancel = (error: Error) => { cancelled = true; reject(error) }
          this.cancelDownload = () => cancel(new Error('备份页面已关闭'))
          this.stopCloudDownloadWait = () => cancel(stopped)
          void wx.cloud.downloadFile({ fileID }).then(result => {
            if (cancelled) {
              if (result.tempFilePath) removeTemporary(result.tempFilePath)
              return
            }
            resolve(result)
          }, reject)
        }).finally(() => {
          this.cancelDownload = undefined
          this.stopCloudDownloadWait = undefined
          if (!this.unloaded && this.data.canRecoverCloudDownload) this.setData({ canRecoverCloudDownload: false })
        }).then(result => {
          const { statusCode, tempFilePath } = result
          if (statusCode !== 200) {
            if (tempFilePath) removeTemporary(tempFilePath)
            throw { statusCode, errMsg: `云存储下载失败（${statusCode}），请重试` }
          }
          if (!tempFilePath) throw new Error('云存储下载未返回临时文件，请重试')
          return result
        }).catch(error => {
          checkOwner()
          if (error === stopped) throw stopped
          if (isLocalStorageFull(error)) throw new Error(LOCAL_STORAGE_FULL)
          const unavailable = [404, 410].includes(error?.statusCode) || error?.errCode === -503003 ||
            /STORAGE_FILE_NONEXIST|storage file not exists?/i.test(backupErrorMessage(error, ''))
          if (unavailable) scheduleRecovery('file', verification === 'mismatch')
          else if (refreshURL || verification === 'mismatch') scheduleRecovery('url', verification === 'mismatch')
          if (verification === 'mismatch') throw new Error(INVALID_ZIP)
          if (largeVolume) {
            const status = typeof error?.statusCode === 'number' ? `云存储返回 ${error.statusCode}。` : ''
            const detail = unavailable
              ? `云端备份卷已不可用。${recoveryWaitMessage(receipt.attemptedRecovery?.file, Date.now()) || '请再次点击当前卷的下载或补领按钮。'}`
              : '请检查网络和本地空间，微信下载或存储也可能限制此卷。'
            throw new Error(`大卷下载失败（${size}）。${status}${detail}`)
          }
          throw error
        })
        try {
          checkOwner()
          try {
            await new Promise<void>((resolve, reject) => fs.rename({
              oldPath: downloaded.tempFilePath, newPath: temporary, success: () => resolve(), fail: reject,
              complete: () => reject(new Error('云下载临时文件移动结果未确认')),
            }))
          } catch (moveError) {
            if (isLocalStorageFull(moveError)) throw new Error(LOCAL_STORAGE_FULL)
            checkOwner()
            if (localFileKind(fs, temporary) !== 'file') {
              await new Promise<void>((resolve, reject) => fs.copyFile({
                srcPath: downloaded.tempFilePath, destPath: temporary, success: () => resolve(), fail: rejectWrite(reject),
              }))
            }
          }
        } finally { removeTemporary(downloaded.tempFilePath) }
        checkOwner()
        this.setData({ hint: `校验备份 ${volumeLabel}` })
        verification = await this.verifyZip(temporary, volume)
        if (verification === 'mismatch') {
          scheduleRecovery('file', true)
          throw new Error(INVALID_ZIP)
        }
      }
      checkOwner()
      ensureDestinationAvailable()
      this.setData({ hint: `保存备份 ${volumeLabel}` })
      // Record the expected bytes before exposing a ZIP in the local inventory.
      const verified = verification === 'verified'
      if (!saveLocalIntegrity(volume.path, volume, verified, verified ? zipModifiedTime(temporary) : undefined)) {
        throw new Error('无法保存本机校验记录。请释放存储空间后重试下载此卷。')
      }
      // Keep the operation lock until rename reports whether it wrote the destination.
      const renamed = await new Promise<boolean>((resolve, reject) => fs.rename({
        oldPath: temporary, newPath: destination,
        success: () => resolve(true), fail: rejectWrite(reject), complete: () => resolve(false),
      }))
      if (!renamed) {
        // The journal lets the current or reopened page verify the exact destination from disk.
        const kind = localFileKind(fs, destination)
        keepTemporary = kind === 'unreadable'
        checkOwner()
        if (await this.restoreProgress(this.refreshLocalPackages()) && kind === 'missing' && !this.unloaded &&
            session.getCurrent() && sameBackupBatch(this.data.info, info) && !this.data.error &&
            !this.data.packages.some(item => item.path === destination)) {
          this.setData({ error: '备份卷未保存，请重试当前卷。' })
        }
        return
      }
      if (verification === 'unavailable') syncLocalFileStatus(undefined, [], undefined, [[volume.path, 'unavailable']])
    } finally { if (!keepTemporary) removeTemporary() }
    checkOwner()
    const packages = [...packagesBefore.filter(item => item.part !== mediaPart), volume].sort((left, right) => left.part - right.part)
    const advanced = Math.max(nextPart, part + 1)
    if (verification === 'unavailable') {
      this.journalVolumes = [...this.journalVolumes, volume]
      this.refreshLocalPackages()
      this.setData({ waitingForVerification: true, waitingPath: volume.path, error: ZIP_VERIFICATION_UNAVAILABLE })
      return
    }
    this.verifiedPending = volume
    const localNames = this.refreshLocalPackages()
    try { this.saveProgress(info, advanced, packages, undefined, repair, replacedPaths) }
    catch (error) {
      if (error instanceof ProgressReadError) this.setData({ progressIssue: 'read', error: PROGRESS_READ_ERROR })
      else this.setData({ progressIssue: 'write', error: PROGRESS_WRITE_ERROR })
      return
    }
    recordBackupSuccess(space, info)
    await this.restoreProgress(localNames)
    this.updateGenerationStatus()
  },
  async onFillMedia(e: WechatMiniprogram.CustomEvent) {
    const part = Number(e.currentTarget.dataset.part)
    const { info, progressOwner, canFillMedia, mediaRetryPart, progressIssue } = this.data
    if ((!canFillMedia && mediaRetryPart !== part) || progressIssue || this.data.localInventoryUnavailable || this.unloaded || this.loading || activeShare || !info) return
    const finish = beginOperation(this)
    if (!finish) return
    this.setData({ error: '' })
    try {
      this.requireProgressOwner(progressOwner)
      if (!await this.restoreProgress() || this.unloaded || this.data.waitingForVerification || !sameBackupBatch(info, this.data.info)) return
      this.updateGenerationStatus()
      const saved = this.readProgress(progressOwner)
      if ((!this.data.canFillMedia && this.data.mediaRetryPart !== part) || !this.data.packages.some(item => item.part === part && item.missing > 0)) return
      if (saved.repairPending && saved.repairPending.part !== part) throw new Error('请先完成正在补领的备份卷')
      await this.downloadNext(true, part)
    } catch (error) {
      if (!this.unloaded) this.setData({ error: backupErrorMessage(error, '补齐媒体失败，请重试') })
    } finally {
      if (!this.unloaded) this.setData({ hint: '' })
      finish()
    }
  },
  onRepair(e?: WechatMiniprogram.BaseEvent) {
    return this.continueBackup(true, e)
  },
  onContinue(e?: WechatMiniprogram.BaseEvent) {
    return this.continueBackup(false, e)
  },
  onRecoverCloudDownload() {
    if (!this.hidden && !this.unloaded && this.data.canRecoverCloudDownload) this.stopCloudDownloadWait?.()
  },
  onRetryProgress() {
    if (!activeShare && !activeOperation && !this.loading) return this.reloadProgress()
  },
  async continueBackup(repair: boolean, e?: WechatMiniprogram.BaseEvent) {
    const { info, nextPart, missingParts, progressIssue, progressOwner } = this.data
    if (this.unloaded || this.loading || activeShare || progressIssue || this.data.localInventoryUnavailable || !info) return
    const requestedPart = repair ? missingParts[0] : nextPart
    if (e) {
      const { part, snapshot, createdAt, batchId } = e.currentTarget.dataset
      if (part !== requestedPart || snapshot !== info.snapshotFileID || createdAt !== info.createdAt || batchId !== (info.batchId ?? '')) return
    }
    const finish = beginOperation(this)
    if (!finish) return
    this.setData({ error: '' })
    try {
      this.requireProgressOwner(progressOwner)
      if (!await this.restoreProgress() || this.unloaded || this.data.waitingForVerification || repair !== this.data.progressBlocked) return
      this.requireProgressOwner(progressOwner)
      const current = this.data.info
      const currentPart = repair ? this.data.missingParts[0] : this.data.nextPart
      if (!sameBackupBatch(current, info) || currentPart !== requestedPart) return
      await this.downloadNext(repair)
    } catch (error) {
      if (!this.unloaded) this.setData({ error: backupErrorMessage(error, '下载失败，请重试') })
    } finally {
      if (!this.unloaded) this.setData({ hint: '' })
      finish()
    }
  },
  retryLocalVerificationStatus() {
    if (this.unloaded || this.loading || activeOperation || activeShare) return
    syncLocalFileStatus()
    this.updateLocalExportBlocks(this.data.packages, this.data.rejectedPaths, this.data.info ?? undefined)
  },
  requireSavedLocalFileStatus() {
    const saved = this.readProgress(this.data.progressOwner)
    const paths = new Set(this.data.rejectedPaths)
    const recorded = new Set<string>()
    if (isSavedProgress(saved)) {
      const pending = [saved.pending, saved.repairPending].filter((item): item is BackupVolume => !!item)
      pending.forEach(item => paths.add(item.path))
      if (Array.isArray(saved.replacedPaths)) saved.replacedPaths.forEach(path => paths.add(path))
      const fs = wx.getFileSystemManager()
      const names = new Set(fs.readdirSync(wx.env.USER_DATA_PATH))
      for (const item of [...saved.packages, ...pending]) {
        if (!isVolumePath(saved.info, item) || !hasIntegrity(item) || localFileKind(fs, item.path, names) === 'missing') continue
        const stored = readLocalIntegrity(item.path)
        const verified = saved.packages.includes(item) || this.verifiedPending?.path === item.path
        if ((!stored || stored === 'unreadable' || stored.bytes !== item.bytes || stored.sha256 !== item.sha256 || (verified && !stored.verified)) &&
            !saveLocalIntegrity(item.path, item, verified)) throw new Error(LOCAL_STATUS_WRITE_ERROR)
        recorded.add(item.path)
      }
    }
    const hasPending = () => [...pendingLocalStatus].some(([path, status]) =>
      status && paths.has(path) && !(status === 'unavailable' && recorded.has(path)))
    if (!hasPending()) return
    syncLocalFileStatus()
    this.updateLocalExportBlocks(this.data.packages, this.data.rejectedPaths, this.data.info ?? undefined)
    if (hasPending()) throw new Error(LOCAL_STATUS_WRITE_ERROR)
  },
  markLocalInventoryUnavailable() {
    if (!this.data.localInventoryUnavailable || this.data.progressIssue !== 'read' || this.data.error) {
      this.setData({ localInventoryUnavailable: true, progressIssue: 'read', error: '' })
    }
  },
  refreshLocalPackages(sweep = false, rejectedPaths?: string[], inventory = localBackupInventory()): string[] | null {
    rejectedPaths ??= this.data.rejectedPaths
    try {
      const fs = wx.getFileSystemManager()
      const names = fs.readdirSync(wx.env.USER_DATA_PATH)
      if (sweep === true && activeOperation?.page === this) sweepTemporaryBackups(fs, names)
      const previous = this.data.localPackages
      const listed = new Set(names)
      const previousByPath = new Map(previous.map(item => [item.path, item]))
      const localPackages = names.flatMap(name => {
        const match = LOCAL_ZIP_NAME.exec(name)
        const path = `${wx.env.USER_DATA_PATH}/${name}`
        if (!match) return []
        const kind = inventory.kind(fs, path, listed)
        if (kind === 'missing') return []
        const [, timestamp, stem, batchId = ''] = match
        const date = new Date(Number(timestamp) + 8 * 3600000)
        const batch = Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 23).replace('T', ' ') : stem.slice(5, 15)
        const label = batchId ? `${batch} · 批号 ${batchId.slice(0, 8)}` : batch
        return [{ name, path, exportName: `${stem}.zip`, batch: label, batchId, volume: Number(stem.slice(stem.lastIndexOf('-') + 1)), timestamp: Number(timestamp), exportBlock: previousByPath.get(path)?.exportBlock ?? '', fileUnreadable: kind === 'unreadable', canRecheck: previousByPath.get(path)?.canRecheck }]
      }).sort((a, b) => b.timestamp - a.timestamp || a.batchId.localeCompare(b.batchId) || a.volume - b.volume || a.name.localeCompare(b.name))
      const changed = localPackages.length !== previous.length || localPackages.some((item, index) => item.path !== previous[index].path || item.fileUnreadable !== previous[index].fileUnreadable)
      const { cleanupError, progressBlocked, localInventoryUnavailable } = this.data
      const clearError = cleanupError === LOCAL_BACKUP_READ_ERROR || (!progressBlocked && !!cleanupError)
      const currentPaths = Object.keys(this.data.exportReceipts).length ? new Set(localPackages.map(item => item.path)) : undefined
      const exportFeedback = this.pruneExportReceipts((path: string) => !!currentPaths?.has(path))
      if (changed || clearError || exportFeedback || localInventoryUnavailable) this.setData({
        ...(changed ? { localPackages } : {}),
        ...(clearError ? { cleanupError: '' } : {}),
        ...(localInventoryUnavailable ? { localInventoryUnavailable: false } : {}),
        ...exportFeedback,
      })
      syncLocalFileStatus(listed)
      this.updateLocalExportBlocks(this.data.packages, rejectedPaths, this.data.info ?? undefined, undefined, inventory)
      return names
    } catch {
      this.markLocalInventoryUnavailable()
      return null
    }
  },
  localIntegrity(path: string, inventory?: LocalBackupInventory) {
    const volume = this.journalVolumes.find((item: BackupVolume) => item.path === path && hasIntegrity(item))
    const temporary = this.verifiedForExport[path]
    if (temporary && (!volume || (volume.bytes === temporary.bytes && volume.sha256 === temporary.sha256))) {
      return { ...temporary, verified: true }
    }
    const stored = inventory ? inventory.integrity(path) : readLocalIntegrity(path)
    if (volume && hasIntegrity(volume)) {
      const verified = stored !== 'unreadable' && !!stored?.verified && stored.bytes === volume.bytes && stored.sha256 === volume.sha256
      return { bytes: volume.bytes, sha256: volume.sha256, verified, modified: verified ? stored.modified : undefined }
    }
    return stored
  },
  updateLocalExportBlocks(packages: BackupVolume[], rejectedPaths: string[], info?: BackupInfo,
    progressUnreadable?: boolean, inventory = localBackupInventory()) {
    progressUnreadable ??= this.data.progressIssue === 'read' || this.data.progressIssue === 'invalid'
    const unreadable = new Set(this.data.localPackages.filter(item => item.fileUnreadable).map(item => item.path))
    const confirmed = new Set(packages.map(item => item.path))
    const verified = new Set<string>()
    const mismatched = new Set(rejectedPaths)
    const statusUpdates: [string, LocalFileStatus | null][] = []
    const replaced = new Set<string>()
    for (const item of packages) {
      if (!info || !hasIntegrity(item) || !isVolumePath(info, item)) continue
      verified.add(item.path)
      const canonical = `${wx.env.USER_DATA_PATH}/${info.createdAt}-${item.name}`
      // A verified suffixed destination records a collision with the exact canonical path.
      if (localFileStatus.get(item.path) === 'unavailable') statusUpdates.push([item.path, null])
      if (item.path !== canonical) replaced.add(canonical)
    }
    if (this.verifiedPending) verified.add(this.verifiedPending.path)
    if (statusUpdates.length) syncLocalFileStatus(undefined, [], undefined, statusUpdates)
    const exportBlockFor = (path: string, integrity: ReturnType<typeof readLocalIntegrity>, batchId?: string): LocalExportBlock => {
      const status = localFileStatus.get(path)
      if (mismatched.has(path) || status === 'mismatch') return 'mismatch'
      if (status === 'replaced' || (!confirmed.has(path) && replaced.has(path))) return 'replaced'
      if (unreadable.has(path)) return 'file-unreadable'
      if (batchId && !verified.has(path) && (!integrity || integrity === 'unreadable')) return 'unreadable'
      if (this.unavailableExports[path]) return 'unavailable'
      if (verified.has(path) || (integrity && integrity !== 'unreadable' && integrity.verified)) return ''
      if (status === 'unavailable' || (integrity && integrity !== 'unreadable')) return 'unavailable'
      if (integrity === 'unreadable' || localRejectionsReadFailed || progressUnreadable) return 'unreadable'
      return ''
    }
    let changed = false
    const localPackages = this.data.localPackages.map(item => {
      const integrity = this.localIntegrity(item.path, inventory)
      const exportBlock = exportBlockFor(item.path, integrity, item.batchId)
      const canRecheck = !!integrity && integrity !== 'unreadable' && exportBlock === 'unavailable'
      if (exportBlock === item.exportBlock && canRecheck === item.canRecheck) return item
      changed = true
      return { ...item, exportBlock, canRecheck }
    })
    const previous = this.data.rejectedPaths
    const blocked = packages.flatMap(item => {
      const reason = exportBlockFor(item.path, this.localIntegrity(item.path, inventory), ZIP_NAME.exec(item.name)?.[1])
      return reason ? [[item.path, reason] as const] : []
    })
    const previousBlocks = this.data.blockedPackageExports
    const blocksChanged = blocked.length !== Object.keys(previousBlocks).length || blocked.some(([path, reason]) => previousBlocks[path] !== reason)
    if (changed || blocksChanged || localRejectionsReadFailed !== this.data.localRejectionsReadFailed ||
        rejectedPaths.length !== previous.length || rejectedPaths.some((path, index) => path !== previous[index])) {
      this.setData({ rejectedPaths, localRejectionsReadFailed, ...(changed ? { localPackages } : {}),
        ...(blocksChanged ? { blockedPackageExports: Object.fromEntries(blocked) } : {}) })
    }
  },
  pruneExportReceipts(isPresent: (path: string) => boolean) {
    const { exportReceipts, exportPath, exporting } = this.data
    const receipts = Object.entries(exportReceipts)
    const retained = receipts.filter(([path]) => isPresent(path))
    if (retained.length === receipts.length) return
    return {
      exportReceipts: Object.fromEntries(retained),
      ...(!exporting && exportReceipts[exportPath] && !isPresent(exportPath)
        ? { exportPath: '', exportError: '', exportStatus: '' } : {}),
    }
  },
  clearStaleExport() {
    if (!this.exportScope || this.exportScope()) return
    this.exportScope = undefined
    this.setData({ exportError: '', exportPath: '', exportStatus: '', exportReceipts: {} })
  },
  async onRecoverExportWait() {
    const finish = this.finishShare
    if (this.hidden || this.unloaded || !this.data.canRecoverExportWait || !finish ||
        activeShare !== finish || this.cancelExportCheck || this.cancelConfirmation) return
    const sameScope = captureLocalExportScope()
    let confirmed: boolean
    try {
      confirmed = await this.confirmAction({
        title: '解除导出等待？',
        content: '请先关闭微信发送或保存窗口，并核对聊天或保存位置，避免重复导出。此操作只解除本页等待。',
        confirmText: '解除等待',
      })
    } catch { return }
    if (!confirmed || this.hidden || this.unloaded || !sameScope() ||
        activeShare !== finish || this.finishShare !== finish) return
    if (finish()) this.setData({ exportStatus: '已解除等待。若尚未发送或保存，可重新点击导出。' })
  },
  async onRecheckLocal(e: WechatMiniprogram.BaseEvent) {
    const path = e.currentTarget.dataset.path
    const item = this.data.localPackages.find(pkg => pkg.path === path && pkg.canRecheck)
    if (!item || this.unloaded || this.loading || activeShare || this.data.localInventoryUnavailable) return
    if (this.data.progressOwner) {
      try { this.requireProgressOwner(this.data.progressOwner) }
      catch { return this.reloadProgress() }
    }
    const expected = this.localIntegrity(path)
    if (!expected || expected === 'unreadable') return
    const finish = beginOperation(this)
    if (!finish) return
    const session = activeOperation?.session
    const sameScope = captureLocalExportScope()
    const space = getSession()?.coupleId
    const info = this.data.packages.some(pkg => pkg.path === path) ? this.data.info : undefined
    try {
      const result = await this.verifyZip(path, expected)
      if (this.unloaded || (session && !session.getCurrent())) return
      this.setData({ exportPath: path, exportStatus: '', exportError: '' })
      if (result === 'verified') {
        if (sameScope()) recordBackupSuccess(space, info)
        this.unavailableExports = { ...this.unavailableExports }
        delete this.unavailableExports[path]
        const modified = zipModifiedTime(path)
        if (saveLocalIntegrity(path, expected, true, modified)) {
          if (localFileStatus.get(path) === 'unavailable') syncLocalFileStatus(undefined, [], undefined, [[path, null]])
        } else {
          this.verifiedForExport = { ...this.verifiedForExport, [path]: { ...expected, modified } }
          this.setData({ exportStatus: '校验通过，可在本页导出。校验结果无法保存，重新打开后可能需要再校验。' })
        }
        this.refreshLocalPackages()
      } else {
        this.blockFailedExport(path, result)
        if (result === 'mismatch' && this.data.info) await this.restoreProgress()
      }
    } catch (error) {
      if (!this.unloaded) this.setData({ exportError: backupErrorMessage(error, ZIP_VERIFICATION_UNAVAILABLE) })
    } finally { finish() }
  },
  blockFailedExport(path: string, result: Exclude<ZipVerification, 'verified'>) {
    if (result === 'mismatch') syncLocalFileStatus(undefined, [path])
    else this.unavailableExports = { ...this.unavailableExports, [path]: true }
    this.setData({ exportError: result === 'mismatch' ? INVALID_ZIP : ZIP_VERIFICATION_UNAVAILABLE })
    this.updateLocalExportBlocks(this.data.packages, this.data.rejectedPaths, this.data.info ?? undefined)
  },
  refreshExportOptions() {
    const chatExportAvailable = canExportWith('shareFileMessage')
    const desktopExportAvailable = canSaveToDesktop()
    if (!this.data.exportChecked || this.data.chatExportAvailable !== chatExportAvailable || this.data.desktopExportAvailable !== desktopExportAvailable) {
      this.setData({ exportChecked: true, chatExportAvailable, desktopExportAvailable })
    }
    return { chatExportAvailable, desktopExportAvailable }
  },
  shareBackupVolume(item: { name: string; path: string; bytes?: number }, failureMessage: string, channel: 'chat' | 'desktop') {
    if (this.hidden || this.unloaded || this.loading || activeShare || activeOperation || this.data.localInventoryUnavailable) return
    if (this.data.progressOwner) {
      try { this.requireProgressOwner(this.data.progressOwner) }
      catch { return this.reloadProgress() }
    }
    this.clearStaleExport()
    const sameScope = captureLocalExportScope()
    this.exportScope = sameScope
    const space = getSession()?.coupleId
    const info = this.data.packages.some(pkg => pkg.path === item.path) ? this.data.info : undefined
    this.setData({ exportError: '', exportPath: item.path, exportStatus: '' })
    const batchId = LOCAL_ZIP_NAME.exec(item.path.slice(item.path.lastIndexOf('/') + 1))?.[3]
    const readExportState = () => {
      const { packages, localPackages, blockedPackageExports, progressIssue } = this.data
      const confirmed = packages.find(pkg => pkg.path === item.path && hasIntegrity(pkg))
      const pending = this.verifiedPending?.path === item.path ? this.verifiedPending : undefined
      const localIntegrity = this.localIntegrity(item.path)
      const integrity = confirmed ?? pending ?? localIntegrity
      const local = localPackages.find(pkg => pkg.path === item.path)
      const block = blockedPackageExports[item.path] || local?.exportBlock
      const expected = integrity && integrity !== 'unreadable' && hasIntegrity(integrity)
        ? { bytes: integrity.bytes, sha256: integrity.sha256 } : undefined
      const blocked = localFileStatus.get(item.path) === 'mismatch' || !!block || integrity === 'unreadable' ||
        (integrity && 'verified' in integrity && !integrity.verified) || (!expected && (!!batchId || progressIssue === 'read'))
      const verified = !!expected && !!localIntegrity && localIntegrity !== 'unreadable' && localIntegrity.verified === true &&
        localIntegrity.bytes === expected.bytes && localIntegrity.sha256 === expected.sha256
      return { block, blocked, expected, verified, modified: verified ? localIntegrity.modified : undefined }
    }
    const { block, blocked, expected, verified, modified } = readExportState()
    if (block === 'unreadable') return
    if (blocked) {
      this.setData({ exportError: LOCAL_EXPORT_BLOCKED })
      return
    }
    const kind = localFileKind(wx.getFileSystemManager(), item.path)
    if (kind !== 'file') {
      this.setData({ exportError: kind === 'unreadable' ? LOCAL_BACKUP_READ_ERROR : '本机备份包不可用，请核对本机列表。' })
      if (kind === 'missing') wx.showToast({ title: '本机备份包不可用', icon: 'none' })
      return this.reloadProgress()
    }
    const share = channel === 'chat'
    const checkExportOption = (settle?: () => boolean) => {
      const { chatExportAvailable, desktopExportAvailable } = this.refreshExportOptions()
      if (share ? chatExportAvailable : desktopExportAvailable) return true
      if (settle && !settle()) return false
      const action = share ? '发到聊天' : '保存到电脑'
      const alternative = share ? desktopExportAvailable && '保存到电脑' : chatExportAvailable && '发到聊天'
      const retry = alternative ? `可点击「${alternative}」。` : '可更新微信后重试，或在电脑微信重新生成备份并保存。'
      this.setData({ exportStatus: '', exportError: `此次无法${action}，ZIP 已保留。${retry}` })
      wx.showToast({ title: '无法导出，备份包已保留', icon: 'none' })
      return false
    }
    if (!checkExportOption()) return
    const finish = () => {
      if (activeShare !== finish) return false
      activeShare = undefined
      this.finishShare = undefined
      this.cancelExportCheck = undefined
      if (this.unloaded) return false
      this.setData({ exporting: false, canRecoverExportWait: false })
      if (!sameScope()) {
        this.clearStaleExport()
        return false
      }
      return true
    }
    const cancelled = (message: string) => /\bcancel(?:led|ed)?\b|取消/i.test(message)
    const cancelledStatus = '已取消导出，文件仍在本机。'
    const success = () => {
      if (!finish()) return
      recordBackupSuccess(space, info)
      const exportStatus = share ? '微信已反馈发送成功，请确认聊天中的文件已保存。' : '已保存到电脑。请在保存时选择的位置查找。'
      this.setData({ exportStatus, exportReceipts: { ...this.data.exportReceipts, [item.path]: exportStatus } })
    }
    const fail = (error: unknown) => {
      if (!finish()) return
      const message = backupErrorMessage(error, '')
      if (cancelled(message)) {
        this.setData({ exportStatus: cancelledStatus })
        return
      }
      const sizeLimited = /too large|(?:file|size).{0,30}(?:limit|exceed)|超过.{0,10}上限|文件过大/i.test(message)
      const reason = sizeLimited ? '当前微信限制了此文件的大小。' : share ? '微信发送失败。' : '保存到电脑失败。'
      const retry = share && this.data.desktopExportAvailable ? '可点击「保存到电脑」。' : '请重试或更换微信客户端。'
      const size = item.bytes && item.bytes > VOLUME_TARGET_BYTES ? ` 此卷为 ${(item.bytes / 1024 ** 2).toFixed(1)} MiB。` : ''
      this.setData({ exportError: `${reason}${size} ZIP 已留在本机。${retry}` })
      wx.showToast({ title: failureMessage, icon: 'none' })
    }
    const complete = (result: unknown) => {
      // The normal success or fail callback settles the request before complete.
      if (!finish()) return
      const action = share ? '发送' : '保存'
      this.setData({ exportStatus: cancelled(backupErrorMessage(result, ''))
        ? cancelledStatus : `未收到微信${action}结果，文件仍在本机。可核对后重试。` })
    }
    this.finishShare = finish
    activeShare = finish
    const openExport = () => {
      // Capability can change while SHA-256 is pending. Never substitute the other action.
      if (expected && !checkExportOption(finish)) return
      const current = readExportState()
      // Foreground reload can change the path's status while getFileInfo is in flight.
      if (activeOperation || this.data.localInventoryUnavailable || current.blocked || current.expected?.bytes !== expected?.bytes ||
          current.expected?.sha256 !== expected?.sha256 || localFileKind(wx.getFileSystemManager(), item.path) !== 'file') {
        if (finish()) this.setData({ exportStatus: '', exportError: LOCAL_EXPORT_BLOCKED })
        return
      }
      this.setData({ exporting: true, exportStatus: share ? '等待微信发送结果…' : '等待微信保存结果…' })
      try {
        if (share) wx.shareFileMessage({ filePath: item.path, fileName: item.name, success, fail, complete })
        else wx.saveFileToDisk({ filePath: item.path, success, fail, complete })
      } catch (error) { fail(error) }
    }
    if (!expected) return openExport()
    if (share && verified) {
      try {
        const stat = wx.getFileSystemManager().statSync(item.path, false) as WechatMiniprogram.Stats
        if (!stat.isFile() || stat.size !== expected.bytes) {
          if (finish()) this.blockFailedExport(item.path, 'mismatch')
          return
        }
        // A changed file or a legacy receipt must earn a fresh digest before the next tap.
        if (modified !== undefined && modified === stat.lastModifiedTime) return openExport()
      } catch {
        if (finish()) this.setData({ exportError: LOCAL_BACKUP_READ_ERROR })
        return
      }
    }
    const cancelCheck = () => {
      if (finish()) this.setData({ exportPath: '', exportStatus: '' })
    }
    this.cancelExportCheck = cancelCheck
    this.setData({ exporting: true, exportStatus: '正在校验备份卷…' })
    const modifiedBeforeCheck = share ? zipModifiedTime(item.path) : undefined
    checkZip(item.path, expected, result => {
      if (this.cancelExportCheck !== cancelCheck || activeShare !== finish) return
      // After handing off to WeChat, hiding alone must leave the native wait pending.
      this.cancelExportCheck = undefined
      if (this.unloaded || !sameScope()) { finish(); return }
      if (result === 'verified') {
        if (!share) {
          recordBackupSuccess(space, info)
          return openExport()
        }
        if (!checkExportOption(finish) || !finish()) return
        const current = readExportState()
        if (current.blocked || current.expected?.bytes !== expected.bytes || current.expected?.sha256 !== expected.sha256 ||
            modifiedBeforeCheck !== zipModifiedTime(item.path)) {
          this.setData({ exportStatus: '', exportError: LOCAL_EXPORT_BLOCKED })
          return
        }
        if (!saveLocalIntegrity(item.path, expected, true, modifiedBeforeCheck)) {
          this.verifiedForExport = { ...this.verifiedForExport, [item.path]: { ...expected, modified: modifiedBeforeCheck } }
        }
        recordBackupSuccess(space, info)
        this.setData({ exportStatus: '校验通过，请再次轻点发到聊天。' })
        return
      }
      if (!finish()) return
      this.setData({ exportStatus: '' })
      this.blockFailedExport(item.path, result)
      if (result === 'mismatch' && this.data.info) void this.reloadProgress()
    })
  },
  onSaveLocal(e: WechatMiniprogram.BaseEvent) {
    const item = this.data.localPackages.find(pkg => pkg.path === e.currentTarget.dataset.path)
    if (item) return this.shareBackupVolume({ ...item, name: item.exportName }, '导出失败，请重试', 'chat')
  },
  onSaveToDisk(e: WechatMiniprogram.BaseEvent) {
    const path = e.currentTarget.dataset.path
    const local = this.data.localPackages.find(pkg => pkg.path === path)
    const volume = this.data.packages.find(pkg => pkg.path === path)
    const item = local ? { ...local, bytes: volume?.bytes } : volume
    if (item) return this.shareBackupVolume(item, '保存到电脑失败，请重试', 'desktop')
  },
  onRedownloadLocal(e: WechatMiniprogram.BaseEvent) {
    if (this.data.waitingPath === e.currentTarget.dataset.path) return this.onDeleteLocal(e, true)
  },
  async onDeleteLocal(e: WechatMiniprogram.BaseEvent, redownload = false) {
    const item = this.data.localPackages.find(pkg => pkg.path === e.currentTarget.dataset.path)
    if (this.unloaded || this.loading || activeShare || this.data.localInventoryUnavailable || !item || item.fileUnreadable) return
    const finish = beginOperation(this)
    if (!finish) return
    const { progressOwner: owner, info, nextPart, packages } = this.data
    const samePageProgress = () => !this.unloaded && this.data.progressOwner === owner && this.data.info === info && this.data.nextPart === nextPart
    const changed = '备份进度已变化，请重新打开页面'
    try {
      this.requireProgressOwner(owner)
      const session = captureCoupleWriteSession()
      const savedAtOpen = JSON.stringify(this.readProgress(owner))
      const confirmed = await this.confirmAction({
        title: redownload ? '删除本机文件并重下此卷？' : '删除小程序内的备份包？',
        content: redownload ? `将删除本机的第 ${item.volume} 卷，保留领取进度，然后重新下载同一卷。` :
          `第 ${item.volume} 卷 · ${item.batch}（北京时间）\n${item.name}\n\n请确认已在聊天或其他位置妥善保存此包，或确定无需保留。删除后，小程序内的这份 ZIP 无法找回。`,
        confirmText: redownload ? '删除并重下' : '删除',
      })
      if (!confirmed || this.unloaded) return
      this.requireProgressOwner(owner)
      if (!session.getCurrent()) throw new Error('用户或空间已切换，请重新打开备份页面')
      if (!samePageProgress()) throw new Error(changed)
      const saved = this.readProgress(owner)
      const pending = isSavedProgress(saved) && sameBackupBatch(saved.info, info)
        ? [saved.pending, saved.repairPending].find(volume => volume?.path === item.path && isVolumePath(saved.info, volume)) : undefined
      const journaled = saved?.pending?.path === item.path || saved?.repairPending?.path === item.path
      if (JSON.stringify(saved) !== savedAtOpen || (redownload ? !pending || this.data.waitingPath !== item.path : journaled && item.exportBlock !== 'mismatch')) throw new Error(changed)
      const fs = wx.getFileSystemManager()
      if (localFileKind(fs, item.path) !== 'file') throw new Error(LOCAL_BACKUP_READ_ERROR)
      const removed = packages.find(pkg => pkg.path === item.path)
      const storedPackages = Array.isArray(saved?.packages) ? saved.packages : []
      const stored = storedPackages.find((pkg: { path: string }) => pkg.path === item.path)
      if (removed || (stored && item.exportBlock !== 'mismatch')) {
        if (!info || !removed || stored?.part !== removed.part || !sameBackupBatch(saved?.info, info) || saved?.nextPart !== nextPart) throw new Error(changed)
      }
      const reply = await new Promise<'removed' | 'failed' | 'unconfirmed'>(resolve => fs.unlink({
        filePath: item.path, success: () => resolve('removed'), fail: () => resolve('failed'),
        complete: () => resolve('unconfirmed'),
      }))
      const kind = reply === 'unconfirmed' ? localFileKind(fs, item.path) : undefined
      if (reply === 'failed' || kind === 'file' || kind === 'unreadable') {
        if (samePageProgress() && session.getCurrent()) {
          await this.restoreProgress(this.refreshLocalPackages())
          if (!this.unloaded && session.getCurrent()) {
            this.setData({ cleanupError: kind === 'unreadable' ? '无法核实删除结果，请重读本机备份' : '删除失败，请重试' })
          }
        }
        return
      }
      forgetLocalIntegrity(item.path)
      syncLocalFileStatus(undefined, [], item.path)
      if (redownload && pending) {
        if (!samePageProgress() || !session.getCurrent()) return
        const repair = saved.repairPending?.path === item.path
        const localNames = this.refreshLocalPackages()
        if (await this.restoreProgress(localNames) && !this.unloaded && session.getCurrent() && sameBackupBatch(this.data.info, info) &&
            !this.data.waitingForVerification) {
          const mediaPart = repair && this.data.mediaRetryPart === pending.part ? pending.part : undefined
          const next = repair ? mediaPart ?? this.data.missingParts[0] : this.data.nextPart
          try { if (next === pending.part) await this.downloadNext(repair, mediaPart) }
          catch (error) {
            if (!this.unloaded && session.getCurrent()) this.setData({ error: backupErrorMessage(error, '下载失败，请重试') })
          }
        }
        if (!this.unloaded && session.getCurrent()) this.setData({ hint: '' })
        return
      }
      const savedRejections: string[] = Array.isArray(saved?.rejectedPaths) ? saved.rejectedPaths : []
      const forgetRejection = savedRejections.includes(item.path)
      if (removed || forgetRejection) {
        try {
          if (JSON.stringify(this.readProgress(owner)) !== savedAtOpen) throw new Error(changed)
          const progress = { ...saved }
          if (forgetRejection) progress.rejectedPaths = savedRejections.filter(path => path !== item.path)
          if (removed) {
            progress.packages = storedPackages.filter((pkg: { path: string }) => pkg.path !== item.path)
            progress.deletedParts = Array.from(new Set([...confirmedParts(saved.deletedParts, nextPart), removed.part]))
          }
          wx.setStorageSync(owner, progress)
        } catch {
          // A rejection-only journal write can retry when the missing file is next observed.
          if (removed) {
            if (samePageProgress()) {
              this.setData({ packages: packages.filter(pkg => pkg.path !== item.path), missingParts: [...this.data.missingParts, removed.part].sort((a, b) => a - b), progressBlocked: true, batchComplete: false })
              this.refreshLocalPackages()
              this.setData({
                cleanupError: '文件已删除，但进度保存失败；请重新打开页面核对',
                error: '删除状态未能保存，重新打开后可尝试补卷',
              })
            }
            return
          }
        }
      }
      if (!samePageProgress() || !session.getCurrent()) return
      const localNames = this.refreshLocalPackages(false, this.data.rejectedPaths.filter(path => path !== item.path))
      await this.restoreProgress(localNames)
    } catch (error) {
      if (samePageProgress()) this.setData({ cleanupError: error instanceof Error ? error.message : '删除失败，请重试' })
    } finally { finish() }
  },
  onSave(e: WechatMiniprogram.BaseEvent) {
    const item = this.data.packages.find(pkg => pkg.path === e.currentTarget.dataset.path)
    if (item) return this.shareBackupVolume(item, '保存失败，请重试', 'chat')
  },
})
