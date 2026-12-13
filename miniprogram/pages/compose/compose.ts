import { invalidateCachedUrl, peekCachedUrl, resolveCloudUrl, resolveCloudUrls } from '../../utils/cloud-url-cache'
// pages/compose/compose.ts —— 发布动态（图文 / 视频 / 语音 / 实况）

import { getMoment, getCouple, getIdentity, listMomentsPage, fulfillWish, listWishes, getNextAnniversary } from '../../services/store'
import {
  addMoment, updateMoment, cancelMomentUpload, confirmedMomentImageEdit, confirmedMomentVideoEdit,
  recoverMomentVideoEdit, clearMomentVideoEdit, type MomentEditBaseline,
} from './compose-store'
import {
  listAdditionalComposeDrafts, observeComposeDraftSession, readComposeDraft, waitForComposeDraftSave,
  ComposeDraft, ComposePublishState, DraftAccountUnverifiedError, DraftAttachmentKind, EditDraftFields, MissingDraftAttachments, SavedComposeDraft,
} from '../../services/compose-draft'
import {
  captureLateComposeVoice, clearComposeDraft, hasLegacyComposeDraft, hasUnavailableComposeDraftMedia,
  importLegacyComposeDraft, newPublishId, protectComposePublishRequest, queueUnchangedComposeDraftRemoval,
  recoverComposeDraftPhoto, saveComposeDraft,
} from './compose-draft-writer'
import { msUntilNextBusinessDay, todayKey } from '../../services/date'
import { captureCoupleWriteSession, getSession, syncSession } from '../../services/session'
import { formatMomentDateLabel } from '../../utils/moment-time'
import { ensureCloudReadyState } from '../../services/page-boot'
import {
  markMomentsListStale, takeFootprintVisit, takeCollectionTagDraft, takeAnniversaryDateDraft,
  peekWishFulfillDraft, consumeWishFulfillDraft, markFreshPublishPolaroid, type WishFulfillDraft,
  type FootprintVisit, type CollectionTagDraft, type AnniversaryDateDraft,
} from '../../services/moments-list-state'
import { feedCacheKey, prefetchMomentsFeed } from '../../services/moments-feed-cache'
import { MomentLivePhoto, MomentLocation, MomentMood, MomentTag, MomentVoice } from '../../services/types'
import { MOMENT_TAG_POST } from '../../utils/tags'
import { canUseAsLivePhoto, isRegularVideoFile } from './live-photo-util'
import { lightHaptic, mediumHaptic } from '../../utils/haptics'
import { getThemeStyle, syncTheme } from '../../services/theme'

const pendingSubmissions = new Map<string, Promise<void>>()
// 创建和编辑共用上传和取消状态。
let composeSubmitInProgress = false
let imageOrderVersion = 0
let draftCoverPickerVersion = 0
const lateVoiceListeners = new Map<string, (saved: SavedComposeDraft) => void>()

const moodOptions = [
  { key: 'sunny', label: '晴', icon: 'sun' }, { key: 'rainy', label: '小雨', icon: 'cloud-rain' },
  { key: 'snowy', label: '落雪', icon: 'snowflake' }, { key: 'sunset', label: '晚霞', icon: 'sunset' },
  { key: 'cozy', label: '慵懒', icon: 'coffee' }, { key: 'tipsy', label: '微醺', icon: 'wine' },
  { key: 'heart', label: '心动', icon: 'heart' }, { key: 'healing', label: '治愈', icon: 'sparkles' },
] as const

type RitualEditFields = Omit<EditDraftFields, 'capsuleEnabled' | 'wishFulfill'> & { mood?: MomentMood; unlockDate?: string }
type RitualDraft = ComposeDraft & RitualEditFields & { capsuleEnabled?: boolean; wishFulfill?: WishFulfillDraft }

function capsuleDateBounds(today = todayKey()) {
  const midnight = new Date(`${today}T00:00:00Z`)
  const tomorrow = new Date(midnight.getTime() + 86400000)
  const month = midnight.getUTCMonth()
  midnight.setUTCFullYear(midnight.getUTCFullYear() + 20)
  if (midnight.getUTCMonth() !== month) midnight.setUTCDate(0)
  return { tomorrowKey: tomorrow.toISOString().slice(0, 10), maxCapsuleDate: midnight.toISOString().slice(0, 10) }
}

function validCapsuleDate(value: unknown, { tomorrowKey, maxCapsuleDate } = capsuleDateBounds()): value is string {
  return validMomentDate(value) && value >= tomorrowKey && value <= maxCapsuleDate
}

function capsuleChoices(today: string, start?: string, nextDays?: number) {
  const dates: { label: string; date: string }[] = []
  const bounds = capsuleDateBounds(today)
  const add = (label: string, offset: number) => {
    if (!Number.isInteger(offset) || offset < 1 || offset > 7320) return
    const date = new Date(Date.parse(today) + offset * 86400000).toISOString().slice(0, 10)
    if (validCapsuleDate(date, bounds) && !dates.some(row => row.date === date)) dates.push({ label, date })
  }
  if (nextDays) add('下个纪念日', nextDays)
  if (start && validMomentDate(start)) {
    const days = (Date.parse(today) - Date.parse(start)) / 86400000 + 1
    const target = Math.floor(days / 100) * 100 + 100
    if (days > 0) add('相伴第 ' + target + ' 天', target - days)
  }
  const year = new Date(today)
  year.setUTCFullYear(year.getUTCFullYear() + 1)
  if (year.toISOString().slice(5, 10) !== today.slice(5)) year.setUTCDate(0)
  add(today.endsWith('02-29') ? '明年二月末' : '明年今天', (year.getTime() - Date.parse(today)) / 86400000)
  add('三十天后', 30)
  add('一周后', 7)
  add('一百天后', 100)
  return dates.slice(0, 3)
}

