// services/types.ts — 数据模型

export interface CoupleMember {
  openid: string
  nickname: string
  avatarUrl: string
}

export interface AccessQuota {
  maxMoments: number
  maxStorageBytes: number
  maxMediaItems: number
  maxMediaPerMoment: number
}

export interface AccessUsage {
  momentCount: number
  mediaItems: number
  storageBytes: number
}

export interface CoverFrame {
  x: number
  y: number
  scale: number
  fit: 'fill' | 'contain'
}

export interface CoupleCover {
  schemaVersion: 1
  fileID: string
  width: number
  height: number
  bytes: number
  home: CoverFrame
  profile: CoverFrame
  source: 'album' | 'moment'
  sourceMomentId?: string
  sourceImageFileID?: string
  sourceDate?: string
  sourceExcerpt?: string
}

export interface CoupleCapabilities {
  coupleCover?: boolean
}

export interface Couple {
  id: string
  startDate: string
  partnerWechatId?: string
  licenseId?: string
  planId?: string
  status?: 'active' | 'suspended' | 'revoked'
  expiresAt?: number | null
  quota?: AccessQuota
  usage?: AccessUsage
  memberA: CoupleMember
  memberB: CoupleMember | null
  streakDays: number
  lastStreakDate: string | null
  createdAt: number
  cover?: CoupleCover | null
  coverVersion?: number
  coverPhotoVersion?: number
  coverUpdatedAt?: number
  coverUpdatedByRole?: 'A' | 'B'
  coverPhotoByRole?: 'A' | 'B'
  coverWriteId?: string
  wishVersion?: number
  anniversaryVersion?: number
  timelineVersion?: number
}

export type SessionStatus = 'ready' | 'needsInviteCode' | 'expired' | 'suspended' | 'revoked'
export type InviteOutcome = 'sameSpace' | 'otherSpace' | 'invalid' | 'expired' | 'joined'

export interface BootstrapResult {
  status: SessionStatus
  openid: string
  role?: 'A' | 'B'
  couple?: Couple | null
  inviteOutcome?: InviteOutcome
  capabilities?: CoupleCapabilities
  coupleCoverSupported?: boolean
  wishVersion?: number
  anniversaryVersion?: number
  timelineVersion?: number
}

export interface SessionState extends BootstrapResult {
  role: 'A' | 'B'
  couple: Couple | null
  coupleId: string | null
}

export interface MomentLocation {
  name: string
  address: string
  latitude: number
  longitude: number
  city?: string
  addressComponent?: { city?: string }
  address_component?: { city?: string }
}

export interface MomentVoice {
  fileID: string
  duration: number
}

export interface MomentLivePhoto {
  cover: string
  video: string
  duration: number
}

export type MomentTag = 'daily' | 'travel' | 'rant' | 'food' | 'date' | 'walk' | 'festival' | ''

export type MomentMood = '' | 'sunny' | 'rainy' | 'snowy' | 'sunset' | 'cozy' | 'tipsy' | 'heart' | 'healing'

export interface MomentEditFields {
  images?: string[]
  videoMedia?: { videos: string[]; videoCover: string }
  livePhotos?: MomentLivePhoto[]
  voices?: MomentVoice[]
  content?: string
  momentDate?: string
  tag?: MomentTag
  location?: MomentLocation | null
  mood?: MomentMood
  unlockDate?: string | null
}

export type MomentEditVersions = Partial<Record<keyof MomentEditFields, string>>

export interface MomentEditBaseline {
  fields: MomentEditFields
  versions?: MomentEditVersions
}

export type WishCategory = 'travel' | 'food' | 'home' | 'ritual'

export interface WishItem {
  id: string
  title: string
  category: WishCategory
  note?: string
  createdAt: number
  createdByRole: 'A' | 'B'
  fulfilled: boolean
  fulfilledAt?: number | null
  fulfilledDate?: string | null
  fulfilledByRole?: 'A' | 'B' | null
  momentId?: string | null
  coverUrl?: string
}

export interface WishListResponse {
  items: WishItem[]
  version: number
  counts: { total: number; open: number; done: number }
}

export type LoverNoteCategory = 'taste' | 'size' | 'wishlist' | 'habit'

