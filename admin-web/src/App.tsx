import { FormEvent, useEffect, useRef, useState } from 'react'
import {
  callAdmin,
  describeError,
  hasLoginSession,
  signIn,
  signOut,
} from './cloudbase'
import type {
  AccessCode,
  AdminIdentity,
  AdminMoment,
  AdminNote,
  MomentMood,
  SpaceDetailResult,
  Overview,
  PageResult,
  Quota,
  Space,
} from './types'

type View = 'overview' | 'codes' | 'spaces'
type IssuedAccessCode = AccessCode & { code: string; copiedOnIssue?: boolean }
type AccessCodeInput = Partial<AccessCode> & { _id?: string; codeId?: string }
type QuotaForm = {
  maxMoments: string
  maxStorageGB: string
  maxMediaItems: string
  maxMediaPerMoment: string
}

const BYTES_PER_GIB = 1024 ** 3
const ADMIN_PAGE_SIZE = 100

type AdminList = 'codes' | 'spaces'
type RefreshScope = Partial<Record<AdminList | 'overview', boolean>>
type ListPage = { consumed: number; total: number; hasMore: boolean }
const EMPTY_PAGE: ListPage = { consumed: 0, total: 0, hasMore: false }

function listPage<T>(result: PageResult<T>, skip = 0): ListPage {
  const rowsRead = Array.isArray(result?.items) ? result.items.length : 0
  const consumed = skip + rowsRead
  const total = Number.isFinite(result?.total) ? Math.max(consumed, result.total) : consumed
  return { consumed, total, hasMore: rowsRead > 0 && (result.hasMore ?? consumed < total) }
}

async function readListDepth<T>(action: 'listAccessCodes' | 'listSpaces', depth: number, isCurrent: () => boolean) {
  const items: T[] = []
  let page = EMPTY_PAGE
  do {
    const result = await callAdmin<PageResult<T>>(action, { skip: page.consumed, limit: ADMIN_PAGE_SIZE })
    page = listPage(result, page.consumed)
    items.push(...result.items)
  } while (isCurrent() && page.hasMore && page.consumed < depth)
  return { items, page }
}

function ListPaging({ page, loaded, matched, label, loading, onMore }: {
  page: ListPage
  loaded: number
  matched?: number
  label: string
  loading: boolean
  onMore: () => void
}) {
  const loadedSummary = `已加载 ${loaded} / ${Math.max(page.total, loaded)}`
  return <div className="list-paging">
    <span role="status">{matched === undefined ? loadedSummary : `匹配 ${matched} 条（${loadedSummary}）`}</span>
    {page.hasMore && <button className="secondary-button" disabled={loading} onClick={onMore} type="button">
      {loading ? '加载中…' : `加载更多${label}`}
    </button>}
  </div>
}

type NoticeTone = 'success' | 'error' | 'warning'
type Notify = (message: string, tone?: NoticeTone) => void

const CODE_STATUSES = ['unused', 'active', 'revoked', 'expired'] as const
const SPACE_STATUSES = ['active', 'suspended', 'revoked', 'expired'] as const

function matchesQuery(query: string, ...fields: (string | null | undefined)[]): boolean {
  return !query || fields.some(field => field?.toLowerCase().includes(query))
}

function ListFilters<T extends string>({ label, placeholder, query, onQuery, status, onStatus, statuses, formatStatus }: {
  label: string
  placeholder: string
  query: string
  onQuery: (query: string) => void
  status: T | 'all'
  onStatus: (status: T | 'all') => void
  statuses: readonly T[]
  formatStatus: (status: T) => string
}) {
  return (
    <div className="list-filters">
      <input type="search" aria-label={`搜索${label}`} placeholder={placeholder} value={query} onChange={event => onQuery(event.target.value)} />
      <div className="filter-pills" role="group" aria-label={`${label}状态`}>
        <button type="button" aria-pressed={status === 'all'} onClick={() => onStatus('all')}>全部</button>
        {statuses.map(option => <button key={option} type="button" aria-pressed={status === option} onClick={() => onStatus(option)}>{formatStatus(option)}</button>)}
      </div>
    </div>
  )
}

const EMPTY_QUOTA = {
  maxMoments: 500,
  maxStorageBytes: BYTES_PER_GIB,
  maxMediaItems: 2000,
  maxMediaPerMoment: 12,
}

function formatDate(value: number | string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('zh-CN', { hour12: false })
}

function formatBytes(value: number): string {
  if (!value) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let size = value
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit += 1
  }
  return `${size >= 10 || unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`
}

function formatCodeStatus(status: AccessCode['status']): string {
  return {
    unused: '未使用',
    active: '已激活',
    revoked: '已撤销',
    expired: '已过期',
  }[status]
}

function normalizeAccessCode(code: AccessCodeInput): AccessCode {
  return {
    ...code,
    // Older admin-api deployments returned _id (or no normalized id at all).
    // Normalize all known shapes at the UI boundary so actions use the real
    // CloudBase document id instead of sending undefined.
    id: String(code.id || code._id || code.codeId || '').trim(),
    status: code.status || 'unused',
    coupleId: code.coupleId ?? null,
    planId: code.planId || 'legacy',
    quota: {
      ...EMPTY_QUOTA,
      ...(code.quota || {}),
    },
    expiresAt: code.expiresAt ?? null,
    createdAt: code.createdAt || 0,
  }
}

const OPTIMISTIC_CODE_WINDOW_MS = 2 * 60 * 1000

function sameAccessCode(left: AccessCode, right: AccessCode): boolean {
  if (left.id && right.id) return left.id === right.id
  return Boolean(
    left.createdAt > 0 &&
      right.createdAt > 0 &&
      left.createdAt === right.createdAt &&
      left.planId === right.planId,
  )
}

function uniqueAccessCodes(items: AccessCode[]): AccessCode[] {
  return items.reduce<AccessCode[]>((result, item) => {
    if (!result.some(existing => sameAccessCode(existing, item))) result.push(item)
    return result
  }, [])
}

function quotaToForm(quota: Quota | null | undefined): QuotaForm {
  const value = quota || EMPTY_QUOTA
  return {
    maxMoments: String(value.maxMoments),
    maxStorageGB: String(value.maxStorageBytes / BYTES_PER_GIB),
    maxMediaItems: String(value.maxMediaItems),
    maxMediaPerMoment: String(value.maxMediaPerMoment),
  }
}

function sameQuota(left: Quota | null | undefined, right: Quota | null | undefined): boolean {
  if (!left || !right) return false
  return (
    left.maxMoments === right.maxMoments &&
    left.maxStorageBytes === right.maxStorageBytes &&
    left.maxMediaItems === right.maxMediaItems &&
    left.maxMediaPerMoment === right.maxMediaPerMoment
  )
}

const LAST_ISSUED_CODE_STORAGE = 'ours-admin:last-issued-code'

function readLastIssuedCode(): IssuedAccessCode | null {
  try {
    const raw = sessionStorage.getItem(LAST_ISSUED_CODE_STORAGE)
    if (!raw) return null
    const parsed = JSON.parse(raw) as IssuedAccessCode
    if (!parsed?.id || !parsed.code) return null
    return normalizeAccessCode(parsed) as IssuedAccessCode
  } catch {
    return null
  }
}

function saveLastIssuedCode(code: IssuedAccessCode | null): void {
  try {
    if (code) sessionStorage.setItem(LAST_ISSUED_CODE_STORAGE, JSON.stringify(code))
    else sessionStorage.removeItem(LAST_ISSUED_CODE_STORAGE)
  } catch {
    // sessionStorage is only a convenience; the server-side code remains unaffected.
  }
}

function formatSpaceStatus(status: Space['status']): string {
  return {
    active: '使用中',
    suspended: '已暂停',
    revoked: '已撤销',
    expired: '已过期',
  }[status]
}

async function copyText(value: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value)
    return true
  } catch {
    return false
  }
}

