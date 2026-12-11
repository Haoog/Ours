import { daysBetween } from '../services/date'
import { Moment } from '../services/types'
import { formatSlate } from '../services/format'
import { tagLabel } from './tags'
import { momentDisplayAt, momentDateOf, UNKNOWN_MOMENT_DATE } from './moment-time'

export type SceneLayout = 'signal' | 'verse' | 'cinema' | 'collage' | 'reel'

export interface SceneVO {
  id: string
  sceneNo: string
  md: string
  dow: string
  timeText: string
  content: string
  previewImages: string[]
  storedPreviews?: Record<string, boolean>
  previewOriginals?: Record<string, string>
  previewOverflow: number
  layout: SceneLayout
  bentoClass: string
  coverUrl: string
  hasCover: boolean
  hasVideoCover: boolean
  showPhotoPlaceholder: boolean
  hasPhotos: boolean
  hasVideo: boolean
  hasLive: boolean
  hasVoice: boolean
  voiceDuration: number
  role: 'A' | 'B'
  author: string
  stagger: 'a' | 'b'
  location: string
  isSystem: boolean
  tagLabel: string
  commentCount: number | null
  likeCount: number
  likedByMe: boolean
}

export type TimelineRow =
  | { type: 'month'; key: string; label: string }
  | { type: 'milestone'; key: string; title: string; sub: string }
  | { type: 'moment'; key: string; scene: SceneVO }

const RELATION_MILESTONES = [100, 365, 500, 1000]
const POST_MILESTONES = [50, 100, 200]

function pickLayout(previewCount: number, hasMedia: boolean, isSystem: boolean): SceneLayout {
  if (isSystem) return 'signal'
  if (!hasMedia && previewCount === 0) return 'verse'
  if (previewCount >= 5) return 'reel'
  if (previewCount >= 2) return 'collage'
  return 'cinema'
}

function bentoClass(previewCount: number): string {
  if (previewCount === 2) return '2'
  if (previewCount === 3) return '3'
  if (previewCount >= 4) return '4'
  return '1'
}

function momentToScene(
  m: Moment,
  myRole: 'A' | 'B',
  sceneNo: string,
  stagger: 'a' | 'b',
  authorNames?: Partial<Record<'A' | 'B', string>>,
): SceneVO {
  const unknownDate = momentDateOf(m) === UNKNOWN_MOMENT_DATE
  const slate = formatSlate(momentDisplayAt(m))
  const availablePreviews = m.previewImages?.filter(url => typeof url === 'string' && url.trim()) ?? []
  const coverUrl = availablePreviews[0] || m.coverUrl?.trim() || ''
  const previewImages = availablePreviews.length ? availablePreviews.slice(0, 9) : coverUrl ? [coverUrl] : []
  const previewCount = previewImages.length
  const hasPhotos = (m.images?.length ?? 0) > 0
  const hasVideo = (m.videos?.length ?? 0) > 0
  const hasLive = (m.livePhotos?.length ?? 0) > 0
  const hasVoice = (m.voices?.length ?? 0) > 0
  const hasMedia = hasPhotos || hasVideo || hasLive || hasVoice
  const isSystem = m.kind === 'system'
  const layout = pickLayout(previewCount, hasMedia, isSystem)

  return {
    id: m.id,
    sceneNo,
    md: slate.md,
    dow: slate.dow,
    timeText: unknownDate ? slate.md : `${slate.md} · ${slate.dow}`,
    content: (m.content || '').trim(),
    previewImages,
    ...(m.storedPreviewURLs?.length ? { storedPreviews: Object.fromEntries(m.storedPreviewURLs.map(url => [url, true])) } : {}),
    ...(m.previewOriginals ? { previewOriginals: m.previewOriginals } : {}),
    previewOverflow: Math.max(0, availablePreviews.length - previewCount),
    layout,
    bentoClass: bentoClass(previewCount),
    coverUrl,
    hasCover: previewCount > 0,
    // The feed supplies photo or Live Photo previews before falling back to the video cover.
    hasVideoCover: Boolean(coverUrl && hasVideo && m.videoCover && !hasPhotos && !m.livePhotos?.some(photo => photo.cover)),
    showPhotoPlaceholder: previewCount === 0 && hasPhotos && !hasVideo && !hasLive,
    hasPhotos,
    hasVideo,
    hasLive,
    hasVoice,
    voiceDuration: m.voices?.[0]?.duration ?? 0,
    role: m.authorRole,
    author: authorNames?.[m.authorRole]?.trim() || (m.authorRole === myRole ? '我' : 'TA'),
    stagger,
    location: m.location?.name ?? '',
    isSystem,
    tagLabel: tagLabel(m.tag),
    commentCount: m.commentCount === null ? null : m.commentCount ?? 0,
    likeCount: m.likeCount ?? 0,
    likedByMe: m.likedByMe ?? false,
  }
}