function capsuleCountdown(date: string, today = todayKey()) {
  const days = (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000
  return days > 0 ? `（还有 ${days} 天）` : ''
}

async function syncPublishedWish(wish: WishFulfillDraft & { pickedAt?: number }, momentId: string, fulfilledDate: string | undefined, isCurrent: () => boolean, retry = false) {
  if (typeof fulfillWish !== 'function') return false
  let expired = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<boolean>(resolve => {
    timer = setTimeout(() => { expired = true; resolve(false) }, 3000)
  })
  const fulfill = (version: number) => fulfillWish({ wishId: wish.wishId, fulfilled: true, momentId, fulfilledDate, version })
  const reconcile = async () => {
    const latest = await listWishes({ fresh: true })
    if (expired || !isCurrent()) return false
    const item = latest.items.find(row => row.id === wish.wishId)
    if (!item) return false
    if (item.momentId) return item.fulfilled && item.momentId === momentId
    await fulfill(latest.version)
    return true
  }
  const write = async () => {
    if (retry) return reconcile()
    try {
      await fulfill(wish.version)
    } catch (error) {
      const message = (error as { message?: string } | undefined)?.message
      if (!message?.includes('心愿清单版本冲突') || expired || !isCurrent() || typeof listWishes !== 'function') return false
      return reconcile()
    }
    return true
  }
  try {
    const linked = await Promise.race([write(), deadline])
    if (linked && isCurrent() && wish.pickedAt !== undefined) {
      const { clearPickedTicketIfMatch } = require('../../utils/picked-ticket') as typeof import('../../utils/picked-ticket')
      clearPickedTicketIfMatch(wish.coupleId, { mode: 'wishes', id: wish.wishId, pickedAt: wish.pickedAt })
    }
    return linked
  } catch {
    return false
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function moodView(mood?: MomentMood) {
  const option = moodOptions.find(item => item.key === mood)
  return { mood: option?.key || '' as MomentMood, moodLabel: option?.label || '', moodIcon: option?.icon || 'sparkles' }
}

function capsuleDateLabel(date: string) {
  if (!validMomentDate(date)) return ''
  const [year, month, day] = date.split('-').map(Number)
  return `${year} 年 ${month} 月 ${day} 日`
}

const editFields = {
  mood: { key: 'mood', label: '氛围' },
  unlockDate: { key: 'unlockDate', label: '胶囊开启日' },
  content: { key: 'content', label: '正文' },
  tagSelected: { key: 'tag', label: '标签' },
  momentDate: { key: 'momentDate', label: '日期' },
  locationFull: { key: 'location', label: '地点' },
  editImages: { key: 'images', label: '照片' },
  editVideo: { key: 'videoMedia', label: '视频' },
  editLivePhotos: { key: 'livePhotos', label: '实况照片' },
  editVoices: { key: 'voices', label: '录音' },
} as const
const editFieldNames = Object.keys(editFields) as (keyof typeof editFields)[]
const editConflictMessage = '回忆的同一字段已在别处修改，请重新打开后核对草稿'
type EditableMoment = NonNullable<Awaited<ReturnType<typeof getMoment>>>

function validMomentDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

function firstRecapDate(month: string, min: string, max: string) {
  if (!/^[1-9]\d{3}-(?:0[1-9]|1[0-2])$/.test(month)) return ''
  const monthStart = `${month}-01`
  const first = min > monthStart ? min : monthStart
  return first.startsWith(`${month}-`) && first <= max ? first : ''
}

function composeDateShortcuts(min: string, max: string) {
  const midnight = Date.parse(`${max}T00:00:00Z`)
  return ['今天', '昨天', '前天'].map((label, offset) => ({
    label, offset, date: new Date(midnight - offset * 86400000).toISOString().slice(0, 10),
  })).filter(item => item.date >= min && item.date <= max)
}

const COMPOSE_INSPIRATIONS = [
  '今天哪一瞬间让你突然想记下来？',
  'TA 刚才说了句什么好笑的话？',
  '记下今晚晚风的味道，或一起吃的那顿饭。',
  '如果给今天的我们起个电影片名…',
  '今天走过哪条还想再走一次的路？',
  '哪一个小动作让你觉得被照顾了？',
  '给今天的照片配一句只有你们懂的话。',
  '你们今天一起等过什么？',
  '今天的光落在哪儿特别好看？',
  '哪一秒想让时间再慢一点？',
  '还记得见面时说的第一句话吗？',
  '今天有哪件没说出口的小事？',
  '哪首歌配得上刚才那一幕？',
  '记下一件平常到差点忘了的小事。',
  '从今天带一件小东西去明天，你会选什么？',
  '给以后翻到这里的你们留一句话。',
]

function composePlaceholder() {
  const hour = (new Date().getUTCHours() + 8) % 24
  if (hour < 11) return '清晨，有什么想留住？'
  if (hour < 18) return '今天，有什么想记下来？'
  return '今天快过去了，想留下些什么？'
}

function recentComposePlaces(coupleId: string): MomentLocation[] {
  try {
    const places: unknown = wx.getStorageSync(`ours:compose:recent-places:${coupleId}`)
    if (!Array.isArray(places)) return []
    const recentPlaces: MomentLocation[] = []
    for (const place of places) {
      const coords = pickerCoordinates(place)
      if (!coords) continue
      const name = typeof place.name === 'string' ? place.name.trim() : ''
      const address = typeof place.address === 'string' ? place.address.trim() : ''
      if (name || address) recentPlaces.push({ name, address, ...coords })
      if (recentPlaces.length === 3) break
    }
    return recentPlaces
  } catch { return [] }
}

function pickerCoordinates(location?: { latitude?: unknown; longitude?: unknown } | null) {
  const toNumber = (value: unknown) => {
    if (typeof value === 'number') return value
    return typeof value === 'string' && value.trim() ? Number(value) : NaN
  }
  const latitude = toNumber(location?.latitude)
  const longitude = toNumber(location?.longitude)
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return undefined
  return { latitude, longitude }
}

function editFieldsOf(moment: EditableMoment): RitualEditFields {
  return {
    ...(moment.mood && { mood: moment.mood }),
    ...(moment.capsuleLocked && moment.unlockDate && { unlockDate: moment.unlockDate }),
    content: moment.content,
    tagSelected: moment.tag || '',
    momentDate: moment.momentDate || todayKey(),
    locationFull: moment.location || null,
    editImages: moment.images || [],
    editVideo: { videos: moment.videos || [], videoCover: moment.videoCover || '' },
    editLivePhotos: (moment.livePhotos || []).map(({ cover, video, duration }) => ({ cover, video, duration })),
    editVoices: (moment.voices || []).map(({ fileID, duration }) => ({ fileID, duration })),
  }
}

function retainEditImages(images: string[] = [], current: string[] = []): string[] {
  return images.filter(id => !id.startsWith('cloud://') || current.includes(id))
}

function livePhotoKey({ cover, video, duration }: MomentLivePhoto) { return JSON.stringify([cover, video, duration]) }
function voiceKey({ fileID, duration }: MomentVoice) { return JSON.stringify([fileID, duration]) }

// Rebase only the user's removals; an attachment added in another edit must not disappear.
function keepAfterRemovals<T>(original: T[] = [], wanted: T[] = [], current: T[] = [], key: (item: T) => string): T[] {
  const removed = new Map<string, number>()
  for (const item of original) removed.set(key(item), (removed.get(key(item)) || 0) + 1)
  for (const item of wanted) removed.set(key(item), (removed.get(key(item)) || 0) - 1)
  return current.filter(item => {
    const id = key(item)
    const count = removed.get(id) || 0
    if (count < 1) return true
    removed.set(id, count - 1)
    return false
  })
}

function rebaseEditVideo(original: EditDraftFields['editVideo'], wanted: EditDraftFields['editVideo'], current: EditDraftFields['editVideo']) {
  if (!original || original.videos.length <= 1 || !wanted || !current) return wanted
  const sameOrder = original.videos.length === current.videos.length && original.videos.every((id, index) => id === current.videos[index])
  const videos = sameOrder ? wanted.videos : keepAfterRemovals(original.videos, wanted.videos, current.videos, id => id)
  return { videos, videoCover: videos.length && videos[0] === current.videos[0] ? current.videoCover : '' }
}

function sameEditField(a: RitualEditFields, b: RitualEditFields, field: typeof editFieldNames[number]): boolean {
  if (field === 'mood' || field === 'unlockDate') return (a[field] || '') === (b[field] || '')
  if (field === 'editImages' || field === 'editVideo' || field === 'editLivePhotos' || field === 'editVoices') return JSON.stringify(a[field]) === JSON.stringify(b[field])
  if (field !== 'locationFull') return a[field] === b[field]
  return sameComposeLocation(a.locationFull, b.locationFull)
}

function sameComposeLocation(left: MomentLocation | null, right: MomentLocation | null) {
  return left && right
    ? left.name === right.name && left.address === right.address && left.latitude === right.latitude && left.longitude === right.longitude
    : left === right
}

function editValueLabel(fields: RitualEditFields, field: keyof RitualEditFields): string {
  if (field === 'mood') return moodView(fields.mood).moodLabel || '无氛围'
  if (field === 'unlockDate') return capsuleDateLabel(fields.unlockDate || '') || '未封存'
  if (field === 'locationFull') return [fields.locationFull?.name, fields.locationFull?.address].filter(Boolean).join(' · ') || '无地点'
  if (field === 'tagSelected') return MOMENT_TAG_POST.find(tag => tag.key === fields.tagSelected)?.label || '无标签'
  if (field === 'editImages') return fields.editImages?.map(file => file.split('/').pop()).join(' → ') || '无照片'
  if (field === 'editVideo') return fields.editVideo?.videos.map(file => file.split('/').pop()).join('、') || '无视频'
  if (field === 'editLivePhotos') return `${fields.editLivePhotos?.length || 0} 张实况`
  if (field === 'editVoices') return `${fields.editVoices?.length || 0} 段录音`
  return fields[field] || '空白'
}

async function chooseEditFields(
  conflicts: (keyof RitualEditFields)[], draft: RitualEditFields, current: RitualEditFields, active: () => boolean,
): Promise<Set<keyof RitualEditFields> | undefined> {
  const keep = new Set<keyof RitualEditFields>()
  for (const field of conflicts) {
    if (!active()) return
    const decision = await new Promise<boolean | undefined>(resolve => wx.showModal({
      title: `核对${editFields[field].label}`,
      content: `草稿：${editValueLabel(draft, field)}\n当前：${editValueLabel(current, field)}`,
      confirmText: '保留草稿',
      cancelText: '用当前回忆',
      success: result => resolve(result.confirm),
      fail: () => resolve(undefined),
    }))
    if (decision === undefined || !active()) return
    if (decision) keep.add(field)
  }
  return keep
}

const PICK_BATCH = 20
// 微信 RecorderManager 单条录音最长支持 600 秒；语音无法像文字一样真正无限。
const MAX_VOICE_SEC = 600

type MediaPicker = { videoSource?: string }

type RecordingCallbacks = {
  started: () => void
  stopped: WechatMiniprogram.RecorderManagerOnStopCallback
  failed: (error: unknown) => void
  interrupted?: () => void
  interruptionEnded: () => void
}

// RecorderManager is shared across pages and its listeners cannot be removed.
let recorderManager: WechatMiniprogram.RecorderManager | undefined
let activeRecording: RecordingCallbacks | undefined

function getVoiceRecorder() {
  if (recorderManager) return recorderManager
  const recorder = wx.getRecorderManager()
  let listenersReady = false
  recorder.onStart(() => { if (listenersReady) activeRecording?.started() })
  recorder.onStop(result => {
    if (!listenersReady) return
    const recording = activeRecording
    activeRecording = undefined
    recording?.stopped(result)
  })
  recorder.onError(error => {
    if (!listenersReady) return
    const recording = activeRecording
    activeRecording = undefined
    recording?.failed(error)
  })
  recorder.onInterruptionBegin?.(() => { if (listenersReady) activeRecording?.interrupted?.() })
  recorder.onInterruptionEnd?.(() => { if (listenersReady) activeRecording?.interruptionEnded() })
  listenersReady = true
  recorderManager = recorder
  return recorder
}

function contentFlags(content: string) {
  return { hasContent: content.length > 0, hasTrimmedContent: content.trim().length > 0 }
}

interface VoiceDraft {
  path: string
  duration: number
}

interface LivePhotoDraft {
  id: string
  cover: string
  video: string
  duration: number
}

type RemovedMedia = { index: number; image?: string; repair?: boolean; live?: LivePhotoDraft; voice?: VoiceDraft }

interface ImageDragState {
  index: number
  gridLeft: number
  gridTop: number
  cellSize: number
  gap: number
  session: ReturnType<typeof captureCoupleWriteSession>
}

interface ImageDragCandidate {
  identifier: number
  index: number
  src: string
  session: ReturnType<typeof captureCoupleWriteSession>
}

type ImageTouchPoints = Partial<Pick<WechatMiniprogram.TouchEvent, 'touches' | 'changedTouches'>>

function imageDragTouches(e: ImageTouchPoints): WechatMiniprogram.TouchDetail[] {
  if (e.changedTouches?.length) return e.changedTouches
  // Older events may only supply the active touch. Fall back when it is unambiguous.
  return e.touches?.length === 1 ? e.touches : []
}

function restoreDraftMediaPath(fs: WechatMiniprogram.FileSystemManager, source: string, copy: string): string {
  if (!source || !copy || source === copy) return source
  try { fs.accessSync(source); return source } catch { /* 核对草稿副本 */ }
  try { fs.accessSync(copy); return copy } catch { return source }
}

Page({
  data: {
    themeStyle: getThemeStyle(),
    content: '',
    hasContent: false,
    hasTrimmedContent: false,
    draftPreviewOpen: false, draftPreviewRevision: 0, draftCoverPicker: 0, datePickerRevision: 0,
    draftPreviewScrollTop: 0, draftPreviewResumeTop: 0,
    textareaFocused: false,
    restoredDraftContent: false,
    resumeContentCursor: null as number | null,
    images: [] as string[],
    photosForRepair: [] as string[],
    photoToolsOpen: false,
    imageOrderIndex: -1,
    imageOrderVersion: 0,
    livePhotos: [] as LivePhotoDraft[],
    video: '' as string,
    videoCover: '' as string,
    videoCoverMissing: false,
    voice: null as VoiceDraft | null,
    editVideos: [] as string[],
    editingLegacyVideos: false,
    editVoices: [] as MomentVoice[],
    editVoiceTotalSeconds: 0,
    attachmentEditRevision: 0,
    voiceCandidate: null as VoiceDraft | null,
    voiceMountState: 'loading' as 'loading' | 'ready' | 'failed',
    liveMountState: 'loading' as 'loading' | 'ready' | 'failed',
    mediaMountRevision: 0,
    voiceMountRevision: 0,
    liveMountRevision: 0,
    voicePreviewSource: '',
    voicePreviewIndex: -1,
    voicePreviewElapsed: 0,
    voicePlaying: false,
    voiceLoading: false,
    recording: false,
    recordPending: false,
    recordSec: 0,
    recordSystemInterrupted: false,
    location: '' as string,
    locationFull: null as MomentLocation | null,
    locationRevision: 0,
    locationPicking: false,
    locationOpening: false,
    role: 'A' as 'A' | 'B',
    canPost: false,
    mediaPickerPending: false,
    posting: false,
    saved: false,
    undoLabel: '', undoRevision: 0, moodLanding: false,
    capsuleChoices: [] as ReturnType<typeof capsuleChoices>,
    wishReceipt: false, wishSyncFailed: false, linkingWish: false,
    keepPublishReceipt: false,
    savedPublishId: '',
    savedPublishDate: '',
    savedAsCapsule: false,
    savedRecapMonth: '',
    savedFootprintNotice: '',
    savedOutsideCollection: false,
    continuingPublish: false,
    returning: false,
    returnFailed: false,
    canCancelUpload: false,
    uploadAttempt: 0,
    uploadProgress: 0,
    uploadHint: '',
    uploadFailure: '',
    publishResultNotFound: false,
    cancelDelayed: false,
    isIOS: false,
    tagList: MOMENT_TAG_POST,
    tagSelected: '' as MomentTag,
    tagExplicit: null as boolean | null,
    contextShortcutsOpen: false,
    moodOptions, ...moodView(), moodOpen: false,
    capsuleEnabled: false, capsuleFoldClosing: false, editingLockedCapsule: false, unlockDate: '', unlockDateLabel: '', unlockCountdown: '',
    ...capsuleDateBounds(), wishTitle: '',
    momentDate: todayKey(),
    dateShortcuts: [] as ReturnType<typeof composeDateShortcuts>,
    recentPlaces: [] as MomentLocation[],
    contentPlaceholder: composePlaceholder(),
    inspirationPlaceholder: '',
    momentDateLabel: '今天',
    fromRecap: false,
    fromFootprint: false,
    fromMomentDetail: false,
    fromCollectionTag: false,
    fromAnniversaryDate: false, tabReturnLabel: '',
    fromRecapDay: false,
    fromAlbumDay: false,
    minMomentDate: '1970-01-01',
    maxMomentDate: todayKey(),
    momentDateError: '',
    missingDraftMedia: false,
    missingAttachments: {} as MissingDraftAttachments,
    missingUnknownMedia: false,
    draftSaveStatus: '' as '' | 'dirty' | 'saving' | 'retrying' | 'saved' | 'temporary-media' | 'failed',
    draggingImageIndex: -1,
    previewingImageIndex: -1,
    failedPhotoPreview: null as { index: number; src: string; attempt: number } | null,
    editing: false,
    editLoading: false,
    draftLoading: false,
    draftReadFailed: false,
    draftRecoveryVersion: 0,
    draftAccountChanged: false,
    legacyDraftAvailable: false,
    recapDraftMonth: '',
    recapDraftDate: '',
    recapMonthUnavailable: false,
    draftDiscarded: false,
    draftExitNavigating: false,
    editError: '',
    editConflict: false,
    pendingResult: false,
    publishCorrection: false,
    publishDeleted: false,
    existingMomentId: '',
    openingPublishReceipt: false,
    correctionMediaPending: false,
    mediaRemaining: 0,
    mediaQuotaChecking: false,
  },

  voiceAudio: null as WechatMiniprogram.InnerAudioContext | null,
  voiceInterruption: null as (() => void) | null,
  voicePreviewSession: null as ReturnType<typeof captureCoupleWriteSession> | null,
  voiceAttempt: 0,
  voicePreviewPath: '',
  voiceSeekTarget: null as number | null,
  voicePausePending: false,
  voiceReplacement: null as VoiceDraft | null,
  locationAttempt: 0,
  locationPickerPending: null as { ownsResult: () => boolean; native: boolean } | null,
  locationDraftSave: null as { queue: Promise<SavedComposeDraft | undefined>; isCurrent: () => boolean } | null,
  mediaPickAttempt: 0,
  nativeMediaPicker: null as MediaPicker | null,
  livePhotoPrompt: null as (() => boolean) | null,
  mediaQuotaRefresh: null as Promise<boolean | null> | null,
  recordPermissionAttempt: 0,
  resumeRecordSettings: null as (() => void) | null,
  pendingMediaReceipts: [] as string[],
  trustedUploadReceipts: [] as string[],
  recorder: null as WechatMiniprogram.RecorderManager | null,
  recordStartedAt: 0,
  ownsRecording: false,
  recordStopRequested: false,
  lateRecordingSave: null as ReturnType<typeof captureLateComposeVoice> | null,
  unwatchLateVoice: null as (() => void) | null,
  pageHidden: false,
  capsuleFoldTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  mediaMountTimers: undefined as Partial<Record<'voice' | 'live', ReturnType<typeof setTimeout>>> | undefined,
  mediaMountListener: undefined as WechatMiniprogram.OnLazyLoadErrorCallback | undefined,
  hideCount: 0,
  publishReceiptNavigation: null as { ownsReceipt: () => boolean } | null,
  foregroundDateRefresh: null as Promise<void> | null,
  retryDraftLoadOnOffline: false,
  recordTimer: 0 as ReturnType<typeof setInterval> | number,
  draftTimer: 0 as ReturnType<typeof setTimeout> | number,
  skipDraftSaveOnUnload: false,
  submitCancelled: false,
  photoPreview: null as { index: number; native: boolean; isCurrent: () => boolean } | null,
  photoPreviewFailureAttempt: 0,
  composeScrollTop: 0,
  recordingInterrupted: false,
  recordInterruptedElapsed: null as number | null,
  imageDragAttempt: 0,
  imageDragCandidate: null as ImageDragCandidate | null,
  imageDragIdentifier: null as number | null,
  imageDragState: null as ImageDragState | null,
  requestId: '',
  editId: '',
  loadOptions: {} as Record<string, string | undefined>,
  draftSaveQueue: Promise.resolve(undefined) as Promise<SavedComposeDraft | undefined>,
  initialDraftDate: '',
  momentDatePicked: false,
  businessDayTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  hasNewDraft: false,
  restoredNewDraft: false,
  restoredDraftRequestId: '',
  recapDraft: null as ReturnType<typeof readComposeDraft>,
  startingNewDraft: false,
  replaceUnreadDraft: false,
  returnTimer: 0 as ReturnType<typeof setTimeout> | number,
  savedReturnAttempt: null as ReturnType<typeof captureCoupleWriteSession> | null,
  continuePublishAttempt: null as { isCurrent: () => boolean } | null,
  confirmedDraftToClear: null as SavedComposeDraft | null,
  consecutiveRecording: false,
  draftIdentity: null as { coupleId: string | null; role: string; openid: string } | null,
  editReady: false,
  attachmentRemovalPrompt: null as object | null,
  skipMissingDraftMediaPrompt: null as { isCurrent: () => boolean } | null,
  contentDirty: false,
  lastContentEdit: null as { content: string; cursor: number; recoveryVersion: number } | null,
  draftPreviewReadingTop: 0,
  editBase: null as EditDraftFields | null,
  editVersions: undefined as MomentEditBaseline['versions'],
  editOriginalMediaCount: 0,
  editVideoIntent: '',
  correctionRequestId: '',
  correctionDraftId: '',
  draftId: '',
  footprintVisit: undefined as FootprintVisit | undefined,
  collectionTagDraft: undefined as CollectionTagDraft | undefined,
  anniversaryDateDraft: undefined as AnniversaryDateDraft | undefined,
  handoffDraftId: '',
  cancelUploadTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  stopWaitingForDateRefresh: undefined as (() => void) | undefined,
  unloaded: false,
  exitingCompose: null as ReturnType<typeof captureCoupleWriteSession> | null,
  savedExitDraft: null as { session: ReturnType<typeof captureCoupleWriteSession>; draft: ComposeDraft; form: string } | null,
  draftExitGeneration: 0,

  removedMedia: null as (RemovedMedia & { expires: number; requestId: string }) | null,
  removalTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  rememberedUnlock: '',
  capsuleRevision: 0,
  wishFulfill: undefined as WishFulfillDraft | undefined,

  async onLoad(options: Record<string, string | undefined>) {
    this.finishRemoval()
    this.rememberedUnlock = ''
    this.loadOptions = options
    this.editId = options.id || ''
    this.draftId = this.editId ? '' : options.draftId || ''
    this.correctionRequestId = ''
    this.correctionDraftId = ''
    this.editVideoIntent = ''
    this.replaceUnreadDraft = false
    this.restoredNewDraft = false
    this.momentDatePicked = false
    this.restoredDraftRequestId = ''
    this.editReady = false
    this.attachmentRemovalPrompt = null
    this.recapDraft = null
    this.setData({ editing: !!this.editId, editLoading: !!this.editId, draftLoading: !this.editId,
      draftRecoveryVersion: this.data.draftRecoveryVersion + 1, recapMonthUnavailable: false,
      photoToolsOpen: false, imageOrderIndex: -1, imageOrderVersion: ++imageOrderVersion,
      restoredDraftContent: false, resumeContentCursor: null, draftPreviewOpen: false, draftCoverPicker: 0, tagExplicit: null,
      draftPreviewResumeTop: 0, editError: '', draftReadFailed: false, legacyDraftAvailable: false, recapDraftMonth: '', recapDraftDate: '', canPost: false })
    syncTheme(this)
    this.retryDraftLoadOnOffline = false
    observeComposeDraftSession?.(getSession())
    const visitToken = !this.editId && options.footprintVisit
    const collectionTagToken = !this.editId && options.collectionTagDraft
    const anniversaryDateToken = !this.editId && options.anniversaryDateDraft
    if (anniversaryDateToken && !this.anniversaryDateDraft) this.anniversaryDateDraft = takeAnniversaryDateDraft(anniversaryDateToken)
    if (visitToken && !this.footprintVisit) this.footprintVisit = takeFootprintVisit(visitToken)
    if (collectionTagToken && !this.collectionTagDraft) this.collectionTagDraft = takeCollectionTagDraft(collectionTagToken)
    let readiness = await ensureCloudReadyState(() => !this.unloaded)
    // 回前台时首个请求可能还没超时，先等它结束再补试一次。
    if (readiness === 'offline' && this.retryDraftLoadOnOffline && !this.pageHidden && !this.unloaded) {
      readiness = await ensureCloudReadyState(() => !this.unloaded)
    }
    if (this.unloaded) return
    if (readiness !== 'ready') {
      if (readiness === 'offline') wx.showToast({ title: '暂时连不上，请稍后重试', icon: 'none' })
      if (this.editId) this.setData({ editLoading: false, editError: '暂时连不上，点此重试' })
      else this.setData({ draftLoading: false, editError: '暂时连不上，点此重试' })
      return
    }
    const visit = this.footprintVisit
    const collectionTagDraft = this.collectionTagDraft
    if (collectionTagToken && !collectionTagDraft?.isCurrent()) {
      this.setData({ draftLoading: false, editError: '主题入口已失效，请返回合辑重新打开' })
      return
    }
    if (visitToken && !visit?.isCurrent()) {
      const editError = options.fromMomentDetail === '1'
        ? '地点入口已失效，请返回原回忆重新打开'
        : '本站入口已失效，请返回足迹重新打开'
      this.setData({ draftLoading: false, editError })
      return
    }
    const id = getIdentity()
    const session = getSession()
    this.draftIdentity = session && { coupleId: session.coupleId, role: session.role, openid: session.openid }
    const wishToken = !this.editId && options.wishFulfill
    if (this.editId || this.wishFulfill?.coupleId !== session?.coupleId) this.wishFulfill = undefined
    if (wishToken && !this.wishFulfill) {
      const peeked = typeof peekWishFulfillDraft === 'function' ? peekWishFulfillDraft(wishToken) : undefined
      if (peeked?.coupleId === session?.coupleId && peeked) {
        this.wishFulfill = typeof consumeWishFulfillDraft === 'function' ? consumeWishFulfillDraft(wishToken) : peeked
      } else if (typeof peekWishFulfillDraft !== 'function' && typeof consumeWishFulfillDraft === 'function') {
        const draft = consumeWishFulfillDraft(wishToken)
        if (draft && draft.coupleId === session?.coupleId) this.wishFulfill = draft
      }
      // Capture once at handoff. A retry must never adopt a later draw of the same wish.
      const wish = this.wishFulfill as (WishFulfillDraft & { pickedAt?: number }) | undefined
      if (wish && wish.pickedAt === undefined) {
        const { pickedTicketTime } = require('../../utils/picked-ticket') as typeof import('../../utils/picked-ticket')
        const pickedAt = pickedTicketTime(wish.coupleId, 'wishes', wish.wishId)
        if (pickedAt !== undefined) this.wishFulfill = Object.assign({}, wish, { pickedAt })
      }
    }
    const couple = getCouple()
    const sys = wx.getSystemInfoSync()
    const minMomentDate = couple?.startDate ?? '1970-01-01'
    const maxMomentDate = todayKey()
    const anniversaryDateDraft = this.anniversaryDateDraft
    const tabReturnLabel = options.fromTab === 'home' ? '返回首页' : options.fromTab === 'moments' ? '返回回忆'
      : options.fromTab === 'profile' ? '返回我们' : ''
    if (anniversaryDateToken && (!anniversaryDateDraft?.isCurrent() || !validMomentDate(anniversaryDateDraft.date) ||
        anniversaryDateDraft.date < minMomentDate || anniversaryDateDraft.date > maxMomentDate)) {
      const source = options.fromMomentDetail === '1' ? '原回忆' : options.fromRecapDay === '1' ? '月回顾' : '纪念日'
      this.setData({ draftLoading: false, editError: options.fromTab ? '请返回后重新选择日期' : `日期入口已失效，请返回${source}重新打开` })
      return
    }
    // 月回顾只提供新建默认日期，恢复草稿时仍以草稿日期为准。
    const recapMonth = collectionTagDraft || anniversaryDateDraft ? '' : options.recapMonth || ''
    const defaultMonth = visit?.month || recapMonth
    const first = this.editId ? '' : firstRecapDate(defaultMonth, minMomentDate, maxMomentDate)
    const fromRecap = !!first && !visit
    const momentDate = anniversaryDateDraft?.date ?? (first && !maxMomentDate.startsWith(`${defaultMonth}-`) ? first : maxMomentDate)
    this.setData({
      role: id.role,
      isIOS: (sys.platform || '').toLowerCase() === 'ios',
      momentDate,
      momentDateLabel: formatMomentDateLabel(momentDate),
      fromRecap,
      fromFootprint: !!visit,
      fromMomentDetail: !!(visit?.fromMomentDetail || anniversaryDateDraft?.fromMomentDetail),
      fromCollectionTag: !!collectionTagDraft && !collectionTagDraft.prefill,
      fromAnniversaryDate: !!anniversaryDateDraft, tabReturnLabel: anniversaryDateDraft ? tabReturnLabel : '',
      fromRecapDay: !!anniversaryDateDraft?.fromRecap,
      fromAlbumDay: !!anniversaryDateDraft?.fromRecap && options.fromAlbumDay === '1',
      minMomentDate,
      contextShortcutsOpen: !this.editId && options.openDatePicker === '1',
      capsuleChoices: capsuleChoices(maxMomentDate, minMomentDate),
      maxMomentDate, ...capsuleDateBounds(maxMomentDate), wishTitle: this.wishFulfill?.title || '',
      dateShortcuts: this.editId ? [] : composeDateShortcuts(minMomentDate, maxMomentDate),
      recentPlaces: !this.editId && session?.coupleId ? recentComposePlaces(session.coupleId) : [],
    })
    if (this.unloaded) return
    this.initialDraftDate = momentDate
    this.requestId = newPublishId()
    if (visit || collectionTagDraft || anniversaryDateDraft || this.wishFulfill) {
      this.handoffDraftId ||= this.requestId
      this.draftId = this.handoffDraftId
      const prefill = collectionTagDraft?.prefill
      const location = visit?.location ?? anniversaryDateDraft?.location ?? prefill?.location
      const tag = collectionTagDraft?.tag ?? anniversaryDateDraft?.tag
      if (location) this.setData({ location: location.name, locationFull: location,
        locationRevision: this.nextLocationRevision(location) })
      if (tag !== undefined) this.setData({ tagSelected: tag })
      if (prefill) {
        const { content, images } = prefill
        this.setData({ content, ...contentFlags(content), images: [...images], canPost: this.syncCanPost(prefill) })
      }
    } else if (!this.editId && options.newDraft === '1') this.draftId = this.requestId
    let editMoment: EditableMoment | undefined
    if (this.editId) {
      try {
        const pending = pendingSubmissions.get(this.draftScope())
        if (pending) await pending
        if (this.unloaded) return
        if (!this.isDraftIdentityCurrent()) throw new Error('空间或账号已切换，点此重试')
        const moment = await getMoment(this.editId)
        if (this.unloaded) return
        if (!this.isDraftIdentityCurrent()) throw new Error('空间或账号已切换，点此重试')
        if (!moment || moment.kind === 'system' || moment.authorRole !== id.role) throw new Error('只能编辑自己发布的回忆')
        editMoment = moment
        this.applyEditMoment(moment, editFieldsOf(moment))
        wx.setNavigationBarTitle({ title: '编辑回忆' })
      } catch (err) {
        if (!this.unloaded && !this.checkDraftAccountChanged()) {
          this.setData({ editLoading: false, editError: err instanceof Error ? err.message : '加载失败' })
        }
        return
      }
    }
    const persistReviewedDraft = await this.restoreDraft(editMoment)
    if (this.unloaded || this.checkDraftAccountChanged()) return
    if (!this.isDraftIdentityCurrent()) {
      this.setData({ draftLoading: false, editLoading: false, draftReadFailed: false,
        recapDraftMonth: '', recapDraftDate: '', editError: '空间或账号已切换，点此重试' })
      return
    }
    this.setData({ draftLoading: false, editLoading: false })
    if (this.draftBlocked()) return
    if (this.editId) {
      this.editReady = true
      if (persistReviewedDraft) this.saveDraft()
      if (options.correction) this.applyPublishCorrection(options.correction)
    }
    if (!this.editId && this.wishFulfill && !this.data.content.trim() && !this.data.pendingResult) {
      const content = this.wishFulfill.title
      this.setData({ content, ...contentFlags(content), canPost: this.syncCanPost({ content }) })
    }
    this.updateMediaRemaining()
  },

  draftBlocked() {
    return this.data.draftAccountChanged || this.data.draftLoading || this.data.draftReadFailed || !!this.data.recapDraftMonth || !!this.data.editError
  },

  canUseDraftRecovery(event?: WechatMiniprogram.BaseEvent) {
    const version = event?.currentTarget?.dataset.recovery
    return !this.unloaded && !this.pageHidden && !this.startingNewDraft && !this.data.draftExitNavigating &&
      !this.data.draftLoading && !this.data.editLoading && this.isDraftIdentityCurrent() &&
      (version === undefined || Number(version) === this.data.draftRecoveryVersion)
  },

  onRetryDraft(event?: WechatMiniprogram.BaseEvent) {
    if (this.data.draftReadFailed && this.canUseDraftRecovery(event)) return this.onLoad(this.loadOptions)
  },

  async onReturnFromDraftReadFailure(event: WechatMiniprogram.BaseEvent) {
    if (!this.data.draftReadFailed || !this.canUseDraftRecovery(event)) return
    const version = this.data.draftRecoveryVersion
    const session = captureCoupleWriteSession()
    const isActive = () => !this.unloaded && !this.pageHidden && version === this.data.draftRecoveryVersion &&
      !!session.getCurrent() && this.isDraftIdentityCurrent()
    this.setData({ draftExitNavigating: true })
    try {
      try { await this.navigateComposeReturn('navigateBack') } catch {
        if (isActive()) await this.navigateComposeReturn('switchTab')
      }
    } catch {
      if (isActive()) {
        this.clearComposeExit()
        wx.showToast({ title: '退出失败，请重试', icon: 'none' })
      }
    }
  },

  async onImportLegacyDraft() {
    if (!this.data.legacyDraftAvailable || this.startingNewDraft || this.pageHidden || !this.canPickMedia()) return
    const requestId = this.requestId
    const identity = this.draftIdentity
    const session = captureCoupleWriteSession()
    const hideCount = this.hideCount
    const isCurrent = () => !this.unloaded && !this.pageHidden && hideCount === this.hideCount &&
      identity === this.draftIdentity && !!session.getCurrent() && this.isDraftIdentityCurrent()
    this.startingNewDraft = true
    try {
      const confirmed = await this.confirmComposeExit({ title: '导入旧版草稿？',
        content: '旧版草稿没有账号记录。请确认它属于你，再导入当前空间。',
        confirmText: '导入', cancelText: '取消' })
      if (!confirmed || !isCurrent() || requestId !== this.requestId || !this.canPickMedia() ||
          this.hasNewDraft || this.data.content || this.draftTimer || this.nativeMediaPicker ||
          this.data.images.length || this.data.video || this.data.livePhotos.length || this.data.voice || this.data.locationFull ||
          this.data.tagSelected !== '' || this.data.momentDate !== this.initialDraftDate) return
      const draft = importLegacyComposeDraft()
      if (!draft) throw new Error('旧稿已变化')
      this.applyNewDraft(draft)
      this.setData({ legacyDraftAvailable: false })
      this.updateMediaRemaining()
    } catch {
      if (isCurrent()) wx.showToast({ title: '暂时无法导入旧稿', icon: 'none' })
    } finally {
      this.startingNewDraft = false
    }
  },

  async onContinueDraft(event?: WechatMiniprogram.BaseEvent) {
    const draft = this.recapDraft
    if (!draft || !this.canUseDraftRecovery(event)) return
    const identity = this.draftIdentity
    const session = captureCoupleWriteSession()
    const hideCount = this.hideCount
    const canContinue = () => this.recapDraft === draft && !this.startingNewDraft && !this.unloaded && !this.pageHidden &&
      hideCount === this.hideCount && identity === this.draftIdentity && !!session.getCurrent() && this.isDraftIdentityCurrent()
    try {
      await waitForComposeDraftSave()
      if (!canContinue()) return
      if (JSON.stringify(readComposeDraft()) !== JSON.stringify(draft)) return this.onLoad(this.loadOptions)
    } catch {
      if (canContinue()) return this.onLoad(this.loadOptions)
      return
    }
    this.applyNewDraft(draft)
    this.recapDraft = null
    this.setData({ recapDraftMonth: '', recapDraftDate: '', recapMonthUnavailable: false })
    this.updateMediaRemaining()
  },

  async onStartNewDraft(event?: WechatMiniprogram.BaseEvent) {
    const draft = this.recapDraft
    const readFailed = this.data.draftReadFailed
    if ((!draft && !readFailed) || !this.canUseDraftRecovery(event) || (draft && this.data.recapMonthUnavailable)) return
    const identity = this.draftIdentity
    const session = captureCoupleWriteSession()
    const hideCount = this.hideCount
    const canStart = () => !this.unloaded && !this.pageHidden && hideCount === this.hideCount &&
      identity === this.draftIdentity && draft === this.recapDraft && !!session.getCurrent() && this.isDraftIdentityCurrent()
    this.startingNewDraft = true
    try {
      const content = readFailed ? '开始新稿后，保存新内容可能覆盖原来的本机草稿。'
        : '原草稿会保留，可从首页继续。'
      const confirmed = await this.confirmComposeExit({
        title: '开始新稿？', content,
        confirmText: '开始新稿', cancelText: '取消',
      })
      if (!confirmed || !canStart()) return
      if (draft) {
        // 等待前台刷新，确认目标月仍有可选日期。
        while (this.foregroundDateRefresh) {
          await this.foregroundDateRefresh
          if (!canStart()) return
        }
        this.updateMomentDateBounds(getCouple()?.startDate)
        if (this.data.recapMonthUnavailable) return
      }
      if (draft) {
        if (JSON.stringify(readComposeDraft()) !== JSON.stringify(draft)) {
          await this.onLoad(this.loadOptions)
          return
        }
        this.draftId = this.requestId
      }
      this.recapDraft = null
      this.editReady = !!this.editId
      this.replaceUnreadDraft = readFailed
      this.setData({ draftReadFailed: false, recapDraftMonth: '', recapDraftDate: '', canPost: !!this.editId })
      this.updateMediaRemaining()
    } catch {
      if (!this.unloaded && !this.pageHidden) wx.showToast({ title: '暂时无法开始新稿，请重试', icon: 'none' })
    } finally {
      this.startingNewDraft = false
    }
  },

  onRetryEdit() {
    if (!this.unloaded && !this.data.draftLoading && !this.data.editLoading && this.data.editError) {
      return this.onLoad(this.loadOptions)
    }
  },

  applyEditMoment(moment: EditableMoment, base: RitualEditFields, draft?: RitualEditFields & { tagExplicit?: boolean | null }) {
    this.editBase = base
    this.editVersions = moment.editVersions
    this.editOriginalMediaCount = (moment.images?.length || 0) + (moment.videos?.length || 0) +
      Number(!!moment.videoCover) + (moment.livePhotos?.length || 0) * 2 + (moment.voices?.length || 0)
    const fields = draft || base
    const nextEditingLockedCapsule = moment.capsuleLocked === true
    const editVoices = fields.editVoices || []
    const patch = {
      ...fields,
      ...contentFlags(fields.content),
      ...moodView(fields.mood),
      editingLockedCapsule: nextEditingLockedCapsule, capsuleEnabled: !!fields.unlockDate,
      unlockDate: fields.unlockDate || '', unlockDateLabel: capsuleDateLabel(fields.unlockDate || ''), unlockCountdown: capsuleCountdown(fields.unlockDate || ''),
      tagExplicit: draft?.tagExplicit ?? null,
      images: fields.editImages || moment.images || [],
      livePhotos: (fields.editLivePhotos || []).map((item, index) => ({ ...item, id: `existing-${index}` })),
      video: fields.editVideo?.videos[0] || '', videoCover: fields.editVideo?.videoCover || '',
      editVideos: fields.editVideo?.videos || [], editingLegacyVideos: (base.editVideo?.videos.length || 0) > 1,
      editVoices, editVoiceTotalSeconds: this.totalEditVoiceSeconds(editVoices), voice: this.firstEditVoice(editVoices), attachmentEditRevision: this.data.attachmentEditRevision + 1,
      momentDateLabel: formatMomentDateLabel(fields.momentDate),
      momentDateError: this.dateError(fields.momentDate),
      location: fields.locationFull?.name || '',
      locationRevision: this.nextLocationRevision(fields.locationFull),
    }
    this.contentDirty = false
    this.setData({ ...patch, canPost: draft ? (nextEditingLockedCapsule || this.syncCanPost(patch)) : true })
  },

  async reviewEditConflict() {
    const base = this.editBase
    if (!base || !this.editReady) return
    const draft = this.editedFields()
    const tagExplicit = this.data.tagExplicit
    if (this.draftTimer) {
      clearTimeout(this.draftTimer as number)
      this.draftTimer = 0
      this.saveDraft()
    }
    this.editReady = false
    this.locationAttempt++
    this.clearImageOrder()
    this.onImageTouchEnd()
    this.contentDirty = false
    this.setData({ editLoading: true, locationOpening: false, content: this.data.content })
    const canReview = () => !this.unloaded && !this.pageHidden && this.isDraftIdentityCurrent()
    try {
      const moment = await getMoment(this.editId)
      if (!canReview()) return
      if (!moment || moment.kind === 'system' || moment.authorRole !== this.data.role) throw new Error('无法读取当前回忆')
      const latest = editFieldsOf(moment)
      const changed = editFieldNames.filter(field => !sameEditField(draft, base, field) && !sameEditField(draft, latest, field))
      const conflicts = changed.filter(field => {
        const key = editFields[field].key
        return !sameEditField(base, latest, field) || this.editVersions?.[key] !== moment.editVersions?.[key]
      })
      const decisions = await chooseEditFields(conflicts, draft, latest, canReview)
      if (!decisions || !canReview()) return
      if (conflicts.includes('editVideo') && !decisions.has('editVideo')) this.editVideoIntent = ''
      const keep = (field: keyof RitualEditFields) => changed.includes(field) && (!conflicts.includes(field) || decisions.has(field))
      this.applyEditMoment(moment, latest, {
        mood: keep('mood') ? draft.mood : latest.mood,
        unlockDate: moment.capsuleLocked && keep('unlockDate') ? draft.unlockDate : latest.unlockDate,
        content: keep('content') ? draft.content : latest.content,
        tagSelected: keep('tagSelected') ? draft.tagSelected : latest.tagSelected,
        tagExplicit: keep('tagSelected') ? tagExplicit : null,
        momentDate: keep('momentDate') ? draft.momentDate : latest.momentDate,
        locationFull: keep('locationFull') ? draft.locationFull : latest.locationFull,
        editImages: keep('editImages') ? retainEditImages(draft.editImages, latest.editImages) : latest.editImages,
        editVideo: keep('editVideo') ? rebaseEditVideo(base.editVideo, draft.editVideo, latest.editVideo) : latest.editVideo,
        editLivePhotos: keep('editLivePhotos') ? keepAfterRemovals(base.editLivePhotos, draft.editLivePhotos, latest.editLivePhotos, livePhotoKey) : latest.editLivePhotos,
        editVoices: keep('editVoices') ? keepAfterRemovals(base.editVoices, draft.editVoices, latest.editVoices, voiceKey) : latest.editVoices,
      })
      this.updateMediaRemaining()
      this.setData({ editConflict: false })
      this.editReady = true
      this.saveDraft()
    } catch {
      if (canReview()) wx.showToast({ title: '暂时无法核对，请重试', icon: 'none' })
    } finally {
      if (!this.unloaded) {
        this.editReady = true
        this.contentDirty = false
        this.setData({ editLoading: false, content: this.data.content })
      }
    }
  },

  editedFields(): RitualEditFields {
    const { content, tagSelected, momentDate, locationFull, images, video, videoCover } = this.data
    const videos = this.data.editVideos[0] === video ? this.data.editVideos : video ? [video] : []
    return { content, tagSelected, momentDate, locationFull, editImages: images,
      ...(this.data.mood || (this.editBase as RitualEditFields | null)?.mood ? { mood: this.data.mood } : {}),
      ...(this.data.editingLockedCapsule ? { unlockDate: this.data.unlockDate } : {}),
      editLivePhotos: this.data.livePhotos.map(({ cover, video, duration }) => ({ cover, video, duration })),
      editVoices: this.data.editVoices,
      editVideo: { videos, videoCover } }
  },

  isDraftIdentityCurrent() {
    const identity = this.draftIdentity
    const current = getSession()
    return !this.data.draftAccountChanged && !!identity && current?.status === 'ready' &&
      current.coupleId === identity.coupleId && current.role === identity.role && current.openid === identity.openid
  },

  checkDraftAccountChanged() {
    const current = getSession()
    if (!this.draftIdentity || !current?.openid || current.openid === this.draftIdentity.openid) return false
    if (!this.unloaded && !this.data.draftAccountChanged) {
      this.resumeRecordSettings = null
      this.recordPermissionAttempt++
      this.clearMediaMountWatch()
      this.setData({ draftAccountChanged: true, textareaFocused: false, resumeContentCursor: null, recordPending: false, posting: false })
    }
    return true
  },

  async onReturnFromDraftAccountChange() {
    if (!this.data.draftAccountChanged || this.data.draftExitNavigating || this.unloaded || this.pageHidden) return
    const hideCount = this.hideCount
    const isActive = () => !this.unloaded && !this.pageHidden && hideCount === this.hideCount
    this.setData({ draftExitNavigating: true })
    try {
      try { await wx.navigateBack() } catch {
        if (isActive()) await wx.switchTab({ url: '/pages/home/home' })
      }
    } catch {
      if (isActive()) {
        this.setData({ draftExitNavigating: false })
        wx.showToast({ title: '返回失败，请重试', icon: 'none' })
      }
    }
  },

  draftScope() {
    const identity = this.draftIdentity
    return JSON.stringify([identity?.coupleId, identity?.role, identity?.openid, this.editId, this.draftId])
  },

  dateError(momentDate: string, maxMomentDate?: string, minMomentDate?: string): string {
    if (this.editBase?.momentDate === momentDate) return ''
    if (momentDate < (minMomentDate ?? this.data.minMomentDate)) return '回忆日期早于「在一起」开始日，请重新选择'
    if (momentDate > (maxMomentDate ?? this.data.maxMomentDate)) return '回忆日期晚于今天，请重新选择'
    return ''
  },

  updateMomentDateBounds(startDate?: string) {
    const minMomentDate = startDate ?? this.data.minMomentDate
    const maxMomentDate = todayKey()
    const first = this.recapDraft ? firstRecapDate(this.loadOptions.recapMonth || '', minMomentDate, maxMomentDate) : ''
    const recapMonthUnavailable = !!this.recapDraft && !first
    // 旧稿尚未载入时，面板中的日期是新稿预设；只修正越界预设，不改已选日期。
    let momentDate = first && (this.data.momentDate < first || this.data.momentDate > maxMomentDate) ? first : this.data.momentDate
    if (maxMomentDate > this.data.maxMomentDate && momentDate === this.data.maxMomentDate && momentDate === this.initialDraftDate &&
        !this.editId && !this.draftId && !this.data.fromRecap && !this.data.saved && !this.data.posting &&
        !this.momentDatePicked && !this.restoredNewDraft && !this.hasNewDraft && !this.data.content &&
        !this.data.images.length && !this.data.livePhotos.length && !this.data.video && !this.data.voice && !this.ownsRecording &&
        !this.data.locationFull && !this.data.tagSelected && !this.data.voiceCandidate && !this.draftTimer) {
      momentDate = maxMomentDate
    }
    if (momentDate !== this.data.momentDate) this.initialDraftDate = momentDate
    const momentDateLabel = formatMomentDateLabel(momentDate)
    const contentPlaceholder = composePlaceholder()
    const momentDateError = this.requestId ? this.dateError(momentDate, maxMomentDate, minMomentDate) : ''
    if (minMomentDate !== this.data.minMomentDate || maxMomentDate !== this.data.maxMomentDate ||
        momentDate !== this.data.momentDate || recapMonthUnavailable !== this.data.recapMonthUnavailable ||
        momentDateLabel !== this.data.momentDateLabel || momentDateError !== this.data.momentDateError ||
        contentPlaceholder !== this.data.contentPlaceholder) {
      if (this.data.capsuleEnabled && maxMomentDate !== this.data.maxMomentDate) this.refreshCapsuleChoices()
      this.setData({ minMomentDate, maxMomentDate, ...capsuleDateBounds(maxMomentDate),
        unlockCountdown: capsuleCountdown(this.data.unlockDate, maxMomentDate),
        momentDate, momentDateLabel, momentDateError, recapMonthUnavailable, contentPlaceholder,
        dateShortcuts: this.editId ? [] : composeDateShortcuts(minMomentDate, maxMomentDate) })
    }
  },

  scheduleBusinessDayRefresh() {
    this.clearBusinessDayRefresh()
    const timer = setTimeout(() => {
      if (this.businessDayTimer !== timer || this.pageHidden || this.unloaded) return
      this.businessDayTimer = undefined
      if (this.checkDraftAccountChanged() || this.data.draftAccountChanged) return
      this.updateMomentDateBounds(this.isDraftIdentityCurrent() ? getCouple()?.startDate : undefined)
      this.scheduleBusinessDayRefresh()
    }, msUntilNextBusinessDay())
    this.businessDayTimer = timer
  },

  clearBusinessDayRefresh() {
    if (this.businessDayTimer !== undefined) clearTimeout(this.businessDayTimer)
    this.businessDayTimer = undefined
  },

  async refreshComposeLimits() {
    if (this.unloaded || !this.isDraftIdentityCurrent()) return
    const identity = this.draftIdentity
    try {
      const session = captureCoupleWriteSession()
      await syncSession(true)
      if (!this.unloaded && identity === this.draftIdentity && !this.checkDraftAccountChanged() &&
          session.getCurrent() && this.isDraftIdentityCurrent()) {
        this.updateMomentDateBounds(getCouple()?.startDate)
        this.updateMediaRemaining()
      }
    } catch { /* 保留当前日期范围和媒体名额，下一次显示时可重试 */ }
  },

  onShow() {
    const returning = this.pageHidden
    this.pageHidden = false
    if (this.removedMedia && Date.now() >= this.removedMedia.expires) this.finishRemoval(true)
    syncTheme(this)
    // 返页时更新按钮版本，忽略上次可见时已排队的点击。
    if (returning) this.setData({ draftRecoveryVersion: this.data.draftRecoveryVersion + 1, imageOrderVersion: ++imageOrderVersion })
    if (returning || (this.exitingCompose && !this.exitingCompose.getCurrent())) this.clearComposeExit()
    if (this.checkDraftAccountChanged() || this.data.draftAccountChanged) return
    this.syncMediaMount()
    // 地图可能先露出表单，再交付选中的地点。
    const picker = this.locationPickerPending
    const locationPicking = !!(picker?.native && picker.ownsResult())
    if (locationPicking !== this.data.locationPicking || this.data.locationOpening) {
      this.setData({ locationPicking, locationOpening: false })
    }
    if (this.publishReceiptNavigation && !this.publishReceiptNavigation.ownsReceipt()) this.clearPublishReceiptNavigation()
    if (this.continuePublishAttempt && !this.continuePublishAttempt.isCurrent()) this.clearContinuePublishAttempt()
    if (this.savedReturnAttempt && !this.savedReturnAttempt.getCurrent()) this.clearSavedReturnAttempt()
    this.updateMomentDateBounds(this.isDraftIdentityCurrent() ? getCouple()?.startDate : undefined)
    this.scheduleBusinessDayRefresh()
    this.resumeRecordSettings?.()
    if (!this.editId && this.data.editError) return this.onRetryEdit()
    if (returning && this.data.draftLoading) this.retryDraftLoadOnOffline = true
    if (!returning || (this.data.saved && this.data.fromRecap)) return
    if (this.requestId && this.canPickMedia(true) && !this.data.publishDeleted &&
        this.data.draftSaveStatus !== 'retrying' && hasUnavailableComposeDraftMedia(this.draftSnapshot())) {
      this.saveDraft(false, undefined, { refreshMedia: true })
    }
    const refresh = this.refreshComposeLimits().finally(() => {
      if (this.foregroundDateRefresh === refresh) this.foregroundDateRefresh = null
    })
    this.foregroundDateRefresh = refresh
    return refresh
  },

  onHide() {
    this.pageHidden = true
    this.clearCapsuleFold()
    this.clearMediaMountWatch()
    this.clearBusinessDayRefresh()
    this.livePhotoPrompt = null
    this.attachmentRemovalPrompt = null
    this.hideCount++
    this.clearPublishReceiptNavigation()
    if (this.data.draftPreviewOpen || this.data.draftPreviewResumeTop || this.data.textareaFocused ||
        this.data.resumeContentCursor !== null || this.contentDirty) {
      this.contentDirty = false
      this.setData({ draftPreviewOpen: false, draftCoverPicker: 0, draftPreviewResumeTop: 0,
        textareaFocused: false, resumeContentCursor: null, content: this.data.content })
    }
    this.clearReturnTimer()
    this.clearSavedReturnAttempt()
    this.clearContinuePublishAttempt()
    if (!this.resumeRecordSettings) {
      this.recordPermissionAttempt++
      if (this.data.recordPending && !this.ownsRecording) this.setData({ recordPending: false })
    }
    if (this.mediaQuotaRefresh && !this.nativeMediaPicker) this.mediaPickAttempt++
    this.clearPhotoPreview()
    this.clearImageOrder()
    this.onImageTouchEnd()
    this.stopComposePlayback()
    this.interruptComposeRecording()
    this.saveDraftOnPageExit()
  },

  saveDraftOnPageExit() {
    // 离页立即保存当前快照，取消旧定时器，避免它在后台再次写入同一草稿。
    if (this.data.draftSaveStatus === 'retrying' && !this.draftTimer) return
    const skipUnchangedWrite = !this.draftTimer && this.data.draftSaveStatus === 'saved'
    if (this.draftTimer) {
      clearTimeout(this.draftTimer as number)
      this.draftTimer = 0
    }
    if (!this.data.draftExitNavigating && !this.data.posting && !this.skipDraftSaveOnUnload) {
      this.saveDraft(false, undefined, { skipUnchangedWrite })
    }
  },

  onUnload() {
    if (this.capsuleFoldTimer !== undefined) clearTimeout(this.capsuleFoldTimer)
    this.clearMediaMountWatch()
    this.finishRemoval()
    this.clearBusinessDayRefresh()
    this.photoPreview = null
    this.publishReceiptNavigation = null
    this.savedReturnAttempt = null
    this.continuePublishAttempt = null
    this.unwatchLateVoice?.()
    this.clearReturnTimer()
    this.recordPermissionAttempt++
    this.resumeRecordSettings = null
    this.stopComposePlayback()
    if (this.cancelUploadTimer) clearTimeout(this.cancelUploadTimer)
    this.imageDragAttempt++
    this.imageDragCandidate = null
    this.imageDragIdentifier = null
    this.imageDragState = null
    this.stopRecordTimer()
    this.saveDraftOnPageExit()
    this.exitingCompose = null
    if (this.ownsRecording && !this.skipDraftSaveOnUnload && this.isDraftIdentityCurrent()) {
      this.lateRecordingSave = captureLateComposeVoice(this.requestId, this.draftId)
    }
    this.unloaded = true
    if (this.data.recording) this.requestRecordingStop()
  },

  async restoreDraft(moment?: EditableMoment) {
    try {
      if (!this.editId) {
        const pending = pendingSubmissions.get(this.draftScope())
        if (pending) await pending
      }
      if (this.unloaded || !this.isDraftIdentityCurrent()) return
      if (!this.editId && !this.draftId && this.data.fromRecap) {
        const month = this.loadOptions.recapMonth
        const matching = listAdditionalComposeDrafts?.().find(({ draft }) => draft.momentDate.slice(0, 7) === month)
        if (matching) this.draftId = matching.draftId
      }
      await waitForComposeDraftSave(this.editId, this.draftId)
      if (this.unloaded || !this.isDraftIdentityCurrent()) return
      const draft = readComposeDraft(this.editId, moment ? (requestId, source, intent) =>
        confirmedMomentVideoEdit(moment, requestId, source, intent) : undefined, this.draftId,
        moment ? (requestId, source) => confirmedMomentImageEdit?.(moment, requestId, source) : undefined)
      const confirmRequest = !this.editId && this.loadOptions.confirmRequest
      const expectedDraftRequest = !this.editId && this.loadOptions.draftRequest
      if ((!draft && !this.editId && this.loadOptions.draftId) ||
          (confirmRequest && (draft?.requestId !== confirmRequest || !draft?.pendingResult)) ||
          (expectedDraftRequest && (draft?.requestId !== expectedDraftRequest || draft?.pendingResult))) {
        this.setData({ editError: '这份草稿已变化，请返回后重新打开', canPost: false })
        return
      }
      if (!draft) {
        if (!this.editId && !this.draftId) {
          try { this.setData({ legacyDraftAvailable: hasLegacyComposeDraft() }) } catch { /* 旧稿读取独立于当前草稿 */ }
        }
        return
      }
      if (!this.editBase) {
        const draftMonth = draft.momentDate.slice(0, 7)
        if (this.data.fromRecap && !this.draftId && draftMonth !== this.loadOptions.recapMonth) {
          this.recapDraft = draft
          this.setData({ recapDraftMonth: draftMonth, recapDraftDate: draft.momentDate })
          return
        }
        this.applyNewDraft(draft)
      } else {
        const base = this.editBase
        this.requestId = draft.requestId
        this.restoredDraftRequestId = draft.requestId
        this.correctionRequestId = draft.correctionRequestId || ''
        this.correctionDraftId = draft.correctionDraftId || ''
        // 视频失效时会回退到原视频，字段即使相同也要保留意图供保存时回查。
        this.editVideoIntent = draft.editVideoIntent || ''
        this.setData({ missingDraftMedia: !!draft.missingMedia, missingAttachments: draft.missingAttachments || {},
          missingUnknownMedia: !!draft.missingUnknownMedia })
        let fields = editFieldNames.filter(field => (draft as RitualDraft)[field] !== undefined && !sameEditField(draft, draft.editBase || base, field))
        if (!fields.length) return
        const conflicts = fields.filter(field => {
          if (sameEditField(draft, base, field)) return false
          const key = editFields[field].key
          return !draft.editBase || !sameEditField(draft.editBase, base, field) ||
            (!!draft.editVersions && draft.editVersions[key] !== this.editVersions?.[key])
        })
        if (conflicts.length) {
          const restore = await chooseEditFields(conflicts, draft, base, () =>
            !this.unloaded && !this.pageHidden && this.isDraftIdentityCurrent())
          if (this.unloaded || !this.isDraftIdentityCurrent()) return
          if (!restore) {
            this.setData({ editError: '暂时无法核对编辑草稿', canPost: false })
            return
          }
          if (conflicts.includes('editVideo') && !restore.has('editVideo')) this.editVideoIntent = ''
          fields = fields.filter(field => !conflicts.includes(field) || restore.has(field))
        }
        const ritual = draft as RitualDraft
        const ritualBase: RitualEditFields = base
        const mood = fields.includes('mood') ? ritual.mood : ritualBase.mood
        const unlockDate = this.data.editingLockedCapsule && fields.includes('unlockDate') ? ritual.unlockDate : ritualBase.unlockDate
        const content = fields.includes('content') ? draft.content : base.content
        const tagSelected = fields.includes('tagSelected') ? draft.tagSelected : base.tagSelected
        const momentDate = fields.includes('momentDate') ? draft.momentDate : base.momentDate
        const locationFull = fields.includes('locationFull') ? draft.locationFull : base.locationFull
        const images = fields.includes('editImages') ? retainEditImages(draft.editImages, base.editImages) : this.data.images
        const media = fields.includes('editVideo')
          ? rebaseEditVideo(draft.editBase?.editVideo, draft.editVideo, base.editVideo) || base.editVideo : base.editVideo
        const video = media?.videos[0] || ''
        const videoCover = media?.videoCover || ''
        const retainedLive: MomentLivePhoto[] = fields.includes('editLivePhotos') && draft.editBase?.editLivePhotos
          ? keepAfterRemovals(draft.editBase.editLivePhotos, draft.editLivePhotos, base.editLivePhotos, livePhotoKey) : base.editLivePhotos || []
        const livePhotos = retainedLive.map((item, index) => ({ ...item, id: `existing-${index}` }))
        const editVoices = fields.includes('editVoices') && draft.editBase?.editVoices
          ? keepAfterRemovals(draft.editBase.editVoices, draft.editVoices, base.editVoices, voiceKey) : base.editVoices || []
        const voice = this.firstEditVoice(editVoices)
        this.contentDirty = false
        this.setData({ content, ...contentFlags(content), ...moodView(mood),
          capsuleEnabled: !!unlockDate, unlockDate: unlockDate || '', unlockDateLabel: capsuleDateLabel(unlockDate || ''), unlockCountdown: capsuleCountdown(unlockDate || ''),
          tagSelected, tagExplicit: fields.includes('tagSelected') ? draft.tagExplicit ?? null : null,
          momentDate, locationFull, images, video, videoCover, livePhotos, editVoices, voice,
          editVideos: media?.videos || [], editVoiceTotalSeconds: this.totalEditVoiceSeconds(editVoices),
          attachmentEditRevision: this.data.attachmentEditRevision + 1,
          videoCoverMissing: fields.includes('editVideo') && !!draft.videoCoverMissing,
          missingDraftMedia: !!draft.missingMedia, location: locationFull?.name || '',
          locationRevision: this.nextLocationRevision(locationFull),
          draftSaveStatus: fields.length && !conflicts.length ? (draft.temporaryMedia ? 'temporary-media' : 'saved') : '',
          momentDateLabel: formatMomentDateLabel(momentDate),
          momentDateError: this.dateError(momentDate),
          canPost: this.data.editingLockedCapsule || this.computeCanPost(content, images, livePhotos, video, voice),
        })
        this.syncMediaMount()
        if (fields.length) wx.showToast({ title: '已恢复上次草稿', icon: 'none' })
        return conflicts.length > 0
      }
    } catch (error) {
      if (this.unloaded || !this.isDraftIdentityCurrent()) return
      if (DraftAccountUnverifiedError && error instanceof DraftAccountUnverifiedError) {
        this.setData({ editError: error.message, canPost: false })
      } else this.setData({ draftReadFailed: true, canPost: false })
    }
  },

  applyNewDraft(draft: NonNullable<ReturnType<typeof readComposeDraft>>) {
    const { pendingMediaReceipts, trustedUploadReceipts, missingMedia, temporaryMedia, videoCoverMissing, ...fields } = draft
    const ritual = draft as RitualDraft
    const unlockDate = validMomentDate(ritual.unlockDate) ? ritual.unlockDate : ''
    if (ritual.wishFulfill && ritual.wishFulfill.coupleId === this.draftIdentity?.coupleId) this.wishFulfill = ritual.wishFulfill
    const draftRecoveryVersion = this.data.draftRecoveryVersion + (this.requestId === draft.requestId ? 0 : 1)
    this.requestId = draft.requestId
    this.restoredNewDraft = true
    this.restoredDraftRequestId = draft.requestId
    this.pendingMediaReceipts = pendingMediaReceipts || []
    this.trustedUploadReceipts = trustedUploadReceipts || []
    this.contentDirty = false
    this.setData({
      ...fields,
      ...contentFlags(draft.content), ...moodView(ritual.mood),
      capsuleEnabled: !!(ritual.capsuleEnabled || unlockDate), unlockDate, unlockDateLabel: capsuleDateLabel(unlockDate), unlockCountdown: capsuleCountdown(unlockDate),
      wishTitle: this.wishFulfill?.title || '',
      tagExplicit: draft.tagExplicit ?? null,
      photosForRepair: draft.photosForRepair || [],
      publishResultNotFound: false,
      ...(draftRecoveryVersion !== this.data.draftRecoveryVersion ? {
        photoToolsOpen: false, imageOrderIndex: -1, imageOrderVersion: ++imageOrderVersion,
      } : {}),
      draftRecoveryVersion,
      draftPreviewResumeTop: 0,
      locationRevision: this.nextLocationRevision(draft.locationFull),
      restoredDraftContent: !!draft.content.trim(),
      resumeContentCursor: null,
      voiceCandidate: draft.voiceCandidate || null,
      publishDeleted: !!draft.publishDeleted,
      correctionMediaPending: draft.correctionMediaPending ?? !!(draft.existingMomentId &&
        (draft.missingMedia || draft.images.length || draft.video || draft.livePhotos.length || draft.voice)),
      missingDraftMedia: missingMedia,
      missingAttachments: draft.missingAttachments || {},
      missingUnknownMedia: !!draft.missingUnknownMedia,
      videoCoverMissing: !!videoCoverMissing,
      draftSaveStatus: temporaryMedia ? 'temporary-media' : missingMedia ? '' : 'saved',
      momentDateLabel: formatMomentDateLabel(draft.momentDate),
      momentDateError: this.dateError(draft.momentDate),
      canPost: this.computeCanPost(draft.content, draft.images, draft.livePhotos, draft.video, draft.voice),
    })
    this.syncMediaMount()
    this.watchLateVoice(draft.voice)
    wx.showToast({ title: missingMedia ? '部分草稿媒体已失效' : '已恢复上次草稿', icon: 'none' })
  },

  watchLateVoice(restoredVoice: VoiceDraft | null) {
    this.unwatchLateVoice?.()
    const scope = this.draftScope()
    const accept = (saved: SavedComposeDraft) => {
      if (this.unloaded || this.data.draftExitNavigating || this.data.posting || this.data.pendingResult || this.skipDraftSaveOnUnload ||
          !this.isDraftIdentityCurrent() || !saved.isCurrent() || saved.draft.requestId !== this.requestId ||
          this.data.voice?.path !== restoredVoice?.path) return
      const draft = readComposeDraft('', undefined, this.draftId)
      if (draft?.voiceCandidate) {
        this.stopVoicePreview()
        this.setData({ voiceCandidate: draft.voiceCandidate })
        this.syncMediaMount()
        return
      }
      const voice = draft?.voice
      if (!voice || voice.path === this.data.voice?.path) return
      // 只同步迟到的语音，保留重开页当前的其他输入。
      this.pendingMediaReceipts = []
      this.trustedUploadReceipts = []
      this.stopVoicePreview()
      this.setData({ voice, canPost: this.syncCanPost({ voice }), missingAttachments: draft.missingAttachments || {},
        missingDraftMedia: draft.missingMedia, draftSaveStatus: this.data.draftSaveStatus === 'saved' && saved.temporaryMedia
          ? 'temporary-media' : this.data.draftSaveStatus })
      this.updateMediaRemaining()
    }
    lateVoiceListeners.set(scope, accept)
    this.unwatchLateVoice = () => {
      if (lateVoiceListeners.get(scope) === accept) lateVoiceListeners.delete(scope)
    }
  },

  scheduleDraftSave() {
    this.savedExitDraft = null
    // Keep the exit control reachable after the user clears an already saved draft.
    if (this.data.draftSaveStatus && this.data.draftSaveStatus !== 'dirty') this.setData({ draftSaveStatus: 'dirty' })
    this.pendingMediaReceipts = []
    this.trustedUploadReceipts = []
    if (this.draftTimer) clearTimeout(this.draftTimer as number)
    this.draftTimer = setTimeout(() => {
      this.draftTimer = 0
      this.saveDraft()
    }, 600)
  },

  clearUnchangedDraft() {
    const { requestId, editId, draftTimer } = this
    return queueUnchangedComposeDraftRemoval(requestId, editId, () =>
      this.requestId === requestId && this.editId === editId && this.draftTimer === draftTimer && this.isDraftIdentityCurrent(), this.draftId
    ).then(removed => {
      if (removed && this.requestId === requestId && this.isDraftIdentityCurrent()) {
        this.restoredDraftRequestId = ''
        if (editId) clearMomentVideoEdit(editId, requestId)
      }
      return undefined
    })
  },

  draftSnapshot(outcome?: Pick<ComposeDraft, 'pendingResult' | 'publishCorrection' | 'existingMomentId' | 'correctionMediaPending'>): RitualDraft {
    const { content, tagSelected, momentDate, location, locationFull, images, video, videoCover, livePhotos, voice } = this.data
    const snapshot: RitualDraft = { requestId: this.requestId, content, tagSelected, momentDate, location, locationFull, images, video, videoCover, livePhotos, voice, pendingResult: this.data.pendingResult }
    if (this.data.tagExplicit !== null) snapshot.tagExplicit = this.data.tagExplicit
    if (video && !videoCover && this.data.videoCoverMissing) snapshot.videoCoverMissing = true
    if (this.data.photosForRepair.length) snapshot.photosForRepair = this.data.photosForRepair
    if (Object.keys(this.data.missingAttachments).length) snapshot.missingAttachments = this.data.missingAttachments
    if (this.data.missingUnknownMedia) snapshot.missingUnknownMedia = true
    if (this.data.mood) snapshot.mood = this.data.mood
    if (!this.editId) {
      if (this.wishFulfill) snapshot.wishFulfill = this.wishFulfill
      if (this.data.capsuleEnabled) {
        snapshot.capsuleEnabled = true
        if (this.data.unlockDate) snapshot.unlockDate = this.data.unlockDate
      }
      if (this.data.voiceCandidate) snapshot.voiceCandidate = this.data.voiceCandidate
      if (this.data.publishCorrection) snapshot.publishCorrection = true
      if (this.data.publishDeleted) snapshot.publishDeleted = true
      if (this.pendingMediaReceipts.length) snapshot.pendingMediaReceipts = this.pendingMediaReceipts
      if (this.trustedUploadReceipts.length) snapshot.trustedUploadReceipts = this.trustedUploadReceipts
      if (this.data.existingMomentId) {
        snapshot.existingMomentId = this.data.existingMomentId
        snapshot.correctionMediaPending = this.data.correctionMediaPending
      }
      if (this.data.missingDraftMedia) snapshot.missingMedia = true
      Object.assign(snapshot, outcome)
    }
    if (this.editBase) {
      Object.assign(snapshot, this.editedFields())
      // 保留旧稿的附件快照；移除意图只由编辑字段与原基线的差异决定。
      snapshot.editBase = this.editBase
      snapshot.editVersions = this.editVersions || {}
      if (this.editVideoIntent) snapshot.editVideoIntent = this.editVideoIntent
      if (this.correctionRequestId) snapshot.correctionRequestId = this.correctionRequestId
      if (this.correctionDraftId) snapshot.correctionDraftId = this.correctionDraftId
      if (this.data.missingDraftMedia) snapshot.missingMedia = true
    }
    return snapshot
  },

  restoreCopiedDraftImages(sources: string[], saved: string[]) {
    const copies = new Map<string, string>()
    sources.forEach((source, index) => {
      const copy = saved[index]
      if (copy && copy !== source) copies.set(source, copy)
    })
    if (!copies.size) return
    const fs = wx.getFileSystemManager()
    const { images } = this.data
    const restored = images.map(source => restoreDraftMediaPath(fs, source, copies.get(source) || ''))
    if (restored.some((path, index) => path !== images[index])) {
      this.clearImageOrder()
      const photosForRepair = this.data.photosForRepair.map(source => restoreDraftMediaPath(fs, source, copies.get(source) || ''))
      this.setData({ images: restored, photosForRepair })
    }
  },

  restoreCopiedDraftVideo(saved: ComposeDraft) {
    const { video, videoCover } = this.data
    if (!video || (video === saved.video && videoCover === saved.videoCover)) return
    const fs = wx.getFileSystemManager()
    const restoredVideo = restoreDraftMediaPath(fs, video, saved.video)
    const restoredCover = restoreDraftMediaPath(fs, videoCover, saved.videoCover)
    if (restoredVideo === video && restoredCover === videoCover) return
    const picker = this.nativeMediaPicker
    if (picker?.videoSource === video) picker.videoSource = restoredVideo
    this.setData({ video: restoredVideo, videoCover: restoredCover,
      ...(this.editId ? { editVideos: saved.editVideo?.videos || [restoredVideo] } : {}) })
  },

  restoreCopiedDraftLivePhotos(sources: LivePhotoDraft[], saved: LivePhotoDraft[]) {
    const current = this.data.livePhotos
    if (!current.length || !sources.length) return
    const copies = new Map<string, { source: LivePhotoDraft; copy: LivePhotoDraft }>()
    sources.forEach((source, index) => {
      const copy = saved[index]
      if (copy && copy.id === source.id && (copy.cover !== source.cover || copy.video !== source.video)) {
        copies.set(source.id, { source, copy })
      }
    })
    if (!copies.size) return
    const fs = wx.getFileSystemManager()
    const livePhotos = current.map(item => {
      const entry = copies.get(item.id)
      if (!entry) return item
      const { source, copy } = entry
      const cover = item.cover === source.cover ? restoreDraftMediaPath(fs, item.cover, copy.cover) : item.cover
      const video = item.video === source.video ? restoreDraftMediaPath(fs, item.video, copy.video) : item.video
      return cover === item.cover && video === item.video ? item : { ...item, cover, video }
    })
    if (livePhotos.some((item, index) => item !== current[index])) this.setData({ livePhotos })
  },

  saveDraft(edited = false, outcome?: Pick<ComposeDraft, 'pendingResult' | 'publishCorrection' | 'existingMomentId' | 'correctionMediaPending'>,
    { refreshMedia = false, skipUnchangedWrite = false, retry = false } = {}) {
    if (this.data.draftExitNavigating) return
    // Saving prunes unreferenced draft files. Keep the previous snapshot until undo expires.
    if (this.removedMedia) {
      if (!this.exitingCompose && !this.data.posting && !outcome && !retry && !this.voiceReplacement &&
          Date.now() < this.removedMedia.expires) return
      this.finishRemoval()
    }
    if (edited) {
      this.pendingMediaReceipts = []
      this.trustedUploadReceipts = []
    }
    if (!this.requestId || this.skipDraftSaveOnUnload || this.draftBlocked() ||
        (this.startingNewDraft && (this.data.existingMomentId || this.data.publishDeleted)) || (this.editId && !this.editReady)) return
    this.savedExitDraft = null
    const exit = this.exitingCompose
    const saveSession = this.isDraftIdentityCurrent() ? captureCoupleWriteSession() : null
    const editId = this.editId
    if (!this.unloaded && this.data.draftSaveStatus) this.setData({ draftSaveStatus: '' })
    const snapshot: RitualDraft = this.draftSnapshot(outcome)
    const candidate = snapshot.voiceCandidate
    const confirmVoiceCandidate = !!candidate && this.voiceReplacement === candidate
    const { content, tagSelected, momentDate, locationFull, images, video, videoCover, livePhotos, voice } = snapshot
    const prefill = this.collectionTagDraft?.prefill
    const initialLocation = this.footprintVisit?.location ?? this.anniversaryDateDraft?.location ?? prefill?.location ?? null
    const untouchedLocation = sameComposeLocation(locationFull, initialLocation) || (!prefill && !locationFull)
    const untouchedImages = prefill
      ? images.length === prefill.images.length && images.every((image, index) => image === prefill.images[index])
      : !images.length
    const initialTag = this.collectionTagDraft?.tag ?? this.anniversaryDateDraft?.tag ?? ''
    const emptyNewDraft = !this.editId && !!this.initialDraftDate && !this.restoredNewDraft && !this.ownsRecording &&
      (prefill ? content === prefill.content : !content || content === this.wishFulfill?.title) &&
      !(this.data.posting && (snapshot.wishFulfill || prefill)) &&
      tagSelected === initialTag && !snapshot.tagExplicit && momentDate === this.initialDraftDate && untouchedLocation &&
      untouchedImages && !livePhotos.length && !video && !voice && !snapshot.pendingResult &&
      !snapshot.mood && !snapshot.capsuleEnabled &&
      !snapshot.publishCorrection && !snapshot.publishDeleted && !snapshot.existingMomentId && !snapshot.missingMedia
    if (emptyNewDraft && !this.hasNewDraft) return
    if (!this.editId && !emptyNewDraft) this.hasNewDraft = true
    const base = this.editBase
    const unchangedEdit = base && !snapshot.missingMedia && !snapshot.correctionRequestId &&
      editFieldNames.every(field => sameEditField(snapshot, base, field))
    if (!this.isDraftIdentityCurrent()) {
      const previous = this.draftSaveQueue
      const reject = () => { throw new Error('空间或账号已切换，草稿未保存') }
      this.draftSaveQueue = previous.then(reject, reject)
    } else if (emptyNewDraft || unchangedEdit) {
      this.draftSaveQueue = this.clearUnchangedDraft()
    } else {
      // 立即登记快照，让正在保存的草稿保留后续快照仍引用的媒体。
      this.draftSaveQueue = saveComposeDraft(snapshot, this.editId, false, this.replaceUnreadDraft, {
        confirmVoiceCandidate, skipUnchangedWrite, draftId: this.draftId,
        restoredDraft: this.restoredDraftRequestId === snapshot.requestId,
      })
    }
    const saving: Promise<SavedComposeDraft | undefined> = this.draftSaveQueue
    const status = retry ? 'retrying' : 'saving'
    if (!this.unloaded) this.setData({ draftSaveStatus: status })
    const canShowResult = () => !this.unloaded && (!saveSession || !!saveSession.getCurrent()) &&
      this.data.draftSaveStatus === status && saving === this.draftSaveQueue
    void saving.then(result => {
      if (this.unloaded || !saveSession?.getCurrent() || !this.isDraftIdentityCurrent()) return
      if (!result) {
        if ((emptyNewDraft || unchangedEdit) && canShowResult()) this.setData({ draftSaveStatus: '' })
        return
      }
      if (result.draft.requestId !== this.requestId || editId !== this.editId) return
      this.restoredDraftRequestId = result.draft.requestId
      this.replaceUnreadDraft = false
      if (confirmVoiceCandidate && candidate === this.voiceReplacement &&
          (!result.draft.voiceCandidate || saving === this.draftSaveQueue)) {
        this.voiceReplacement = null
        if (!result.draft.voiceCandidate && result.draft.voice && this.data.voiceCandidate === candidate) {
          this.stopVoicePreview()
          this.setData({ voice: result.draft.voice, voiceCandidate: null, missingAttachments: result.draft.missingAttachments || {},
            missingDraftMedia: result.missingMedia, canPost: this.syncCanPost({ voice: result.draft.voice }) })
        }
        this.updateMediaRemaining()
      }
      const sameVideo = this.data.video === video && this.data.videoCover === videoCover &&
        (!editId || sameEditField(this.editedFields(), snapshot, 'editVideo'))
      if (sameVideo && saving === this.draftSaveQueue && videoCover && result.draft.videoCoverMissing) {
        this.setData({ videoCover: '', videoCoverMissing: true })
        this.updateMediaRemaining()
      }
      if (!this.data.posting && !this.skipDraftSaveOnUnload) {
        // 复制回执可晚于新输入，只回填仍与快照匹配的媒体路径。
        if (sameVideo) this.restoreCopiedDraftVideo(result.draft)
        this.restoreCopiedDraftLivePhotos(livePhotos, result.draft.livePhotos)
        if (exit?.getCurrent()) this.restoreCopiedDraftImages(images, result.draft.images)
      }
      if (!canShowResult()) return
      let { missingMedia, temporaryMedia } = result
      if ((missingMedia || refreshMedia) && !this.data.posting) {
        try {
          const available = readComposeDraft(this.editId, undefined, this.draftId)
          const saved = result.draft
          if (available && available.requestId === saved.requestId && available.requestId === this.requestId) {
            temporaryMedia = available.temporaryMedia
            missingMedia = available.missingMedia
            if (candidate && this.data.voiceCandidate === candidate && (!available.voiceCandidate || refreshMedia)) {
              if (this.data.voicePreviewSource === 'candidate' && candidate.path !== available.voiceCandidate?.path) {
                this.stopVoicePreview()
              }
              this.setData({ voiceCandidate: available.voiceCandidate ?? null })
              this.syncMediaMount()
            }
            const { images, livePhotos, video, videoCover, videoCoverMissing, voice } = available
            const attachmentExpired = images.length !== saved.images.length || livePhotos.length !== saved.livePhotos.length ||
              video !== saved.video || videoCover !== saved.videoCover || (!!saved.voice && !voice)
            if (refreshMedia || !this.data.missingDraftMedia || attachmentExpired) {
              const editMedia = this.editId ? available.editVideo : undefined
              const media = { images, livePhotos: this.editId ? this.data.livePhotos : livePhotos, video: editMedia?.videos[0] || video,
                ...(this.editId ? { editVideos: editMedia?.videos || (video ? [video] : []) } : {}),
                videoCover: editMedia?.videoCover ?? videoCover, videoCoverMissing: !!videoCoverMissing,
                voice: this.editId ? this.data.voice : voice }
              const picker = this.nativeMediaPicker
              // 草稿恢复可改变视频路径，同步更新在途更换所核对的原视频。
              if (picker?.videoSource === snapshot.video && this.data.video === snapshot.video &&
                  (!video || video === saved.video)) picker.videoSource = media.video
              if (this.data.voicePreviewSource === 'original' && this.data.voice?.path !== media.voice?.path) this.stopVoicePreview()
              if (images.length !== this.data.images.length || images.some((image, index) => image !== this.data.images[index])) {
                this.clearImageOrder()
              }
              this.setData({ ...media, photosForRepair: available.photosForRepair || [],
                missingDraftMedia: available.missingMedia, missingAttachments: available.missingAttachments || {}, missingUnknownMedia: !!available.missingUnknownMedia,
                canPost: this.syncCanPost(media) })
              this.updateMediaRemaining()
            }
          }
        } catch { /* 恢复或发布时会再次核对媒体 */ }
      }
      this.setData({ draftSaveStatus: temporaryMedia ? 'temporary-media' : missingMedia ? '' : 'saved' })
    }, () => {
      if (confirmVoiceCandidate && candidate === this.voiceReplacement && saving === this.draftSaveQueue) {
        this.voiceReplacement = null
        if (!this.unloaded && !this.data.voice && this.isDraftIdentityCurrent()) this.updateMediaRemaining()
      }
      if (!canShowResult()) return
      this.setData({ draftSaveStatus: 'failed' })
      if (this.pageHidden) return
      if (exit && exit === this.exitingCompose && exit.getCurrent()) {
        wx.showToast({ title: '草稿保存失败，请重试', icon: 'none' })
      } else if (!exit && !this.isDraftIdentityCurrent()) {
        wx.showToast({ title: '草稿未能保存，请检查空间或账号', icon: 'none' })
      }
    })
    return saving
  },

  clearDraft() {
    if (this.draftTimer) {
      clearTimeout(this.draftTimer as number)
      this.draftTimer = 0
    }
    if (!this.isDraftIdentityCurrent()) return false
    try {
      const cleared = clearComposeDraft(this.requestId, this.editId, undefined, this.draftId)
      if (cleared && this.editId) clearMomentVideoEdit(this.editId, this.requestId)
      return cleared
    } catch { return false }
  },

  requestRecordingStop(retryAfterInterruption = false) {
    if (!this.recorder || !this.ownsRecording || (this.recordStopRequested && !retryAfterInterruption)) return
    this.recordStopRequested = true
    try {
      this.recorder.stop()
    } catch (error) {
      this.recordStopRequested = false
      console.warn('Stopping voice recording failed', error)
      if (!this.unloaded && this.data.recording) {
        this.setData({ recordPending: false })
        if (!this.pageHidden) wx.showToast({ title: '暂时无法结束录音，请重试', icon: 'none' })
      }
    }
  },

  finishRecording(
    result: WechatMiniprogram.OnStopListenerResult, requestId: string, identity: typeof this.draftIdentity, isCurrent: () => boolean,
  ) {
    this.ownsRecording = false
    this.recordStopRequested = false
    const elapsed = this.recordInterruptedElapsed ?? (this.recordStartedAt ? Date.now() - this.recordStartedAt : 0)
    this.recordStartedAt = 0
    this.stopRecordTimer()
    const saveLateVoice: ReturnType<typeof captureLateComposeVoice> | null = this.lateRecordingSave
    this.lateRecordingSave = null
    if (requestId !== this.requestId || identity !== this.draftIdentity) return
    if (!this.unloaded) this.setData({ recording: false, recordPending: false, recordSec: 0, recordSystemInterrupted: false })
    if (!isCurrent()) return
    if (!result.tempFilePath) {
      if (!this.unloaded && !this.pageHidden && this.recordInterruptedElapsed === null) wx.showToast({ title: '未生成录音文件，请重试', icon: 'none' })
      return
    }
    const durationMs = result.duration > 0 ? result.duration : elapsed
    if (durationMs < 1000) {
      if (!this.unloaded && !this.pageHidden && this.recordInterruptedElapsed === null) wx.showToast({ title: '录音太短，请录满 1 秒', icon: 'none' })
      return
    }
    const voice = { path: result.tempFilePath, duration: Math.round(durationMs / 1000) }
    if (this.unloaded) {
      const scope = this.draftScope()
      void saveLateVoice?.(voice, isCurrent).then(saved => {
        if (saved && isCurrent()) lateVoiceListeners.get(scope)?.(saved)
      }).catch((error: unknown) => console.warn('Voice draft save failed', error))
      return
    }
    if (this.data.voice) {
      this.setData({ voiceCandidate: voice })
      this.syncMediaMount()
      this.saveDraft()
      return
    }
    this.setData({ voice, canPost: this.syncCanPost({ voice }) })
    this.fillMissingAttachment('voice')
    this.updateMediaRemaining()
    if (this.pageHidden) this.saveDraft(true)
    else this.scheduleDraftSave()
  },

  failRecording(error: unknown, isCurrent: () => boolean) {
    this.ownsRecording = false
    this.recordStopRequested = false
    this.lateRecordingSave = null
    this.recordStartedAt = 0
    this.stopRecordTimer()
    console.warn('Voice recording failed', error)
    if (this.unloaded) return
    this.setData({ recording: false, recordPending: false, recordSec: 0, recordSystemInterrupted: false })
    if (isCurrent() && this.recordInterruptedElapsed === null) wx.showToast({ title: '录音启动失败，请检查麦克风', icon: 'none' })
  },

  stopRecordTimer() {
    if (this.recordTimer) {
      clearInterval(this.recordTimer as number)
      this.recordTimer = 0
    }
  },

  isSyncFormCurrent() {
    return !this.unloaded && !this.pageHidden && this.isDraftIdentityCurrent()
  },

  onViewDraftAttachments(e: WechatMiniprogram.BaseEvent) {
    const { draftExitNavigating, posting, images, livePhotos, video, voice } = this.data
    if (!this.isSyncFormCurrent() || draftExitNavigating || posting) return
    const { attachment, preview } = e.currentTarget.dataset
    const fromSaveArea = attachment === 'first'
    const fromPreview = preview !== undefined
    if ((fromSaveArea || fromPreview) && !this.canJumpFromDraftSaveArea()) return
    if (fromPreview && (!this.isCurrentDraftPreviewEvent(e) || this.data.draftCoverPicker)) return
    const targets = [
      ['live', livePhotos.length],
      ['photos', images.length],
      ['video', video],
      ['voice', voice],
      ['location', fromPreview],
    ] as const
    const target = targets.find(([kind, media]) => media && (fromSaveArea || kind === attachment))
    if (!target) return
    const scroll = () => wx.pageScrollTo?.({ selector: `#compose-draft-${target[0]}`, duration: 0 })
    if (!fromPreview) return scroll()
    this.clearPhotoPreview()
    this.setData({ draftPreviewOpen: false, draftCoverPicker: 0, draftPreviewResumeTop: this.draftPreviewReadingTop }, () => {
      if (!this.data.draftPreviewOpen && Number(preview) === this.data.draftPreviewRevision &&
          this.canUseDraftRecovery(e) && this.canJumpFromDraftSaveArea()) scroll()
    })
  },

  canJumpFromDraftSaveArea(allowFocusedContent = false) {
    const { textareaFocused, draggingImageIndex, draftExitNavigating, posting, pendingResult,
      publishCorrection, existingMomentId, publishDeleted, recording, recordPending, mediaPickerPending,
      locationPicking, voiceCandidate, editLoading, saved, draftDiscarded } = this.data
    return this.isSyncFormCurrent() && !this.draftBlocked() && !(this.editId && !this.editReady) &&
      !editLoading && !saved && !draftDiscarded && (allowFocusedContent || !textareaFocused) && draggingImageIndex < 0 &&
      !draftExitNavigating && !posting && !pendingResult && !publishCorrection && !existingMomentId && !publishDeleted &&
      !recording && !recordPending && !mediaPickerPending && !locationPicking && !voiceCandidate
  },

  onOpenDraftPreview(e: WechatMiniprogram.BaseEvent) {
    if (this.data.editingLockedCapsule) return
    const { draftPreviewOpen, canPost, editConflict, uploadFailure, missingDraftMedia, momentDateError } = this.data
    if (draftPreviewOpen || !canPost || editConflict || uploadFailure || missingDraftMedia || momentDateError ||
        !this.canUseDraftRecovery(e) || !this.canJumpFromDraftSaveArea(true)) return
    lightHaptic?.()
    const { content } = this.data
    const flags = contentFlags(content)
    const scrollTop = flags.hasTrimmedContent ? this.data.draftPreviewResumeTop : 0
    this.draftPreviewReadingTop = scrollTop
    this.clearPhotoPreview()
    this.stopComposePlayback()
    this.interruptComposeRecording()
    this.contentDirty = false
    this.setData({ content, ...flags, textareaFocused: false, resumeContentCursor: null,
      draftPreviewOpen: true, draftPreviewRevision: this.data.draftPreviewRevision + 1,
      datePickerRevision: this.data.datePickerRevision + 1, draftPreviewScrollTop: scrollTop, draftPreviewResumeTop: 0 })
  },

  isCurrentDraftPreviewEvent(e: WechatMiniprogram.BaseEvent) {
    return this.data.draftPreviewOpen && this.canUseDraftRecovery(e) &&
      Number(e.currentTarget.dataset.preview) === this.data.draftPreviewRevision
  },

  onSubmitDraftPreview(e: WechatMiniprogram.BaseEvent) {
    const { draftCoverPicker, datePickerRevision, images, canPost, editConflict, uploadFailure,
      missingDraftMedia, momentDateError } = this.data
    if (!this.isCurrentDraftPreviewEvent(e) || draftCoverPicker || !canPost || editConflict || uploadFailure ||
        missingDraftMedia || momentDateError || Number(e.currentTarget.dataset.date) !== datePickerRevision ||
        (e.currentTarget.dataset.cover || '') !== (images[0] || '') || !this.canJumpFromDraftSaveArea()) return
    return this.onSubmit()
  },

  onDraftPreviewScroll(e: WechatMiniprogram.CustomEvent<{ scrollTop: number }>) {
    if (this.data.draftCoverPicker || !this.isCurrentDraftPreviewEvent(e)) return
    const { scrollTop } = e.detail
    if (Number.isFinite(scrollTop)) this.draftPreviewReadingTop = Math.max(0, scrollTop)
  },

  canPickDraftCover(e: WechatMiniprogram.BaseEvent) {
    const { editConflict, uploadFailure, missingDraftMedia, momentDateError } = this.data
    return this.isCurrentDraftPreviewEvent(e) && !editConflict && !uploadFailure && !missingDraftMedia &&
      !momentDateError && this.canJumpFromDraftSaveArea() && this.canReorderImages()
  },

  onToggleDraftCoverPicker(e: WechatMiniprogram.BaseEvent) {
    if (!this.canPickDraftCover(e) || Number(e.currentTarget.dataset.picker) !== this.data.draftCoverPicker) return
    this.setData({ draftCoverPicker: this.data.draftCoverPicker ? 0 : ++draftCoverPickerVersion,
      draftPreviewScrollTop: this.draftPreviewReadingTop })
  },

  onChooseDraftCover(e: WechatMiniprogram.BaseEvent) {
    const { picker, index: rawIndex, src } = e.currentTarget.dataset
    const { images, draftCoverPicker } = this.data
    const index = Number(rawIndex)
    if (!draftCoverPicker || Number(picker) !== draftCoverPicker || !this.canPickDraftCover(e) ||
        !Number.isInteger(index) || index < 1 || images[index] !== src) return
    this.onSetImageCover(e)
    this.setData({ draftCoverPicker: 0 })
  },

  onCloseDraftPreview(e: WechatMiniprogram.BaseEvent) {
    if (!this.isCurrentDraftPreviewEvent(e)) return
    const edit = e.currentTarget.dataset.edit && this.canJumpFromDraftSaveArea()
    const hideCount = this.hideCount
    const { content, draftRecoveryVersion, draftPreviewRevision } = this.data
    const lastEdit = this.lastContentEdit
    this.clearPhotoPreview()
    const closed = { draftPreviewOpen: false, draftCoverPicker: 0,
      draftPreviewResumeTop: edit ? this.draftPreviewReadingTop : 0 }
    if (edit && lastEdit?.content === content && lastEdit.recoveryVersion === draftRecoveryVersion) {
      this.setData({ ...closed, resumeContentCursor: lastEdit.cursor })
      return
    }
    this.setData(closed, () => {
      if (edit && hideCount === this.hideCount && !this.data.draftPreviewOpen &&
          draftPreviewRevision === this.data.draftPreviewRevision && this.canUseDraftRecovery(e) &&
          this.canJumpFromDraftSaveArea()) {
        wx.pageScrollTo?.({ selector: '#compose-draft-content', duration: 0 })
      }
    })
  },

  onResumeDraftContent(e: WechatMiniprogram.BaseEvent) {
    const { restoredDraftContent, content, textareaFocused, resumeContentCursor, posting,
      pendingResult, existingMomentId, saved, draftDiscarded } = this.data
    if (!this.canUseDraftRecovery(e) || this.draftBlocked() || !restoredDraftContent || !content ||
        textareaFocused || resumeContentCursor !== null || posting || pendingResult || existingMomentId || saved || draftDiscarded) return
    const contentPatch = this.contentDirty ? { content } : {}
    this.contentDirty = false
    this.setData({ ...contentPatch, resumeContentCursor: content.length })
  },

  onContentFocusChange(e: WechatMiniprogram.BaseEvent) {
    if (!this.canUseDraftRecovery(e) || this.data.saved) return
    const { posting, pendingResult, existingMomentId } = this.data
    if (e.type === 'focus') {
      if (!posting && !pendingResult && !existingMomentId) this.setData({ textareaFocused: true })
    } else this.onContentBlur()
  },

  onRotateInspiration(e: WechatMiniprogram.BaseEvent) {
    const { content, editing, editingLockedCapsule, saved, posting, pendingResult, existingMomentId, draftExitNavigating, inspirationPlaceholder } = this.data
    if (!this.canUseDraftRecovery(e) || content || editing || editingLockedCapsule || saved || posting ||
        pendingResult || existingMomentId || draftExitNavigating) return
    const index = COMPOSE_INSPIRATIONS.indexOf(inspirationPlaceholder)
    this.setData({ inspirationPlaceholder: COMPOSE_INSPIRATIONS[(index + 1) % COMPOSE_INSPIRATIONS.length] })
    lightHaptic?.()
  },

  onContentBlur() {
    const { content } = this.data
    this.contentDirty = false
    this.setData({ content, ...contentFlags(content), textareaFocused: false, resumeContentCursor: null })
  },

  onContentInput(e: WechatMiniprogram.Input) {
    if (!this.canUseDraftRecovery(e) || this.data.saved || this.data.posting ||
        this.data.pendingResult || this.data.existingMomentId || this.draftBlocked() || (this.editId && !this.editReady)) return
    const { value: v, cursor } = e.detail
    this.lastContentEdit = Number.isInteger(cursor) && cursor >= 0 && cursor <= v.length
      ? { content: v, cursor, recoveryVersion: this.data.draftRecoveryVersion }
      : null
    // The native textarea owns its value while the user is typing.
    this.data.content = v
    this.contentDirty = true
    const { hasContent, hasTrimmedContent } = contentFlags(v)
    const { images, livePhotos, video, voice } = this.data
    const canPost = this.computeCanPost(v, images, livePhotos, video, voice)
    const patch: Partial<Pick<typeof this.data, 'hasContent' | 'hasTrimmedContent' | 'canPost'>> = {}
    if (hasContent !== this.data.hasContent) patch.hasContent = hasContent
    if (hasTrimmedContent !== this.data.hasTrimmedContent) patch.hasTrimmedContent = hasTrimmedContent
    if (canPost !== this.data.canPost) patch.canPost = canPost
    if (Object.keys(patch).length) this.setData(patch)
    this.scheduleDraftSave()
  },

  computeCanPost(
    content: string,
    images: string[],
    livePhotos: LivePhotoDraft[],
    video: string,
    voice: VoiceDraft | null,
  ): boolean {
    return (
      content.trim().length > 0 ||
      images.length > 0 ||
      livePhotos.length > 0 ||
      !!video ||
      !!voice
    )
  },

  syncCanPost(patch: Partial<typeof this.data>) {
    const next = { ...this.data, ...patch }
    return this.computeCanPost(next.content, next.images, next.livePhotos, next.video, next.voice)
  },

  newLiveId(): string {
    return `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
  },

  applyMediaFiles(files: WechatMiniprogram.MediaFile[], fillPhotos = false) {
    let images = [...this.data.images]
    let livePhotos = [...this.data.livePhotos]
    let video = this.data.video
    let videoCover = this.data.videoCover
    let skippedVideo = false
    const addedPhotos: string[] = []

    let remaining = this.mediaSlots()
    for (const f of files) {
      const cost = isRegularVideoFile(f) ? (f.thumbTempFilePath ? 2 : 1) : 1
      if (cost > remaining) {
        wx.showToast({ title: '已达到本条可添加数量', icon: 'none' })
        continue
      }
      if (isRegularVideoFile(f)) {
        if (!video) {
          video = f.tempFilePath
          videoCover = f.thumbTempFilePath || ''
          remaining -= cost
        }
        else skippedVideo = true
        continue
      }
      if (!f.tempFilePath || (this.data.missingAttachments.photo && images.includes(f.tempFilePath))) continue
      images.push(f.tempFilePath)
      addedPhotos.push(f.tempFilePath)
      remaining -= cost
    }

    if (skippedVideo) {
      wx.showToast({ title: '视频每条只能 1 个', icon: 'none' })
    }
    if (images.length !== this.data.images.length) {
      this.clearPhotoPreview()
      this.clearImageOrder()
    }
    if (fillPhotos) this.fillMissingAttachment('photo', images.length - this.data.images.length)
    if (!this.data.video && video) this.fillMissingAttachment('video')
    this.setData({
      images,
      photosForRepair: this.data.missingAttachments.photo && !fillPhotos
        ? [...this.data.photosForRepair, ...addedPhotos] : this.data.photosForRepair,
      livePhotos,
      video,
      videoCover,
      videoCoverMissing: video === this.data.video && this.data.videoCoverMissing,
      canPost: this.syncCanPost({ images, livePhotos, video }),
    })
    this.updateMediaRemaining()
    this.saveDraft(true)
  },

  mediaSlots(replacingVideo = false) {
    const couple = getCouple()
    const quota = couple?.quota
    const video = this.editId ? this.editedFields().editVideo : undefined
    const videoSlots = replacingVideo ? 0 : (video?.videos.length ?? Number(!!this.data.video)) + Number(!!this.data.videoCover)
    const confirmingVoice = !!this.voiceReplacement && this.voiceReplacement === this.data.voiceCandidate
    const voiceSlots = this.editId ? this.data.editVoices.length : Number(!!this.data.voice || confirmingVoice)
    const used = this.data.images.length + this.data.livePhotos.length * 2 + videoSlots + voiceSlots
    return Math.max(0, Math.min(
      (quota?.maxMediaPerMoment ?? 12) - used,
      (quota?.maxMediaItems ?? 2000) - (couple?.usage?.mediaItems ?? 0) + this.editOriginalMediaCount - used,
    ))
  },

  clearMediaMountWatch() {
    const { voice, live } = this.mediaMountTimers ?? {}
    if (voice !== undefined) clearTimeout(voice)
    if (live !== undefined) clearTimeout(live)
    this.mediaMountTimers = undefined
    if (this.mediaMountListener) wx.offLazyLoadError?.(this.mediaMountListener)
    this.mediaMountListener = undefined
  },

  needsMediaMount(kind: 'voice' | 'live') {
    const { recording, recordSystemInterrupted, voice, voiceCandidate, editVoices, livePhotos, editingLockedCapsule } = this.data
    if (editingLockedCapsule) return false
    return kind === 'voice' ? Boolean((recording && !recordSystemInterrupted) || voice || voiceCandidate || editVoices.length) : livePhotos.length > 0
  },

  syncMediaMount() {
    if (this.unloaded || this.pageHidden || this.data.draftAccountChanged) return
    const revision = this.data.mediaMountRevision
    const timers = this.mediaMountTimers ??= {}
    const fail = (kind: 'voice' | 'live') => {
      const field = kind === 'voice' ? 'voiceMountState' : 'liveMountState'
      if (this.pageHidden || this.unloaded || this.data.draftAccountChanged || revision !== this.data.mediaMountRevision ||
          this.data[field] !== 'loading' || !this.needsMediaMount(kind)) return
      this.setData({ [field]: 'failed' })
    }
    for (const kind of ['voice', 'live'] as const) {
      const field = kind === 'voice' ? 'voiceMountState' : 'liveMountState'
      const active = this.needsMediaMount(kind) && this.data[field] === 'loading'
      const previous = timers[kind]
      if (!active && previous !== undefined) {
        clearTimeout(previous)
        delete timers[kind]
      }
      if (active && previous === undefined) {
        const timer = setTimeout(() => {
          if (this.mediaMountTimers !== timers || timers[kind] !== timer) return
          delete timers[kind]
          fail(kind)
          this.syncMediaMount()
        }, 8000)
        timers[kind] = timer
        ;(timer as { unref?: () => void })?.unref?.()
      }
    }
    if (!Object.keys(timers).length) return this.clearMediaMountWatch()
    if (this.mediaMountListener || typeof wx.onLazyLoadError !== 'function' || typeof wx.offLazyLoadError !== 'function') return
    const matches = (value: unknown) => typeof value === 'string' && /^\/?(?:pages\/)?moment-detail(?:\/|$)/.test(value)
    const listener: WechatMiniprogram.OnLazyLoadErrorCallback = event => {
      if (this.mediaMountListener !== listener || event.type !== 'subpackage' || ![event.subpackage].flat().some(item =>
        typeof item === 'string' ? matches(item) : matches(item?.name) || matches(item?.root))) return
      fail('voice')
      fail('live')
      this.syncMediaMount()
    }
    this.mediaMountListener = listener
    wx.onLazyLoadError(listener)
  },

  onMediaMountReady(e: WechatMiniprogram.CustomEvent) {
    const { kind, revision } = e.currentTarget.dataset
    if (this.unloaded || this.data.draftAccountChanged || (kind !== 'voice' && kind !== 'live')) return
    const field = kind === 'voice' ? 'voiceMountState' : 'liveMountState'
    const currentRevision = kind === 'voice' ? this.data.voiceMountRevision : this.data.liveMountRevision
    if (revision !== currentRevision || this.data[field] !== 'loading') return
    this.setData({ [field]: 'ready' })
    if (!this.pageHidden) this.syncMediaMount()
  },

  onRetryMediaMount(e: WechatMiniprogram.BaseEvent) {
    if (this.unloaded || this.pageHidden || this.data.draftAccountChanged || this.data.posting || this.data.draftExitNavigating) return
    const { revision } = e.currentTarget.dataset
    const { voiceMountState, liveMountState, mediaMountRevision } = this.data
    if (revision !== mediaMountRevision || (voiceMountState !== 'failed' && liveMountState !== 'failed')) return
    this.clearMediaMountWatch()
    const nextRevision = mediaMountRevision + 1
    this.setData({
      ...(voiceMountState === 'failed' ? { voiceMountState: 'loading', voiceMountRevision: nextRevision } : {}),
      ...(liveMountState === 'failed' ? { liveMountState: 'loading', liveMountRevision: nextRevision } : {}),
      mediaMountRevision: nextRevision,
    })
    this.syncMediaMount()
  },

  updateMediaRemaining() {
    this.syncMediaMount()
    const mediaRemaining = this.mediaSlots()
    if (mediaRemaining !== this.data.mediaRemaining) this.setData({ mediaRemaining })
  },

  canPickMedia(allowEdit = false) {
    return !this.unloaded && !this.exitingCompose && (!this.data.editing || (allowEdit && this.editReady)) && !this.draftBlocked() && !this.data.posting &&
      !this.data.pendingResult && !this.data.existingMomentId && !this.skipDraftSaveOnUnload &&
      !this.data.recording && !this.data.recordPending && this.isDraftIdentityCurrent()
  },

  refreshMediaQuota() {
    if (this.mediaQuotaRefresh) return this.mediaQuotaRefresh
    const identity = this.draftIdentity
    const session = captureCoupleWriteSession()
    this.setData({ mediaQuotaChecking: true })
    const refresh = syncSession(true).then(() => true, error => {
      console.warn('Media quota refresh failed', error)
      return false
    }).then(checked => {
      if (this.unloaded || identity !== this.draftIdentity || !session.getCurrent() || !this.isDraftIdentityCurrent()) return false
      if (!checked) return null
      this.updateMediaRemaining()
      return true
    }).finally(() => {
      this.mediaQuotaRefresh = null
      if (!this.unloaded) this.setData({ mediaQuotaChecking: false })
    })
    this.mediaQuotaRefresh = refresh
    return refresh
  },

  startMediaPick(allowEdit = false) {
    const attempt = ++this.mediaPickAttempt
    const session = captureCoupleWriteSession()
    return () => attempt === this.mediaPickAttempt && !!session.getCurrent() && this.canPickMedia(allowEdit)
  },

  async confirmMediaQuota(isCurrent: () => boolean): Promise<boolean> {
    const refreshed = await this.refreshMediaQuota()
    if (this.pageHidden || !isCurrent()) return false
    if (refreshed === null) wx.showToast({ title: '暂时无法检查媒体名额，请重试', icon: 'none' })
    return refreshed === true
  },

  chooseComposeMedia({ success, fail, ...options }: Omit<WechatMiniprogram.ChooseMediaOption, 'complete'>, picker: MediaPicker = {}) {
    if (this.nativeMediaPicker) return
    this.nativeMediaPicker = picker
    this.setData({ mediaPickerPending: true })
    const release = () => {
      if (this.nativeMediaPicker !== picker) return false
      this.nativeMediaPicker = null
      if (this.unloaded) return false
      this.setData({ mediaPickerPending: false })
      return true
    }
    try {
      wx.chooseMedia({
        ...options,
        success: result => { if (release()) success?.(result) },
        fail: error => { if (release()) fail?.(error) },
        complete: result => {
          // 只有失败 complete 可代替 fail；成功的实际文件仍由 success 交付。
          if (result?.errMsg?.startsWith('chooseMedia:fail') && release()) fail?.(result)
        },
      })
    } catch (error) {
      if (!release()) throw error
      console.warn('Media picker failed', error)
      fail?.({ errMsg: 'chooseMedia:fail' })
    }
  },

  fillMissingAttachment(kind: DraftAttachmentKind, count = 1) {
    const missing = this.data.missingAttachments[kind] || 0
    if (!missing || count < 1) return
    const missingAttachments = { ...this.data.missingAttachments }
    if (missing > count) missingAttachments[kind] = missing - count
    else delete missingAttachments[kind]
    this.setData({ missingAttachments, missingDraftMedia: Object.keys(missingAttachments).length > 0 || this.data.missingUnknownMedia,
      ...(kind === 'photo' && !missingAttachments.photo ? { photosForRepair: [] } : {}) })
  },

  onAppendPhotos() {
    if (this.editId) return this.pickComposeMedia(true)
  },

  onReplaceMissingPhotos() {
    if (this.data.missingAttachments.photo) return this.pickComposeMedia(true, this.data.missingAttachments.photo, undefined, true)
  },

  async onUseAddedPhotosForRepair(e: WechatMiniprogram.BaseEvent) {
    const { photosForRepair, missingAttachments } = this.data
    if (!missingAttachments.photo || !photosForRepair.length || this.nativeMediaPicker ||
        !this.canUseDraftRecovery(e) || !this.canPickMedia(true)) return
    const requestId = this.requestId
    const session = captureCoupleWriteSession()
    try { await this.draftSaveQueue } catch { /* 保存将在本次操作后重试 */ }
    if (this.requestId !== requestId || !session.getCurrent() || !this.canUseDraftRecovery(e) || !this.canPickMedia(true) ||
        this.nativeMediaPicker || this.data.missingAttachments !== missingAttachments || this.data.photosForRepair !== photosForRepair) return
    const fs = wx.getFileSystemManager()
    const usable = photosForRepair.filter(file => {
      if (!this.data.images.includes(file)) return false
      const path = recoverComposeDraftPhoto(requestId, file, fs)
      try { fs.accessSync(path); return true } catch { return false }
    }).slice(0, missingAttachments.photo)
    if (!usable.length) {
      this.saveDraft(false, undefined, { refreshMedia: true })
      wx.showToast({ title: '新添加的照片也已失效，请重新选择', icon: 'none' })
      return
    }
    this.fillMissingAttachment('photo', usable.length)
    this.setData({ photosForRepair: this.data.missingAttachments.photo
      ? photosForRepair.filter(file => !usable.includes(file)) : [] })
    return this.saveDraft(true)
  },

  onPickAlbum(event?: WechatMiniprogram.BaseEvent) {
    return this.pickComposeMedia(false, undefined, event?.currentTarget.dataset.source === 'album' ? ['album'] : undefined)
  },

  async pickComposeMedia(onlyPhotos: boolean, selectionLimit?: number,
    sourceType: WechatMiniprogram.ChooseMediaOption['sourceType'] = ['album', 'camera'], fillPhotos = false) {
    if (this.pageHidden || this.nativeMediaPicker || !this.canPickMedia(onlyPhotos)) return
    const isCurrent = this.startMediaPick(onlyPhotos)
    if (this.mediaSlots() === 0 && !(await this.confirmMediaQuota(isCurrent))) return
    const remaining = this.mediaSlots()
    if (remaining < 1) {
      wx.showToast({ title: '媒体名额已满', icon: 'none' })
      return
    }
    this.chooseComposeMedia({
      count: Math.min(PICK_BATCH, remaining, selectionLimit ?? Infinity),
      mediaType: onlyPhotos || this.data.video ? ['image'] : ['image', 'video'],
      // 普通图片由微信返回压缩图；普通视频在发布前显式压缩，实况保留独立入口。
      sizeType: ['compressed'],
      sourceType,
      success: (res: WechatMiniprogram.ChooseMediaSuccessCallbackResult) => {
        if (!isCurrent()) return
        const files = onlyPhotos ? res.tempFiles.filter(file => file.fileType === 'image' && !!file.tempFilePath)
          .slice(0, selectionLimit ?? PICK_BATCH) : res.tempFiles
        if (files.length) this.applyMediaFiles(files, fillPhotos)
      },
      fail: (err: WechatMiniprogram.GeneralCallbackResult) => {
        if (!isCurrent()) return
        if (err.errMsg && err.errMsg.indexOf('cancel') === -1) {
          wx.showToast({ title: '没能选到媒体', icon: 'none' })
        }
      },
    })
  },

  clearPhotoPreview() {
    this.photoPreview = null
    if (!this.unloaded && (this.data.previewingImageIndex !== -1 || this.data.failedPhotoPreview)) {
      this.setData({ previewingImageIndex: -1, failedPhotoPreview: null })
    }
  },

  async onPreviewDraftImage(e: WechatMiniprogram.BaseEvent) {
    const { index: rawIndex, src, attempt, preview: previewRevision, picker } = e.currentTarget.dataset
    const index = Number(rawIndex)
    const failure = this.data.failedPhotoPreview
    if (attempt !== undefined && (!failure || failure.attempt !== attempt || failure.index !== index || failure.src !== src)) return
    const canOpen = () => this.isSyncFormCurrent() && !this.data.posting && !this.data.draftExitNavigating &&
      !this.nativeMediaPicker && this.imageDragIdentifier === null && (previewRevision === undefined
        ? !this.data.draftPreviewOpen
        : this.isCurrentDraftPreviewEvent(e) && Number(picker) === this.data.draftCoverPicker)
    if (!src || this.data.images[index] !== src || !canOpen()) return
    const pending = this.photoPreview
    // 签链时允许改选；原生弹层一旦发起，在收到回执前不能重复打开。
    if (pending?.isCurrent() && (pending.native || pending.index === index)) return

    const { requestId } = this
    const session = captureCoupleWriteSession()
    const images = [...this.data.images]
    const preview = { index, native: false, isCurrent: () =>
      canOpen() && !!session.getCurrent() && this.requestId === requestId && this.data.images.length === images.length &&
      images.every((image, i) => this.data.images[i] === image) }
    this.photoPreview = preview
    this.setData({ previewingImageIndex: index, failedPhotoPreview: null })
    let current = ''
    const finish = (failed = false) => {
      if (this.photoPreview !== preview) return
      const showFailure = failed && preview.isCurrent()
      this.photoPreview = null
      if (this.unloaded) return
      const failedPhotoPreview = showFailure ? { index, src, attempt: ++this.photoPreviewFailureAttempt } : null
      this.setData({ previewingImageIndex: -1, failedPhotoPreview })
      if (!showFailure) return
      if (current && src.startsWith('cloud://') && peekCachedUrl(src) === current) invalidateCachedUrl(src)
      wx.showToast({ title: '暂时无法预览照片，请重试', icon: 'none' })
    }
    const cloudImages = images.filter(image => image.startsWith('cloud://'))
    try {
      const resolved = cloudImages.length ? await resolveCloudUrls(cloudImages) : {}
      if (this.photoPreview !== preview || !preview.isCurrent()) return finish()
      const fs = wx.getFileSystemManager()
      const urlFor = (image: string) => image.startsWith('cloud://') ? resolved[image] : recoverComposeDraftPhoto(requestId, image, fs)
      current = urlFor(src)
      if (!current) return finish(true)
      preview.native = true
      const finishNative = (result: WechatMiniprogram.GeneralCallbackResult) => {
        const message = result?.errMsg ?? ''
        finish(message !== 'previewImage:ok' && !/\bcancel\b/i.test(message))
      }
      wx.previewImage({
        current,
        urls: images.map(urlFor).filter(Boolean),
        success: () => finish(),
        fail: finishNative,
        complete: finishNative,
      })
    } catch {
      finish(true)
    }
  },

  canReorderImages() {
    return this.isSyncFormCurrent() && !this.data.draftExitNavigating && (!this.editId || this.editReady) &&
      !this.data.posting && !this.data.pendingResult && !this.data.existingMomentId && this.data.images.length > 1
  },

  onImageTouchStart(e: WechatMiniprogram.TouchEvent) {
    if (this.imageDragCandidate || this.imageDragIdentifier !== null || !this.canReorderImages()) return
    const { index: rawIndex, src } = e.currentTarget.dataset
    const index = Number(rawIndex)
    const touches = imageDragTouches(e)
    if (!Number.isInteger(index) || index < 0 || index >= this.data.images.length ||
        this.data.images[index] !== src || touches.length !== 1 || !Number.isInteger(touches[0].identifier)) return
    this.imageDragCandidate = { identifier: touches[0].identifier, index, src, session: captureCoupleWriteSession() }
  },

  onLongPressImage(e: WechatMiniprogram.BaseEvent & ImageTouchPoints) {
    const candidate = this.imageDragCandidate
    if (!candidate || !this.canReorderImages() || !candidate.session.getCurrent()) return
    const { index, src, identifier, session } = candidate
    const dataset = e.currentTarget.dataset
    if (Number(dataset.index) !== index || dataset.src !== src || this.data.images[index] !== src) return

    // 微信 longpress 可只提供 Tap 坐标，触点归属由 touchstart 确定。
    const touches = imageDragTouches(e)
    if ((e.changedTouches?.length || e.touches?.length) &&
        (touches.length !== 1 || touches[0].identifier !== identifier)) return

    const attempt = ++this.imageDragAttempt
    this.imageDragCandidate = null
    this.imageDragIdentifier = identifier
    this.clearImageOrder()
    this.clearPhotoPreview()
    wx.createSelectorQuery()
      .select('.grid')
      .boundingClientRect(rect => {
        if (attempt !== this.imageDragAttempt) return
        if (!rect || !this.canReorderImages() || !session.getCurrent() || this.data.images[index] !== src) {
          this.onImageTouchEnd()
          return
        }
        const width = wx.getSystemInfoSync().windowWidth
        const rpx = width / 750
        const gap = 12 * rpx
        const cellSize = (rect.width - gap * 2) / 3
        this.imageDragState = {
          index,
          gridLeft: rect.left,
          gridTop: rect.top + this.composeScrollTop,
          cellSize,
          gap,
          session,
        }
        this.setData({ draggingImageIndex: index })
        wx.vibrateShort({ type: 'light' })
      })
      .exec()
  },

  clearImageOrder() {
    if (this.data.imageOrderIndex >= 0) this.setData({ imageOrderIndex: -1, imageOrderVersion: ++imageOrderVersion })
  },

  onTogglePhotoTools(e: WechatMiniprogram.BaseEvent) {
    if (!this.canUseDraftRecovery(e) || !this.canReorderImages() || this.data.images.length < 3 ||
        this.data.draftPreviewOpen || this.draftBlocked() || this.data.mediaPickerPending || this.imageDragState ||
        Number(e.currentTarget.dataset.toolsVersion) !== this.data.imageOrderVersion) return
    this.setData({ photoToolsOpen: !this.data.photoToolsOpen, imageOrderIndex: -1, imageOrderVersion: ++imageOrderVersion })
  },

  isCurrentPhotoTool(e: WechatMiniprogram.BaseEvent) {
    const version = e.currentTarget.dataset.toolsVersion
    return version == null || (this.data.photoToolsOpen && !this.data.draftPreviewOpen &&
      this.canUseDraftRecovery(e) && Number(version) === this.data.imageOrderVersion)
  },

  onTapImageOrder(e: WechatMiniprogram.BaseEvent) {
    const { images, imageOrderIndex } = this.data
    const { index: rawIndex, src, version } = e.currentTarget.dataset
    const index = Number(rawIndex)
    if (!this.isCurrentPhotoTool(e) || !this.canReorderImages() || this.draftBlocked() || this.data.editLoading || this.data.saved ||
        this.data.mediaPickerPending || this.imageDragIdentifier !== null || images.length < 4 ||
        Number(version) !== this.data.imageOrderVersion || !Number.isInteger(index) ||
        index < 1 || index >= images.length || images[index] !== src) return

    if (imageOrderIndex === -1) {
      // 只有能跨过另一张且保留封面的照片才需要快捷入口。
      if (index < 3 && index > images.length - 3) return
      this.clearPhotoPreview()
      this.setData({ imageOrderIndex: index, imageOrderVersion: ++imageOrderVersion })
      return
    }
    if (imageOrderIndex === index) this.clearImageOrder()
    else this.moveImage(imageOrderIndex, index)
  },

  onStepImage(e: WechatMiniprogram.BaseEvent) {
    if (!this.isCurrentPhotoTool(e) || !this.canReorderImages() || this.imageDragState) return
    const { index: rawIndex, step: rawStep, src, neighbor } = e.currentTarget.dataset
    const index = Number(rawIndex)
    const step = Number(rawStep)
    const nextIndex = index + step
    if (!Number.isInteger(index) || index < 0 || index >= this.data.images.length || this.data.images[index] !== src ||
      Math.abs(step) !== 1 || nextIndex < 0 || nextIndex >= this.data.images.length || this.data.images[nextIndex] !== neighbor) return
    lightHaptic?.()
    this.onImageTouchEnd()
    this.moveImage(index, nextIndex)
  },

  onSetImageCover(e: WechatMiniprogram.BaseEvent) {
    if (!this.isCurrentPhotoTool(e) || !this.canReorderImages() || this.imageDragState) return
    const { index: rawIndex, src } = e.currentTarget.dataset
    const index = Number(rawIndex)
    if (!Number.isInteger(index) || index < 1 || index >= this.data.images.length || this.data.images[index] !== src) return
    lightHaptic?.()
    this.onImageTouchEnd()
    this.moveImage(index, 0)
  },

  onPageScroll(e: WechatMiniprogram.Page.IPageScrollOption) {
    this.composeScrollTop = e.scrollTop
  },

  onImageTouchMove(e: WechatMiniprogram.TouchEvent) {
    const state = this.imageDragState
    if (!state) return
    if (!this.canReorderImages() || !state.session.getCurrent()) {
      this.onImageTouchEnd()
      return
    }
    const touch = imageDragTouches(e).find(point => point.identifier === this.imageDragIdentifier)
    if (!touch) return

    const stride = state.cellSize + state.gap
    const column = Math.max(0, Math.min(2, Math.floor((touch.clientX - state.gridLeft) / stride)))
    const pageY = Number.isFinite(touch.pageY) ? touch.pageY : touch.clientY + this.composeScrollTop
    const row = Math.max(0, Math.floor((pageY - state.gridTop) / stride))
    const nextIndex = Math.min(this.data.images.length - 1, row * 3 + column)
    if (nextIndex === state.index) return

    const index = state.index
    state.index = nextIndex
    this.moveImage(index, nextIndex, nextIndex)
  },

  moveImage(index: number, nextIndex: number, draggingImageIndex = -1) {
    this.clearImageOrder()
    this.clearPhotoPreview()
    const images = [...this.data.images]
    const [moving] = images.splice(index, 1)
    images.splice(nextIndex, 0, moving)
    this.setData({ images, draggingImageIndex })
    this.scheduleDraftSave()
  },

  onImageTouchEnd(e?: WechatMiniprogram.TouchEvent) {
    if (e) {
      const identifier = this.imageDragCandidate?.identifier ?? this.imageDragIdentifier
      if (identifier === null) return
      const ownerEnded = e.changedTouches?.length
        ? e.changedTouches.some(touch => touch.identifier === identifier)
        : e.touches?.every(touch => touch.identifier !== identifier)
      if (!ownerEnded) return
    }
    this.imageDragAttempt++
    this.imageDragCandidate = null
    this.imageDragIdentifier = null
    if (!this.imageDragState) return
    this.imageDragState = null
    this.setData({ draggingImageIndex: -1 })
  },

  async onPickLivePhoto() {
    if (this.pageHidden || this.nativeMediaPicker || this.livePhotoPrompt?.() || !this.canPickMedia()) return
    const isCurrent = this.startMediaPick()
    if (this.mediaSlots() < 2 && !(await this.confirmMediaQuota(isCurrent))) return
    if (this.mediaSlots() < 2) {
      wx.showToast({ title: '实况需要两个媒体名额', icon: 'none' })
      return
    }
    this.livePhotoPrompt = isCurrent
    const settle = () => {
      if (this.livePhotoPrompt !== isCurrent) return false
      this.livePhotoPrompt = null
      return !this.pageHidden && isCurrent()
    }
    const fail = (error: unknown) => {
      if (!settle()) return
      const result = error as { errMsg?: string; message?: string } | undefined
      if (!/\bcancel\b/i.test(result?.errMsg ?? result?.message ?? '')) {
        wx.showToast({ title: '未能打开实况选择说明，请重试', icon: 'none' })
      }
    }
    const prompt: WechatMiniprogram.ShowModalOption = {
      title: '添加实况',
      content: '请先在系统相册把实况存为视频。实况入口会上传整段视频和封面，并可循环播放；较长的普通视频建议走「视频」入口。',
      confirmText: '选择视频',
      success: result => {
        if (!settle() || !result.confirm) return
        this.chooseComposeMedia({
          count: 1,
          mediaType: ['video'],
          sizeType: ['original'],
          sourceType: ['album'],
          success: (res: WechatMiniprogram.ChooseMediaSuccessCallbackResult) => {
            if (!isCurrent()) return
            const f = res.tempFiles[0]
            if (!f) return
            if (!canUseAsLivePhoto(f)) {
              wx.showModal({
                title: '无法添加实况',
                content: '需要视频和缩略图。请把实况存为视频后重选。普通视频或没有缩略图的视频，可从「视频」入口添加。',
                showCancel: false,
              })
              return
            }
            if (this.mediaSlots() < 2) {
              wx.showToast({ title: '实况需要两个媒体名额', icon: 'none' })
              return
            }
            const livePhotos = [
              ...this.data.livePhotos,
              { id: this.newLiveId(), cover: f.thumbTempFilePath, video: f.tempFilePath, duration: Math.max(1, Math.round(f.duration || 1)) },
            ]
            this.fillMissingAttachment('live')
            this.setData({ livePhotos, canPost: this.syncCanPost({ livePhotos }) })
            this.updateMediaRemaining()
            this.saveDraft(true)
            wx.showToast({ title: '实况已添加', icon: 'success' })
          },
          fail: (err: WechatMiniprogram.GeneralCallbackResult) => {
            if (isCurrent() && err.errMsg && err.errMsg.indexOf('cancel') === -1) wx.showToast({ title: '没能选到媒体', icon: 'none' })
          },
        })
      },
      fail,
      complete: result => {
        if (result?.errMsg?.startsWith('showModal:fail')) fail(result)
      },
    }
    try {
      wx.showModal(prompt)
    } catch (error) {
      fail(error)
    }
  },

  async onPickVideo() {
    if (this.data.editingLegacyVideos || this.pageHidden || this.nativeMediaPicker || !this.canPickMedia(true)) return
    const isCurrent = this.startMediaPick(true)
    if (this.mediaSlots(true) === 0 && !(await this.confirmMediaQuota(isCurrent))) return
    if (this.mediaSlots(true) < 1) {
      wx.showToast({ title: '媒体名额已满', icon: 'none' })
      return
    }
    const requestId = this.requestId
    const picker: MediaPicker = { videoSource: this.data.video }
    const ownsVideo = () => isCurrent() && this.requestId === requestId && this.data.video === picker.videoSource
    this.chooseComposeMedia({
      count: 1,
      mediaType: ['video'],
      sourceType: ['album', 'camera'],
      sizeType: ['original'],
      success: (res: WechatMiniprogram.ChooseMediaSuccessCallbackResult) => {
        if (!ownsVideo()) return
        const file = res.tempFiles[0]
        if (!file) return
        if (!file.tempFilePath) {
          wx.showToast({ title: '没能选到视频', icon: 'none' })
          return
        }
        const needed = file.thumbTempFilePath ? 2 : 1
        if (this.mediaSlots(true) < needed) {
          wx.showToast({ title: needed === 2 ? '视频和封面需要两个媒体名额' : '媒体名额已满', icon: 'none' })
          return
        }
        if (this.editId) this.editVideoIntent = newPublishId()
        if (this.data.missingAttachments.video) this.fillMissingAttachment('video')
        else if (this.editId && !this.data.missingUnknownMedia && !Object.keys(this.data.missingAttachments).length) this.setData({ missingDraftMedia: false })
        this.setData({
          video: file.tempFilePath,
          ...(this.editId ? { editVideos: [file.tempFilePath], attachmentEditRevision: this.data.attachmentEditRevision + 1 } : {}),
          videoCover: file.thumbTempFilePath || '',
          videoCoverMissing: false,
          canPost: this.syncCanPost({ video: file.tempFilePath }),
        })
        this.updateMediaRemaining()
        this.saveDraft(true)
      },
      fail: (err: WechatMiniprogram.GeneralCallbackResult) => {
        if (ownsVideo() && err.errMsg && err.errMsg.indexOf('cancel') === -1) {
          wx.showToast({ title: '没能选到视频', icon: 'none' })
        }
      },
    }, picker)
  },

  isCurrentFormAttachmentAction(e: WechatMiniprogram.BaseEvent) {
    const { preview } = e.currentTarget.dataset
    return this.canUseDraftRecovery(e) && !this.data.draftPreviewOpen &&
      (preview === undefined || Number(preview) === this.data.draftPreviewRevision)
  },

  canRemoveFormImages(e: WechatMiniprogram.BaseEvent) {
    return this.isCurrentPhotoTool(e) && this.isCurrentFormAttachmentAction(e) && !this.draftBlocked() &&
      (!this.editId || this.editReady) && !this.data.posting && !this.data.saved && !this.data.pendingResult && !this.data.existingMomentId
  },

  stageRemoval(media: RemovedMedia, undoLabel: string) {
    this.finishRemoval()
    const removed = { ...media, requestId: this.requestId, expires: Date.now() + 6000 }
    this.removedMedia = removed
    this.setData({ undoLabel, undoRevision: this.data.undoRevision + 1 })
    this.removalTimer = setTimeout(() => {
      if (this.removedMedia === removed) this.finishRemoval(true)
    }, 6000)
  },

  finishRemoval(save = false) {
    if (!this.removedMedia) return
    const current = this.removedMedia.requestId === this.requestId
    if (this.removalTimer !== undefined) clearTimeout(this.removalTimer)
    this.removalTimer = undefined
    this.removedMedia = null
    this.setData({ undoLabel: '' })
    if (save && current && !this.unloaded && !this.data.saved && this.isDraftIdentityCurrent()) this.saveDraft(true)
  },

  undoRemoval(event: WechatMiniprogram.BaseEvent) {
    const removed = this.removedMedia
    if (!removed || removed.requestId !== this.requestId || Number(event.currentTarget.dataset.revision) !== this.data.undoRevision ||
        !this.canPickTag() || this.data.saved || this.nativeMediaPicker || this.data.draftPreviewOpen || this.exitingCompose) return
    if (Date.now() >= removed.expires) return this.finishRemoval(true)
    const { image, live, voice, index, repair } = removed
    if (this.mediaSlots() < (live ? 2 : 1)) return wx.showToast({ title: '媒体数量已达上限', icon: 'none' })
    if (voice && (this.data.voice || this.data.voiceCandidate || this.data.recording || this.data.recordPending)) {
      return wx.showToast({ title: '请先处理当前录音', icon: 'none' })
    }
    const patch: Partial<typeof this.data> = {}
    if (image) {
      this.onImageTouchEnd()
      this.clearImageOrder()
      this.clearPhotoPreview()
      const images = [...this.data.images]
      images.splice(index, 0, image)
      patch.images = images
      if (repair && this.data.missingAttachments.photo && !this.data.photosForRepair.includes(image)) {
        patch.photosForRepair = [...this.data.photosForRepair, image]
      }
    } else if (live) {
      if (this.data.livePhotos.some(item => item.id === live.id)) return
      const livePhotos = [...this.data.livePhotos]
      livePhotos.splice(index, 0, live)
      patch.livePhotos = livePhotos
      patch.attachmentEditRevision = this.data.attachmentEditRevision + 1
    } else if (voice) patch.voice = voice
    this.finishRemoval()
    this.setData({ ...patch, canPost: this.syncCanPost(patch) })
    this.updateMediaRemaining()
    this.saveDraft(true, undefined, { refreshMedia: true })
  },

  setImagesAfterRemoval(images: string[]) {
    this.onImageTouchEnd()
    this.clearImageOrder()
    this.clearPhotoPreview()
    this.setData({ images, photosForRepair: this.data.photosForRepair.filter(file => images.includes(file)),
      ...(images.length < 3 ? { photoToolsOpen: false } : {}), canPost: this.syncCanPost({ images }) })
    this.updateMediaRemaining()
    this.scheduleDraftSave()
  },

  onRemoveImage(e: WechatMiniprogram.BaseEvent) {
    if (!this.canRemoveFormImages(e)) return
    const { index: rawIndex, src } = e.currentTarget.dataset
    const index = Number(rawIndex)
    if (!Number.isInteger(index) || index < 0 || index >= this.data.images.length || this.data.images[index] !== src) return
    this.stageRemoval({ index, image: src, repair: this.data.photosForRepair.includes(src) }, '已移除一张照片')
    this.setImagesAfterRemoval(this.data.images.filter((_, imageIndex) => imageIndex !== index))
  },

  async onRemoveAllDraftImages(e: WechatMiniprogram.BaseEvent) {
    const { images, imageOrderVersion } = this.data
    const { count, version } = e.currentTarget.dataset
    const requestId = this.requestId
    const canRemove = () => !this.editId && !this.nativeMediaPicker && !this.imageDragState && this.canRemoveFormImages(e) &&
      requestId === this.requestId && this.data.images === images && imageOrderVersion === this.data.imageOrderVersion
    if (images.length < 3 || Number(count) !== images.length || Number(version) !== imageOrderVersion ||
        this.attachmentRemovalPrompt || !canRemove()) return
    const session = captureCoupleWriteSession()
    const prompt = {}
    this.attachmentRemovalPrompt = prompt
    try {
      const confirmed = await this.confirmComposeExit({ title: `移除全部 ${images.length} 张照片？`,
        content: '从这份草稿移除照片，正文和其他附件会保留。', confirmText: '移除', cancelText: '取消' })
      if (confirmed && this.attachmentRemovalPrompt === prompt && session.getCurrent() && canRemove()) {
        this.finishRemoval()
        this.setImagesAfterRemoval([])
      }
    } finally {
      if (this.attachmentRemovalPrompt === prompt) this.attachmentRemovalPrompt = null
    }
  },

  firstEditVoice(voices: MomentVoice[]): VoiceDraft | null {
    return voices[0] ? { path: voices[0].fileID, duration: voices[0].duration } : null
  },

  totalEditVoiceSeconds(voices: MomentVoice[]) {
    return voices.reduce((seconds, voice) => seconds + voice.duration, 0)
  },

  async confirmEditAttachmentRemoval(event: WechatMiniprogram.BaseEvent, kind: 'live' | 'voice' | 'video') {
    const { index: rawIndex, attachmentRevision, attachmentId } = event.currentTarget.dataset
    const index = Number(rawIndex)
    const getItem = () => {
      if (kind === 'live') return this.data.livePhotos[index]?.id
      if (kind === 'video') return this.data.editVideos[index]
      return this.data.editVoices[index]?.fileID
    }
    const revision = this.data.attachmentEditRevision
    const hideCount = this.hideCount
    const requestId = this.requestId
    const canStage = () => !!this.editId && this.editReady && this.isSyncFormCurrent() && !this.draftBlocked() &&
      !this.data.posting && !this.data.saved && !this.exitingCompose && !this.data.draftExitNavigating &&
      hideCount === this.hideCount && requestId === this.requestId && revision === this.data.attachmentEditRevision && getItem() === attachmentId
    if (!Number.isInteger(index) || attachmentRevision !== revision || !attachmentId || this.attachmentRemovalPrompt || !canStage()) return
    const session = captureCoupleWriteSession()
    const prompt = {}
    this.attachmentRemovalPrompt = prompt
    const label = kind === 'live' ? '实况照片' : kind === 'video' ? '视频' : '录音'
    try {
      const confirmed = await this.confirmComposeExit({ title: `移除这${kind === 'live' ? '张' : '段'}${label}？`,
        content: '先从编辑草稿移除，保存成功后才会更新原回忆。', confirmText: '移除', cancelText: '取消' })
      if (!confirmed || this.attachmentRemovalPrompt !== prompt || !session.getCurrent() || !canStage()) return
      if (kind === 'live') {
        this.stageRemoval({ index, live: this.data.livePhotos[index] }, '已移除一张实况照片')
        const livePhotos = this.data.livePhotos.filter((_, i) => i !== index)
        this.setData({ livePhotos, canPost: this.syncCanPost({ livePhotos }), attachmentEditRevision: revision + 1 })
      } else if (kind === 'video') {
        const editVideos = this.data.editVideos.filter((_, i) => i !== index)
        const video = editVideos[0] || ''
        if (this.nativeMediaPicker) delete this.nativeMediaPicker.videoSource
        this.editVideoIntent = ''
        const keepCover = !!video && video === this.data.video
        this.setData({ editVideos, video, videoCover: keepCover ? this.data.videoCover : '',
          videoCoverMissing: keepCover && this.data.videoCoverMissing, canPost: this.syncCanPost({ video }),
          attachmentEditRevision: revision + 1 })
      } else {
        const editVoices = this.data.editVoices.filter((_, i) => i !== index)
        const voice = this.firstEditVoice(editVoices)
        this.stopVoicePreview()
        this.setData({ editVoices, editVoiceTotalSeconds: this.totalEditVoiceSeconds(editVoices), voice, canPost: this.syncCanPost({ voice }), attachmentEditRevision: revision + 1 })
      }
      this.updateMediaRemaining()
      this.scheduleDraftSave()
    } finally {
      if (this.attachmentRemovalPrompt === prompt) this.attachmentRemovalPrompt = null
    }
  },

  onRemoveEditLivePhoto(event: WechatMiniprogram.BaseEvent) {
    return this.confirmEditAttachmentRemoval(event, 'live')
  },

  onRemoveEditVideo(event: WechatMiniprogram.BaseEvent) {
    return this.confirmEditAttachmentRemoval(event, 'video')
  },

  onRemoveEditVoice(event: WechatMiniprogram.BaseEvent) {
    return this.confirmEditAttachmentRemoval(event, 'voice')
  },

  onRemoveLivePhoto(e: WechatMiniprogram.BaseEvent) {
    if (this.editId || !this.isCurrentFormAttachmentAction(e) || this.data.posting ||
        this.data.pendingResult || this.data.existingMomentId) return
    const id = e.currentTarget.dataset.id as string
    const livePhotos = this.data.livePhotos.filter(lp => lp.id !== id)
    if (livePhotos.length === this.data.livePhotos.length) return
    const index = this.data.livePhotos.findIndex(item => item.id === id)
    this.stageRemoval({ index, live: this.data.livePhotos[index] }, '已移除一张实况照片')
    this.setData({ livePhotos, canPost: this.syncCanPost({ livePhotos }) })
    this.updateMediaRemaining()
    this.scheduleDraftSave()
  },

  onRemoveVideo(e: WechatMiniprogram.BaseEvent) {
    if (!this.isCurrentFormAttachmentAction(e) || (this.editId && (!this.editReady || this.data.editingLegacyVideos)) ||
        this.data.posting || this.data.pendingResult || this.data.existingMomentId ||
        !this.data.video || e.currentTarget.dataset.src !== this.data.video) return
    if (this.nativeMediaPicker) delete this.nativeMediaPicker.videoSource
    this.editVideoIntent = ''
    this.setData({ video: '', editVideos: [], videoCover: '', videoCoverMissing: false, canPost: this.syncCanPost({ video: '' }) })
    this.updateMediaRemaining()
    this.scheduleDraftSave()
  },

  composeMediaBlocked() {
    return this.pageHidden || this.unloaded || this.data.draftPreviewOpen || this.data.posting
  },

  pauseComposeVideos(keepId?: string) {
    const { editingLegacyVideos, editVideos, video } = this.data
    const ids = editingLegacyVideos ? editVideos.map((_, index) => `compose-video-player-${index}`)
      : video ? ['compose-video-player'] : []
    for (const id of ids) {
      if (id === keepId) continue
      try { wx.createVideoContext?.(id, this).pause() } catch { /* 节点可能已卸载 */ }
    }
  },

  stopComposeLivePhotos() {
    for (const component of this.selectAllComponents?.('.compose-live-player') ?? []) component.stopForOtherMedia?.()
  },

  stopComposePlayback() {
    this.pauseComposeVideos()
    this.stopComposeLivePhotos()
    this.stopVoicePreview()
  },

  interruptComposeRecording(systemInterruption = false) {
    this.stopRecordTimer()
    if (this.ownsRecording) {
      this.recordingInterrupted = true
      if (systemInterruption && this.recordInterruptedElapsed === null) {
        this.recordInterruptedElapsed = this.recordStartedAt ? Date.now() - this.recordStartedAt : 0
        if (!this.unloaded) this.setData({ recordPending: true, recordSystemInterrupted: true })
        if (!this.unloaded && !this.pageHidden) wx.showToast({ title: '录音已被系统中断', icon: 'none' })
      }
      if (this.data.recording) this.requestRecordingStop()
    } else if (this.data.recordPending && !this.resumeRecordSettings) {
      this.recordPermissionAttempt++
      this.setData({ recordPending: false })
    }
  },

  onVideoPlay(e: WechatMiniprogram.BaseEvent) {
    if (this.composeMediaBlocked()) return this.pauseComposeVideos()
    this.pauseComposeVideos(e.currentTarget.id)
    this.stopComposeLivePhotos()
    this.stopVoicePreview()
    this.interruptComposeRecording()
  },

  onLivePlaybackStart(e: WechatMiniprogram.CustomEvent<{ video: string }>) {
    if (this.composeMediaBlocked()) {
      // 事件在组件建立播放状态前发出，等组件处理完本次点击再取消。
      void Promise.resolve().then(() => this.stopComposeLivePhotos())
      return
    }
    if (this.data.livePhotos[e.currentTarget.dataset.index]?.video !== e.detail.video) return
    this.pauseComposeVideos()
    this.stopVoicePreview()
    this.interruptComposeRecording()
  },

  stopVoicePreview(alreadyStopped = false) {
    this.voicePreviewPath = ''
    this.voiceSeekTarget = null
    this.voiceAttempt++
    this.voicePausePending = false
    const audio = this.voiceAudio
    const interruption = this.voiceInterruption
    this.voiceAudio = null
    this.voiceInterruption = null
    this.voicePreviewSession = null
    if (interruption) wx.offAudioInterruptionBegin(interruption)
    if (!this.unloaded) this.setData({ voicePlaying: false, voiceLoading: false, voicePreviewSource: '', voicePreviewIndex: -1, voicePreviewElapsed: 0 })
    if (audio) {
      try { if (!alreadyStopped) audio.stop() } catch { /* 播放器可能已被系统中断 */ }
      try { audio.destroy() } catch { /* 试听状态已清理 */ }
    }
  },

  checkVoicePreview(attempt: number) {
    if (attempt !== this.voiceAttempt || this.pageHidden || this.unloaded) return false
    if (this.voicePreviewSession?.getCurrent() && this.isDraftIdentityCurrent()) return true
    // 只清理仍由这个尝试占用的播放器或加载状态。
    this.stopVoicePreview()
    return false
  },

  voicePreviewFailed(attempt: number, fileID = '', failedUrl = '') {
    if (!this.checkVoicePreview(attempt)) return
    if (failedUrl && fileID.startsWith('cloud://') && peekCachedUrl(fileID) === failedUrl) invalidateCachedUrl(fileID)
    this.stopVoicePreview()
    wx.showToast({ title: '语音播放失败，请重试', icon: 'none' })
  },

  voiceTarget(event?: WechatMiniprogram.BaseEvent) {
    const source = event?.currentTarget.dataset.source === 'candidate' ? 'candidate' : 'original'
    const rawIndex = event?.currentTarget.dataset.voiceIndex
    const voiceIndex = this.editId ? Number(rawIndex ?? 0) : -1
    const editingVoice = this.editId ? this.data.editVoices[voiceIndex] : undefined
    if (this.editId && source === 'candidate') return
    if (rawIndex !== undefined && (!editingVoice || event?.currentTarget.dataset.attachmentRevision !== this.data.attachmentEditRevision ||
        event?.currentTarget.dataset.attachmentId !== editingVoice.fileID)) return
    const voice = editingVoice ? { path: editingVoice.fileID, duration: editingVoice.duration }
      : source === 'candidate' ? this.data.voiceCandidate : this.data.voice
    const path = event?.currentTarget.dataset.path
    if (!voice || (path !== undefined && voice.path !== path) || this.composeMediaBlocked() || this.data.draftExitNavigating) return
    return { voice, voiceIndex, source }
  },

  onSeekVoicePreview(event: WechatMiniprogram.CustomEvent<{ seconds: number }>) {
    const target = this.voiceTarget(event)
    const { path, voiceIndex: index } = event.currentTarget.dataset
    if (!target || (this.editId ? index === undefined : path !== target.voice.path) ||
        !this.isDraftIdentityCurrent() || !Number.isFinite(event.detail?.seconds) || !(target.voice.duration > 0)) return
    const { voice, voiceIndex, source } = target
    const seconds = Math.max(0, Math.min(voice.duration, event.detail.seconds))
    if (this.data.voicePreviewSource && (this.voicePreviewPath !== voice.path ||
        this.data.voicePreviewSource !== source || this.data.voicePreviewIndex !== voiceIndex)) {
      this.stopVoicePreview()
    }
    if (this.voicePreviewSession && !this.checkVoicePreview(this.voiceAttempt)) return
    if (this.voiceAudio && this.data.voicePlaying && !this.data.voiceLoading) {
      try { this.voiceAudio.seek(seconds) } catch { return this.voicePreviewFailed(this.voiceAttempt) }
    } else {
      this.voicePreviewPath = voice.path
      this.voiceSeekTarget = seconds
    }
    this.setData({ voicePreviewSource: source, voicePreviewIndex: voiceIndex, voicePreviewElapsed: Math.floor(seconds) })
  },

  async onToggleVoicePreview(event?: WechatMiniprogram.BaseEvent) {
    if (this.voicePausePending) return
    const target = this.voiceTarget(event)
    if (!target) return
    const { voice, voiceIndex, source } = target
    if (this.voicePreviewSession) this.checkVoicePreview(this.voiceAttempt)
    if (!this.isDraftIdentityCurrent()) return
    if (this.data.voicePreviewSource && (this.voicePreviewPath !== voice.path ||
        this.data.voicePreviewSource !== source || this.data.voicePreviewIndex !== voiceIndex)) this.stopVoicePreview()
    if (this.data.voiceLoading) { this.stopVoicePreview(); return }
    if (this.voiceAudio) {
      const attempt = this.voiceAttempt
      try {
        if (this.data.voicePlaying) {
          this.voicePausePending = true
          this.setData({ voicePlaying: false })
          this.voiceAudio.pause()
        } else {
          this.pauseComposeVideos()
          this.stopComposeLivePhotos()
          this.interruptComposeRecording()
          this.setData({ voiceLoading: true })
          this.voiceAudio.play()
        }
      } catch {
        this.voicePreviewFailed(attempt)
      }
      return
    }
    this.pauseComposeVideos()
    this.stopComposeLivePhotos()
    this.interruptComposeRecording()
    const attempt = ++this.voiceAttempt
    const active = () => {
      if (!this.checkVoicePreview(attempt)) return false
      if (this.voiceTarget(event)?.voice.path === voice.path) return true
      this.stopVoicePreview()
      return false
    }
    this.voicePreviewPath = voice.path
    this.voicePreviewSession = captureCoupleWriteSession()
    this.setData({ voiceLoading: true, voicePreviewSource: source, voicePreviewIndex: voiceIndex })
    try {
      // 系统中断不一定伴随离页；取链中也取消本次试听，避免回包后自行播放。
      if (typeof wx.onAudioInterruptionBegin === 'function' && typeof wx.offAudioInterruptionBegin === 'function') {
        this.voiceInterruption = () => { if (active()) this.stopVoicePreview() }
        wx.onAudioInterruptionBegin(this.voiceInterruption)
      }
      const canDownload = !!this.editId && voice.path.startsWith('cloud://')
      const playLocal = async () => {
        try {
          const { tempFilePath } = await wx.cloud.downloadFile({ fileID: voice.path })
          if (!active()) return
          if (!tempFilePath) throw new Error('语音文件不可用')
          play(tempFilePath, false)
        } catch {
          this.voicePreviewFailed(attempt)
        }
      }
      const play = (src: string, allowDownload: boolean) => {
        const audio = wx.createInnerAudioContext()
        this.voiceAudio = audio
        const currentAudio = () => this.voiceAudio === audio && active()
        audio.onPlay(() => {
          if (!currentAudio() || this.voicePausePending) return
          if (this.voiceSeekTarget !== null) {
            try { audio.seek(this.voiceSeekTarget) } catch { return this.voicePreviewFailed(attempt) }
            this.voiceSeekTarget = null
          }
          this.setData({ voicePlaying: true, voiceLoading: false })
        })
        audio.onPause(() => {
          if (!currentAudio()) return
          this.voicePausePending = false
          this.setData({ voicePlaying: false, voiceLoading: false })
        })
        audio.onTimeUpdate?.(() => {
          if (!currentAudio() || this.voiceSeekTarget !== null || !Number.isFinite(audio.currentTime)) return
          const elapsed = Math.floor(audio.currentTime)
          if (elapsed !== this.data.voicePreviewElapsed) this.setData({ voicePreviewElapsed: elapsed })
        })
        audio.onStop?.(() => { if (currentAudio()) this.stopVoicePreview(true) })
        audio.onEnded(() => { if (currentAudio()) this.stopVoicePreview() })
        audio.onError(() => {
          if (!currentAudio()) return
          if (!allowDownload || !(this.data.voicePlaying || this.data.voiceLoading)) {
            this.voicePreviewFailed(attempt, voice.path, src)
            return
          }
          this.voiceAudio = null
          this.voicePausePending = false
          this.setData({ voicePlaying: false, voiceLoading: true, voicePreviewElapsed: 0 })
          if (peekCachedUrl(voice.path) === src) invalidateCachedUrl(voice.path)
          try { audio.destroy() } catch { /* 旧播放器已解除关联 */ }
          void playLocal()
        })
        audio.src = src
        audio.play()
      }
      let url: string
      try {
        url = await resolveCloudUrl(voice.path)
      } catch (error) {
        if (!canDownload) throw error
        url = ''
      }
      if (!active()) return
      if (url) play(url, canDownload)
      else if (canDownload) await playLocal()
      else this.voicePreviewFailed(attempt)
    } catch {
      this.voicePreviewFailed(attempt)
    }
  },

  onConfirmVoiceCandidate() {
    const voice = this.data.voiceCandidate
    if (!voice || voice === this.voiceReplacement || !this.isSyncFormCurrent() || !this.canPickMedia()) return
    if (!this.data.voice && this.mediaSlots() === 0) {
      wx.showToast({ title: '媒体数量已达上限', icon: 'none' })
      return
    }
    this.voiceReplacement = voice
    if (!this.data.voice) this.updateMediaRemaining()
    this.stopVoicePreview()
    this.saveDraft(true)
  },

  onDiscardVoiceCandidate() {
    if (!this.canPickMedia()) return
    const hadReservedSlot = !this.data.voice && !!this.voiceReplacement
    this.voiceReplacement = null
    this.stopVoicePreview()
    this.setData({ voiceCandidate: null })
    if (hadReservedSlot) this.updateMediaRemaining()
    this.saveDraft()
  },

  onRemoveVoice(e: WechatMiniprogram.BaseEvent) {
    const { voice, voiceCandidate, recording, recordPending } = this.data
    if (!voice || e.currentTarget.dataset.path !== voice.path || voiceCandidate || recording || recordPending ||
        this.editId || !this.isCurrentFormAttachmentAction(e) || this.data.posting ||
        this.data.pendingResult || this.data.existingMomentId) return
    this.stopVoicePreview()
    this.stageRemoval({ index: 0, voice }, '已移除一段 ' + voice.duration + ' 秒录音')
    this.setData({ voice: null, canPost: this.syncCanPost({ voice: null }) })
    this.updateMediaRemaining()
    this.scheduleDraftSave()
  },

  async onToggleRecord() {
    if (this.pageHidden || this.unloaded || this.data.recordPending) return
    if (this.data.recording) {
      lightHaptic?.()
      this.setData({ recordPending: true })
      this.requestRecordingStop()
      return
    }

    const choosingLocation = () => this.data.locationOpening || this.data.locationPicking
    if (choosingLocation() || !this.canPickMedia()) return
    if (this.data.voiceCandidate) {
      wx.showToast({ title: '请先选择保留哪段录音', icon: 'none' })
      return
    }
    if (!this.data.voice && this.mediaSlots() === 0) {
      const isCurrent = this.startMediaPick()
      if (!(await this.confirmMediaQuota(isCurrent)) || choosingLocation()) return
      if (!this.data.voice && this.mediaSlots() === 0) {
        wx.showToast({ title: '媒体数量已达上限', icon: 'none' })
        return
      }
    }
    this.onDiscardVoiceCandidate()
    this.startRecord()
  },

  startRecord() {
    const session = captureCoupleWriteSession()
    const isCurrent = () => !!session.getCurrent() && this.isDraftIdentityCurrent()
    const attempt = ++this.recordPermissionAttempt
    const ownsAttempt = () => attempt === this.recordPermissionAttempt && !this.unloaded && !this.pageHidden
    const cancel = () => {
      if (!ownsAttempt()) return
      this.resumeRecordSettings = null
      this.recordPermissionAttempt++
      this.setData({ recordPending: false })
    }
    const start = () => {
      if (!ownsAttempt()) return
      if (!isCurrent()) return cancel()
      this.resumeRecordSettings = null
      this.recordPermissionAttempt++
      this.doStartRecord(isCurrent)
    }
    const permissionRequestFailed = (error: unknown) => {
      if (!ownsAttempt() || this.resumeRecordSettings) return
      cancel()
      console.warn('Microphone permission request failed', error)
      if (isCurrent()) wx.showToast({ title: '暂时无法请求麦克风权限，请重试', icon: 'none' })
    }
    const promptForRecordPermission = (error: unknown) => {
      if (!ownsAttempt()) return
      if (!isCurrent()) return cancel()
      console.warn('Microphone authorization failed', error)
      try {
        wx.showModal({
          title: '需要麦克风权限',
          content: '请在设置中允许录音，才能发语音',
          confirmText: '去设置',
          success: result => {
            if (!ownsAttempt() || this.resumeRecordSettings) return
            if (!result.confirm || !isCurrent()) return cancel()
            let allowed: boolean | undefined
            const resume = () => {
              if (this.resumeRecordSettings !== resume || !ownsAttempt()) return
              if (!isCurrent() || allowed === false) return cancel()
              if (allowed) start()
            }
            this.resumeRecordSettings = resume
            const complete = (granted: boolean) => {
              if (this.resumeRecordSettings !== resume || allowed !== undefined) return
              allowed = granted
              resume()
            }
            try {
              wx.openSetting({
                success: settings => complete(settings.authSetting['scope.record'] === true),
                fail: () => complete(false),
                complete: result => {
                  if (result?.errMsg?.startsWith('openSetting:fail')) complete(false)
                },
              })
            } catch (error) {
              console.warn('Opening microphone settings failed', error)
              complete(false)
            }
          },
          fail: cancel,
        })
      } catch (error) {
        permissionRequestFailed(error)
      }
    }

    this.setData({ recordPending: true })
    try {
      wx.authorize({ scope: 'scope.record', success: start, fail: promptForRecordPermission })
    } catch (error) {
      permissionRequestFailed(error)
    }
  },

  doStartRecord(isCurrent: () => boolean) {
    if (this.unloaded) return
    if (this.composeMediaBlocked() || activeRecording) {
      this.setData({ recordPending: false })
      if (!this.composeMediaBlocked()) wx.showToast({ title: '上一段录音正在结束，请稍后重试', icon: 'none' })
      return
    }
    try {
      this.recorder = getVoiceRecorder()
    } catch (error) {
      this.failRecording(error, isCurrent)
      return
    }
    this.mediaPickAttempt++
    const { requestId, draftIdentity } = this
    this.stopComposePlayback()
    this.ownsRecording = true
    this.recordingInterrupted = false
    this.recordInterruptedElapsed = null
    let retriedInterruptedStop = false
    activeRecording = {
      started: () => {
        this.stopRecordTimer()
        this.recordStartedAt = Date.now()
        if (this.unloaded) {
          this.requestRecordingStop()
          return
        }
        const shouldStop = this.composeMediaBlocked() || this.recordingInterrupted || !isCurrent()
        if (!shouldStop) lightHaptic?.()
        // 保留结束录音入口，原生停止抛错时可手动重试。
        this.setData({ recording: true, recordPending: shouldStop, recordSec: 0 })
        this.syncMediaMount()
        if (!shouldStop) {
          this.recordTimer = setInterval(() => {
            this.setData({ recordSec: Math.floor((Date.now() - this.recordStartedAt) / 1000) })
          }, 1000)
        }
        if (shouldStop) this.requestRecordingStop()
      },
      interrupted: () => this.interruptComposeRecording(true),
      interruptionEnded: () => {
        // 只有本段收到系统中断才可补停一次。归属仍由 onStop / onError 释放。
        if (this.recordInterruptedElapsed === null || !this.recordStartedAt || retriedInterruptedStop) return
        retriedInterruptedStop = true
        this.requestRecordingStop(true)
      },
      stopped: result => this.finishRecording(result, requestId, draftIdentity, isCurrent),
      failed: error => this.failRecording(error, isCurrent),
    }
    try {
      this.recorder.start({
        duration: MAX_VOICE_SEC * 1000,
        format: 'mp3',
        sampleRate: 44100,
        encodeBitRate: 96000,
        numberOfChannels: 1,
      })
    } catch (error) {
      activeRecording = undefined
      this.failRecording(error, isCurrent)
    }
  },

  nextLocationRevision(location: MomentLocation | null) {
    return this.data.locationRevision + (sameComposeLocation(this.data.locationFull, location) ? 0 : 1)
  },

  canPickLocation(e?: WechatMiniprogram.BaseEvent) {
    return this.canUseDraftRecovery(e) && this.isSyncFormCurrent() && !this.data.saved && !this.draftBlocked() &&
      !this.data.draftExitNavigating && !this.data.posting && !this.data.pendingResult && !this.data.existingMomentId &&
      !this.data.recording && !this.data.recordPending && (!this.editId || this.editReady) &&
      !this.locationPickerPending?.ownsResult()
  },

  rememberComposePlace(location: MomentLocation | null) {
    try {
      const coupleId = this.draftIdentity?.coupleId
      if (this.editId || !coupleId || !location) return
      const coords = pickerCoordinates(location)
      if (!coords) return
      const name = typeof location.name === 'string' ? location.name.trim() : ''
      const address = typeof location.address === 'string' ? location.address.trim() : ''
      if (!name && !address) return
      const placeKey = ({ latitude, longitude }: MomentLocation) => `${latitude.toFixed(4)},${longitude.toFixed(4)}`
      const seen = new Set<string>()
      const recentPlaces = [{ name, address, ...coords }, ...recentComposePlaces(coupleId)].filter(place => {
        const key = placeKey(place)
        if (seen.has(key)) return false
        seen.add(key)
        return true
      }).slice(0, 3)
      try { wx.setStorageSync(`ours:compose:recent-places:${coupleId}`, recentPlaces) } catch { /* 本页仍可使用最近地点 */ }
      if (!this.unloaded) this.setData({ recentPlaces })
    } catch { /* 最近地点是辅助缓存，发布结果已由主流程确认 */ }
  },

  onPickRecentPlace(e: WechatMiniprogram.BaseEvent) {
    if (this.editId || this.data.locationFull || this.data.draftPreviewOpen || !this.canPickLocation(e) ||
        Number(e.currentTarget.dataset.locationRevision) !== this.data.locationRevision) return
    const location = this.data.recentPlaces[Number(e.currentTarget.dataset.index)]
    if (!location) return
    lightHaptic?.()
    this.setData({ location: location.name || location.address, locationFull: location, locationRevision: this.nextLocationRevision(location) })
    this.rememberComposePlace(location)
    this.scheduleDraftSave()
  },

  onPickLocation(e?: WechatMiniprogram.BaseEvent) {
    if (!this.canPickLocation(e)) return
    const attempt = ++this.locationAttempt
    const identity = this.draftIdentity
    const session = captureCoupleWriteSession()
    // 地图本身会隐藏页面，回填不依赖地图回调与 onShow 的先后。
    const isCurrent = () => !this.unloaded && !this.data.saved && attempt === this.locationAttempt &&
      identity === this.draftIdentity && !!session.getCurrent() && this.isDraftIdentityCurrent()
    const waitForResult = (ownsResult: () => boolean, native = false) => {
      const pending = { ownsResult, native }
      this.locationPickerPending = pending
      return () => {
        if (this.locationPickerPending !== pending) return false
        this.locationPickerPending = null
        if (native && !this.unloaded && (this.data.locationPicking || this.data.locationOpening)) {
          this.setData({ locationPicking: false, locationOpening: false })
        }
        return ownsResult()
      }
    }
    const finishPick = waitForResult(isCurrent, true)
    this.setData({ locationOpening: true })
    const failPick = (err?: WechatMiniprogram.GeneralCallbackResult) => {
      if (!finishPick()) return
      const message = (err?.errMsg || '').toLowerCase()
      if (message.includes('cancel')) return
      if (/auth deny|auth denied|permission|authorize|scope\.userlocation/.test(message)) {
        const hideCount = this.hideCount
        const finishPrompt = waitForResult(() => hideCount === this.hideCount && isCurrent())
        this.promptForLocationPermission(finishPrompt, isCurrent)
      } else {
        wx.showToast({ title: '地点选择失败，请重试', icon: 'none' })
      }
    }
    try {
      wx.chooseLocation({
        ...pickerCoordinates(this.data.locationFull),
        success: res => {
          const coordinates = pickerCoordinates(res)
          if (!coordinates) return failPick()
          if (!finishPick()) return
          const loc: MomentLocation = { name: res.name || '', address: res.address || '', ...coordinates }
          this.rememberComposePlace(loc)
          const locationRevision = this.nextLocationRevision(loc)
          if (locationRevision === this.data.locationRevision) return
          this.setData({ location: loc.name, locationFull: loc, locationRevision })
          // 地图可能在 onShow 前回填，此时不要依赖后台定时器落盘。
          if (this.pageHidden) {
            const queue = this.saveDraft(true)
            if (queue) this.locationDraftSave = { queue, isCurrent }
          } else this.scheduleDraftSave()
        },
        fail: failPick,
        complete: result => {
          // 成功回执由 success 回填，其他完成回执走当前选择的失败处理。
          if (result?.errMsg !== 'chooseLocation:ok') failPick(result)
        },
      })
    } catch {
      failPick()
    }
  },

  promptForLocationPermission(finishPrompt: () => boolean, isCurrent: () => boolean) {
    try {
      wx.showModal({
        title: '需要位置权限',
        content: '请在小程序设置中允许使用位置信息，然后重新选择地点。也请检查手机系统的位置权限。',
        confirmText: '去设置',
        fail: finishPrompt,
        complete: result => {
          if (result?.errMsg !== 'showModal:ok') finishPrompt()
        },
        success: res => {
          if (!finishPrompt() || !res.confirm) return
          let settingsSettled = false
          const failSettings = () => {
            if (settingsSettled) return
            settingsSettled = true
            if (isCurrent()) wx.showToast({ title: '无法打开设置，请手动前往设置', icon: 'none' })
          }
          try {
            wx.openSetting({
              success: () => { settingsSettled = true },
              fail: failSettings,
              complete: result => {
                if (result?.errMsg !== 'openSetting:ok') failSettings()
              },
            })
          } catch {
            failSettings()
          }
        },
      })
    } catch {
      finishPrompt()
    }
  },

  onClearLocation(e: WechatMiniprogram.BaseEvent) {
    if (!this.canUseDraftRecovery(e) || this.data.saved || !this.data.locationFull ||
        e?.currentTarget?.dataset?.locationRevision !== this.data.locationRevision) return
    if (!this.isSyncFormCurrent() || this.draftBlocked() || this.data.posting ||
        this.data.pendingResult || this.data.existingMomentId || (this.editId && !this.editReady)) return
    this.locationAttempt++
    this.locationPickerPending = null
    this.setData({ location: '', locationFull: null, locationRevision: this.nextLocationRevision(null),
      locationPicking: false, locationOpening: false })
    this.scheduleDraftSave()
  },

  onToggleContextShortcuts() {
    if (this.canPickTag() && !this.data.editingLockedCapsule) {
      this.setData({ contextShortcutsOpen: !this.data.contextShortcutsOpen })
    }
  },

  onToggleMood() {
    if (this.canPickTag() && !this.data.editingLockedCapsule) this.setData({ moodOpen: !this.data.moodOpen, moodLanding: false })
  },

  onPickMood(e: WechatMiniprogram.BaseEvent) {
    const option = moodOptions.find(item => item.key === e.currentTarget.dataset.key)
    if (!option || !this.canPickTag() || this.data.editingLockedCapsule) return
    const mood = option.key === this.data.mood ? '' : option.key
    this.setData({ ...moodView(mood), moodOpen: false, moodLanding: !!mood })
    this.scheduleDraftSave()
  },

  clearCapsuleFold() {
    if (this.capsuleFoldTimer !== undefined) clearTimeout(this.capsuleFoldTimer)
    this.capsuleFoldTimer = undefined
    if (this.data.capsuleFoldClosing) this.setData({ capsuleFoldClosing: false })
  },

  onToggleCapsule() {
    if (this.data.wishTitle || !this.canPickTag() || (this.editId && !this.data.editingLockedCapsule)) return
    const capsuleEnabled = !this.data.capsuleEnabled
    this.clearCapsuleFold()
    if (!capsuleEnabled) this.rememberedUnlock = this.data.unlockDate
    const unlockDate = capsuleEnabled && validCapsuleDate(this.rememberedUnlock) ? this.rememberedUnlock : ''
    this.setData({ capsuleEnabled, capsuleFoldClosing: !capsuleEnabled, ...capsuleDateBounds(), unlockDate,
      unlockDateLabel: capsuleDateLabel(unlockDate), unlockCountdown: capsuleCountdown(unlockDate) })
    if (capsuleEnabled) this.refreshCapsuleChoices()
    else this.capsuleFoldTimer = setTimeout(() => this.clearCapsuleFold(), 220)
    this.scheduleDraftSave()
  },

  refreshCapsuleChoices() {
    const today = todayKey()
    const start = getCouple()?.startDate
    const revision = ++this.capsuleRevision
    this.setData({ capsuleChoices: capsuleChoices(today, start) })
    if (typeof getNextAnniversary !== 'function') return
    void getNextAnniversary().then(next => {
      if (next && revision === this.capsuleRevision && this.isSyncFormCurrent() && this.data.capsuleEnabled && today === todayKey()) {
        this.setData({ capsuleChoices: capsuleChoices(today, start, next.daysLeft) })
      }
    }).catch(() => { /* The three local dates remain usable offline. */ })
  },

  onQuickCapsuleDate(event: WechatMiniprogram.BaseEvent) {
    const choice = this.data.capsuleChoices.find(row => row.date === event.currentTarget.dataset.date)
    if (choice) this.setCapsuleDate(choice.date)
  },

  onPickCapsuleDate(e: WechatMiniprogram.PickerChange) {
    this.setCapsuleDate(e.detail.value)
  },

  setCapsuleDate(unlockDate: unknown) {
    if (this.data.wishTitle || !this.canPickTag() || !this.data.capsuleEnabled || (this.editId && !this.data.editingLockedCapsule)) return
    const bounds = capsuleDateBounds()
    if (!validCapsuleDate(unlockDate, bounds)) return
    this.setData({ unlockDate, unlockDateLabel: capsuleDateLabel(unlockDate), unlockCountdown: capsuleCountdown(unlockDate), ...bounds })
    this.scheduleDraftSave()
  },

  canPickTag() {
    const { draftExitNavigating, posting, pendingResult, existingMomentId } = this.data
    return this.isSyncFormCurrent() && !draftExitNavigating && !this.draftBlocked() && !posting &&
      !pendingResult && !existingMomentId && (!this.editId || this.editReady)
  },

  onPickTag(e: WechatMiniprogram.BaseEvent) {
    const tag = MOMENT_TAG_POST.find(item => item.key === e.currentTarget.dataset.key)
    if (tag && this.canPickTag()) this.applyTagSelection(tag.key === this.data.tagSelected ? '' : tag.key)
  },

  applyTagSelection(key: MomentTag) {
    if (key === this.data.tagSelected) return
    lightHaptic?.()
    this.setData({ tagSelected: key, tagExplicit: !!key })
    this.scheduleDraftSave()
  },

  canChangeMomentDate() {
    if (this.data.editingLockedCapsule) return false
    return this.isSyncFormCurrent() && !this.data.draftExitNavigating && !this.draftBlocked() && !this.data.saved &&
      !this.data.posting && !this.data.pendingResult && !this.data.existingMomentId && (!this.editId || this.editReady)
  },

  canUseMomentDatePicker(e?: WechatMiniprogram.BaseEvent) {
    const { area, revision, recovery } = e?.currentTarget?.dataset ?? {}
    if (!this.canChangeMomentDate() || (revision !== undefined && Number(revision) !== this.data.datePickerRevision) ||
        (recovery !== undefined && !this.canUseDraftRecovery(e))) return false
    if (area === 'preview') return this.data.draftPreviewOpen && this.canJumpFromDraftSaveArea()
    return area !== 'editor' || !this.data.draftPreviewOpen
  },

  onPickQuickDate(e: WechatMiniprogram.TouchEvent) {
    this.onPickMomentDate(e)
  },

  onPickMomentDate(e: WechatMiniprogram.PickerChange | WechatMiniprogram.TouchEvent) {
    if (!this.canUseMomentDatePicker(e)) return
    this.updateMomentDateBounds(getCouple()?.startDate)
    const offset = e.currentTarget?.dataset?.offset
    if (offset !== undefined && this.editId) return
    const quickDate = this.data.dateShortcuts.find(item => item.offset === Number(offset))
    const value = offset === undefined ? (e as WechatMiniprogram.PickerChange).detail?.value : quickDate?.date
    const { momentDate, minMomentDate, maxMomentDate } = this.data
    if (offset !== undefined && quickDate) lightHaptic?.()
    if (value === momentDate) {
      this.momentDatePicked = true
      return
    }
    if (!validMomentDate(value) || value < minMomentDate || value > maxMomentDate) {
      wx.showToast({ title: '日期不在可选范围内，请重新选择', icon: 'none' })
      return
    }
    this.applyMomentDate(value)
  },

  onCancelMomentDate(e?: WechatMiniprogram.BaseEvent) {
    // 取消不回填，也不触发联网刷新或草稿保存。原生选择器可能跨过业务日午夜。
    if (this.canUseMomentDatePicker(e)) this.updateMomentDateBounds(getCouple()?.startDate)
  },

  onUseAllowedMomentDate() {
    if (!this.canChangeMomentDate()) return
    this.updateMomentDateBounds(getCouple()?.startDate)
    const { momentDate, momentDateError, minMomentDate, maxMomentDate } = this.data
    if (momentDateError && minMomentDate <= maxMomentDate) {
      this.applyMomentDate(momentDate < minMomentDate ? minMomentDate : maxMomentDate)
    }
  },

  applyMomentDate(momentDate: string) {
    this.momentDatePicked = true
    this.setData({
      datePickerRevision: this.data.datePickerRevision + 1,
      momentDate,
      momentDateLabel: formatMomentDateLabel(momentDate),
      momentDateError: this.dateError(momentDate),
    })
    this.scheduleDraftSave()
  },

  onRetryDraftSave() {
    const { draftSaveStatus, draftExitNavigating, posting, pendingResult, existingMomentId, publishDeleted } = this.data
    if ((draftSaveStatus !== 'failed' && draftSaveStatus !== 'temporary-media') || !this.isSyncFormCurrent() ||
        this.exitingCompose || draftExitNavigating || posting || pendingResult || existingMomentId || publishDeleted) return
    if (this.draftTimer) {
      clearTimeout(this.draftTimer as number)
      this.draftTimer = 0
    }
    return this.saveDraft(false, undefined, { refreshMedia: true, retry: true })
  },

  onSkipMissingDraftMedia() {
    if (!this.isSyncFormCurrent() || this.skipMissingDraftMediaPrompt?.isCurrent()) return
    const requestId = this.requestId
    const editVideoIntent = this.editVideoIntent
    const generation = this.draftExitGeneration
    const hideCount = this.hideCount
    const recoveryVersion = this.data.draftRecoveryVersion
    const session = captureCoupleWriteSession()
    const canSkip = () => this.isSyncFormCurrent() && hideCount === this.hideCount && !!session.getCurrent() &&
      !this.data.draftExitNavigating && generation === this.draftExitGeneration && recoveryVersion === this.data.draftRecoveryVersion &&
      this.requestId === requestId && this.editVideoIntent === editVideoIntent &&
      this.data.missingDraftMedia && !this.data.pendingResult && !this.data.posting && !this.data.existingMomentId
    if (!canSkip()) return
    const prompt = { isCurrent: canSkip }
    this.skipMissingDraftMediaPrompt = prompt
    const settle = () => {
      if (this.skipMissingDraftMediaPrompt !== prompt) return false
      this.skipMissingDraftMediaPrompt = null
      return canSkip()
    }
    try {
      wx.showModal({
        title: '跳过已失效的媒体？',
        content: '当前可用的媒体（包括新添加的照片）会保留在草稿中。确认跳过后，仍需点击保存。',
        confirmText: '确认跳过',
        cancelText: '暂不处理',
        success: result => {
          if (!settle() || !result.confirm) return
          this.editVideoIntent = ''
          this.setData({ missingDraftMedia: false, missingAttachments: {}, missingUnknownMedia: false, photosForRepair: [] })
          this.saveDraft(true)
        },
        fail: settle,
        complete: settle,
      })
    } catch {
      settle()
    }
  },

  clearReturnTimer() {
    if (this.returnTimer) clearTimeout(this.returnTimer as number)
    this.returnTimer = 0
  },

  clearSavedReturnAttempt(returnFailed = false) {
    if (!this.savedReturnAttempt) return
    this.savedReturnAttempt = null
    this.setData({ returning: false, returnFailed })
  },

  clearContinuePublishAttempt() {
    if (!this.continuePublishAttempt) return
    this.continuePublishAttempt = null
    this.setData({ continuingPublish: false })
  },

  async onContinueAfterPublish(event: WechatMiniprogram.BaseEvent) {
    const version = Number(event.currentTarget.dataset.recovery)
    if (!this.data.saved || !this.data.keepPublishReceipt || this.data.posting || this.data.returning ||
        this.publishReceiptNavigation || !this.canUseDraftRecovery(event) || version !== this.data.draftRecoveryVersion ||
        pendingSubmissions.has(this.draftScope()) || this.continuePublishAttempt?.isCurrent()) return
    const session = captureCoupleWriteSession()
    const requestId = this.requestId
    const isCurrent = () => !this.unloaded && !this.pageHidden && this.isDraftIdentityCurrent() && !!session.getCurrent() &&
      version === this.data.draftRecoveryVersion && this.data.saved && this.requestId === requestId
    const attempt = { isCurrent }
    this.continuePublishAttempt = attempt
    this.setData({ continuingPublish: true })
    const isActive = () => this.continuePublishAttempt === attempt && isCurrent()
    try {
      if (this.collectionTagDraft) {
        // 主题续写从新槽起稿，旧槽若有待确认结果或更新过的草稿，仍可独立处理。
        if (isActive()) this.resetAfterPublish(null)
        return
      }
      await waitForComposeDraftSave('', this.draftId)
      if (!isActive()) return
      // 若回执对应的草稿清理曾失败，只重试清理同一版本。新保存的草稿按原样恢复。
      const cleanupFailed = this.confirmedDraftToClear?.isCurrent() && !this.clearDraft()
      const draft = readComposeDraft('', undefined, this.draftId)
      if (cleanupFailed && draft?.requestId === requestId) throw new Error('已发布草稿未能清理')
      if (!isActive()) return
      this.resetAfterPublish(draft)
    } catch {
      if (isActive()) wx.showToast({ title: '暂时无法继续记录，请重试', icon: 'none' })
    } finally {
      if (this.continuePublishAttempt === attempt && !this.unloaded) this.clearContinuePublishAttempt()
    }
  },

  resetAfterPublish(draft: ReturnType<typeof readComposeDraft>) {
    this.clearReturnTimer()
    this.confirmedDraftToClear = null
    this.consecutiveRecording = true
    this.unwatchLateVoice?.()
    this.unwatchLateVoice = null
    this.skipDraftSaveOnUnload = false
    this.replaceUnreadDraft = false
    this.hasNewDraft = false
    this.restoredNewDraft = false
    this.momentDatePicked = false
    this.restoredDraftRequestId = ''
    this.savedExitDraft = null
    this.pendingMediaReceipts = []
    this.trustedUploadReceipts = []
    this.requestId = newPublishId()
    this.wishFulfill = undefined
    this.rememberedUnlock = ''
    this.capsuleRevision++
    if (this.collectionTagDraft?.prefill) this.collectionTagDraft = { ...this.collectionTagDraft, prefill: undefined }
    const momentDate = this.initialDraftDate = todayKey()
    const minMomentDate = getCouple()?.startDate ?? this.data.minMomentDate
    this.contentDirty = false
    this.setData({
      saved: false, wishReceipt: false, wishSyncFailed: false, linkingWish: false, moodLanding: false, keepPublishReceipt: false, savedPublishId: '', savedPublishDate: '', savedRecapMonth: '', savedFootprintNotice: '',
      savedAsCapsule: false, savedOutsideCollection: false, returnFailed: false, inspirationPlaceholder: '',
      contextShortcutsOpen: false, ...moodView(), moodOpen: false, capsuleEnabled: false, unlockDate: '', unlockDateLabel: '', unlockCountdown: '',
      ...capsuleDateBounds(momentDate), wishTitle: '',
      draftRecoveryVersion: this.data.draftRecoveryVersion + 1,
      content: '', hasContent: false, hasTrimmedContent: false, textareaFocused: false, restoredDraftContent: false, resumeContentCursor: null, draftPreviewOpen: false, draftCoverPicker: 0,
      draftPreviewResumeTop: 0, images: [], photosForRepair: [], livePhotos: [], video: '', videoCover: '', videoCoverMissing: false,
      voice: null, voiceCandidate: null, location: '', locationFull: null,
      locationRevision: this.nextLocationRevision(null), tagSelected: this.collectionTagDraft?.tag ?? '', tagExplicit: null, canPost: false,
      momentDate, minMomentDate, maxMomentDate: momentDate,
      momentDateLabel: formatMomentDateLabel(momentDate),
      momentDateError: this.dateError(momentDate, momentDate, minMomentDate), missingDraftMedia: false, missingAttachments: {}, missingUnknownMedia: false, draftSaveStatus: '',
      pendingResult: false, publishCorrection: false, publishDeleted: false, existingMomentId: '',
      correctionMediaPending: false, legacyDraftAvailable: false, uploadFailure: '', publishResultNotFound: false,
    })
    if (draft) this.applyNewDraft(draft)
    else if (this.collectionTagDraft) this.draftId = this.handoffDraftId = this.requestId
    else if (this.draftId) this.draftId = this.requestId
    this.updateMediaRemaining()
  },

  onReturnAfterSave(event?: WechatMiniprogram.BaseEvent) {
    const version = event?.currentTarget.dataset.recovery
    if (version !== undefined && Number(version) !== this.data.draftRecoveryVersion) return
    return this.returnAfterSave(false)
  },

  onOpenSavedRecapMonth(event: WechatMiniprogram.BaseEvent) {
    const { savedRecapMonth, draftRecoveryVersion } = this.data
    if (!savedRecapMonth || Number(event.currentTarget.dataset.recovery) !== draftRecoveryVersion) return
    return this.returnAfterSave(false, savedRecapMonth)
  },

  onOpenMomentsAfterSave(event: WechatMiniprogram.BaseEvent) {
    if (Number(event.currentTarget.dataset.recovery) !== this.data.draftRecoveryVersion) return
    if (this.editId && this.data.returnFailed) return this.returnAfterSave(true)
  },

  navigateComposeReturn(method: 'navigateBack' | 'switchTab') {
    return new Promise<void>((resolve, reject) => {
      let hasPromise = false
      const callbacks = {
        success: () => resolve(),
        fail: reject,
        complete: (result: WechatMiniprogram.GeneralCallbackResult) => {
          if (result?.errMsg === `${method}:ok`) resolve()
          else if (result?.errMsg?.startsWith(`${method}:fail`)) reject(result)
          else {
            // 兼容同步触发 complete 且随后返回 Promise 的导航实现。
            void Promise.resolve().then(() => {
              if (!hasPromise) reject(new Error(`${method} 未返回导航结果`))
            })
          }
        },
      }
      const result = method === 'navigateBack' ? wx.navigateBack(callbacks)
        : wx.switchTab({ url: '/pages/moments/moments', ...callbacks })
      const promise = result as Promise<void> | undefined
      hasPromise = typeof promise?.then === 'function'
      promise?.then?.(resolve, reject)
    })
  },

  async returnAfterSave(openMoments: boolean, savedMonth = '') {
    this.clearReturnTimer()
    if (!this.data.saved || this.unloaded || this.pageHidden || !this.isDraftIdentityCurrent() ||
        this.publishReceiptNavigation || this.continuePublishAttempt?.isCurrent() || this.savedReturnAttempt?.getCurrent()) return
    const attempt = captureCoupleWriteSession()
    const canContinue = () => this.savedReturnAttempt === attempt && !this.unloaded && !this.pageHidden &&
      !!attempt.getCurrent() && this.isDraftIdentityCurrent()
    // 原生成功可能先于页面隐藏，转场期间仍保留当前尝试。
    this.savedReturnAttempt = attempt
    this.setData({ returning: true, returnFailed: false })
    try {
      if (savedMonth) {
        const channel = this.getOpenerEventChannel?.()
        if (!channel) throw new Error('Missing month recap opener')
        channel.emit('recapComposeSavedMonth', { monthKey: savedMonth, id: this.data.savedPublishId })
        try {
          await this.navigateComposeReturn('navigateBack')
        } catch (error) {
          channel.emit('recapComposeSavedMonth', null)
          throw error
        }
        return
      }
      if (!openMoments && (this.editId || this.footprintVisit || this.collectionTagDraft || this.anniversaryDateDraft)) {
        await this.navigateComposeReturn('navigateBack')
        return
      }
      if (!openMoments && this.data.wishReceipt) {
        const pages = getCurrentPages()
        const index = pages.map(page => page.route).lastIndexOf('subpages/wishes/wishes')
        await new Promise<void>((resolve, reject) => {
          const callbacks = { success: () => resolve(), fail: reject }
          if (index >= 0) wx.navigateBack({ delta: pages.length - 1 - index, ...callbacks })
          else wx.redirectTo({ url: '/subpages/wishes/wishes', ...callbacks })
        })
        return
      }
      if (!openMoments && this.loadOptions.recapMonth) {
        const pages = getCurrentPages()
        const source = pages[pages.length - 2]
        if (source?.route === 'pages/moments/moments' && source.data.viewMode === 'recap') {
          try {
            await this.navigateComposeReturn('navigateBack')
            return
          } catch {
            if (!canContinue()) return
          }
        }
      }
      await this.navigateComposeReturn('switchTab')
    } catch {
      if (canContinue()) this.clearSavedReturnAttempt(true)
    }
  },

  clearComposeExit() {
    this.exitingCompose = null
    if (this.data.draftExitNavigating) this.setData({ draftExitNavigating: false })
  },

  async withComposeExit(prepare: (
    canExit: () => boolean, beginNavigation: () => boolean, session: ReturnType<typeof captureCoupleWriteSession>,
  ) => Promise<boolean>) {
    if (this.exitingCompose?.getCurrent() || this.publishReceiptNavigation || this.startingNewDraft || !this.isDraftIdentityCurrent()) return
    const identity = this.draftIdentity
    const attempt = captureCoupleWriteSession()
    const requestId = this.requestId
    const editId = this.editId
    const isActive = () => !this.unloaded && !this.pageHidden && identity === this.draftIdentity &&
      !!attempt.getCurrent() && this.isDraftIdentityCurrent() && !!requestId && requestId === this.requestId &&
      editId === this.editId && !this.draftBlocked() && !this.data.editLoading && !this.data.posting &&
      !this.data.saved && (!editId || this.editReady)
    if (!isActive()) return
    if (this.ownsRecording || this.data.recording || this.data.recordPending) {
      wx.showToast({ title: '请先结束录音', icon: 'none' })
      return
    }
    this.clearComposeExit()
    this.exitingCompose = attempt
    const canExit = () => this.exitingCompose === attempt && isActive()
    const beginNavigation = () => {
      if (!canExit()) return false
      // 最终快照确认后立即锁定表单，迟到的回调在失败解锁后也不能再生效。
      this.locationAttempt++
      this.mediaPickAttempt++
      this.draftExitGeneration++
      const contentPatch = this.contentDirty ? { content: this.data.content } : {}
      this.contentDirty = false
      this.setData({ ...contentPatch, draftExitNavigating: true, textareaFocused: false, resumeContentCursor: null, locationOpening: false })
      this.clearImageOrder()
      this.onImageTouchEnd()
      return true
    }
    let navigated = false
    try {
      if (!(await prepare(canExit, beginNavigation, attempt)) || !canExit()) return
      try {
        await this.navigateComposeReturn('navigateBack')
      } catch {
        if (!canExit()) return
        await this.navigateComposeReturn('switchTab')
      }
      navigated = true
    } catch {
      if (canExit()) wx.showToast({ title: '退出失败，请重试', icon: 'none' })
    } finally {
      // 原生成功可能先于 onHide，隐藏期间还要防止卸载时重复保存。
      if (!navigated && this.exitingCompose === attempt && canExit()) this.clearComposeExit()
    }
  },

  confirmComposeExit(options: Pick<WechatMiniprogram.ShowModalOption, 'title' | 'content' | 'confirmText' | 'cancelText'>) {
    return new Promise<boolean>(resolve => wx.showModal({
      ...options,
      success: result => resolve(result.confirm),
      fail: () => resolve(false),
      // 只有 success 能确认操作。只收到 complete 时按取消处理并释放等待。
      complete: () => resolve(false),
    }))
  },

  canReuseExitDraft() {
    const saved = this.savedExitDraft
    if (!saved?.session.getCurrent() || this.draftTimer || saved.draft.requestId !== this.requestId) return false
    try {
      // 磁盘上的附件路径可能已替换为持久副本，分别核对表单和存储。
      const expected = { ...saved.draft, videoCoverMissing: false, voiceCandidate: saved.draft.voiceCandidate ?? null,
        missingMedia: false, temporaryMedia: false }
      return saved.form === JSON.stringify(this.draftSnapshot()) &&
        JSON.stringify(readComposeDraft(this.editId, undefined, this.draftId)) === JSON.stringify(expected)
    } catch {
      return false
    }
  },

  async onDraftExitOptions(event: WechatMiniprogram.BaseEvent) {
    const canOpen = () => this.canUseDraftRecovery(event) && this.isSyncFormCurrent() &&
      !this.exitingCompose && !this.data.draftExitNavigating && !this.data.posting &&
      !this.data.recording && !this.data.recordPending &&
      !this.data.openingPublishReceipt && !this.data.locationPicking && !(this.data.fromFootprint && this.data.locationOpening)
    if (!canOpen()) return
    const canDiscard = !this.data.mediaPickerPending && !this.data.pendingResult && !this.data.publishCorrection && !this.data.existingMomentId
    try {
      const { tapIndex } = await wx.showActionSheet({
        itemList: canDiscard ? ['保存草稿并退出', '舍弃草稿'] : ['保存草稿并退出'],
      })
      if (!canOpen()) return
      if (tapIndex === 0) return this.onCancel()
      if (tapIndex === 1 && canDiscard) return this.onDiscardDraft(event)
    } catch {
      // Closing the sheet keeps the editor and the draft as they were.
    }
  },

  onCancel() {
    if (this.data.locationPicking || (this.data.fromFootprint && this.data.locationOpening)) return
    return this.withComposeExit(async (
      canExit: () => boolean, beginNavigation: () => boolean, session: ReturnType<typeof captureCoupleWriteSession>,
    ) => {
      if (this.data.draftDiscarded) return beginNavigation()
      this.mediaPickAttempt++
      if (this.nativeMediaPicker) {
        this.nativeMediaPicker = null
        this.setData({ mediaPickerPending: false })
      }
      if (this.canReuseExitDraft()) return beginNavigation()
      while (canExit()) {
        const locationSave = this.locationDraftSave
        // 后台地图已提交过同一快照；同一会话的退出保存可由存储层核对并跳过重复落盘。
        const skipUnchangedWrite = !this.draftTimer && this.data.draftSaveStatus !== 'failed' &&
          locationSave?.queue === this.draftSaveQueue && locationSave.isCurrent()
        if (this.draftTimer) clearTimeout(this.draftTimer as number)
        this.draftTimer = 0
        const saving = this.saveDraft(false, undefined, { skipUnchangedWrite })
        const queue = this.draftSaveQueue
        let result: SavedComposeDraft | undefined
        try {
          if (saving) result = await saving
          else await queue.catch(() => {})
        } catch { return false }
        if (!canExit()) return false
        if (this.draftTimer || queue !== this.draftSaveQueue) continue
        const missing = result?.missingMedia || result?.draft.videoCoverMissing
        if (missing || result?.temporaryMedia) {
          const risks = [
            missing ? '部分附件已失效。' : '',
            result?.temporaryMedia ? '部分附件仍是临时文件，退出后可能失效。' : '',
          ].join('')
          const confirmed = await this.confirmComposeExit({
            title: '部分附件未保存',
            content: `${risks}可以返回检查或重试，也可以保留现有草稿并继续退出。`,
            confirmText: '继续退出',
            cancelText: '返回重试',
          })
          if (!confirmed || !canExit()) return false
          if (this.draftTimer || queue !== this.draftSaveQueue) continue
        } else if (result) {
          this.savedExitDraft = { session, draft: result.draft, form: JSON.stringify(this.draftSnapshot()) }
        }
        return beginNavigation()
      }
      return false
    })
  },

  onCancelUpload(event: WechatMiniprogram.BaseEvent) {
    if (!this.isSyncFormCurrent() || !this.data.canCancelUpload ||
        Number(event.currentTarget.dataset.attempt) !== this.data.uploadAttempt) return
    this.submitCancelled = true
    this.setData({ canCancelUpload: false, uploadProgress: -1, uploadHint: '正在取消…' })
    this.stopWaitingForDateRefresh?.()
    cancelMomentUpload()
    this.cancelUploadTimer = setTimeout(() => {
      if (!this.unloaded && this.submitCancelled && this.data.posting) this.setData({ cancelDelayed: true })
    }, 1200)
  },

  applyPublishCorrection(requestId: string) {
    if (this.correctionRequestId === requestId) return
    try {
      const draft = readComposeDraft('', undefined, this.loadOptions.correctionDraftId)
      if (draft?.requestId !== requestId || draft.existingMomentId !== this.editId) throw new Error('修正草稿已变化')
      if (readComposeDraft(this.editId, undefined, this.draftId)) {
        wx.showToast({ title: '请先处理已有的编辑草稿', icon: 'none' })
        return
      }
      const { content, tagSelected, momentDate, locationFull } = draft
      const ritual = draft as RitualDraft
      this.correctionRequestId = requestId
      this.correctionDraftId = this.loadOptions.correctionDraftId || ''
      this.contentDirty = false
      this.setData({ content, ...contentFlags(content), ...moodView(ritual.mood ?? this.data.mood),
        tagSelected, tagExplicit: draft.tagExplicit ?? null, momentDate, locationFull, location: locationFull?.name || '',
        locationRevision: this.nextLocationRevision(locationFull),
        momentDateLabel: formatMomentDateLabel(momentDate), momentDateError: this.dateError(momentDate),
        canPost: this.syncCanPost({ content }) })
      this.saveDraft()
    } catch {
      wx.showToast({ title: '暂时无法载入修正草稿', icon: 'none' })
    }
  },

  clearPublishReceiptNavigation() {
    if (!this.publishReceiptNavigation) return
    this.publishReceiptNavigation = null
    this.setData({ openingPublishReceipt: false })
  },

  onApplyPublishCorrection(event: WechatMiniprogram.BaseEvent) {
    if (Number(event.currentTarget.dataset.recovery) !== this.data.draftRecoveryVersion) return
    return this.openPublishReceipt('correction')
  },

  async retryWishLink() {
    const wish = this.wishFulfill
    const { savedPublishId, savedPublishDate, saved, wishReceipt, linkingWish, wishSyncFailed, returning, openingPublishReceipt } = this.data
    if (!wish || !saved || !wishReceipt || !wishSyncFailed || !savedPublishId || linkingWish || returning || openingPublishReceipt ||
        !this.isSyncFormCurrent() || wish.coupleId !== this.draftIdentity?.coupleId) return
    const session = captureCoupleWriteSession()
    const current = () => !this.unloaded && this.data.savedPublishId === savedPublishId && this.wishFulfill === wish &&
      !!session.getCurrent() && this.isDraftIdentityCurrent()
    this.setData({ linkingWish: true })
    const linked = await syncPublishedWish(wish, savedPublishId, savedPublishDate || undefined, current, true)
    if (!current()) return
    this.setData({ linkingWish: false, wishSyncFailed: !linked })
    if (!this.pageHidden) {
      if (linked) mediumHaptic?.()
      else wx.showToast({ title: '关联未完成，请核对心愿或重试', icon: 'none' })
    }
  },

  onViewSavedPublish(event: WechatMiniprogram.BaseEvent) {
    if (Number(event.currentTarget.dataset.recovery) !== this.data.draftRecoveryVersion ||
        this.data.returning || this.data.continuingPublish) return
    return this.openPublishReceipt('saved')
  },

  async openPublishReceipt(destination: 'detail' | 'correction' | 'saved') {
    const confirmed = destination === 'saved'
    const receiptId = () => confirmed ? this.data.savedPublishId : this.data.existingMomentId
    const id = receiptId()
    const requestId = this.requestId
    if (!id || !requestId || this.publishReceiptNavigation || this.exitingCompose || this.startingNewDraft ||
        this.unloaded || this.pageHidden || this.data.posting || this.data.saved !== confirmed || this.data.draftDiscarded ||
        !this.isDraftIdentityCurrent()) return

    const identity = this.draftIdentity
    const session = captureCoupleWriteSession()
    const correction = destination === 'correction'
    let failed = false
    let navigated = false
    const ownsReceipt = () => !this.unloaded && id === receiptId() && requestId === this.requestId &&
      identity === this.draftIdentity && !!session.getCurrent() && this.isDraftIdentityCurrent() &&
      this.data.saved === confirmed && !this.data.draftDiscarded
    const attempt = { ownsReceipt }
    const isOpening = () => this.publishReceiptNavigation === attempt && !this.pageHidden && ownsReceipt()
    const fail = () => {
      if (failed || navigated) return
      failed = true
      const showFeedback = isOpening()
      if (this.publishReceiptNavigation === attempt) this.clearPublishReceiptNavigation()
      if (showFeedback) wx.showToast({ title: correction ? '无法打开编辑页，请重试' : '无法打开回忆，请重试', icon: 'none' })
    }
    this.publishReceiptNavigation = attempt
    this.setData({ openingPublishReceipt: true })
    try {
      if (correction) {
        const confirmed = await this.confirmComposeExit({ title: '修正已发布回忆？',
          content: '带入草稿的文字、标签、日期和地点。若有媒体差异，原草稿会保留，返回后仍可查看附件或确认舍弃。',
          confirmText: '编辑回忆', cancelText: '取消' })
        if (!confirmed || !isOpening()) {
          if (this.publishReceiptNavigation === attempt) this.clearPublishReceiptNavigation()
          return
        }
      }
      // 等源页隐藏后再解除锁，覆盖成功回调与转场之间的连点。
      wx.navigateTo({
        url: correction
          ? `/pages/compose/compose?id=${encodeURIComponent(id)}&correction=${encodeURIComponent(requestId)}` +
            (this.draftId ? `&correctionDraftId=${encodeURIComponent(this.draftId)}` : '')
          : `/pages/moment-detail/moment-detail?id=${encodeURIComponent(id)}`,
        events: correction ? { publishCorrectionSaved: (saved: string) => {
          // 子页编辑成功时源页通常已隐藏，保存事件仍归属原回执。
          if (failed || saved !== requestId || !ownsReceipt()) return
          this.skipDraftSaveOnUnload = true
          this.setData({ saved: true })
        } } : undefined,
        success: () => { navigated = true },
        fail,
        complete: result => {
          if (result?.errMsg === 'navigateTo:ok') navigated = true
          else fail()
        },
      })
    } catch {
      fail()
    }
  },

  async onStartFromPublishDraft(event: WechatMiniprogram.BaseEvent) {
    if (Number(event.currentTarget.dataset.recovery) !== this.data.draftRecoveryVersion) return
    const requestId = this.requestId
    const momentId = this.data.existingMomentId
    const deleted = this.data.publishDeleted
    if (!requestId || (!momentId && !deleted) || this.startingNewDraft || this.exitingCompose ||
        this.publishReceiptNavigation || this.unloaded || this.pageHidden || this.data.posting ||
        this.data.saved || this.data.draftDiscarded || !this.isDraftIdentityCurrent()) return
    const identity = this.draftIdentity
    const session = captureCoupleWriteSession()
    const hideCount = this.hideCount
    const active = () => !this.unloaded && !this.pageHidden && hideCount === this.hideCount &&
      identity === this.draftIdentity && !!session.getCurrent() && this.isDraftIdentityCurrent() &&
      requestId === this.requestId && momentId === this.data.existingMomentId && deleted === this.data.publishDeleted &&
      !this.data.posting && !this.data.saved && !this.data.draftDiscarded
    this.startingNewDraft = true
    try {
      const confirmed = await this.confirmComposeExit({ title: '用草稿开始新稿？',
        content: '保留本机文字和附件，使用新的发布编号。再次点保存会发布一条新回忆。',
        confirmText: '开始新稿', cancelText: '取消' })
      if (!confirmed || !active()) return
      await waitForComposeDraftSave('', this.draftId)
      if (!active()) return
      const draft = readComposeDraft('', undefined, this.draftId)
      if (!draft || draft.requestId !== requestId || (draft.existingMomentId || '') !== momentId || !!draft.publishDeleted !== deleted) {
        throw new Error('原草稿已变化')
      }
      const saved = await saveComposeDraft({ ...draft, requestId: newPublishId(), existingMomentId: '',
        correctionMediaPending: false, pendingResult: false, publishCorrection: false, publishDeleted: false,
        pendingMediaReceipts: [], trustedUploadReceipts: [] }, '', true, true, { canCommit: active, draftId: this.draftId })
      if (saved?.isCurrent() && active()) {
        this.applyNewDraft({ ...saved.draft, missingMedia: saved.missingMedia, temporaryMedia: saved.temporaryMedia })
        this.setData({ uploadFailure: '' })
        this.updateMediaRemaining()
      }
    } catch {
      if (active()) wx.showToast({ title: '暂时无法开始新稿，请重试', icon: 'none' })
    } finally {
      this.startingNewDraft = false
    }
  },

  onViewPublishedMoment(event: WechatMiniprogram.BaseEvent) {
    if (Number(event.currentTarget.dataset.recovery) !== this.data.draftRecoveryVersion) return
    return this.openPublishReceipt('detail')
  },

  onDiscardDraft(event: WechatMiniprogram.BaseEvent) {
    if (Number(event.currentTarget.dataset.recovery) !== this.data.draftRecoveryVersion) return
    return this.discardAndExit('')
  },

  onDiscardPublishCorrection(event: WechatMiniprogram.BaseEvent) {
    if (Number(event.currentTarget.dataset.recovery) !== this.data.draftRecoveryVersion) return
    if (this.data.existingMomentId) return this.discardAndExit(this.data.existingMomentId)
  },

  discardAndExit(existingMomentId: string) {
    return this.withComposeExit(async (canExit: () => boolean, beginNavigation: () => boolean) => {
      const canDiscard = () => canExit() && !this.data.draftDiscarded && !this.nativeMediaPicker &&
        !pendingSubmissions.has(this.draftScope()) && !this.data.pendingResult && this.data.existingMomentId === existingMomentId &&
        (!!existingMomentId || !this.data.publishCorrection)
      if (!canDiscard()) return false
      const confirmed = await this.confirmComposeExit({
        title: existingMomentId ? '舍弃修正草稿？' : '舍弃草稿？',
        content: this.editId || existingMomentId
          ? '本地草稿将删除，已发布的回忆会保留。'
          : '本地草稿将删除，下次新建时会从空白开始。',
        confirmText: '舍弃草稿',
        cancelText: '保留草稿',
      })
      if (!confirmed || !canDiscard()) return false
      await waitForComposeDraftSave(this.editId, this.draftId)
      if (!canDiscard()) return false
      try {
        if (!clearComposeDraft(this.requestId, this.editId, { existingMomentId }, this.draftId)) throw new Error('draft changed')
        if (this.editId) clearMomentVideoEdit(this.editId, this.requestId)
      } catch {
        wx.showToast({ title: '草稿未能舍弃，请稍后重试', icon: 'none' })
        return false
      }
      this.finishRemoval()
      this.skipDraftSaveOnUnload = true
      if (this.draftTimer) clearTimeout(this.draftTimer as number)
      this.draftTimer = 0
      this.setData({ draftDiscarded: true })
      return beginNavigation()
    })
  },

  onRetryOriginalPublish(e: WechatMiniprogram.BaseEvent) {
    if (!this.canUseDraftRecovery(e) || !this.data.pendingResult || !this.data.publishResultNotFound ||
        Number(e.currentTarget.dataset.attempt) !== this.data.uploadAttempt) return
    return this.onSubmit(e, true)
  },

  async onSubmit(e?: WechatMiniprogram.BaseEvent, retryOriginal = false) {
    const preview = e?.currentTarget?.dataset?.preview
    if (preview !== undefined && Number(preview) !== this.data.draftPreviewRevision) return
    if (!this.isSyncFormCurrent() || this.exitingCompose || !this.requestId || this.draftBlocked() || this.data.editLoading ||
      this.data.existingMomentId || this.data.publishDeleted || this.skipDraftSaveOnUnload) return
    if (this.nativeMediaPicker || this.data.locationOpening || this.data.locationPicking) return
    if (this.data.voiceCandidate) {
      wx.showToast({ title: '请先试听并确认是否替换语音', icon: 'none' })
      return
    }
    if (this.data.recording || this.data.recordPending) {
      const title = this.data.recording
        ? (this.data.recordPending ? '正在结束录音' : '结束录音后可保存')
        : '正在准备录音'
      wx.showToast({ title, icon: 'none' })
      return
    }
    if (this.data.posting || this.attachmentRemovalPrompt) return
    if (this.data.editConflict) return this.reviewEditConflict()
    const dateError = this.dateError(this.data.momentDate, todayKey())
    if (dateError && !this.data.pendingResult && !this.data.publishCorrection) {
      this.setData({ momentDateError: dateError })
      wx.showToast({ title: dateError, icon: 'none' })
      return
    }
    if (this.data.capsuleEnabled && !this.data.pendingResult && !this.data.publishCorrection) {
      const { unlockDate } = this.data
      const bounds = capsuleDateBounds()
      if (!validCapsuleDate(unlockDate, bounds)) {
        this.setData(bounds)
        wx.showToast({ title: '请选择未来的拆封日期', icon: 'none' })
        return
      }
    }
    if (!this.data.canPost && !this.data.pendingResult) {
      wx.showToast({ title: '写点内容或加点媒体吧', icon: 'none' })
      return
    }
    const scope = this.draftScope()
    if (pendingSubmissions.has(scope)) return
    if (composeSubmitInProgress) {
      wx.showToast({ title: '上一条回忆仍在结束保存，请稍后重试', icon: 'none' })
      return
    }
    composeSubmitInProgress = true
    const submission = this.submitDraft(retryOriginal)
    pendingSubmissions.set(scope, submission)
    try {
      await submission
    } finally {
      pendingSubmissions.delete(scope)
      composeSubmitInProgress = false
    }
  },

  async submitDraft(retryOriginal = false) {
    this.finishRemoval()
    this.submitCancelled = false
    this.mediaPickAttempt++
    this.locationAttempt++
    if (this.data.locationOpening) this.setData({ locationOpening: false })
    this.clearImageOrder()
    this.onImageTouchEnd()
    if (this.draftTimer) {
      clearTimeout(this.draftTimer as number)
      this.draftTimer = 0
    }
    const submission = captureCoupleWriteSession()
    const { requestId, draftId, editId, draftIdentity } = this
    const sameForm = () => this.requestId === requestId && this.draftId === draftId && this.editId === editId &&
      this.draftIdentity === draftIdentity
    const isCurrent = () => sameForm() && !!submission.getCurrent() && this.isDraftIdentityCurrent()
    const canUpdatePage = () => !this.unloaded && isCurrent()
    let acceptingUploadProgress = true
    const reportUploadProgress = (uploadProgress: number, uploadHint: string) => {
      if (uploadProgress === this.data.uploadProgress && uploadHint === this.data.uploadHint) return
      if (acceptingUploadProgress && !this.submitCancelled && canUpdatePage()) this.setData({ uploadProgress, uploadHint })
    }
    const beginWrite = (uploadHint: string) => {
      acceptingUploadProgress = false
      if (canUpdatePage()) this.setData({ canCancelUpload: false, uploadProgress: -1, uploadHint })
    }
    const checkingSaveHint = '正在检查保存条件…'
    let canCorrect = false
    let differentMomentId = ''
    let wishReceipt = false
    let wishSyncFailed = false
    let publishedId = ''
    let publishedDate = ''
    let savedAsCapsule = false
    let savedFootprintNotice = ''
    let savedOutsideCollection = false
    let savedEditId: string | undefined
    let savedLocation: { id: string; key?: string; location: MomentLocation | null } | undefined
    let savedDraft: SavedComposeDraft | undefined
    let outboundState: ComposePublishState | undefined
    const confirming = this.data.pendingResult
    const confirmOnly = !editId && confirming && !(retryOriginal && this.data.publishResultNotFound)
    let resultNotFound = false
    const missingMediaMessage = '请先确认跳过已失效的媒体，再保存草稿中的内容'
    this.stopComposePlayback()
    this.interruptComposeRecording()
    this.contentDirty = false
    this.setData({ posting: true, textareaFocused: false, resumeContentCursor: null, content: this.data.content,
      canCancelUpload: true, uploadAttempt: this.data.uploadAttempt + 1,
      uploadProgress: -1, uploadHint: '正在准备草稿…', uploadFailure: '', publishResultNotFound: false, cancelDelayed: false })
    try {
      const fieldsAtSubmit = this.editId ? this.editedFields() : undefined
      const saving = this.saveDraft()
      try {
        savedDraft = await saving
      } catch (error) {
        if (!this.editId || !isCurrent()) throw error
      }
      if (!canUpdatePage()) return
      if (!this.submitCancelled && !this.editId && !confirming && !this.data.publishCorrection && this.foregroundDateRefresh) {
        // 复用回前台的会话刷新。取消只结束本次保存对日期的等待。
        this.setData({ uploadHint: checkingSaveHint })
        const cancelled = new Promise<void>(resolve => { this.stopWaitingForDateRefresh = resolve })
        try {
          await Promise.race([this.foregroundDateRefresh, cancelled])
        } finally {
          this.stopWaitingForDateRefresh = undefined
        }
        if (!canUpdatePage()) return
      }
      if (this.submitCancelled) throw new Error('已取消上传')
      if (this.editId) {
        const base = this.editBase
        if (!this.editReady || !base || !isCurrent()) throw new Error('回忆尚未加载完成')
        this.updateMomentDateBounds(getCouple()?.startDate)
        if (this.data.momentDateError) throw new Error(this.data.momentDateError)
        if (savedDraft?.draft.videoCoverMissing && canUpdatePage()) {
          this.setData({ videoCover: '', videoCoverMissing: true })
          this.updateMediaRemaining()
        }
        if (savedDraft?.missingMedia && !this.data.missingDraftMedia) {
          const available = readComposeDraft(this.editId, undefined, this.draftId)
          const videos = available?.editVideo || this.editBase?.editVideo
          const video = videos?.videos[0] || ''
          const videoCover = videos?.videoCover || ''
          const images = available?.images || this.data.images
          this.setData({ images, video, videoCover, editVideos: videos?.videos || [], missingDraftMedia: true, missingAttachments: available?.missingAttachments || {}, missingUnknownMedia: !!available?.missingUnknownMedia,
            canPost: this.syncCanPost({ images, video }) })
          this.updateMediaRemaining()
        }
        let fields = savedDraft?.draft || fieldsAtSubmit!
        if (this.data.missingDraftMedia && this.editVideoIntent) {
          const confirmed = await recoverMomentVideoEdit(this.editId, this.requestId, this.editVideoIntent)
          if (!canUpdatePage()) return
          if (this.submitCancelled) throw new Error('已取消上传')
          if (confirmed) {
            fields = { ...fields, editVideo: confirmed }
            this.setData({ video: confirmed.videos[0] || '', editVideos: confirmed.videos, videoCover: confirmed.videoCover,
              videoCoverMissing: false })
            if (this.data.missingAttachments.video) this.fillMissingAttachment('video')
            else if (!Object.keys(this.data.missingAttachments).length) this.setData({ missingDraftMedia: false, missingUnknownMedia: false })
            this.updateMediaRemaining()
          }
        }
        if (this.data.missingDraftMedia) throw new Error(missingMediaMessage)
        const changes: Parameters<typeof updateMoment>[1] = {}
        const ritual = fields as RitualEditFields
        const ritualBase: RitualEditFields = base
        if (!sameEditField(ritual, ritualBase, 'mood')) changes.mood = ritual.mood || ''
        if (this.data.editingLockedCapsule && !sameEditField(ritual, ritualBase, 'unlockDate')) changes.unlockDate = ritual.unlockDate || ''
        if (!sameEditField(fields, base, 'content')) changes.content = fields.content
        if (!sameEditField(fields, base, 'momentDate')) changes.momentDate = fields.momentDate
        if (!sameEditField(fields, base, 'tagSelected')) changes.tag = fields.tagSelected
        if (!sameEditField(fields, base, 'locationFull')) changes.location = fields.locationFull
        if (!sameEditField(fields, base, 'editImages')) changes.images = fields.editImages
        if (!sameEditField(fields, base, 'editVideo')) changes.videoMedia = fields.editVideo
        if (!sameEditField(fields, base, 'editLivePhotos')) changes.livePhotos = fields.editLivePhotos
        if (!sameEditField(fields, base, 'editVoices')) changes.voices = fields.editVoices
        if (!savedDraft && (changes.livePhotos !== undefined || changes.voices !== undefined || changes.images?.some(file => !file.startsWith('cloud://')) ||
            changes.videoMedia?.videos.some(file => !file.startsWith('cloud://')) ||
            (changes.videoMedia?.videoCover && !changes.videoMedia.videoCover.startsWith('cloud://')))) {
          throw new Error('媒体草稿未保存，请检查本机存储后重试')
        }
        if (Object.keys(changes).length) {
          this.setData({ uploadHint: changes.images?.some(id => !id.startsWith('cloud://')) ? '准备上传新增照片…'
            : changes.videoMedia?.videos.some(id => !id.startsWith('cloud://')) ? '准备替换视频…' : '正在保存修改…' })
          const saved = await updateMoment(this.editId, changes, {
            fields: { content: base.content, momentDate: base.momentDate, tag: base.tagSelected, location: base.locationFull,
              ...(changes.mood !== undefined ? { mood: ritualBase.mood } : {}),
              ...(changes.unlockDate !== undefined ? { unlockDate: ritualBase.unlockDate } : {}),
              ...(changes.images ? { images: base.editImages } : {}),
              ...(changes.videoMedia ? { videoMedia: base.editVideo } : {}),
              ...(changes.livePhotos !== undefined ? { livePhotos: base.editLivePhotos } : {}),
              ...(changes.voices !== undefined ? { voices: base.editVoices } : {}) },
            ...(this.editVersions ? { versions: this.editVersions } : {}),
          }, {
            requestId: this.requestId,
            videoIntent: this.editVideoIntent,
            onProgress: reportUploadProgress,
            onSending: () => {
              if (this.submitCancelled) throw new Error('已取消上传')
              if (!isCurrent()) throw new Error('空间或账号已切换')
              beginWrite('正在保存修改…')
            },
          })
          if (saved?.id === this.editId) {
            savedEditId = saved.id
            if (changes.location !== undefined) {
              savedLocation = {
                id: saved.id,
                key: saved.locationKey,
                location: saved.location === undefined ? changes.location : saved.location,
              }
            }
          }
        }
        if (this.correctionRequestId && isCurrent()) {
          await waitForComposeDraftSave('', this.correctionDraftId)
          if (isCurrent()) {
            try {
              const original = readComposeDraft('', undefined, this.correctionDraftId)
              const mediaPending = original?.correctionMediaPending ?? !!(original && (original.missingMedia ||
                original.images.length || original.video || original.livePhotos.length || original.voice))
              if (!mediaPending && clearComposeDraft(this.correctionRequestId, '', { existingMomentId: this.editId }, this.correctionDraftId)) {
                this.getOpenerEventChannel?.()?.emit('publishCorrectionSaved', this.correctionRequestId)
              }
            } catch { /* 可回到发布页重试 */ }
          }
        }
      } else {
        let draft = savedDraft?.draft || this.data
        if (savedDraft?.missingMedia && !this.data.missingDraftMedia) {
          const available = readComposeDraft('', undefined, this.draftId)
          if (available && available.requestId === this.requestId) {
            const { images, livePhotos, video, videoCover, videoCoverMissing, voice } = available
            const media = { images, livePhotos, video, videoCover, videoCoverMissing: !!videoCoverMissing, voice }
            draft = available
            this.setData({ ...media, missingDraftMedia: true, missingAttachments: available.missingAttachments || {}, missingUnknownMedia: !!available.missingUnknownMedia, canPost: this.syncCanPost(media) })
            this.updateMediaRemaining()
          }
        }
        const missingMedia = savedDraft?.missingMedia || this.data.missingDraftMedia
        const ritual = draft as RitualDraft
        const capsuleDateError = ritual.capsuleEnabled && !validCapsuleDate(ritual.unlockDate) ? '请选择未来的拆封日期' : ''
        const blockedCreateReason = missingMedia ? missingMediaMessage : this.dateError(draft.momentDate, todayKey()) || capsuleDateError
        if (blockedCreateReason && !this.data.pendingResult && !this.data.publishCorrection) {
          throw new Error(blockedCreateReason)
        }
        this.setData({ uploadHint: confirming || this.data.publishCorrection ? '正在确认保存结果…' : checkingSaveHint })
        const published = await addMoment(
          {
            requestId: this.requestId,
            content: draft.content,
            images: draft.images,
            livePhotos: draft.livePhotos.map(({ cover, video, duration }) => ({ cover, video, duration })),
            videos: draft.video ? [draft.video] : [],
            videoCover: draft.videoCover,
            voices: draft.voice ? [draft.voice] : [],
            location: draft.locationFull,
            tag: draft.tagSelected,
            momentDate: draft.momentDate,
            ...(ritual.mood ? { mood: ritual.mood } : {}),
            ...(ritual.capsuleEnabled && ritual.unlockDate ? { unlockDate: ritual.unlockDate } : {}),
          },
          (percent, hint) => {
            // 查询旧请求和检查保存条件时没有可显示的上传进度。
            if (hint === '准备上传…' || hint === '保存记录…') return
            if (hint === '检查发布条件…') reportUploadProgress(-1, checkingSaveHint)
            else reportUploadProgress(percent, hint)
          },
          (...event) => {
            if (event[0] === 'sending') {
              if (!savedDraft || !isCurrent()) throw new Error('发布草稿已变化，请重新打开发布页')
              const receipt = event[1]
              const state: ComposePublishState = savedDraft.temporaryMedia
                ? { pendingResult: true, trustedUploadReceipts: [...new Set([...this.trustedUploadReceipts, receipt])] }
                : { pendingResult: true, pendingMediaReceipts: [...new Set([...this.pendingMediaReceipts, receipt])] }
              // addMoment 只有在待确认状态和实际上传回执同步落盘后才能出站。
              protectComposePublishRequest(savedDraft, state)
              outboundState = state
              beginWrite('正在保存记录…')
            } else if (event[0] === 'correctable') canCorrect = true
            else if (event[0] === 'different') differentMomentId = event[1]
            else if (event[0] === 'notFound') resultNotFound = true
          },
          missingMedia ? this.trustedUploadReceipts : [...this.pendingMediaReceipts, ...this.trustedUploadReceipts],
          blockedCreateReason,
          confirmOnly,
        )
        if (differentMomentId) {
          const draftMedia = JSON.stringify([draft.images, draft.video ? [draft.video] : [], draft.videoCover || '',
            draft.livePhotos.map(item => [item.cover, item.video, item.duration]), draft.voice ? [[draft.voice.path, draft.voice.duration]] : []])
          const publishedMedia = JSON.stringify([published.images || [], published.videos || [], published.videoCover || '',
            (published.livePhotos || []).map(item => [item.cover, item.video, item.duration]),
            (published.voices || []).map(item => [item.fileID, item.duration])])
          const matchingReceipts = missingMedia ? this.trustedUploadReceipts : [...this.pendingMediaReceipts, ...this.trustedUploadReceipts]
          const correctionMediaPending = (missingMedia || draftMedia !== publishedMedia) && !matchingReceipts.includes(publishedMedia)
          this.pendingMediaReceipts = []
          this.trustedUploadReceipts = []
          const outcome = { existingMomentId: differentMomentId, pendingResult: false, correctionMediaPending }
          markMomentsListStale()
          if (!isCurrent() || (savedDraft && !savedDraft.isCurrent())) return
          if (canUpdatePage()) this.setData(outcome)
          this.saveDraft(false, outcome)
          try { await this.draftSaveQueue } catch { /* 保留页面上的修正内容 */ }
          return
        }
        publishedId = published?.id ?? ''
        publishedDate = published?.momentDate ?? ''
        if (publishedId && isCurrent()) {
          const wish = ritual.wishFulfill || this.wishFulfill
          const savedUnlockDate = published.unlockDate ?? ritual.unlockDate
          // 回执只需区分盖章样式，具体拆封日留在原记录。
          savedAsCapsule = !!(published.capsuleLocked || savedUnlockDate)
          const isLocked = published.capsuleLocked || !!(savedUnlockDate && savedUnlockDate > todayKey())
          if (!isLocked && wish && wish.coupleId === this.draftIdentity?.coupleId) {
            wishReceipt = true
            this.wishFulfill = wish
            wishSyncFailed = !(await syncPublishedWish(wish, publishedId, published.momentDate, isCurrent))
          }
          if (isCurrent() && !isLocked &&
              (published.images?.length || draft.images.length) && typeof markFreshPublishPolaroid === 'function') {
            markFreshPublishPolaroid(publishedId)
          }
        }
        savedOutsideCollection = this.data.fromCollectionTag && published.tag !== this.collectionTagDraft?.tag
        if (isCurrent()) {
          this.rememberComposePlace(published?.location === undefined ? draft.locationFull : published.location)
          const visit = this.footprintVisit
          if (visit) {
            const date = publishedDate || draft.momentDate
            const location = published?.location === undefined ? draft.locationFull : published.location
            // 足迹按四位小数坐标分站，同名或改地址不能决定站点归属。
            const sameStation = location && location.latitude.toFixed(4) === visit.location.latitude.toFixed(4) &&
              location.longitude.toFixed(4) === visit.location.longitude.toFixed(4)
            if (!location) savedFootprintNotice = '已移除地点，这条回忆不会计入足迹。'
            else if (!sameStation) savedFootprintNotice = visit.fromMomentDetail
              ? '已保存，地点已更改' : '地点已更改，这条回忆不会显示在本站。'
            else if (visit.month && date && !date.startsWith(`${visit.month}-`)) {
              savedFootprintNotice = `已保存至 ${date.slice(0, 7)} 足迹`
            }
            visit.onSaved?.(date, location)
          }
          this.anniversaryDateDraft?.onSaved?.(publishedDate || draft.momentDate)
        }
      }
      if (canUpdatePage()) this.setData({ canCancelUpload: false })
      markMomentsListStale(isCurrent() ? savedEditId : undefined)
      if (savedLocation && canUpdatePage()) this.getOpenerEventChannel?.()?.emit('momentLocationSaved', savedLocation)
      this.skipDraftSaveOnUnload = true
      try { await this.draftSaveQueue } catch { /* 发布已成功，后台草稿保存失败不影响结果 */ }
      if (!isCurrent()) return
      const keepPublishReceipt = !this.editId && (wishReceipt || !!(this.footprintVisit || this.collectionTagDraft || this.anniversaryDateDraft || this.data.fromRecap) ||
        (!this.loadOptions.recapMonth && (confirming || confirmOnly || this.data.publishCorrection || this.consecutiveRecording || this.pageHidden)))
      const newerDraft = !this.editId && savedDraft && !savedDraft.isCurrent()
      if (newerDraft && !keepPublishReceipt) return
      this.confirmedDraftToClear = !newerDraft && !this.clearDraft() && keepPublishReceipt ? savedDraft ?? null : null
      if (!canUpdatePage()) return
      if (keepPublishReceipt && this.voicePreviewSession) this.stopVoicePreview()
      const originMonth = this.loadOptions.recapMonth
      const publishedMonth = validMomentDate(publishedDate) ? publishedDate.slice(0, 7) : ''
      let savedRecapMonth = ''
      if (keepPublishReceipt && originMonth && publishedMonth && publishedMonth !== originMonth) {
        const pages = getCurrentPages()
        const source = pages[pages.length - 2]
        if (source?.route === 'pages/moments/moments' && source.data.viewMode === 'recap' && this.getOpenerEventChannel?.()) {
          savedRecapMonth = publishedMonth
        }
      }
      this.setData({ saved: true, wishReceipt, wishSyncFailed, keepPublishReceipt, savedPublishId: keepPublishReceipt ? publishedId : '',
        savedPublishDate: keepPublishReceipt ? publishedDate : '', savedAsCapsule, savedRecapMonth, savedFootprintNotice, savedOutsideCollection,
        draftRecoveryVersion: this.data.draftRecoveryVersion + 1 }, () => {
        if (keepPublishReceipt || !canUpdatePage() || this.pageHidden || !this.data.saved || this.data.returning || this.data.returnFailed) return
        this.clearReturnTimer()
        this.returnTimer = setTimeout(() => this.onReturnAfterSave(), savedAsCapsule && !editId ? 900 : 500)
      })
      if (this.pageHidden) return
      const stampHaptic = mediumHaptic ?? lightHaptic
      stampHaptic?.()
      // 上下文起稿返回原页，由原页刷新当前结果。
      if (!this.footprintVisit && !this.collectionTagDraft && !this.anniversaryDateDraft && !this.data.fromRecap) {
        prefetchMomentsFeed(feedCacheKey(), () => listMomentsPage({ limit: 20, skip: 0, cursor: null, timelineListProjection: true }))
      }
    } catch (err) {
      if (this.submitCancelled) {
        if (canUpdatePage() && !this.pageHidden) wx.showToast({ title: confirming ? '已取消确认' : '已取消上传', icon: 'none' })
        return
      }
      const msg = err instanceof Error ? err.message : '保存失败'
      const failure = err as { business?: boolean; resultUncertain?: boolean; creationDeleted?: boolean } | null
      const definiteRejection = failure?.business && !failure.resultUncertain
      if (this.editId && failure?.business && msg === editConflictMessage) {
        if (canUpdatePage()) this.setData({ editConflict: true })
        return
      }
      let outcome = outboundState
      if (savedDraft?.isCurrent() && isCurrent() && failure?.creationDeleted && definiteRejection) {
        const deleted: ComposePublishState = { pendingResult: false, publishCorrection: false, publishDeleted: true,
          pendingMediaReceipts: [], trustedUploadReceipts: [] }
        try {
          protectComposePublishRequest(savedDraft, deleted)
          outcome = deleted
        } catch { /* 保留已落盘的待确认状态 */ }
      } else if (savedDraft?.isCurrent() && isCurrent() &&
          ((outboundState && definiteRejection) || (canCorrect && this.data.pendingResult))) {
        const previous = savedDraft.draft
        const editable = {
          pendingResult: false,
          // 早先仍可能有迟到的提交，修正后继续用原请求编号确认。
          publishCorrection: !!(previous.pendingResult || previous.publishCorrection),
          pendingMediaReceipts: previous.pendingMediaReceipts || [],
          trustedUploadReceipts: previous.trustedUploadReceipts || [],
        }
        try {
          protectComposePublishRequest(savedDraft, editable)
          outcome = editable
        } catch { /* 保留已落盘的待确认状态 */ }
      }
      if (outcome && savedDraft?.isCurrent() && isCurrent()) {
        const { pendingMediaReceipts, trustedUploadReceipts, ...fields } = outcome
        if ('pendingMediaReceipts' in outcome) this.pendingMediaReceipts = pendingMediaReceipts || []
        if ('trustedUploadReceipts' in outcome) this.trustedUploadReceipts = trustedUploadReceipts || []
        if (canUpdatePage()) this.setData(fields)
      }
      if (canUpdatePage()) {
        this.setData({ uploadFailure: msg, publishResultNotFound: resultNotFound, draftPreviewOpen: false, draftCoverPicker: 0,
          draftPreviewResumeTop: this.data.draftPreviewOpen ? this.draftPreviewReadingTop : this.data.draftPreviewResumeTop })
        if (!this.pageHidden) wx.showToast({ title: msg, icon: 'none' })
      }
      if (isCurrent() && failure?.business && (msg === '回忆日期不能早于「在一起」开始日' ||
          msg === '回忆日期不能晚于今天' || msg === '日期格式不正确')) {
        await this.refreshComposeLimits()
      }
    } finally {
      acceptingUploadProgress = false
      if (this.cancelUploadTimer) clearTimeout(this.cancelUploadTimer)
      this.cancelUploadTimer = undefined
      if (!this.unloaded && sameForm()) this.setData({ posting: false, canCancelUpload: false, uploadProgress: 0, uploadHint: '', cancelDelayed: false })
    }
  },
})