function LoginScreen({
  onSuccess,
  error,
  identity,
}: {
  onSuccess: (username: string, password: string) => Promise<void>
  error: string
  identity: AdminIdentity | null
}) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!username.trim() || !password) return
    setSubmitting(true)
    try {
      await onSuccess(username.trim(), password)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <main className="auth-shell">
      <section className="auth-card">
        <div className="brand-mark">O</div>
        <p className="eyebrow">OURS / STUDIO</p>
        <h1>欢迎回来</h1>
        <p className="auth-copy">登录管理台，管理授权空间和客户的记录。</p>
        <form onSubmit={submit} className="auth-form">
          <label>
            <span>管理员账号</span>
            <input
              value={username}
              onChange={event => setUsername(event.target.value)}
              placeholder="用户名、邮箱或手机号"
              autoComplete="username"
            />
          </label>
          <label>
            <span>密码</span>
            <input
              value={password}
              onChange={event => setPassword(event.target.value)}
              placeholder="输入密码"
              type="password"
              autoComplete="current-password"
            />
          </label>
          {error && <p className="form-error">{error}</p>}
          {identity && !identity.isAdmin && (
            <div className="setup-hint">
              <strong>当前账号尚未授权</strong>
              <span>请将这个 UID 添加到 CloudBase 的 admins 集合：</span>
              <code>{identity.uid}</code>
            </div>
          )}
          <button className="primary-button" disabled={submitting} type="submit">
            {submitting ? '登录中…' : '进入管理台'}
          </button>
        </form>
        <p className="auth-foot">仅限管理员使用 · Ours</p>
      </section>
    </main>
  )
}

function StatCard({ label, value, hint, accent = '' }: { label: string; value: string; hint: string; accent?: string }) {
  return (
    <article className={`stat-card ${accent}`}>
      <span className="stat-label">{label}</span>
      <strong>{value}</strong>
      <span className="stat-hint">{hint}</span>
    </article>
  )
}

function SpaceSummary({
  space,
  onOpen,
  onDelete,
  deleting = false,
}: {
  space: Space
  onOpen: () => void
  onDelete?: () => void
  deleting?: boolean
}) {
  return (
    <div className="space-row">
      <button className="space-row-main" onClick={onOpen} type="button">
        <div className="space-members">
          <div className="avatar-pair">
            <span>{space.memberA?.nickname?.slice(0, 1) || 'A'}</span>
            <span>{space.memberB?.nickname?.slice(0, 1) || 'B'}</span>
          </div>
          <div>
            <strong>
              {space.memberA?.nickname || '未命名'} <em>&amp;</em> {space.memberB?.nickname || '等待加入'}
            </strong>
            <small>{space.id}</small>
          </div>
        </div>
        <div className="space-row-meta">
          <span className={`status-pill status-${space.status}`}>{formatSpaceStatus(space.status)}</span>
          <span>{space.usage.momentCount} 条动态</span>
          <span>{formatBytes(space.usage.storageBytes)}</span>
          <span className="row-arrow">→</span>
        </div>
      </button>
      {onDelete && <button className="danger-text space-delete" disabled={deleting} onClick={onDelete} type="button">删除</button>}
    </div>
  )
}

const MOMENT_TAG_LABELS = new Map([
  ['daily', '日常'], ['travel', '旅行'], ['rant', '吐槽'], ['food', '美食'],
  ['date', '约会'], ['walk', '散步'], ['festival', '节日'], ['home', '在家'],
  ['milestone', '纪念'], ['mood', '心情'],
])

function PhotoLightbox({ urls, initialIndex, onClose }: {
  urls: string[]
  initialIndex: number
  onClose: () => void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [index, setIndex] = useState(initialIndex)
  const url = urls[index]

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (!dialog.open) dialog.showModal()
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      if (dialog.open) dialog.close()
      document.body.style.overflow = previousOverflow
    }
  }, [])

  function move(step: number) {
    setIndex(current => (current + step + urls.length) % urls.length)
  }

  return (
    <dialog
      ref={dialogRef}
      className="photo-lightbox"
      aria-label="照片预览"
      onCancel={event => { event.preventDefault(); onClose() }}
      onClick={event => { if (event.target === event.currentTarget) onClose() }}
      onKeyDown={event => {
        if (urls.length < 2) return
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault()
          move(event.key === 'ArrowLeft' ? -1 : 1)
        }
      }}
    >
      <div className="photo-lightbox-panel">
        <div className="photo-lightbox-toolbar">
          <span aria-live="polite">{index + 1} / {urls.length}</span>
          <a href={url} target="_blank" rel="noopener noreferrer">查看原图</a>
          <button type="button" onClick={onClose} aria-label="关闭预览">×</button>
        </div>
        <div className="photo-lightbox-stage">
          {urls.length > 1 && <button type="button" onClick={() => move(-1)} aria-label="上一张">‹</button>}
          <img src={url} alt={`动态照片 ${index + 1}`} />
          {urls.length > 1 && <button type="button" onClick={() => move(1)} aria-label="下一张">›</button>}
        </div>
      </div>
    </dialog>
  )
}

const MOOD_LABELS: Record<MomentMood, string> = {
  sunny: '晴', rainy: '小雨', snowy: '落雪', sunset: '晚霞',
  cozy: '慵懒', tipsy: '微醺', heart: '心动', healing: '治愈',
}

function MomentCard({ moment, space }: { moment: AdminMoment; space: Space }) {
  const [preview, setPreview] = useState<{ urls: string[]; initialIndex: number } | null>(null)
  const [failedLives, setFailedLives] = useState(new Map<number, string>())
  const [failedLiveCovers, setFailedLiveCovers] = useState(new Map<number, string>())
  const author = moment.authorRole === 'A' ? space.memberA : space.memberB
  const imageItems = moment.media?.images || []
  const videoItems = moment.media?.videos || []
  const livePhotos = moment.media?.livePhotos || []
  const voiceItems = moment.media?.voices || []
  return (
    <article className="moment-card">
      <div className="moment-meta">
        <span className={`role-dot role-${moment.authorRole}`}>{moment.authorRole}</span>
        <span>{author?.nickname?.trim() || `成员 ${moment.authorRole}`}</span>
        <span>·</span>
        <span>{moment.momentDate || formatDate(moment.createdAt)}</span>
        <span className="moment-kind">{moment.kind === 'system' ? '系统记录' : MOMENT_TAG_LABELS.get(moment.tag || '') ?? (moment.tag || '日常')}</span>
        {moment.mood && MOOD_LABELS[moment.mood] && <span className="moment-kind">{MOOD_LABELS[moment.mood]}</span>}
        {moment.unlockDate && <span className="moment-kind">{moment.capsuleLocked ? '封存至 ' + moment.unlockDate : '时光胶囊 · 已拆封'}</span>}
      </div>
      {moment.content && <p className="moment-content">{moment.content}</p>}
      {moment.location?.name && <p className="moment-location">⌖ {moment.location.name}</p>}
      {imageItems.length > 0 && (
        <div className="media-grid">
          {imageItems.map((item, index) => item.url
            ? <button key={`${item.fileID}-${index}`} className="photo-thumbnail" type="button"
                aria-label={`预览照片 ${index + 1}`}
                onClick={() => setPreview({
                  urls: imageItems.flatMap(image => image.url ? [image.url] : []),
                  initialIndex: imageItems.slice(0, index).filter(image => image.url).length,
                })}>
                <img src={item.url} alt="" loading="lazy" />
              </button>
            : <span key={`${item.fileID}-${index}`} className="empty-card compact">图片暂不可用</span>)}
        </div>
      )}
      {videoItems.length > 0 && (
        <div className="video-list">
          {videoItems.map(item => item.url
            ? <video key={item.fileID} src={item.url} poster={moment.media?.videoCover?.url || undefined} controls playsInline preload="metadata" />
            : <span key={item.fileID} className="empty-card compact">视频暂不可用</span>)}
        </div>
      )}
      {livePhotos.length > 0 && (
        <div className="live-list">
          {livePhotos.map((item, index) => {
            const videoUrl = item.video.url
            const coverUrl = item.cover?.url
            return (
              <div className="live-item" key={`${item.video.fileID || item.cover?.fileID}-${index}`}>
                {videoUrl && failedLives.get(index) !== videoUrl ? (
                  <>
                    <video src={videoUrl} poster={item.cover?.url || undefined} controls playsInline loop preload="metadata" aria-label="实况视频"
                      onError={() => setFailedLives(current => new Map(current).set(index, videoUrl))} />
                    <span className="live-badge">LIVE</span>
                  </>
                ) : coverUrl && failedLiveCovers.get(index) !== coverUrl ? (
                  <img src={coverUrl} alt="实况封面" loading="lazy"
                    onError={() => setFailedLiveCovers(current => new Map(current).set(index, coverUrl))} />
                ) : <span className="empty-card compact">实况暂不可用</span>}
              </div>
            )
          })}
        </div>
      )}
      {voiceItems.length > 0 && (
        <div className="voice-list">
          {voiceItems.map(item => {
            const label = item.duration > 0 ? `语音 · ${item.duration}″` : '语音'
            return item.url ? (
              <div className="voice-item" key={item.fileID}>
                <span>{label}</span>
                <audio src={item.url} controls preload="metadata" aria-label={label} />
              </div>
            ) : <span key={item.fileID} className="empty-card compact">语音暂不可用</span>
          })}
        </div>
      )}
      {preview && <PhotoLightbox {...preview} onClose={() => setPreview(null)} />}
    </article>
  )
}