export interface LoverNoteItem {
  id: string
  aboutRole: 'A' | 'B'
  category: LoverNoteCategory
  label: string
  value: string
  pinned: boolean
  updatedBy: 'A' | 'B'
  createdAt: number
  updatedAt: number
}

export interface LoverNoteListResponse {
  items: LoverNoteItem[]
  version: number
}

export type PickCategory = 'food' | 'place' | 'movie'

export interface PickItem {
  id: string
  category: PickCategory
  title: string
  address: string
  latitude: number | null
  longitude: number | null
  photoFileId: string
  photoUrl?: string
  note: string
  pickedCount: number
  lastPickedAt: number | null
  createdBy: 'A' | 'B'
  createdAt: number
  updatedAt: number
}

export interface PickListResponse {
  items: (PickItem & { photoUrl: string })[]
  version: number
  counts: Record<PickCategory | 'total', number>
}

export interface AnnualZineMoment {
  id: string
  date: string
  caption: string
}

export interface AnnualZine {
  year: number | 'all'
  availableYears: number[]
  couple: { startDate: string; daysTogether: number; memberAName: string; memberBName: string }
  summary: {
    momentCount: number
    totalChars: number
    photoCount: number
    voiceCount: number
    videoCount: number
    activeDays: number
    activeMonths: number
    wishesFulfilled: number
    anniversaryCount: number
    unlockedCapsuleCount: number
    pendingCapsuleCount: number
  }
  authorSplit: {
    aCount: number
    bCount: number
    aChars: number
    bChars: number
    lateNightChampion: { role: 'A' | 'B' | null; name: string; count: number }
  }
  topMoods: { mood: MomentMood; count: number }[]
  topPlaces: { name: string; count: number }[]
  topCity: { name: string; count: number } | null
  highlightMoments: (AnnualZineMoment & { locationName: string; coverFileId: string; coverUrl: string; mood: MomentMood })[]
  firstMoment: AnnualZineMoment | null
  latestMoment: AnnualZineMoment | null
}

export interface CapsuleSummaryItem {
  id: string
  unlockDate: string
  daysLeft?: number
  authorRole: 'A' | 'B'
  createdAt: number
}

export interface CapsuleSummary {
  lockedCount: number
  nextLocked: CapsuleSummaryItem | null
  unlockedToday: CapsuleSummaryItem[]
}

export interface YearHeatmapDay {
  date: string
  count: number
  level: 0 | 1 | 2 | 3 | 4
  anniversaryTitle?: string
}

export interface YearHeatmap {
  year: number
  totalMoments: number
  activeDays: number
  longestStreak: number
  days: YearHeatmapDay[]
}

export interface MomentFilters {
  tag?: MomentTag
  mediaFilter?: 'image' | 'voice' | 'live' | 'video' | ''
  authorFilter?: 'me' | 'partner' | ''
  keyword?: string
  locationName?: string
  locationKey?: string
  year?: number
  month?: number
  momentDate?: string
}
export type MomentKind = 'post' | 'system'

export interface MomentImagePreview {
  image: string
  fileID: string
}

export interface Moment {
  id: string
  content: string
  images: string[]
  videos?: string[]
  /** 普通视频的列表缩略图 fileID / 临时链接 */
  videoCover?: string
  livePhotos?: MomentLivePhoto[]
  voices?: MomentVoice[]
  location: MomentLocation | null
  locationKey?: string
  authorOpenid: string
  authorRole: 'A' | 'B'
  createdAt: number
  /** 回忆发生的日期 YYYY-MM-DD，默认同 createdAt 当天 */
  momentDate?: string
  /** 列表排序用时间戳（由 momentDate + 发布时间衍生） */
  sortAt?: number
  tag?: MomentTag
  mood?: MomentMood
  unlockDate?: string | null
  capsuleLocked?: boolean
  capsuleUnlocked?: boolean
  capsuleDaysLeft?: number
  kind?: MomentKind
  systemKind?: 'checkin' | null
  meta?: { date?: string; streakDays?: number }
  /** 列表接口聚合字段 */
  coverUrl?: string
  previewImages?: string[]
  storedPreviewURLs?: string[]
  /** Per-moment preview source to original file ID. Resolve the original only on demand. */
  previewOriginals?: Record<string, string>
  imagePreviews?: MomentImagePreview[]
  commentCount?: number | null
  likeCount?: number
  likedByMe?: boolean
  likesUnknown?: boolean
  mediaItems?: number
  mediaBytes?: number
}