export function withoutFailedPreview(scene: SceneVO, src: string): SceneVO {
  if (!scene.previewImages.includes(src)) return scene
  const previewImages = scene.previewImages.filter(url => url !== src)
  const count = previewImages.length
  return {
    ...scene,
    previewImages,
    previewOverflow: count ? scene.previewOverflow : 0,
    layout: pickLayout(count, true, scene.isSystem),
    bentoClass: bentoClass(count),
    coverUrl: previewImages[0] ?? '',
    hasCover: count > 0,
    hasVideoCover: scene.hasVideoCover && previewImages[0] === scene.coverUrl,
    showPhotoPlaceholder: count === 0 && scene.hasPhotos && !scene.hasVideo && !scene.hasLive,
  }
}

function collectMilestones(
  m: Moment,
  startDate: string,
  postNumber: number | null,
  milestoneDates: Set<string>,
): { key: string; title: string; sub: string }[] {
  const out: { key: string; title: string; sub: string }[] = []
  if (m.kind === 'system') return out
  const date = momentDateOf(m)
  const days = date === UNKNOWN_MOMENT_DATE ? NaN : daysBetween(startDate, date)
  for (const target of RELATION_MILESTONES) {
    if (days === target && !milestoneDates.has(date)) {
      milestoneDates.add(date)
      out.push({
        key: `rel-${date}`,
        title: `在一起 ${target} 天`,
        sub: formatSlate(momentDisplayAt(m)).md,
      })
    }
  }
  for (const n of POST_MILESTONES) {
    if (postNumber === n) {
      out.push({
        key: `post-${n}-${m.id}`,
        title: `第 ${n} 条回忆`,
        sub: '值得一直记住',
      })
    }
  }
  return out
}

export function buildTimelineRows(
  list: Moment[],
  globalTotal: number | null,
  skip: number,
  myRole: 'A' | 'B',
  startDate: string,
  previousMonth = '',
  milestoneDates = new Set<string>(),
  authorNames?: Partial<Record<'A' | 'B', string>>,
): TimelineRow[] {
  const rows: TimelineRow[] = []
  let lastMonth = previousMonth

  list.forEach((m, idx) => {
    const globalIdx = skip + idx
    const postNumber = globalTotal === null ? null : globalTotal - globalIdx
    const sceneNo = postNumber && postNumber > 0 ? String(postNumber).padStart(2, '0') : ''
    const stagger: 'a' | 'b' = globalIdx % 2 === 0 ? 'a' : 'b'
    const parts = momentDateOf(m).split('-')
    const mk = `${parts[0]}-${Number(parts[1])}`
    if (mk !== lastMonth) {
      lastMonth = mk
      const label = mk === '0000-0' ? '日期未知' : `${parts[0]} · ${Number(parts[1])} 月`
      rows.push({ type: 'month', key: `m-${mk}-${skip}`, label })
    }
    for (const ms of collectMilestones(m, startDate, postNumber, milestoneDates)) {
      rows.push({ type: 'milestone', key: ms.key, title: ms.title, sub: ms.sub })
    }
    rows.push({
      type: 'moment',
      key: m.id,
      scene: momentToScene(m, myRole, sceneNo, stagger, authorNames),
    })
  })

  return rows
}

export function scenesFromMoments(
  list: Moment[],
  total: number,
  skip: number,
  myRole: 'A' | 'B',
  authorNames?: Partial<Record<'A' | 'B', string>>,
): SceneVO[] {
  return list.map((m, idx) => {
    const globalIdx = skip + idx
    const sceneNo = String(total - globalIdx).padStart(2, '0')
    const stagger: 'a' | 'b' = globalIdx % 2 === 0 ? 'a' : 'b'
    return momentToScene(m, myRole, sceneNo, stagger, authorNames)
  })
}