function SpaceRecords({ space, detail, error, onRetry }: {
  space: Space
  detail?: SpaceDetailResult
  error?: string
  onRetry: () => void
}) {
  const [notesOpen, setNotesOpen] = useState(false)
  const [notes, setNotes] = useState<AdminNote[]>()
  const [notesError, setNotesError] = useState('')
  const [retry, setRetry] = useState(0)
  const { wishCounts, loverNoteCount, pickCounts } = detail ?? {}

  useEffect(() => {
    if (!notesOpen || notes) return
    let active = true
    callAdmin<AdminNote[]>('listRecords', { coupleId: space.id, collection: 'notes' }).then(items => {
      if (active) setNotes(items)
    }).catch(error => {
      if (active) setNotesError(describeError(error))
    })
    return () => { active = false }
  }, [space.id, notesOpen, notes, retry])

  const nameFor = (role: 'A' | 'B') => (role === 'A' ? space.memberA : space.memberB)?.nickname || '成员 ' + role
  return (
    <div className="detail-grid">
      <article className="detail-card">
        <div className="section-title"><span>双人心愿</span></div>
        {error ? <>
          <p className="form-error" role="alert">{error}</p>
          <button className="secondary-button" type="button" onClick={onRetry}>重试</button>
        </> : !detail ? <p role="status">正在读取空间统计…</p> :
          wishCounts && <p>已实现 <strong>{wishCounts.done} / {wishCounts.total}</strong></p>}
      </article>
      <article className="detail-card">
        <div className="section-title"><span>偏爱手账</span></div>
        <p><strong>{loverNoteCount ?? '—'}</strong>{loverNoteCount !== undefined && ' 条'}</p>
      </article>
      <article className="detail-card">
        <div className="section-title"><span>今日签筒{pickCounts && `（含 ${pickCounts.photoCount} 张照片）`}</span></div>
        <p><strong>{pickCounts?.total ?? '—'}</strong>{pickCounts && ' 项'}</p>
      </article>
      <article className="detail-card">
        <div className="section-title">
          <span>小纸条记录</span>
          <button className="text-button" type="button" aria-expanded={notesOpen} onClick={() => {
            setNotesError('')
            setNotesOpen(open => !open)
          }}>{notesOpen ? '收起' : '展开'}</button>
        </div>
        {notesOpen && (notesError ? (
          <>
            <p className="form-error" role="alert">{notesError}</p>
            <button className="secondary-button" type="button" onClick={() => { setNotesError(''); setRetry(value => value + 1) }}>重试</button>
          </>
        ) : !notes ? <p role="status">正在读取小纸条…</p> : notes.length === 0 ? <p>还没有小纸条。</p> : (
          <ul>
            {notes.map(note => <li key={note.id}>
              <small>{nameFor(note.fromRole)} → {nameFor(note.toRole)} · {formatDate(note.createdAt)} · {note.readAt ? '已读' : '未读'}</small>
              <p className="moment-content">{note.content}</p>
            </li>)}
          </ul>
        ))}
      </article>
    </div>
  )
}