export interface RecapSameDay {
  date: string
  a: { id: string; content: string }
  b: { id: string; content: string }
}

export interface RecapRecordedDay {
  date: string
  count: number
}

export interface MomentsStats {
  year: number
  month: number
  total: number
  countA: number
  countB: number
  placeCount: number
  mappedPlaceCount?: number
  historicalPlaces?: MomentCollectionPlace[]
  topTag: string
  recordedDays?: RecapRecordedDay[]
  sameDayStatus?: 'complete' | 'incomplete'
  sameDay?: RecapSameDay[]
}

export interface CollectionCoverSource {
  latestDate?: string
  latestAt?: number
  coverId?: string
  coverHasPhoto?: boolean
}

export interface MomentCollectionTag extends CollectionCoverSource {
  key: string
  label: string
  count: number
}

export interface MomentCollectionPlace extends CollectionCoverSource {
  key?: string
  name: string
  aliases?: string[]
  address?: string
  count: number
}

export interface MomentNeighbors {
  prevId: string | null
  nextId: string | null
  index: number
  total: number
  timelineVersion?: number
  filterKey?: string
}

export interface MomentNeighborPositionHint {
  fromId: string
  direction: 'prev' | 'next'
  index: number
  total: number
  timelineVersion: number
  filterKey: string
}

export interface MomentsBriefStats {
  total: number
  countA: number
  countB: number
}

export interface Identity {
  openid: string
  role: 'A' | 'B'
  nickname: string
  avatarUrl: string
}

export interface Anniversary {
  id: string
  coupleId: string
  title: string
  date: string
  yearly: boolean
  remind: boolean
  createdAt: number
  version?: number
  daysLeft?: number | null
}

export interface AnniversaryFields {
  title: string
  date: string
  yearly: boolean
}

export interface PendingAnniversaryAdd extends AnniversaryFields {
  requestId: string
  titleDraft: string
}

export interface AnniversaryListCache {
  list: Anniversary[]
  updatedAt: number
}

export interface AnniversaryNext {
  id: string
  title: string
  date: string
  daysLeft: number
  label: string
}

export interface Rant {
  id: string
  coupleId: string
  content: string
  images: string[]
  authorOpenid: string
  authorRole: 'A' | 'B'
  createdAt: number
}

export interface NoteItem {
  id: string
  content: string
  fromRole: 'A' | 'B'
  toRole: 'A' | 'B'
  fromNickname?: string
  readAt: number | null
  createdAt: number
  isMine?: boolean
  isUnread?: boolean
}

export interface LoveNote extends NoteItem {
  coupleId: string
}

export interface LatestNoteSummary {
  unread: NoteItem | null
  latest: NoteItem | null
  unreadCount: number
}

export type CommentStampId = 'hug' | 'pretty' | 'again' | 'noted' | 'cuddle' | 'yummy' | 'miss' | 'perfect'

export interface MomentComment {
  id: string
  coupleId: string
  momentId: string
  content: string
  stampId?: CommentStampId
  authorOpenid: string
  authorRole: 'A' | 'B'
  createdAt: number
  replyToCommentId?: string
}

export interface MomentLikes {
  likedByA: boolean
  likedByB: boolean
  count: number
}

export interface MomentLikeReceipt extends MomentLikes {
  summaryUnavailable?: boolean
}

export interface MapPlace {
  id: string
  name: string
  address: string
  latitude: number
  longitude: number
  momentCount: number
  /** 地点卡片展示的最近一条回忆 */
  latestMomentId?: string
  latestMomentDate?: string
  latestMomentContent?: string
  latestMomentCover?: string
  /** 旧版回包的封面链接 */
  latestMomentCoverUrl?: string
  /** 原始封面来源，有封面时为 fileID 或原有链接 */
  latestMomentCoverFileID?: string
  latestMomentHasVideo?: boolean
}

export interface MapCityStat {
  name: string
  count: number
}