function SpaceDetail({
  space,
  refreshVersion,
  onBack,
  onResume,
  onQuotaSaved,
  isSessionCurrent,
  onDelete,
  onNotice,
  deleting,
}: {
  space: Space
  refreshVersion: number
  onBack: () => void
  onResume: () => Promise<void>
  onQuotaSaved: (updatedSpace: Space, licenseSynced?: boolean) => Promise<void>
  isSessionCurrent: () => boolean
  onDelete: () => void
  onNotice: Notify
  deleting: boolean
}) {
  const [moments, setMoments] = useState<AdminMoment[]>([])
  const [total, setTotal] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [momentsError, setMomentsError] = useState('')
  const [quotaError, setQuotaError] = useState('')
  const [resumeError, setResumeError] = useState('')
  const [editingQuota, setEditingQuota] = useState(false)
  const [savingQuota, setSavingQuota] = useState(false)
  const [quotaForm, setQuotaForm] = useState<QuotaForm>(() => quotaToForm(space.quota))
  const [recordsRetry, setRecordsRetry] = useState(0)
  const [recordsResult, setRecordsResult] = useState<{ key: string; detail?: SpaceDetailResult; error?: string }>()
  const recordsKey = `${refreshVersion}:${recordsRetry}`
  const records = recordsResult?.key === recordsKey ? recordsResult : undefined
  const usage = records?.detail?.space.usage ?? space.usage

  useEffect(() => {
    let active = true
    callAdmin<SpaceDetailResult>('getSpaceDetail', { coupleId: space.id }).then(detail => {
      if (active) setRecordsResult({ key: recordsKey, detail })
    }).catch(error => {
      if (active) setRecordsResult({ key: recordsKey, error: describeError(error) })
    })
    return () => { active = false }
  }, [space.id, recordsKey])

  const requestIdRef = useRef(0)
  const momentsConsumed = useRef(0)
  const resumingRef = useRef(false)
  const [resuming, setResuming] = useState(false)

  async function load(reset = true) {
    const requestId = ++requestIdRef.current
    if (reset) setLoading(true)
    else setLoadingMore(true)
    const skip = reset ? 0 : momentsConsumed.current
    setMomentsError('')
    try {
      const result = await callAdmin<PageResult<AdminMoment>>('listMoments', {
        coupleId: space.id,
        skip,
        limit: 20,
      })
      if (requestId !== requestIdRef.current) return
      const page = listPage(result, skip)
      momentsConsumed.current = page.consumed
      setMoments(current => [...new Map((reset ? result.items : [...current, ...result.items])
        .map(moment => [moment.id, moment])).values()])
      setTotal(page.total)
      setHasMore(page.hasMore)
    } catch (err) {
      if (requestId === requestIdRef.current) setMomentsError(describeError(err))
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false)
        setLoadingMore(false)
      }
    }
  }

  useEffect(() => {
    void load()
    return () => { requestIdRef.current++ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [space.id])

  useEffect(() => {
    if (!editingQuota) setQuotaForm(quotaToForm(space.quota))
  }, [editingQuota, space.id, space.quota])

  async function resume() {
    if (!isSessionCurrent() || resumingRef.current || deleting) return
    resumingRef.current = true
    setResuming(true)
    setResumeError('')
    try {
      await callAdmin('resumeSpace', { coupleId: space.id })
      if (!isSessionCurrent()) return
      onNotice('空间已恢复')
      await onResume()
    } catch (err) {
      if (!isSessionCurrent()) return
      const message = describeError(err)
      setResumeError(message)
      onNotice(message, 'error')
    } finally {
      resumingRef.current = false
      setResuming(false)
    }
  }

  function beginEditQuota() {
    setQuotaForm(quotaToForm(space.quota))
    setQuotaError('')
    setEditingQuota(true)
  }

  async function saveQuota() {
    if (!isSessionCurrent()) return
    const maxMoments = Number(quotaForm.maxMoments)
    const maxStorageBytes = Math.round(Number(quotaForm.maxStorageGB) * BYTES_PER_GIB)
    const maxMediaItems = Number(quotaForm.maxMediaItems)
    const maxMediaPerMoment = Number(quotaForm.maxMediaPerMoment)
    if (!Number.isInteger(maxMoments) || maxMoments < 1) {
      setQuotaError('动态上限必须是大于 0 的整数')
      return
    }
    if (!Number.isSafeInteger(maxStorageBytes) || maxStorageBytes < 1) {
      setQuotaError('存储上限必须是大于 0 的数字')
      return
    }
    if (!Number.isInteger(maxMediaItems) || maxMediaItems < 1) {
      setQuotaError('媒体文件上限必须是大于 0 的整数')
      return
    }
    if (!Number.isInteger(maxMediaPerMoment) || maxMediaPerMoment < 1) {
      setQuotaError('单条动态媒体上限必须是大于 0 的整数')
      return
    }

    const quota: Quota = {
      maxMoments,
      maxStorageBytes,
      maxMediaItems,
      maxMediaPerMoment,
    }
    const warnings: string[] = []
    if (quota.maxMoments < usage.momentCount) warnings.push(`动态当前已使用 ${usage.momentCount} 条`)
    if (quota.maxMediaItems < usage.mediaItems) warnings.push(`媒体当前已使用 ${usage.mediaItems} 个`)
    if (quota.maxStorageBytes < usage.storageBytes) warnings.push(`存储当前已使用 ${formatBytes(usage.storageBytes)}`)
    if (warnings.length > 0 && !window.confirm(`新的额度低于当前用量：\n${warnings.join('\n')}\n\n已有内容不会被删除，但后续新增会受到限制。仍要保存吗？`)) return

    setSavingQuota(true)
    setQuotaError('')
    try {
      const result = await callAdmin<{ quota: Quota; space?: Space; verified?: boolean; licenseSynced?: boolean }>('updateSpaceQuota', { coupleId: space.id, quota })
      if (!isSessionCurrent()) return
      // 只有后端回读到最新空间文档才允许提示成功，避免页面暂时显示新值、刷新后又回退。
      if (result.space?.id !== space.id || !sameQuota(result.space.quota, quota) || result.verified === false) {
        throw new Error('管理台后端尚未返回已落库的新额度，请先部署最新 admin-api')
      }
      onNotice('空间额度已更新并确认落库，后续操作立即按新额度校验')
      await onQuotaSaved(result.space, result.licenseSynced)
      if (isSessionCurrent()) setEditingQuota(false)
    } catch (err) {
      if (isSessionCurrent()) setQuotaError(`保存额度失败：${describeError(err)}`)
    } finally {
      setSavingQuota(false)
    }
  }

  return (
    <section className="detail-view">
      <button className="back-button" onClick={onBack} type="button">← 返回空间列表</button>
      <div className="detail-heading">
        <div>
          <p className="eyebrow">SPACE DETAIL</p>
          <h2>{space.memberA?.nickname || '成员 A'} <em>&amp;</em> {space.memberB?.nickname || '等待加入'}</h2>
          <div className="space-id-line">
            <code>{space.id}</code>
            <button className="secondary-button copy-id-button" type="button" onClick={async () => {
              const copied = await copyText(space.id)
              onNotice(copied ? 'Space ID 已复制' : '复制失败，请选中 Space ID 手动复制', copied ? 'success' : 'error')
            }}>复制 Space ID</button>
          </div>
          <p className="muted">创建于 {formatDate(space.createdAt)}</p>
        </div>
        <div className="detail-actions">
          <span className={`status-pill status-${space.status}`}>{formatSpaceStatus(space.status)}</span>
          {space.status === 'suspended' && (!space.expiresAt || space.expiresAt > Date.now()) && <button className="secondary-button" disabled={resuming || deleting} onClick={() => void resume()} type="button">{resuming ? '正在恢复…' : '恢复空间'}</button>}
          <button className="danger-button" disabled={deleting || resuming} onClick={onDelete} type="button">删除空间</button>
        </div>
      </div>

      {resumeError && <p className="form-error inline-error">{resumeError}</p>}
      <div className="detail-grid">
        <article className="detail-card member-card">
          <div className="section-title"><span>空间成员</span><small>最多 2 人</small></div>
          <div className="member-list">
            {[space.memberA, space.memberB].map((member, index) => (
              <div className="member-item" key={member?.openid || index}>
                <div className="member-avatar">{member?.nickname?.slice(0, 1) || (index === 0 ? 'A' : 'B')}</div>
                <div><strong>{member?.nickname || '尚未加入'}</strong><small>{member?.openid || '—'}</small></div>
                <span>{index === 0 ? '成员 A' : '成员 B'}</span>
              </div>
            ))}
          </div>
        </article>
        <article className="detail-card">
          <div className="section-title"><div><span>授权与资源</span><small>{space.planId}</small></div>{!editingQuota && <button className="text-button" onClick={beginEditQuota} type="button">编辑额度</button>}</div>
          {editingQuota ? (
            <div className="quota-editor">
              <div className="quota-editor-fields">
                <label><span>动态上限</span><input min="1" type="number" value={quotaForm.maxMoments} onChange={event => setQuotaForm(current => ({ ...current, maxMoments: event.target.value }))} /></label>
                <label><span>存储上限（GB）</span><input min={1 / BYTES_PER_GIB} step="any" type="number" value={quotaForm.maxStorageGB} onChange={event => setQuotaForm(current => ({ ...current, maxStorageGB: event.target.value }))} /></label>
                <label><span>媒体文件上限</span><input min="1" type="number" value={quotaForm.maxMediaItems} onChange={event => setQuotaForm(current => ({ ...current, maxMediaItems: event.target.value }))} /></label>
                <label><span>单条动态媒体上限</span><input min="1" type="number" value={quotaForm.maxMediaPerMoment} onChange={event => setQuotaForm(current => ({ ...current, maxMediaPerMoment: event.target.value }))} /></label>
              </div>
              <p className="quota-editor-hint">降低上限不会删除已有内容，但会限制后续新增；保存后立即生效。</p>
              {quotaError && <p className="form-error quota-editor-error">{quotaError}</p>}
              <div className="quota-editor-actions"><button className="secondary-button" disabled={savingQuota} onClick={() => { setEditingQuota(false); setQuotaError('') }} type="button">取消</button><button className="primary-button" disabled={savingQuota} onClick={() => void saveQuota()} type="button">{savingQuota ? '保存中…' : '保存额度'}</button></div>
            </div>
          ) : (
            <div className="quota-list">
              <div><span>动态</span><strong>{usage.momentCount} / {space.quota?.maxMoments ?? '∞'}</strong></div>
              <div><span>媒体文件</span><strong>{usage.mediaItems} / {space.quota?.maxMediaItems ?? '∞'}</strong></div>
              <div><span>单条动态媒体</span><strong>最多 {space.quota?.maxMediaPerMoment ?? '∞'} 个</strong></div>
              <div><span>存储空间</span><strong>{formatBytes(usage.storageBytes)} / {space.quota ? formatBytes(space.quota.maxStorageBytes) : '∞'}</strong></div>
              <div><span>到期时间</span><strong>{space.expiresAt ? formatDate(space.expiresAt) : '长期'}</strong></div>
            </div>
          )}
        </article>
      </div>

      <SpaceRecords
        key={refreshVersion}
        space={space}
        detail={records?.detail}
        error={records?.error}
        onRetry={() => setRecordsRetry(value => value + 1)}
      />

      <div className="content-heading">
        <div><p className="eyebrow">PRIVATE MEMORIES</p><h3>全部动态与照片 <small>{total} 条</small></h3></div>
        <button className="secondary-button" disabled={loading || loadingMore} onClick={() => void load()} type="button">刷新</button>
      </div>
      {momentsError && <p className="form-error inline-error">{momentsError}</p>}
      {loading ? <div className="loading-card">正在读取这个空间的记录…</div> : moments.length === 0 ? <div className="empty-card">这个空间还没有动态。</div> : (
        <div className="moments-list">
          {moments.map(moment => <MomentCard key={moment.id} moment={moment} space={space} />)}
          {hasMore && <button className="load-more" disabled={loadingMore} onClick={() => void load(false)} type="button">{loadingMore ? '加载中…' : '加载更多'}</button>}
        </div>
      )}
    </section>
  )
}

export default function App() {
  const [authenticated, setAuthenticated] = useState(false)
  const [checking, setChecking] = useState(true)
  const [identity, setIdentity] = useState<AdminIdentity | null>(null)
  const [authError, setAuthError] = useState('')
  const [view, setView] = useState<View>('overview')
  const [overview, setOverview] = useState<Overview | null>(null)
  const [codes, setCodes] = useState<AccessCode[]>([])
  const [spaces, setSpaces] = useState<Space[]>([])
  const [listPages, setListPages] = useState({ codes: EMPTY_PAGE, spaces: EMPTY_PAGE })
  const listPagesRef = useRef(listPages)
  const { codes: codePage, spaces: spacePage } = listPages
  const [loadingPages, setLoadingPages] = useState<AdminList[]>([])
  const pageReads = useRef(new Map<AdminList, symbol>())
  const refreshRevision = useRef(0)
  const [selectedSpace, setSelectedSpace] = useState<Space | null>(null)
  const [lastIssuedCode, setLastIssuedCode] = useState<IssuedAccessCode | null>(() => readLastIssuedCode())
  const lastIssuedCodeRef = useRef(lastIssuedCode)
  const sessionRevision = useRef(0)
  const signedOutRef = useRef(false)
  const [notice, setNotice] = useState<{ message: string; tone: NoticeTone } | null>(null)
  const [codeQuery, setCodeQuery] = useState('')
  const [spaceQuery, setSpaceQuery] = useState('')
  const [codeStatus, setCodeStatus] = useState<AccessCode['status'] | 'all'>('all')
  const [spaceStatus, setSpaceStatus] = useState<Space['status'] | 'all'>('all')
  const [loading, setLoading] = useState(false)
  const creatingCodeRef = useRef(false)
  const mutationRef = useRef(false)
  const [mutating, setMutating] = useState(false)
  const [codeForm, setCodeForm] = useState({
    planId: 'basic',
    maxMoments: String(EMPTY_QUOTA.maxMoments),
    maxStorageGB: '1',
    maxMediaItems: String(EMPTY_QUOTA.maxMediaItems),
    maxMediaPerMoment: String(EMPTY_QUOTA.maxMediaPerMoment),
    expiresAt: '',
  })

  useEffect(() => {
    let mounted = true
    void (async () => {
      try {
        if (!(await hasLoginSession())) return
        const result = await callAdmin<AdminIdentity>('identity')
        if (!mounted) return
        setIdentity(result)
        if (result.isAdmin) setAuthenticated(true)
      } catch {
        // A missing or expired browser session simply shows the login page.
      } finally {
        if (mounted) setChecking(false)
      }
    })()
    return () => { mounted = false }
  }, [])

  useEffect(() => {
    if (!notice) return undefined
    const timer = window.setTimeout(() => setNotice(null), notice.tone === 'success' ? 2600 : 4500)
    return () => window.clearTimeout(timer)
  }, [notice])

  const notify: Notify = (message, tone = 'success') => setNotice({ message, tone })

  function updateLastIssuedCode(code: IssuedAccessCode | null, expectedId?: string) {
    const cur = lastIssuedCodeRef.current
    if (expectedId !== undefined && cur?.id !== expectedId) return
    lastIssuedCodeRef.current = code
    setLastIssuedCode(code)
    saveLastIssuedCode(code)
  }

  async function login(username: string, password: string) {
    try {
      await signIn(username, password)
      const result = await callAdmin<AdminIdentity>('identity')
      setIdentity(result)
      if (!result.isAdmin) {
        setAuthError('账号登录成功，但尚未获得管理台权限')
        return
      }
      setAuthError('')
      signedOutRef.current = false
      setAuthenticated(true)
    } catch (err) {
      setAuthError(describeError(err))
    }
  }

  function updateListPages(pages: Partial<Record<AdminList, ListPage>>) {
    listPagesRef.current = { ...listPagesRef.current, ...pages }
    setListPages(listPagesRef.current)
  }

  async function logout() {
    if (signedOutRef.current) return
    signedOutRef.current = true
    sessionRevision.current += 1
    mutationRef.current = false
    setMutating(false)
    refreshRevision.current += 1
    pageReads.current.clear()
    updateLastIssuedCode(null)
    try {
      await signOut()
    } catch (err) {
      setAuthError(`退出登录失败：${describeError(err)}`)
    } finally {
      setLoadingPages([])
      updateListPages({ codes: EMPTY_PAGE, spaces: EMPTY_PAGE })
      setCodes([])
      setSpaces([])
      setSelectedSpace(null)
      setOverview(null)
      setNotice(null)
      setCodeQuery('')
      setSpaceQuery('')
      setCodeStatus('all')
      setSpaceStatus('all')
      setLoading(false)
      setAuthenticated(false)
      setIdentity(null)
    }
  }

  async function loadMore(list: AdminList) {
    const page = listPagesRef.current[list]
    if (signedOutRef.current || loading || mutationRef.current || !page.hasMore || pageReads.current.has(list)) return
    const token = Symbol()
    pageReads.current.set(list, token)
    setLoadingPages(current => [...current, list])
    const isCurrent = () => pageReads.current.get(list) === token
    const query = { skip: page.consumed, limit: ADMIN_PAGE_SIZE }
    try {
      if (list === 'codes') {
        const result = await callAdmin<PageResult<AccessCode>>('listAccessCodes', query)
        if (!isCurrent()) return
        const incoming = result.items.map(normalizeAccessCode)
        setCodes(current => uniqueAccessCodes([...current, ...incoming]))
        updateListPages({ codes: listPage(result, query.skip) })
      } else {
        const result = await callAdmin<PageResult<Space>>('listSpaces', query)
        if (!isCurrent()) return
        setSpaces(current => [...new Map([...current, ...result.items].map(item => [item.id, item])).values()])
        updateListPages({ spaces: listPage(result, query.skip) })
      }
    } catch (err) {
      if (isCurrent()) notify(describeError(err), 'error')
    } finally {
      if (isCurrent()) {
        pageReads.current.delete(list)
        setLoadingPages(current => current.filter(item => item !== list))
      }
    }
  }

  const session = sessionRevision.current
  const isSessionCurrent = () => !signedOutRef.current && session === sessionRevision.current

  async function refreshScope(scope: RefreshScope, resumedSpaceId?: string) {
    if (!isSessionCurrent()) return
    const revision = ++refreshRevision.current
    const isCurrent = () => isSessionCurrent() && revision === refreshRevision.current
    const { codes: previousCodePage, spaces: previousSpacePage } = listPagesRef.current
    pageReads.current.clear()
    setLoadingPages([])
    setLoading(true)
    try {
      const results = await Promise.allSettled([
        scope.overview ? callAdmin<Overview>('overview') : undefined,
        scope.codes ? readListDepth<AccessCode>('listAccessCodes', previousCodePage.consumed, isCurrent) : undefined,
        scope.spaces ? readListDepth<Space>('listSpaces', previousSpacePage.consumed, isCurrent) : undefined,
      ])
      if (!isCurrent()) return
      const errors: string[] = []
      const [overviewResult, codesResult, spacesResult] = results

      if (overviewResult.status === 'fulfilled' && overviewResult.value) {
        setOverview(overviewResult.value)
      } else if (overviewResult.status === 'rejected') {
        errors.push(`概览：${describeError(overviewResult.reason)}`)
      }

      if (codesResult.status === 'fulfilled' && codesResult.value) {
        // 兼容旧版邀请码记录，避免缺少 quota 时渲染阶段报错导致白屏。
        const fetchedCodes = codesResult.value.items.map(normalizeAccessCode)
        // 刚生成的邀请码可能还在 CloudBase 的最终一致性窗口内；只在两分钟内保留
        // 这条本地结果，并按文档 id/创建时间去重，避免“本地一条 + 接口一条”。
        const recentCode = lastIssuedCodeRef.current
        const recentAge = recentCode?.createdAt ? Date.now() - recentCode.createdAt : Number.POSITIVE_INFINITY
        const recentIsFresh = Boolean(
          recentCode &&
            recentCode.id &&
            recentCode.createdAt > 0 &&
            recentAge >= -OPTIMISTIC_CODE_WINDOW_MS &&
            recentAge <= OPTIMISTIC_CODE_WINDOW_MS,
        )
        const mergedCodes = recentIsFresh && recentCode && !fetchedCodes.some(code => sameAccessCode(code, recentCode))
          ? [normalizeAccessCode(recentCode), ...fetchedCodes]
          : fetchedCodes
        setCodes(uniqueAccessCodes(mergedCodes))
        updateListPages({ codes: codesResult.value.page })
        if (recentCode?.copiedOnIssue && !recentIsFresh) {
          updateLastIssuedCode(null, recentCode.id)
        }
      } else if (codesResult.status === 'rejected') {
        errors.push(`邀请码：${describeError(codesResult.reason)}`)
      }

      if (spacesResult.status === 'fulfilled' && spacesResult.value) {
        const refreshedSpaces = [...new Map(spacesResult.value.items.map(space => [space.id,
          space.id === resumedSpaceId ? { ...space, status: 'active' as const } : space,
        ])).values()]
        setSpaces(refreshedSpaces)
        setSelectedSpace(current => current ? refreshedSpaces.find(space => space.id === current.id) ?? current : current)
        updateListPages({ spaces: spacesResult.value.page })
      } else if (spacesResult.status === 'rejected') {
        errors.push(`空间：${describeError(spacesResult.reason)}`)
      }

      if (errors.length > 0) notify(`部分数据同步失败：${errors.join('；')}`, 'error')
    } catch (err) {
      if (isCurrent()) notify(describeError(err), 'error')
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }

  function refreshAll() {
    return refreshScope({ overview: true, codes: true, spaces: true })
  }

  useEffect(() => {
    if (authenticated) void refreshAll()
  }, [authenticated])

  async function createCode(event: FormEvent) {
    event.preventDefault()
    // setLoading 更新不是同步的，快速连续点击可能在同一轮渲染内触发两次提交；
    // 用 ref 在请求发出前就锁住按钮，确保一次点击最多创建一条记录。
    if (signedOutRef.current || creatingCodeRef.current || mutationRef.current) return
    const session = sessionRevision.current
    creatingCodeRef.current = true
    setLoading(true)
    try {
      const quota = {
        maxMoments: Number(codeForm.maxMoments),
        maxStorageBytes: Math.round(Number(codeForm.maxStorageGB) * BYTES_PER_GIB),
        maxMediaItems: Number(codeForm.maxMediaItems),
        maxMediaPerMoment: Number(codeForm.maxMediaPerMoment),
      }
      if (Object.values(quota).some(value => !Number.isSafeInteger(value) || value < 1)) {
        throw new Error('所有额度必须是大于 0 的整数，存储额度按字节计算')
      }
      const expiresAt = codeForm.expiresAt ? new Date(`${codeForm.expiresAt}T23:59:59.999`).getTime() : null
      if (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt < Date.now())) {
        throw new Error('授权到期日不得早于今天')
      }
      const result = await callAdmin<{
        id: string
        code: string
        status: AccessCode['status']
        planId: string
        quota: AccessCode['quota']
        expiresAt: number | null
        createdAt: number
      }>('createAccessCode', {
        planId: codeForm.planId,
        ...quota,
        expiresAt,
      })
      if (session !== sessionRevision.current) return
      const copyResult = copyText(result.code)
      const createdCode = normalizeAccessCode({
        id: result.id,
        status: result.status || 'unused',
        coupleId: null,
        planId: result.planId || codeForm.planId,
        quota: result.quota || quota,
        expiresAt: result.expiresAt ?? null,
        createdAt: result.createdAt || Date.now(),
      })
      const issuedCode = { ...createdCode, code: result.code }
      updateLastIssuedCode(issuedCode)
      // 先把服务器返回的完整结果放进列表，再做后台同步；即使统计接口暂时失败，
      // 用户也能立即看到并复制这条刚刚生成的邀请码。
      setCodes(previous => [createdCode, ...previous.filter(code => code.id !== createdCode.id)])
      const copied = await copyResult
      if (session !== sessionRevision.current) return
      if (copied) updateLastIssuedCode({ ...issuedCode, copiedOnIssue: true }, issuedCode.id)
      notify(copied ? '邀请码已生成并复制' : '已生成邀请码，请手动复制')
      void refreshScope({ overview: true, codes: true })
    } catch (err) {
      if (session === sessionRevision.current) {
        setLoading(false)
        notify(describeError(err), 'error')
      }
    } finally {
      creatingCodeRef.current = false
    }
  }

  async function revokeCode(code: AccessCode) {
    if (signedOutRef.current || mutationRef.current || creatingCodeRef.current || loading || pageReads.current.has('codes')) return
    const id = String(code.id || '').trim()
    if (!id) {
      notify('这条邀请码记录缺少数据库 ID，请先重新部署 admin-api 后刷新页面', 'error')
      return
    }
    if (!window.confirm(`确定撤销 ${code.id} 对应的邀请码吗？已激活的空间也会暂停。`)) return
    const session = sessionRevision.current
    mutationRef.current = true
    setMutating(true)
    try {
      const result = await callAdmin<{ coupleId: string | null }>('revokeAccessCode', { id })
      if (signedOutRef.current || session !== sessionRevision.current) return
      updateLastIssuedCode(null, id)
      if (result.coupleId) updateSpace({ id: result.coupleId, status: 'suspended' })
      notify('邀请码已撤销')
      await refreshScope({ overview: true, codes: true })
    } catch (err) {
      if (!signedOutRef.current && session === sessionRevision.current) notify(describeError(err), 'error')
    } finally {
      if (session === sessionRevision.current) {
        mutationRef.current = false
        setMutating(false)
      }
    }
  }

  async function deleteCode(code: AccessCode) {
    if (signedOutRef.current || mutationRef.current || creatingCodeRef.current || loading || pageReads.current.has('codes')) return
    const id = String(code.id || '').trim()
    if (!id) {
      notify('这条邀请码记录缺少数据库 ID，请先重新部署 admin-api 后刷新页面', 'error')
      return
    }
    if (!window.confirm(`确定永久删除未兑换的邀请码 ${id} 吗？删除后不能恢复。`)) return
    const session = sessionRevision.current
    mutationRef.current = true
    setMutating(true)
    try {
      await callAdmin('deleteAccessCode', { id })
      if (session !== sessionRevision.current) return
      setCodes(previous => previous.filter(item => item.id !== id))
      const page = listPagesRef.current.codes
      const consumed = Math.max(0, page.consumed - 1)
      const total = Math.max(0, page.total - 1)
      updateListPages({ codes: { consumed, total, hasMore: page.hasMore && consumed < total } })
      updateLastIssuedCode(null, id)
      notify('邀请码已删除')
      await refreshScope({ overview: true, codes: true })
    } catch (err) {
      if (session === sessionRevision.current) notify(describeError(err), 'error')
    } finally {
      if (session === sessionRevision.current) {
        mutationRef.current = false
        setMutating(false)
      }
    }
  }

  async function deleteSpace(space: Space) {
    if (signedOutRef.current || mutationRef.current || loading || pageReads.current.has('spaces')) return
    const name = `${space.memberA?.nickname || '成员 A'} & ${space.memberB?.nickname || '等待加入'}`
    if (!window.confirm(`确定删除「${name}」这个空间吗？\n\n这会永久删除空间内的动态、照片、评论、签到、小纸条、心愿、纪念日、偏爱手账、今日签筒及签筒照片，以及授权记录，不能恢复。`)) return
    const session = sessionRevision.current
    mutationRef.current = true
    setMutating(true)
    // 空间删除会移除关联邀请码，废弃可能带回旧记录的分页请求。
    if (pageReads.current.delete('codes')) {
      setLoadingPages(current => current.filter(list => list !== 'codes'))
    }
    try {
      const result = await callAdmin<{ deletedRecords: number; deletedFiles: number; failedFiles: number; partial?: boolean }>('deleteSpace', {
        coupleId: space.id,
      })
      if (session !== sessionRevision.current) return
      if (space.licenseId) updateLastIssuedCode(null, space.licenseId)
      const isLinkedCode = (code: AccessCode) => code.id === space.licenseId || code.coupleId === space.id
      const removedCodes = codes.filter(isLinkedCode).length
      const refreshCodes = removedCodes > 0 || listPagesRef.current.codes.hasMore
      if (removedCodes) {
        setCodes(current => current.filter(code => !isLinkedCode(code)))
        const page = listPagesRef.current.codes
        const consumed = Math.max(0, page.consumed - removedCodes)
        const total = Math.max(0, page.total - removedCodes)
        updateListPages({ codes: { consumed, total, hasMore: page.hasMore && consumed < total } })
      }
      const partial = Boolean(result.partial || result.failedFiles > 0)
      if (partial) {
        setSelectedSpace(current => current?.id === space.id ? { ...current, status: 'revoked' } : current)
        setSpaces(previous => previous.map(item => item.id === space.id ? { ...item, status: 'revoked' } : item))
        notify(`空间记录已清理，仍有 ${result.failedFiles} 个媒体文件待清理，可再次执行删除`, 'warning')
      } else {
        setSelectedSpace(current => current?.id === space.id ? null : current)
        setSpaces(previous => previous.filter(item => item.id !== space.id))
        const page = listPagesRef.current.spaces
        const consumed = Math.max(0, page.consumed - 1)
        const total = Math.max(0, page.total - 1)
        updateListPages({ spaces: { consumed, total, hasMore: page.hasMore && consumed < total } })
        notify('空间及其数据已删除')
      }
      await refreshScope({ overview: true, spaces: !partial, codes: refreshCodes })
    } catch (err) {
      if (session === sessionRevision.current) notify(describeError(err), 'error')
    } finally {
      if (session === sessionRevision.current) {
        mutationRef.current = false
        setMutating(false)
      }
    }
  }

  function updateSpace(patch: Partial<Space> & Pick<Space, 'id'>) {
    setSpaces(current => current.map(space => space.id === patch.id ? { ...space, ...patch } : space))
    setSelectedSpace(current => current?.id === patch.id ? { ...current, ...patch } : current)
  }

  async function onSpaceResumed(space: Space) {
    updateSpace({ id: space.id, status: 'active' })
    if (space.licenseId) {
      setCodes(current => current.map(code => code.id === space.licenseId ? { ...code, status: 'active' } : code))
    }
    await refreshScope({ overview: true, spaces: true }, space.id)
  }

  async function onSpaceQuotaSaved(space: Space, licenseSynced?: boolean) {
    const { id, quota, usage, licenseId } = space
    updateSpace({ id, quota, usage })
    if (licenseSynced && licenseId && quota) {
      setCodes(current => current.map(code => code.id === licenseId ? { ...code, quota } : code))
    }
    await refreshScope({ overview: true })
  }

  const codeKeyword = codeQuery.trim().toLowerCase()
  const spaceKeyword = spaceQuery.trim().toLowerCase()
  const filteredCodes = codes.filter(code =>
    (codeStatus === 'all' || code.status === codeStatus) &&
    matchesQuery(codeKeyword, code.id, code.planId, code.coupleId, lastIssuedCode?.id === code.id ? lastIssuedCode.code : undefined),
  )
  const filteredSpaces = spaces.filter(space =>
    (spaceStatus === 'all' || space.status === spaceStatus) &&
    matchesQuery(spaceKeyword, space.id, space.planId, space.memberA?.nickname, space.memberB?.nickname),
  )

  const activeSpaceCount = overview?.activeSpaces ?? spaces.filter(space => space.status === 'active').length
  const activeSpaceHint = `${overview?.activeSpaces === undefined && spacePage.hasMore ? '已加载 ' : ''}${activeSpaceCount} 个正在使用`
  const unusedCodeCount = codes.filter(code => code.status === 'unused').length

  if (checking) return <div className="loading-screen">正在连接管理台…</div>
  if (!authenticated) return <LoginScreen onSuccess={login} error={authError} identity={identity} />

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="side-brand"><span className="brand-mark small">O</span><div><strong>Ours</strong><small>Studio</small></div></div>
        <nav className="side-nav">
          <button className={view === 'overview' ? 'active' : ''} onClick={() => { setView('overview'); setSelectedSpace(null) }} type="button"><span>⌂</span>概览</button>
          <button className={view === 'codes' ? 'active' : ''} onClick={() => { setView('codes'); setSelectedSpace(null) }} type="button"><span>✦</span>邀请码</button>
          <button className={view === 'spaces' ? 'active' : ''} onClick={() => { setView('spaces'); setSelectedSpace(null) }} type="button"><span>♡</span>双人空间</button>
        </nav>
        <div className="side-bottom">
          <div className="admin-chip"><span>{identity?.uid?.slice(0, 1).toUpperCase() || 'A'}</span><div><strong>管理员</strong><small>{identity?.uid?.slice(0, 14) || '当前账号'}</small></div></div>
          <button className="logout-button" onClick={() => void logout()} type="button">退出登录</button>
        </div>
      </aside>
      <main className="main-content">
        <header className="topbar">
          <div><p className="eyebrow">{view === 'overview' ? 'OURS STUDIO' : view === 'codes' ? 'ACCESS CONTROL' : 'PRIVATE SPACES'}</p><h1>{view === 'overview' ? '管理台' : view === 'codes' ? '邀请码' : '双人空间'}</h1></div>
          <button className="refresh-button" disabled={loading || mutating} onClick={() => void refreshAll()} type="button">↻ {loading ? '同步中' : '刷新数据'}</button>
        </header>

        {view === 'overview' && (
          <section className="page-view">
            <div className="welcome-banner"><div><p className="eyebrow">Ours / 运营概览</p><h2>把每一段记录，照顾好。</h2><p>这里可以生成授权、查看空间状态，并进入客户的私密记录。</p></div><div className="banner-orbit">♡</div></div>
            <div className="stats-grid">
              <StatCard label="双人空间" value={String(overview?.spaces ?? spacePage.total)} hint={activeSpaceHint} />
              <StatCard label="邀请码" value={String(overview?.accessCodes ?? codePage.total)} hint={`${codePage.hasMore ? '已加载 ' : ''}${unusedCodeCount} 个待发放`} accent="yellow" />
              <StatCard label="全部动态" value={String(overview?.moments ?? 0)} hint="跨所有空间汇总（不含系统记录）" accent="blue" />
              <StatCard label="存储用量" value={formatBytes(overview?.storageBytes ?? 0)} hint="所有空间媒体文件实际大小汇总" accent="pink" />
            </div>
            <div className="overview-columns">
              <section className="panel-card"><div className="panel-heading"><div><p className="eyebrow">RECENT SPACES</p><h3>最近的空间</h3></div><button className="text-button" onClick={() => setView('spaces')} type="button">查看全部 →</button></div>{spaces.length === 0 ? <div className="empty-card compact">还没有激活的空间。</div> : spaces.slice(0, 5).map(space => <SpaceSummary key={space.id} space={space} onOpen={() => { setSelectedSpace(space); setView('spaces') }} deleting={mutating || loading || loadingPages.includes('spaces')} onDelete={() => void deleteSpace(space)} />)}</section>
              <section className="panel-card"><div className="panel-heading"><div><p className="eyebrow">QUICK ACTION</p><h3>现在可以做什么</h3></div></div><button className="quick-action" onClick={() => setView('codes')} type="button"><span className="quick-icon">✦</span><div><strong>生成一个邀请码</strong><small>为新的双人空间发放授权</small></div><span>→</span></button><div className="tip-box">邀请码只在客户首次激活时消耗；第二位成员通过空间邀请链接加入。</div></section>
            </div>
          </section>
        )}

        {view === 'codes' && (
          <section className="page-view">
            <div className="section-intro"><div><p className="eyebrow">ONE CODE / ONE SPACE</p><h2>发放一个新的空间</h2><p>生成后把邀请码发给客户；兑换一次后，它会自动绑定到一个双人空间，额度也会写入并持续校验。每次点击只创建一条，历史邀请码会继续保留在列表中。</p></div></div>
            <form className="code-create-card" onSubmit={createCode}><div className="form-heading"><span className="number-badge">01</span><div><strong>生成邀请码</strong><small>额度可以按客户情况调整</small></div></div><div className="form-fields"><label><span>套餐名称</span><input value={codeForm.planId} onChange={event => setCodeForm({ ...codeForm, planId: event.target.value })} /></label><label><span>动态上限</span><input min="1" type="number" value={codeForm.maxMoments} onChange={event => setCodeForm({ ...codeForm, maxMoments: event.target.value })} /></label><label><span>存储上限（GB）</span><input min="0.1" step="0.1" type="number" value={codeForm.maxStorageGB} onChange={event => setCodeForm({ ...codeForm, maxStorageGB: event.target.value })} /></label><label><span>媒体文件上限</span><input min="1" type="number" value={codeForm.maxMediaItems} onChange={event => setCodeForm({ ...codeForm, maxMediaItems: event.target.value })} /></label><label><span>单条动态媒体上限</span><input min="1" type="number" value={codeForm.maxMediaPerMoment} onChange={event => setCodeForm({ ...codeForm, maxMediaPerMoment: event.target.value })} /></label><label><span>授权到期日（可选）</span><input type="date" value={codeForm.expiresAt} onChange={event => setCodeForm({ ...codeForm, expiresAt: event.target.value })} /></label></div><button className="primary-button compact-button" disabled={loading || mutating} type="submit">{loading ? '生成中…' : '生成并复制邀请码'}</button></form>
            {lastIssuedCode && (
              <div className="issued-code-card">
                <div>
                  <p className="eyebrow">JUST CREATED</p>
                  <strong>本次生成的邀请码</strong>
                  <small>邀请码只在服务器保存哈希；请在本次会话中复制并发给客户。</small>
                </div>
                <code>{lastIssuedCode.code}</code>
                <button className="secondary-button" onClick={async () => {
                  const copied = await copyText(lastIssuedCode.code)
                  if (lastIssuedCodeRef.current?.id === lastIssuedCode.id) {
                    notify(copied ? '已复制' : '复制失败，请选中邀请码手动复制', copied ? 'success' : 'error')
                  }
                }} type="button">复制</button>
                <button className="dismiss-button" onClick={() => updateLastIssuedCode(null, lastIssuedCode.id)} type="button" aria-label="关闭本次邀请码提示">×</button>
              </div>
            )}
            <div className="panel-card table-card">
              <div className="panel-heading">
                <div><p className="eyebrow">ISSUED CODES</p><h3>邀请码列表 <small>{Math.max(codePage.total, codes.length)}</small></h3></div>
                <ListPaging page={codePage} loaded={codes.length} matched={codeKeyword || codeStatus !== 'all' ? filteredCodes.length : undefined} label="邀请码" loading={loading || mutating || loadingPages.includes('codes')} onMore={() => void loadMore('codes')} />
              </div>
              <ListFilters label="邀请码" placeholder="搜索套餐、ID 或本次邀请码" query={codeQuery} onQuery={setCodeQuery} status={codeStatus} onStatus={setCodeStatus} statuses={CODE_STATUSES} formatStatus={formatCodeStatus} />
              <div className="data-table">
                <div className="table-row table-head"><span>状态</span><span>套餐 / 额度</span><span>对应空间</span><span>创建时间</span><span>操作</span></div>
                {filteredCodes.length === 0 ? <div className="empty-card compact">{codes.length ? '已加载的邀请码中没有匹配项。' : '还没有生成邀请码。'}</div> : filteredCodes.map((code, index) => (
                  <div className="table-row" key={code.id || `${code.planId}-${code.createdAt}-${index}`}>
                    <span><b className={`status-pill status-code-${code.status}`}>{formatCodeStatus(code.status)}</b></span>
                    <span><strong>{code.planId}</strong><small>{code.quota.maxMoments} 动态 · {formatBytes(code.quota.maxStorageBytes)}</small></span>
                    <span className="mono" title={code.coupleId || undefined}>{code.coupleId || '待兑换'}</span>
                    <span>{formatDate(code.createdAt)}</span>
                    <span className="table-actions">
                      {code.status === 'unused' && <button className="danger-text" disabled={mutating || loading || loadingPages.includes('codes')} onClick={() => void revokeCode(code)} type="button">撤销</button>}
                      {code.status === 'active' && <button className="danger-text" disabled={mutating || loading || loadingPages.includes('codes')} onClick={() => void revokeCode(code)} type="button">暂停</button>}
                      {!code.coupleId && code.status !== 'active' && <button className="danger-text" disabled={mutating || loading || loadingPages.includes('codes')} onClick={() => void deleteCode(code)} type="button">删除</button>}
                    </span>
                  </div>
                ))}
              </div>
              <p className="table-note">已兑换的邀请码会绑定空间，不能单独删除；未兑换、已撤销或已过期的邀请码可以直接删除。</p>
            </div>
          </section>
        )}

        {view === 'spaces' && (
          selectedSpace ? <SpaceDetail
            key={selectedSpace.id}
            space={selectedSpace}
            refreshVersion={refreshRevision.current}
            deleting={mutating || loading || loadingPages.includes('spaces')}
            isSessionCurrent={isSessionCurrent}
            onNotice={notify}
            onBack={() => setSelectedSpace(null)}
            onDelete={() => void deleteSpace(selectedSpace)}
            onResume={() => onSpaceResumed(selectedSpace)}
            onQuotaSaved={onSpaceQuotaSaved}
          /> : (
            <section className="page-view">
              <div className="section-intro">
                <div><p className="eyebrow">ALL CUSTOMER SPACES</p><h2>双人空间 <small>{spacePage.total}</small></h2><p>选择一个空间，可以查看成员信息、授权额度和全部私密动态。</p></div>
                <ListPaging page={spacePage} loaded={spaces.length} matched={spaceKeyword || spaceStatus !== 'all' ? filteredSpaces.length : undefined} label="空间" loading={loading || mutating || loadingPages.includes('spaces')} onMore={() => void loadMore('spaces')} />
              </div>
              <div className="panel-card spaces-card">
                <ListFilters label="空间" placeholder="搜索成员昵称、空间 ID 或套餐" query={spaceQuery} onQuery={setSpaceQuery} status={spaceStatus} onStatus={setSpaceStatus} statuses={SPACE_STATUSES} formatStatus={formatSpaceStatus} />
                {filteredSpaces.length === 0 ? <div className="empty-card">{spaces.length ? '已加载的空间中没有匹配项。' : '还没有客户空间。'}</div> : filteredSpaces.map(space => (
                  <SpaceSummary key={space.id} space={space} onOpen={() => setSelectedSpace(space)} deleting={mutating || loading || loadingPages.includes('spaces')} onDelete={() => void deleteSpace(space)} />
                ))}
              </div>
            </section>
          )
        )}
      </main>
      {notice && <div className={`toast toast-${notice.tone}`} role={notice.tone === 'success' ? 'status' : 'alert'}>{notice.message}</div>}
    </div>
  )
}
