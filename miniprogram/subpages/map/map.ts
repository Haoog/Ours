// subpages/map/map.ts — 我们的足迹

import { cancelCuratedSheet, onCuratedSheetReady, openCuratedSheet } from '../../utils/curated-sheet'
import {
  getRelationshipMembers,
  listMomentsPage,
} from '../../services/store'
import {
  assertMapTimelineVersion,
  getMapPlaceStory,
  getSelectedMapPlaceStory,
  listMapPlaces,
  listMapPlaceVisits,
  MAP_PROTOCOL,
  mapPlaceCoverUrl,
  rememberMapPlaceCoverFailure,
  resolveMapPlaceCover,
  sameMapPlaceCover,
  type MapPlaceCoverRecovery,
} from './map-store'
import type { MomentsCursor } from '../../services/store'
import { truncateText } from '../../utils/truncate-text'
import { labelMapPlaces } from '../../utils/place-labels'
import { ensureCloudReadyState } from '../../services/page-boot'
import { MapPlace, MapCityStat, Moment } from '../../services/types'
import { lightHaptic, lightHaptic as tapLight } from '../../utils/haptics'
import { getThemeStyle, getThemeId, syncTheme } from '../../services/theme'
import { isOpeningMomentsContext, openMomentsContext, prepareFootprintVisit } from '../../services/moments-list-state'
import { captureCoupleWriteSession, getSession } from '../../services/session'
import { todayKey } from '../../services/date'
import { momentDateOf, UNKNOWN_MOMENT_DATE } from '../../utils/moment-time'
import { resolveCloudUrls } from '../../utils/cloud-url-cache'
import { moodLabel } from '../../utils/moods'

type ReelSlide = {
  id: string; momentId: string; src: string; dateLabel: string; location: string; excerpt: string
  printSource: string; fileID?: string; moodLabel?: string; voiceUrl?: string; voiceDuration?: number
}
type ReelEvent = WechatMiniprogram.CustomEvent<{ slide: ReelSlide; pace?: string; ambient?: string; paused?: boolean }>
type ReelCursor = {
  volume: number
  pages: number
  skip: number
  nextCursor?: MomentsCursor | null // null starts a timeline, absent only for legacy offset responses
  timelineVersion?: number
  expectedDate?: string
  knownTotal?: number
}
function firstReelCursor(): ReelCursor {
  return { skip: 0, volume: 1, pages: 2, nextCursor: null }
}
type Bookmark = { cursor?: ReelCursor; source: string; id: string; index: number; total: number; pace: string; ambient: string; paused: boolean }
type PassportCity = { name: string; count: number; firstDate: string; stamp: string }

function reelImage(src: string): boolean { return /^https?:\/\/[^\s/]+[^\s]*$/i.test(src) }

type PlaceChipSort = 'recent' | 'count'

interface PlaceSelection {
  scope: string
  month?: string
  placeId: string
  chipSort: PlaceChipSort
  overview: boolean
  journeyEnabled?: boolean
  revisitOpen: boolean
  isCurrent: () => boolean
  search?: { query: string; addressOnly: boolean; collapsed: boolean }
  preview?: {
    snapshot: Awaited<ReturnType<typeof listMapPlaces>>
    places: PlaceVO[]
    selectedPlace: PlaceVO
    revisit: PlaceRevisit | null
    coverFailed: boolean
    storyState: 'idle' | 'loading' | 'failed'
    coverRetry?: MapPlaceCoverRecovery
    scrollTop: number
  }
}

function getMapScope(): string {
  const session = getSession()
  if (session?.status !== 'ready' || !session.openid || !session.coupleId) return ''
  return JSON.stringify([session.openid, session.coupleId])
}

// 切到回忆 Tab 会卸载地图，重新进入时按当前空间恢复这一站。
let returnSelection: PlaceSelection | null = null

type PlaceNavigation = { cancel: () => void; isCurrent: () => boolean }
// 原生切页可能先于目标页消费交接，期间足迹页面也可能已卸载。
let pendingPlaceNavigation: PlaceNavigation | undefined

interface PlaceVO extends MapPlace {
  searchAddress: string
  firstMomentDate?: string
  chipAddress?: string
  latestDateLabel: string
  latestContent: string
  latestCover: string
  latestHasVideo: boolean
}

function formatPlaceDate(value?: string): string {
  if (!value) return ''
  if (value === UNKNOWN_MOMENT_DATE) return '日期未知'
  const parts = value.split('-')
  if (parts.length !== 3) return value
  return `${parts[0]}.${Number(parts[1])}.${Number(parts[2])}`
}

function isMapMonthKey(monthKey: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(monthKey) && monthKey >= '1970-01'
}

function mapMonthReturnLabel(initialMonthKey: string, monthKey: string): string {
  if (!initialMonthKey) return ''
  const [initialYear, initialMonth] = initialMonthKey.split('-').map(Number)
  const [year, month] = monthKey.split('-').map(Number)
  return initialYear !== year || Math.abs(initialMonth - month) >= 2
    ? `回到 ${initialYear} 年 ${initialMonth} 月` : ''
}

function toPlaceVO(place: MapPlace, searchAddress = String(place.address ?? '').trim().toLowerCase()): PlaceVO {
  const name = typeof place.name === 'string' ? place.name.trim() : ''
  const address = typeof place.address === 'string' ? place.address.trim() : ''
  return {
    ...place,
    name: name || address || `未命名地点（${place.id}）`,
    address: name ? address : '',
    searchAddress,
    latestDateLabel: formatPlaceDate(place.latestMomentDate),
    latestContent: typeof place.latestMomentContent === 'string' ? place.latestMomentContent : '',
    latestCover: mapPlaceCoverUrl(place),
    latestHasVideo: !!place.latestMomentHasVideo,
  }
}

function placeViewsWithLabels(rawPlaces: MapPlace[]): PlaceVO[] {
  return labelMapPlaces(rawPlaces).map((place, index) =>
    toPlaceVO(place, String(rawPlaces[index].address ?? '').trim().toLowerCase()))
}

const MAP_PLACE_FULL_THRESHOLD = 60
const MAP_CHIP_WINDOW_SIZE = 60
const MAP_SEARCH_RESULT_WINDOW = 60

type SlimMapPlace = Pick<PlaceVO, 'id' | 'name' | 'latitude' | 'longitude' | 'momentCount' | 'chipAddress' | 'latestDateLabel' | 'latestMomentDate'>

function toSlimMapPlace(place: PlaceVO): SlimMapPlace {
  return {
    id: place.id,
    name: place.name,
    latitude: place.latitude,
    longitude: place.longitude,
    momentCount: place.momentCount,
    chipAddress: place.chipAddress,
    latestDateLabel: place.latestDateLabel,
    ...(place.latestMomentDate ? { latestMomentDate: place.latestMomentDate } : {}),
  }
}

function toViewPlaces(places: PlaceVO[]): (PlaceVO | SlimMapPlace)[] {
  return places.length <= MAP_PLACE_FULL_THRESHOLD ? places : places.map(toSlimMapPlace)
}

type PlaceChip = Pick<PlaceVO, 'id' | 'name' | 'address' | 'chipAddress' | 'momentCount' | 'latestDateLabel' | 'latestMomentDate'>

function toPlaceChip(place: PlaceVO): PlaceChip {
  return {
    id: place.id,
    name: place.name,
    address: place.address,
    chipAddress: place.chipAddress,
    momentCount: place.momentCount,
    latestDateLabel: place.latestDateLabel,
    latestMomentDate: place.latestMomentDate,
  }
}

function rankPlaceChips(places: PlaceVO[], sort: PlaceChipSort): PlaceChip[] {
  if (sort !== 'count') return []
  // The snapshot is already ordered by recency. Keep that order for equal counts.
  return places.map(toPlaceChip).sort((a, b) => b.momentCount - a.momentCount)
}

function placeChipIndex(places: PlaceVO[], rankedPlaces: PlaceChip[], sort: PlaceChipSort, id: string): number {
  return (sort === 'count' ? rankedPlaces : places).findIndex(place => place.id === id)
}

type PlaceSearchResult = Pick<PlaceVO, 'id' | 'name' | 'address' | 'chipAddress' | 'momentCount' | 'latestDateLabel' | 'latestMomentId'> & {
  latestExcerpt: string
  storyOnlyMatch: boolean
}

type CityVO = MapCityStat & { addressStationCount: number; firstDate?: string }

function placesWithAddress(places: PlaceVO[], keyword: string): PlaceVO[] {
  return keyword ? places.filter(place => place.searchAddress.includes(keyword)) : []
}

function cityViews(cities: MapCityStat[], places: PlaceVO[]): CityVO[] {
  return cities.map(city => ({
    ...city,
    addressStationCount: placesWithAddress(places, city.name.trim().toLowerCase()).length,
  }))
}

function validPassportDate(date?: string): string {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000-')) return ''
  const time = Date.parse(`${date}T00:00:00Z`)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date ? date : ''
}

function cityFirstVisitMonth(city: CityVO, places: PlaceVO[]): string {
  const recorded = validPassportDate(city.firstDate)
  if (recorded) return recorded.slice(0, 7).replace('-', '.')
  // Only infer a date when all visits are accounted for by dated city addresses.
  const name = city.name.trim()
  if (!/(市|自治州|地区|盟)$/.test(name)) return ''
  const matches = placesWithAddress(places, name.toLowerCase()).filter(place => {
    const prefix = (place.address || '').split(name)[0].trim()
    return !prefix || /(?:省|自治区|特别行政区)$/.test(prefix)
  })
  if (!matches.length || matches.reduce((sum, place) => sum + place.momentCount, 0) !== city.count) return ''
  const dates = matches.map(place => validPassportDate(place.firstMomentDate) ||
    (place.momentCount === 1 ? validPassportDate(place.latestMomentDate) : ''))
  return dates.every(Boolean) ? dates.sort()[0].slice(0, 7).replace('-', '.') : ''
}

function passportCityViews(cities: CityVO[], places: PlaceVO[]): PassportCity[] {
  const stamps = ['round-left', 'oval-right', 'square-left', 'round-right', 'oval-left', 'square-right']
  return cities.map((city, index) => ({
    name: city.name, count: city.count, firstDate: cityFirstVisitMonth(city, places), stamp: stamps[index % stamps.length],
  }))
}

interface CityBoardingPass { name: string; firstVisitMonth: string; stationCount: number; memoryCount: number }

function cityBoardingPass(city: CityVO, places: PlaceVO[]): CityBoardingPass {
  return {
    name: city.name,
    firstVisitMonth: cityFirstVisitMonth(city, places),
    stationCount: city.addressStationCount,
    memoryCount: city.count,
  }
}

function journeyStops(places: PlaceVO[]) {
  const stops = places
    .filter(({ latitude, longitude }) => Number.isFinite(latitude) && Math.abs(latitude) <= 90 &&
      Number.isFinite(longitude) && Math.abs(longitude) <= 180)
    .map(({ id, latitude, longitude, firstMomentDate, latestMomentDate }) => ({
      id,
      point: { latitude, longitude },
      // Undated legacy stops stay in snapshot order after the dated stops.
      date: validPassportDate(firstMomentDate || latestMomentDate) || '9999-99-99',
    }))
  return stops.sort((a, b) => a.date.localeCompare(b.date))
}

function buildJourneyPolyline(places: PlaceVO[], themeId: ReturnType<typeof getThemeId>): WechatMiniprogram.MapPolyline[] {
  const stops = journeyStops(places)
  if (stops.length < 2) return []
  return [{ points: stops.map(stop => stop.point), color: themeId === 'darkroom' ? '#D8A47F' : '#AD725D', width: 2, dottedLine: true }]
}

function placeSearchDate(term: string): string | undefined {
  const numeric = /^(\d{4})([-./])(\d{1,2})\2(\d{1,2})$/.exec(term)
  const parts = numeric ? [numeric[1], numeric[3], numeric[4]] : /^(\d{4})年(\d{1,2})月(\d{1,2})日$/.exec(term)?.slice(1)
  if (!parts) return undefined
  const [year, month, day] = parts
  return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`
}

function findPlaces(places: PlaceVO[], query: string, addressOnly = false): PlaceSearchResult[] {
  const keyword = query.trim().toLowerCase()
  if (!keyword) return []
  const storyPattern = new RegExp(keyword.replace(/\s+/g, ' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu')
  const terms = addressOnly ? [] : keyword.split(/\s+/).map(text => ({ text, date: placeSearchDate(text) }))
  const hasDateTerm = terms.some(term => term.date)
  const exactNames: PlaceSearchResult[] = []
  const partialNames: PlaceSearchResult[] = []
  const addresses: PlaceSearchResult[] = []
  const stories: PlaceSearchResult[] = []
  const combinedLocations: PlaceSearchResult[] = []
  const candidates = addressOnly ? placesWithAddress(places, keyword) : places
  for (const { id, name, address, chipAddress, momentCount, latestMomentDate, latestDateLabel, latestContent, latestMomentId } of candidates) {
    const normalizedName = name.trim().toLowerCase()
    const addressLabels = [address, chipAddress].map(label => label?.toLowerCase() ?? '')
    const content = latestContent.replace(/\s+/g, ' ').trim()
    const match = storyPattern.exec(content)
    const matchesLocation = (term: string) => normalizedName.includes(term) || addressLabels.some(label => label.includes(term))
    let bucket: PlaceSearchResult[]
    if (addressOnly) bucket = addresses
    else if (normalizedName === keyword) bucket = exactNames
    else if (hasDateTerm) {
      if (!terms.every(({ text, date }) => date
        ? date !== UNKNOWN_MOMENT_DATE && date === latestMomentDate
        : matchesLocation(text))) continue
      bucket = combinedLocations
    } else if (normalizedName.includes(keyword)) bucket = partialNames
    else if (addressLabels.some(label => label.includes(keyword))) bucket = addresses
    else if (match) bucket = stories
    else if (terms.length > 1 && terms.every(({ text }) => matchesLocation(text))) bucket = combinedLocations
    else continue
    const preview = truncateText(content, 48, '…')
    const showMatch = match && !storyPattern.test(preview)
    bucket.push({
      id, name, address, chipAddress, momentCount, latestMomentId,
      latestDateLabel: latestMomentDate === UNKNOWN_MOMENT_DATE ? '' : latestDateLabel,
      storyOnlyMatch: bucket === stories,
      latestExcerpt: showMatch ? `${match.index > 0 ? '…' : ''}${truncateText(content.slice(match.index), 48, '…')}` : preview,
    })
  }
  return [...exactNames, ...partialNames, ...addresses, ...stories, ...combinedLocations]
}

interface Visit {
  id: string
  date: string
  content: string
}

interface PlaceRevisit {
  first: Visit
  latest: Visit
  records: Visit[]
}

interface PlaceMembershipObservation {
  refreshRevision: number
  timelineVersion?: number
}

const VISIT_PREVIEW_SIZE = 8
const LEGACY_PAGE_SIZE = 50
const LEGACY_PAGE_LIMIT = 10

function visitLocationKey(location: Moment['location']): string {
  if (!location) return ''
  const validCoordinate = (value: unknown) => typeof value === 'number' || (typeof value === 'string' && !!value.trim())
  const { latitude, longitude } = location
  if (validCoordinate(latitude) && validCoordinate(longitude) && Math.abs(Number(latitude)) <= 90 && Math.abs(Number(longitude)) <= 180) {
    return `${Number(latitude).toFixed(4)},${Number(longitude).toFixed(4)}`
  }
  const name = typeof location.name === 'string' ? location.name.trim() : ''
  return name ? `name:${name}` : ''
}

function visitOrder(a: Moment, b: Moment): number {
  return momentDateOf(b).localeCompare(momentDateOf(a)) || (b.createdAt ?? 0) - (a.createdAt ?? 0) || b.id.localeCompare(a.id)
}

function toVisit(moment: Moment): Visit {
  return {
    id: moment.id,
    date: formatPlaceDate(momentDateOf(moment)),
    content: truncateText((moment.content || '').trim(), 48, '…'),
  }
}

async function findLegacyPlaceVisits(place: MapPlace, isCurrent: () => boolean, monthKey = '') {
  const count = place.momentCount
  const [year, month] = monthKey.split('-').map(Number)
  const date = monthKey ? { year, month } : {}
  const matches = (moment: Moment) => !!moment.id && moment.kind !== 'system' &&
    (!monthKey || momentDateOf(moment).startsWith(`${monthKey}-`)) && visitLocationKey(moment.location) === place.id
  const isLatest = (moment: Moment) => !place.latestMomentId || place.latestMomentId === moment.id
  try {
    // The final version check covers offset reads started after this attempt's map snapshot.
    const head = await listMomentsPage({ ...date, locationKey: place.id, limit: VISIT_PREVIEW_SIZE, fresh: true })
    if (!isCurrent()) return
    const preview = [...head.items].sort(visitOrder)
    const hasMore = count > VISIT_PREVIEW_SIZE
    if (count > 0 && head.total === count && head.hasMore === hasMore && preview.length === Math.min(count, VISIT_PREVIEW_SIZE) &&
      preview.every(matches) && new Set(preview.map(moment => moment.id)).size === preview.length && isLatest(preview[0])) {
      if (!hasMore) return { preview, first: preview[preview.length - 1] }
      // The scoped total and the last offset give us the tail without walking the entire history.
      const tail = await listMomentsPage({ ...date, locationKey: place.id, limit: 1, skip: count - 1, fresh: true })
      if (!isCurrent()) return
      const first = tail.items[0]
      if (tail.total === count && !tail.hasMore && tail.items.length === 1 && matches(first) &&
        preview.every(moment => moment.id !== first.id) && visitOrder(preview[preview.length - 1], first) < 0) {
        return { preview, first }
      }
    }
  } catch (error) {
    const message = (error as { message?: string })?.message
    if (!message || !/^(?:旧云不支持地点参数|地点无效)$/.test(message)) throw error
  }

  const found = new Map<string, Moment>()
  let skip = 0
  for (let page = 0; page < LEGACY_PAGE_LIMIT && isCurrent(); page++) {
    const result = await listMomentsPage({ ...date, limit: LEGACY_PAGE_SIZE, skip, fresh: true })
    if (!isCurrent()) return
    for (const moment of result.items) {
      if (matches(moment)) found.set(moment.id, moment)
    }
    if (count > 0 && found.size === count) {
      const visits = [...found.values()].sort(visitOrder)
      if (isLatest(visits[0])) return { preview: visits.slice(0, VISIT_PREVIEW_SIZE), first: visits[visits.length - 1] }
    }
    const scannedCount = result.scannedCount ?? result.items.length
    if (found.size >= count || !result.hasMore || !scannedCount) break
    skip += scannedCount
  }
  throw new Error('未能确认本站的完整到访记录')
}

Page({
  refreshRevision: 0,
  activePullDown: null as symbol | null,
  mapSnapshot: null as Awaited<ReturnType<typeof listMapPlaces>> | null,
  revisitRevision: 0,
  revisitRetryRevision: null as number | null,
  storyRevision: 0,
  coverRetry: undefined as MapPlaceCoverRecovery | undefined,
  chipScrollRevision: 0,
  pageScrollTop: 0,
  scrollRevision: 0,
  unloaded: false,
  restoredSelection: null as PlaceSelection | null,
  displayedScope: '',
  initialMonthKey: '',
  recapOriginMonthKey: '',
  storyNavigation: null as ReturnType<typeof captureCoupleWriteSession> | null,
  visitReturn: null as { id: string; placeId: string; anchor: string; confirmed: boolean;
    isCurrent: () => boolean; scrollRevision?: number } | null,
  locationNavigation: null as ReturnType<typeof captureCoupleWriteSession> | null,
  clipboardAttempt: null as symbol | null,
  deletionNeedsRead: false,
  membershipNeedsRead: false,
  placeMembershipObservations: null as Map<string, Map<string, PlaceMembershipObservation>> | null,
  visible: false,
  placeNavigation: undefined as PlaceNavigation | undefined,
  composeNavigation: null as ReturnType<typeof captureCoupleWriteSession> | null,
  cancelVisitHandoff: null as (() => void) | null,
  savedVisit: null as { isCurrent: () => boolean; message: string } | null,
  legacyStories: null as Map<string, Promise<MapPlace>> | null,
  coverRecoveries: null as Map<string, MapPlaceCoverRecovery> | null,
  postcardSlides: [] as ReelSlide[],
  postcardPreviewing: '' as '' | 'starting' | 'hidden',
  stationReelRequest: null as symbol | null,
  reelCursor: null as ReelCursor | null,
  nextReelCursor: null as ReelCursor | null,
  pendingResume: null as { attempt: number; mark: Bookmark } | null,
  allPlaces: [] as PlaceVO[],
  allCities: [] as CityVO[],
  allRankedChips: [] as PlaceChip[],
  allPlaceSearchResults: [] as PlaceSearchResult[],
  placeChipWindowLimit: MAP_CHIP_WINDOW_SIZE,
  placeSearchWindowLimit: MAP_SEARCH_RESULT_WINDOW,
  onCuratedSheetReady,
  data: {
    sheetAttempt: 0, passportPeriod: '',
    reelHasMore: false, reelLoadMoreFailed: false, reelRestart: false, reelVolumeLabel: '', reelNotice: '',
    passportOpen: false, passportPostcardOpen: false, passportSummary: '', passportCities: [] as PassportCity[],
    passportYouName: '', passportThemName: '',
    bookmark: null as Bookmark | null, reelStart: null as Bookmark | null,
    reelSlides: [] as ReelSlide[], reelLoading: false, postcardFrame: null as ReelSlide | null,
    themeStyle: getThemeStyle(),
    themeId: getThemeId(),
    monthKey: '',
    latestMonthKey: '',
    showMonthFallback: false,
    monthRevision: 0,
    returnMonthLabel: '',
    loading: true,
    loadError: '',
    mapRetryRevision: 0,
    places: [] as (PlaceVO | SlimMapPlace)[],
    placeChipSort: 'recent' as PlaceChipSort,
    rankedPlaceChips: [] as PlaceChip[],
    placeChips: null as PlaceChip[] | null,
    placeChipsHasMore: false,
    placeSearchQuery: '',
    placeSearchOpen: false,
    placeSearchCollapsedRevision: -1,
    stationMenuOpen: false,
    placeSearchResults: [] as PlaceSearchResult[],
    placeSearchTotal: 0,
    placeSearchHasMore: false,
    placeSearchAddressOnly: false,
    placeSearchRevision: 0,
    cities: [] as CityVO[],
    activeCity: null as CityBoardingPass | null,
    journeyEnabled: false,
    journeyPolyline: [] as WechatMiniprogram.MapPolyline[],
    empty: true,
    placeCount: 0,
    memoryCount: 0,
    cityCount: 0,
    unknownCityMomentCount: 0,
    selectedPlaceId: '',
    placeActionRevision: 0,
    selectedChipId: '',
    selectedPlace: null as PlaceVO | null,
    deletedMoments: {} as Record<string, true>,
    movedMoments: {} as Record<string, true>,
    coverAttempt: 0,
    loadedCoverAttempt: -1,
    coverFailed: false,
    storyState: 'idle' as 'idle' | 'loading' | 'failed',
    storyRetryRevision: 0,
    mapOverview: true,
    mapOverviewRevision: 0,
    restoringPlace: false,
    revisitOpen: false,
    revisitState: 'idle' as 'idle' | 'loading' | 'failed',
    revisitAttempt: 0,
    revisit: null as PlaceRevisit | null,
  },

  requestedPlaceId: '',

  requestedPlaceSearch: '',

  onLoad(options?: { month?: string; originMonth?: string; place?: string; search?: string }) {
    syncTheme(this)
    const requestedMonth = options?.month || ''
    this.requestedPlaceId = options?.place || ''
    try { this.requestedPlaceId = decodeURIComponent(this.requestedPlaceId) } catch { this.requestedPlaceId = '' }
    if (isMapMonthKey(requestedMonth)) {
      const latestMonthKey = todayKey().slice(0, 7)
      const monthKey = requestedMonth > latestMonthKey ? latestMonthKey : requestedMonth
      const origin = options?.originMonth || ''
      this.recapOriginMonthKey = isMapMonthKey(origin) ? origin : requestedMonth
      this.initialMonthKey = this.recapOriginMonthKey > latestMonthKey ? latestMonthKey : this.recapOriginMonthKey
      this.setData({ monthKey, latestMonthKey, showMonthFallback: monthKey !== requestedMonth,
        returnMonthLabel: mapMonthReturnLabel(this.initialMonthKey, monthKey) })
    }
    let search = options?.search || ''
    try { search = decodeURIComponent(search) } catch { /* Search also accepts an already decoded location name. */ }
    this.requestedPlaceSearch = search.trim().slice(0, 100)
    // Keep the handoff available if the first return fails and this page is unloaded.
    if ((returnSelection?.month || '') === this.data.monthKey &&
        !this.requestedPlaceSearch && (!this.requestedPlaceId || this.requestedPlaceId === returnSelection?.placeId)) this.restoredSelection = returnSelection
  },

  onPageScroll({ scrollTop }: WechatMiniprogram.Page.IPageScrollOption) {
    this.pageScrollTop = scrollTop
    this.scrollRevision++
  },

  async onShow() {
    if (this.unloaded) return
    this.postcardPreviewing = ''
    const returning = !this.visible && !!this.mapSnapshot
    if (!this.visible) {
      // switchTab 本身也会隐藏足迹，返回时才取消尚未确认的交接。
      this.placeNavigation?.cancel()
      this.placeNavigation = undefined
    }
    if (!isOpeningMomentsContext()) pendingPlaceNavigation = undefined
    this.visible = true
    syncTheme(this)
    this.onThemeBoundary()
    this.setData({
      storyRetryRevision: this.data.storyRetryRevision + 1,
      monthRevision: this.data.monthRevision + 1,
      ...(this.data.monthKey ? { latestMonthKey: todayKey().slice(0, 7) } : {}),
      mapOverviewRevision: this.data.mapOverviewRevision + 1,
      // 返页统计可能先失败，未开始新的到访读取也要换掉离页前的按钮。
      revisitAttempt: this.data.revisitAttempt + 1,
    })
    this.cancelVisitHandoff?.()
    this.cancelVisitHandoff = null
    const savedVisit = this.savedVisit
    this.savedVisit = null
    const savedHere = savedVisit && savedVisit.isCurrent() ? savedVisit : null
    if (savedHere?.message) wx.showToast({ title: savedHere.message, icon: 'none' })
    if (returning && this.visitReturn) this.visitReturn.scrollRevision = this.scrollRevision
    await this.refreshMap(undefined, !!savedHere, returning)
    this.restoreVisitReturn()
  },

  fullPlaces(): PlaceVO[] {
    return this.allPlaces.length ? this.allPlaces : (this.data.places as PlaceVO[])
  },

  fullCities(): CityVO[] {
    return this.allCities.length ? this.allCities : this.data.cities
  },

  chipSource(sourcePlaces?: PlaceVO[], targetSort?: PlaceChipSort): PlaceChip[] {
    const places = sourcePlaces ?? this.fullPlaces()
    const sort = targetSort ?? this.data.placeChipSort
    if (sort === 'count') {
      if (this.allRankedChips.length === places.length) return this.allRankedChips
      if (this.data.rankedPlaceChips.length === places.length) return this.data.rankedPlaceChips
      return rankPlaceChips(places, sort)
    }
    return places.length <= MAP_PLACE_FULL_THRESHOLD ? places : places.map(toPlaceChip)
  },

  placeChipsWindow(places: PlaceVO[], sort: PlaceChipSort, ensureIndex = 0) {
    const source = this.chipSource(places, sort)
    if (source.length <= MAP_CHIP_WINDOW_SIZE) {
      this.placeChipWindowLimit = MAP_CHIP_WINDOW_SIZE
      return { placeChips: sort === 'count' ? source : null, placeChipsHasMore: false }
    }
    if (ensureIndex >= this.placeChipWindowLimit) {
      this.placeChipWindowLimit = Math.min(source.length, ensureIndex + 20)
    }
    const placeChips = source.slice(0, this.placeChipWindowLimit)
    return { placeChips, placeChipsHasMore: source.length > placeChips.length }
  },

  onThemeBoundary() {
    const themeId = getThemeId()
    if (this.data.themeId === themeId) return
    this.setData({
      themeId,
      ...(this.data.journeyPolyline.length ? { journeyPolyline: buildJourneyPolyline(this.fullPlaces(), themeId) } : {}),
    })
  },

  onHide() {
    if (this.postcardPreviewing) this.postcardPreviewing = 'hidden'
    else this.closeTravelMedia()
    if (this.data.stationMenuOpen) this.onCloseStationMenu()
    if (this.visitReturn?.scrollRevision !== undefined) this.visitReturn = null
    this.visible = false
    this.scrollRevision++
    this.chipScrollRevision++
    this.stopActivePullDownRefresh()
    this.storyNavigation = null
    this.locationNavigation = null
    this.clipboardAttempt = null
    this.composeNavigation = null
    if (this.data.coverFailed) this.setData({ coverAttempt: this.data.coverAttempt + 1 })
  },

  onShareAppMessage(): WechatMiniprogram.Page.ICustomShareContent {
    return {
      title: '看看我们一起走过的足迹 · Ours',
      path: '/pages/home/home',
      imageUrl: '/assets/share-cover.png',
    }
  },

  onUnload() {
    this.postcardPreviewing = ''
    this.onHide()
    this.cancelVisitHandoff?.()
    this.cancelVisitHandoff = null
    this.savedVisit = null
    this.unloaded = true
    this.visitReturn = null
    this.placeNavigation = undefined
    this.legacyStories = null
    this.coverRecoveries = null
    this.placeMembershipObservations = null
    this.refreshRevision++
  },

  async onPullDownRefresh() {
    if (this.unloaded) return
    const pullDown = Symbol()
    this.activePullDown = pullDown
    try {
      await this.refreshMap(undefined, true)
    } finally {
      if (this.activePullDown === pullDown) this.stopActivePullDownRefresh()
    }
  },

  stopActivePullDownRefresh() {
    if (!this.activePullDown) return
    this.activePullDown = null
    wx.stopPullDownRefresh()
  },

  clearRestoredSelection() {
    if (returnSelection === this.restoredSelection) returnSelection = null
    this.restoredSelection = null
  },

  isPlaceSearchCollapsed() {
    const { placeSearchOpen, placeSearchRevision, placeSearchCollapsedRevision } = this.data
    return !placeSearchOpen && placeSearchCollapsedRevision === placeSearchRevision
  },

  refreshPlaceSearch(places: PlaceVO[], cities: CityVO[], query: string, addressOnly: boolean, restoredCollapsed?: boolean) {
    const { placeSearchOpen, placeSearchRevision } = this.data
    const collapsed = restoredCollapsed ?? this.isPlaceSearchCollapsed()
    const revision = placeSearchRevision + 1
    const city = addressOnly ? cities.find(item => item.name === query) : undefined
    const allResults = !collapsed && (placeSearchOpen || query) ? findPlaces(places, query, addressOnly) : []
    this.allPlaceSearchResults = allResults
    this.placeSearchWindowLimit = MAP_SEARCH_RESULT_WINDOW
    const placeSearchResults = allResults.slice(0, this.placeSearchWindowLimit)
    return {
      activeCity: city ? cityBoardingPass(city, places) : null,
      placeSearchQuery: query,
      placeSearchAddressOnly: addressOnly,
      placeSearchRevision: revision,
      placeSearchCollapsedRevision: collapsed ? revision : -1,
      placeSearchResults,
      placeSearchTotal: allResults.length,
      placeSearchHasMore: allResults.length > placeSearchResults.length,
    }
  },

  restorePlacePreview(scope: string) {
    const selection = this.restoredSelection
    const preview = selection?.preview
    if (!this.visible || this.displayedScope || !selection || selection !== returnSelection || !preview ||
      selection.scope !== scope || !selection.isCurrent()) return
    const { snapshot, places, selectedPlace, revisit, coverFailed, storyState, coverRetry, scrollTop } = preview
    const cities = cityViews(snapshot.cities ?? [], places)
    const rankedPlaceChips = rankPlaceChips(places, selection.chipSort)
    const index = placeChipIndex(places, rankedPlaceChips, selection.chipSort, selection.placeId)
    if (index < 0) return
    this.displayedScope = scope
    this.mapSnapshot = snapshot
    this.allPlaces = places
    this.allCities = cities
    this.allRankedChips = rankedPlaceChips
    this.placeChipWindowLimit = MAP_CHIP_WINDOW_SIZE
    const revision = this.scrollRevision
    const { query = '', addressOnly = false, collapsed } = selection.search ?? {}
    const recovery = coverRetry ?? (coverFailed
      ? rememberMapPlaceCoverFailure(selectedPlace, selectedPlace.latestCover) : undefined)
    if (recovery) this.coverRecoveries = new Map([[selectedPlace.id, recovery]])
    this.setData({
      restoringPlace: true, empty: false, places: toViewPlaces(places), cities, placeCount: places.length,
      placeChipSort: selection.chipSort,
      rankedPlaceChips: places.length <= MAP_PLACE_FULL_THRESHOLD ? rankedPlaceChips : [],
      ...this.placeChipsWindow(places, selection.chipSort, index),
      ...this.refreshPlaceSearch(places, cities, query, addressOnly, collapsed),
      memoryCount: places.reduce((sum, place) => sum + place.momentCount, 0), cityCount: cities.length,
      unknownCityMomentCount: snapshot.unknownCityMomentCount ?? 0,
      selectedPlaceId: selection.placeId, selectedPlace, selectedChipId: `place-chip-${index}`,
      journeyEnabled: !!selection.journeyEnabled,
      journeyPolyline: selection.journeyEnabled && selection.overview ? buildJourneyPolyline(places, this.data.themeId) : [],
      mapOverview: selection.overview, revisitOpen: selection.revisitOpen, revisit, revisitState: 'idle',
      coverFailed, storyState, coverAttempt: this.data.coverAttempt + 1,
      placeActionRevision: this.data.placeActionRevision + 1,
    }, () => {
      if (!this.visible || revision !== this.scrollRevision || !selection.isCurrent() ||
        this.data.selectedPlaceId !== selection.placeId || this.displayedScope !== getMapScope()) return
      if (scrollTop > 0) wx.pageScrollTo({ scrollTop, duration: 0 })
    })
  },

  clearOtherMapScope(scope: string) {
    const invalidReturn = Boolean(scope && this.restoredSelection &&
      (this.restoredSelection.scope !== scope || !this.restoredSelection.isCurrent()))
    if (invalidReturn) this.clearRestoredSelection()
    if (!this.displayedScope || (this.displayedScope === scope && !(invalidReturn && this.data.restoringPlace))) return
    this.clearMapSnapshot()
  },

  clearMapSnapshot(patch: Partial<{ monthKey: string; latestMonthKey: string; showMonthFallback: boolean; monthRevision: number; returnMonthLabel: string; loading: boolean; loadError: string; mapOverviewRevision: number }> = {}) {
    this.closeTravelMedia()
    this.displayedScope = ''
    this.visitReturn = null
    this.deletionNeedsRead = false
    this.membershipNeedsRead = false
    this.placeMembershipObservations = null
    this.mapSnapshot = null
    this.allPlaces = []
    this.allCities = []
    this.allRankedChips = []
    this.allPlaceSearchResults = []
    this.placeChipWindowLimit = MAP_CHIP_WINDOW_SIZE
    this.placeSearchWindowLimit = MAP_SEARCH_RESULT_WINDOW
    this.legacyStories = null
    this.coverRecoveries = null
    this.storyRevision++
    this.coverRetry = undefined
    this.revisitRevision++
    this.setData({
      restoringPlace: false, revisitOpen: false, revisit: null, revisitState: 'idle',
      empty: true, places: [], rankedPlaceChips: [], placeChips: null, placeChipsHasMore: false,
      cities: [], placeCount: 0, cityCount: 0, memoryCount: 0, unknownCityMomentCount: 0,
      placeSearchQuery: '', placeSearchResults: [], placeSearchTotal: 0, placeSearchHasMore: false,
      placeSearchAddressOnly: false, activeCity: null,
      journeyEnabled: false, journeyPolyline: [], bookmark: null, placeSearchOpen: false, placeSearchCollapsedRevision: -1,
      placeSearchRevision: this.data.placeSearchRevision + 1,
      selectedPlaceId: '', selectedChipId: '', selectedPlace: null, mapOverview: true, coverFailed: false, storyState: 'idle',
      deletedMoments: {}, movedMoments: {},
      coverAttempt: this.data.coverAttempt + 1,
      placeActionRevision: this.data.placeActionRevision + 1,
      ...patch,
    })
  },

  onStepMapMonth(event: WechatMiniprogram.BaseEvent) {
    const { monthKey } = this.data
    const { step, revision } = event.currentTarget.dataset
    if (!monthKey || (step !== -1 && step !== 1)) return
    const [year, month] = monthKey.split('-').map(Number)
    const index = year * 12 + month - 1 + step
    const nextYear = Math.floor(index / 12)
    if (nextYear < 1970 || nextYear > 9999) return
    return this.changeMapMonth(`${nextYear}-${String(index % 12 + 1).padStart(2, '0')}`, revision)
  },

  onPickMapMonth(event: WechatMiniprogram.PickerChange) {
    const month = /^(\d{4}-(?:0[1-9]|1[0-2]))(?:-\d{2})?$/.exec(String(event.detail.value))?.[1]
    if (!month || month === this.data.monthKey) return
    return this.changeMapMonth(month, event.currentTarget.dataset.revision)
  },

  onReturnMapMonth(event: WechatMiniprogram.BaseEvent) {
    if (!this.data.returnMonthLabel) return
    return this.changeMapMonth(this.initialMonthKey, event.currentTarget.dataset.revision)
  },

  changeMapMonth(monthKey: string, revision: number) {
    const { monthRevision, mapOverviewRevision } = this.data
    if (!this.visible || this.unloaded || !this.data.monthKey || revision !== monthRevision ||
        this.storyNavigation?.getCurrent() || isOpeningMomentsContext()) return
    const latestMonthKey = todayKey().slice(0, 7)
    if (!isMapMonthKey(monthKey) || monthKey > latestMonthKey) return
    lightHaptic()
    this.stopActivePullDownRefresh()
    this.clearRestoredSelection()
    this.scrollRevision++
    this.chipScrollRevision++
    this.clearMapSnapshot({ monthKey, latestMonthKey, monthRevision: monthRevision + 1,
      showMonthFallback: false, returnMonthLabel: mapMonthReturnLabel(this.initialMonthKey, monthKey),
      loading: true, loadError: '', mapOverviewRevision: mapOverviewRevision + 1 })
    return this.refreshMap(undefined, true)
  },

  refresh(event?: WechatMiniprogram.BaseEvent) {
    if (event && (!this.visible || this.data.loading || !this.data.loadError ||
      event.currentTarget.dataset.mapRetryRevision !== this.data.mapRetryRevision)) return
    return this.refreshMap()
  },

  async refreshMap(isRetryCurrent?: () => boolean, force = Boolean(isRetryCurrent), returning = false) {
    if (this.unloaded) return
    const revision = ++this.refreshRevision
    const monthKey = this.data.monthKey
    const isCurrent = () => revision === this.refreshRevision && monthKey === this.data.monthKey && (!isRetryCurrent || isRetryCurrent())
    let scope = getMapScope()
    const retryRevision = this.revisitRetryRevision
    try {
      if (!isRetryCurrent) {
        this.clearOtherMapScope(scope)
        const supersedesRetry = retryRevision === this.revisitRevision
        if (supersedesRetry) this.revisitRevision++
        this.setData({
          loading: true, loadError: '',
          ...(this.data.showMonthFallback && todayKey().slice(0, 7) >= this.recapOriginMonthKey
            ? { showMonthFallback: false } : {}),
          ...(this.data.restoringPlace ? { storyRetryRevision: this.data.storyRetryRevision + 1 } : {}),
          ...(supersedesRetry ? { revisitState: 'failed' as const } : {}),
        })
        const state = await ensureCloudReadyState(isCurrent)
        if (!isCurrent()) return
        scope = getMapScope()
        this.clearOtherMapScope(scope)
        if (state === 'redirecting') return
        if (state === 'ready') this.restorePlacePreview(scope)
        if (state === 'offline' || !scope) {
          this.showMapRefreshError('暂时连不上')
          return
        }
      }
      // 返回或手动刷新需要自己的版本核对，旧重试可能是从另一站发起的。
      force ||= this.deletionNeedsRead
      this.deletionNeedsRead = false
      const membershipRead = this.membershipNeedsRead
      const session = captureCoupleWriteSession()
      const snapshot = await listMapPlaces({
        deferCoverUrls: true, force: force || membershipRead,
        ...(monthKey ? { month: monthKey } : {}),
        // 返页重新校验版本，避免复用离页前已经生成的响应。
        independent: !isRetryCurrent && (returning || retryRevision !== null || this.data.restoringPlace),
      })
      if (!isCurrent()) return
      if (!session.getCurrent() || scope !== getMapScope()) {
        this.clearOtherMapScope(getMapScope())
        return
      }
      if (membershipRead) this.membershipNeedsRead = false
      if (!isRetryCurrent && this.mapSnapshot === snapshot) {
        // 同版回包确认已展示的到访记录；预览中没有完整记录时仍需补读。
        if (this.data.restoringPlace) {
          this.setData({ restoringPlace: false, revisitState: 'idle' })
          this.clearRestoredSelection()
          if (this.data.revisitOpen && !this.data.revisit) void this.loadRevisit()
          const selected = this.data.selectedPlace
          const recovery = selected ? this.coverRecoveries?.get(selected.id) : undefined
          // 预览可能拍在旧故事读取未回包时；源页面已卸载，由当前页续查。
          if (selected && this.storyRevision === 0 && (this.data.storyState === 'loading' || recovery?.retry ||
            (this.data.storyState === 'idle' && !this.data.coverFailed && !selected.latestCover))) {
            void this.loadSelectedStory(selected, recovery)
          }
        } else if (this.data.revisitOpen && this.data.revisitState === 'failed') void this.loadRevisit()
        return
      }
      this.mapSnapshot = snapshot
      const { places: rawPlaces, unknownCityMomentCount = 0 } = snapshot
      const places = placeViewsWithLabels(rawPlaces)
      const cities = cityViews(snapshot.cities ?? [], places)
      const empty = places.length === 0
      const selection = this.restoredSelection
      const restored = selection === returnSelection && selection?.scope === scope && selection.isCurrent() ? selection : null
      const restoredSearch = this.displayedScope === scope ? undefined : restored?.search
      const requestedSearch = this.requestedPlaceSearch
      this.requestedPlaceSearch = ''
      const searchQuery = requestedSearch || (restoredSearch?.query ?? this.data.placeSearchQuery)
      const searchAddressOnly = restoredSearch?.addressOnly ?? this.data.placeSearchAddressOnly
      const exactMatches = requestedSearch ? places.filter(place => place.name === requestedSearch) : []
      const requestedPlace = this.requestedPlaceId || (exactMatches.length === 1 ? exactMatches[0].id : '')
      this.requestedPlaceId = ''
      const selectedPlaceId = this.data.selectedPlaceId || restored?.placeId || requestedPlace
      const matchedIndex = places.findIndex(place => place.id === selectedPlaceId)
      const mapOverview = matchedIndex < 0 || (this.data.selectedPlaceId ? this.data.mapOverview : (restored?.overview ?? !requestedPlace))
      const journeyEnabled = !empty && (this.data.selectedPlaceId ? this.data.journeyEnabled : !!restored?.journeyEnabled)
      const selectedIndex = Math.max(0, matchedIndex)
      const selectedPlace = places[selectedIndex] ?? null
      const placeChipSort = this.data.selectedPlaceId ? this.data.placeChipSort : (restored?.chipSort ?? this.data.placeChipSort)
      const rankedPlaceChips = rankPlaceChips(places, placeChipSort)
      const chipIndex = placeChipIndex(places, rankedPlaceChips, placeChipSort, selectedPlace?.id ?? '')
      const previousChipIndex = this.selectedPlaceChipIndex(this.data.selectedPlaceId)
      const revealSelection = matchedIndex >= 0 && (restored || requestedPlace || this.data.selectedChipId ||
        (!this.data.mapOverview && previousChipIndex !== chipIndex))
      this.legacyStories = null
      const previousRecoveries = this.displayedScope === scope ? this.coverRecoveries : null
      const recoveries = new Map<string, MapPlaceCoverRecovery>()
      if (previousRecoveries?.size) {
        for (const place of places) {
          if (place.id === selectedPlace?.id) continue
          const recovery = previousRecoveries.get(place.id)
          // 旧协议切回时先补查原文，再核对封面并复用回执。
          if (recovery && (!place.latestMomentId || sameMapPlaceCover(place, recovery.place))) {
            recoveries.set(place.id, recovery)
          }
        }
      }
      this.coverRecoveries = recoveries
      this.displayedScope = scope
      if (this.placeMembershipObservations?.size) {
        for (const place of places) {
          if (place.latestMomentId) {
            this.confirmPlaceMembership(place.id, [place.latestMomentId], revision, snapshot.timelineVersion)
          }
        }
      }
      const returnToRevisit = restored?.revisitOpen && !restored.preview && restored.placeId === selectedPlace?.id
      const revisitOpen = Boolean(returnToRevisit || (this.data.revisitOpen && selectedPlace?.id === this.data.selectedPlaceId))
      const scrollRevision = this.scrollRevision
      const previousPlace = this.data.selectedPlace
      const actionTargetChanged = selectedPlace?.id !== previousPlace?.id ||
        selectedPlace?.latestMomentId !== previousPlace?.latestMomentId || selectedPlace?.address !== previousPlace?.address
      const remembered = selectedPlace ? previousRecoveries?.get(selectedPlace.id) : undefined
      // A completed retry still owns the replacement URL after the active retry clears.
      const coverRecovery = previousPlace && selectedPlace?.id === previousPlace.id
        ? this.coverRetry ?? (previousPlace.latestMomentId && this.data.coverFailed
          ? rememberMapPlaceCoverFailure(previousPlace, previousPlace.latestCover, remembered)
          : remembered)
        : remembered
      // 即使强刷，同一张封面也要沿用已发起的重签和坏链校验。
      const reuseCoverRecovery = !force || coverRecovery?.retry === true
      const sameCover = reuseCoverRecovery && coverRecovery && sameMapPlaceCover(selectedPlace, coverRecovery.place)
      const keepCoverFailure = sameCover && coverRecovery.retry === false
      const legacyCover = reuseCoverRecovery && selectedPlace && !selectedPlace.latestMomentId &&
        selectedPlace.id === coverRecovery?.place.id ? coverRecovery : undefined
      const pendingCover = sameCover && coverRecovery?.retry ? coverRecovery : legacyCover
      const hideCover = pendingCover && (sameCover || pendingCover.failedUrls.includes(selectedPlace?.latestCover ?? ''))
      this.revisitRevision++
      this.allPlaces = places
      this.allCities = cities
      this.allRankedChips = rankedPlaceChips
      this.placeChipWindowLimit = MAP_CHIP_WINDOW_SIZE
      this.setData({
        restoringPlace: false, revisitOpen, revisit: revisitOpen ? this.data.revisit : null, revisitState: 'idle',
        loadError: '',
        empty,
        places: toViewPlaces(places), placeChipSort,
        rankedPlaceChips: places.length <= MAP_PLACE_FULL_THRESHOLD ? rankedPlaceChips : [],
        ...this.placeChipsWindow(places, placeChipSort, revealSelection ? chipIndex : 0),
        ...this.refreshPlaceSearch(places, cities, empty ? '' : searchQuery, !empty && searchAddressOnly, requestedSearch ? false : restoredSearch?.collapsed),
        ...(empty ? { placeSearchOpen: false, placeSearchCollapsedRevision: -1 } : {}),
        journeyEnabled,
        journeyPolyline: journeyEnabled && mapOverview ? buildJourneyPolyline(places, this.data.themeId) : [],
        ...(this.data.bookmark && selectedPlace?.id !== this.data.bookmark.source ? { bookmark: null } : {}),
        cities: empty ? [] : cities,
        placeCount: places.length,
        memoryCount: places.reduce((sum, place) => sum + place.momentCount, 0),
        cityCount: empty ? 0 : cities.length,
        unknownCityMomentCount,
        selectedPlaceId: selectedPlace?.id ?? '',
        movedMoments: this.movedMomentsAt(selectedPlace?.id ?? ''),
        placeActionRevision: this.data.placeActionRevision + Number(actionTargetChanged),
        selectedChipId: revealSelection ? `place-chip-${chipIndex}` : '',
        selectedPlace: selectedPlace && (keepCoverFailure || hideCover)
          ? { ...selectedPlace, latestCover: keepCoverFailure ? coverRecovery.failedUrls[0] ?? '' : '' }
          : selectedPlace,
        mapOverview,
        coverAttempt: this.data.coverAttempt + 1,
        coverFailed: Boolean(keepCoverFailure),
        ...(keepCoverFailure ? { storyState: 'idle' as const } : {}),
      }, returnToRevisit ? () => {
        if (!this.visible || scrollRevision !== this.scrollRevision || !restored?.isCurrent() ||
          scope !== getMapScope() || !this.data.revisitOpen || this.data.selectedPlaceId !== restored.placeId) return
        wx.pageScrollTo({ selector: '#footprint-revisit', duration: 0 })
      } : undefined)
      this.clearRestoredSelection()
      if (keepCoverFailure) {
        this.storyRevision++
        this.coverRetry = undefined
        recoveries.set(coverRecovery.place.id, coverRecovery)
      } else void this.loadSelectedStory(selectedPlace, pendingCover)
      if (revisitOpen) {
        const revisit = this.loadRevisit()
        if (force) {
          // The remaining wait belongs to this site's panel. Other sites can recover independently.
          if (!isRetryCurrent) this.setData({ loading: false })
          await revisit
        }
      }
    } catch (err) {
      if (isRetryCurrent || !isCurrent()) return
      this.clearOtherMapScope(getMapScope())
      if (scope !== getMapScope()) return
      const msg = err instanceof Error ? err.message : '加载失败'
      this.showMapRefreshError(msg)
    } finally {
      if (!isRetryCurrent && revision === this.refreshRevision && this.data.loading) this.setData({ loading: false })
    }
  },

  showMapRefreshError(loadError: string) {
    if (this.visitReturn?.scrollRevision !== undefined) this.visitReturn = null
    const mapRetryRevision = this.data.mapRetryRevision + 1
    if (this.data.revisitOpen) {
      // 保留旧到访供回看，当前面板可重试统计和本站记录。
      this.revisitRevision++
      this.setData({ loadError, mapRetryRevision, revisitState: 'failed', revisitAttempt: this.data.revisitAttempt + 1 })
    } else this.setData({ loadError, mapRetryRevision })
  },

  selectedPlaceChipIndex(placeId: string) {
    const places = this.fullPlaces()
    const ranked = this.allRankedChips.length === places.length ? this.allRankedChips : this.data.rankedPlaceChips
    return placeChipIndex(places, ranked, this.data.placeChipSort, placeId)
  },

  onSortPlaceChips(event: WechatMiniprogram.BaseEvent) {
    const { sort, monthRevision } = event.currentTarget.dataset
    const places = this.fullPlaces()
    const { placeChipSort, selectedPlaceId, selectedChipId, mapOverview } = this.data
    if (!this.visible || this.displayedScope !== getMapScope() || monthRevision !== this.data.monthRevision ||
      places.length < 2 || (sort !== 'recent' && sort !== 'count') || sort === placeChipSort) return
    lightHaptic()
    const rankedPlaceChips = rankPlaceChips(places, sort)
    this.allRankedChips = rankedPlaceChips
    const index = placeChipIndex(places, rankedPlaceChips, sort, selectedPlaceId)
    this.placeChipWindowLimit = MAP_CHIP_WINDOW_SIZE
    this.chipScrollRevision++
    this.setData({
      placeChipSort: sort,
      rankedPlaceChips: places.length <= MAP_PLACE_FULL_THRESHOLD ? rankedPlaceChips : [],
      ...this.placeChipsWindow(places, sort, index),
      selectedChipId: index >= 0 && (!mapOverview || selectedChipId) ? `place-chip-${index}` : '',
    })
  },

  onLoadMorePlaceChips(event?: WechatMiniprogram.BaseEvent) {
    const monthRevision = event?.currentTarget?.dataset?.monthRevision
    if (monthRevision !== undefined && monthRevision !== this.data.monthRevision) return
    if (!this.visible || !this.data.placeChipsHasMore || this.displayedScope !== getMapScope()) return
    const source = this.chipSource()
    const start = this.data.placeChips?.length ?? 0
    if (start >= source.length) {
      this.setData({ placeChipsHasMore: false })
      return
    }
    const nextLimit = Math.min(source.length, start + MAP_CHIP_WINDOW_SIZE)
    this.placeChipWindowLimit = nextLimit
    const patch: Record<string, unknown> = { placeChipsHasMore: nextLimit < source.length }
    source.slice(start, nextLimit).forEach((chip, offset) => {
      patch[`placeChips[${start + offset}]`] = chip
    })
    this.setData(patch)
  },

  onToggleJourney(event: WechatMiniprogram.BaseEvent) {
    const scope = getMapScope()
    const { mapOverview, mapOverviewRevision, journeyPolyline, themeId } = this.data
    if (!this.visible || !scope || scope !== this.displayedScope || !mapOverview || !this.isCurrentPlaceAction() ||
      event.currentTarget.dataset.mapOverviewRevision !== mapOverviewRevision) return
    tapLight()
    const polyline = journeyPolyline.length ? [] : buildJourneyPolyline(this.fullPlaces(), themeId)
    if (!journeyPolyline.length && !polyline.length) {
      wx.showToast({ title: '再多走一个地方就能连成旅途啦', icon: 'none' })
      return
    }
    this.setData({ journeyEnabled: !!polyline.length, journeyPolyline: polyline })
  },

  stepStation(event: WechatMiniprogram.BaseEvent) {
    const { selectedPlaceId } = this.data
    if (!this.visible || !this.isCurrentPlaceAction(event) || getMapScope() !== this.displayedScope) return
    const { city, step, mapOverviewRevision } = event.currentTarget.dataset
    if (Number(mapOverviewRevision) !== this.data.mapOverviewRevision || (city && city !== this.data.activeCity?.name)) return
    const searchMatches = this.allPlaceSearchResults.length ? this.allPlaceSearchResults : this.data.placeSearchResults
    const stops = journeyStops(this.fullPlaces()).filter(stop => !city || searchMatches.some(row => row.id === stop.id))
    if (!stops.length || Math.abs(Number(step)) !== 1) return
    const current = stops.findIndex(stop => stop.id === selectedPlaceId)
    const index = current < 0 ? (Number(step) > 0 ? 0 : stops.length - 1) : (current + Number(step) + stops.length) % stops.length
    this.selectPlace(stops[index].id, true)
  },

  selectPlace(placeId: string, revealChip = false) {
    if (!this.visible || getMapScope() !== this.displayedScope || !this.isCurrentPlaceAction()) return
    const places = this.fullPlaces()
    const selectedIndex = places.findIndex(place => place.id === placeId)
    if (selectedIndex < 0) return
    const scrollRevision = ++this.chipScrollRevision
    const chipIndex = this.selectedPlaceChipIndex(placeId)
    const selectedChipId = revealChip ? `place-chip-${chipIndex}` : ''
    const chipWindow = Boolean(this.data.placeChips && chipIndex >= this.data.placeChips.length)
      ? this.placeChipsWindow(places, this.data.placeChipSort, chipIndex)
      : {}
    if (this.data.selectedPlaceId === placeId) {
      if (selectedChipId && this.data.selectedChipId === selectedChipId) {
        // Let the view clear the old target before asking it to scroll to the same chip.
        this.setData({ ...chipWindow, mapOverview: false, journeyPolyline: [], selectedChipId: '', mapOverviewRevision: this.data.mapOverviewRevision + 1 }, () => {
          if (this.unloaded || scrollRevision !== this.chipScrollRevision || this.data.mapOverview ||
            this.data.selectedPlaceId !== placeId || getMapScope() !== this.displayedScope) return
          const index = this.selectedPlaceChipIndex(placeId)
          if (index >= 0) this.setData({ selectedChipId: `place-chip-${index}` })
        })
      } else if (this.data.mapOverview || this.data.selectedChipId !== selectedChipId || Object.keys(chipWindow).length) {
        this.setData({ ...chipWindow, mapOverview: false, journeyPolyline: [], selectedChipId, mapOverviewRevision: this.data.mapOverviewRevision + 1 })
      } else this.setData({ mapOverviewRevision: this.data.mapOverviewRevision + 1 })
      if (this.data.storyState === 'failed') this.onRetryStory()
      else if (this.data.coverFailed) this.onRetryCover()
      return
    }
    lightHaptic()
    this.scrollRevision++
    this.closeTravelMedia()
    const selectedPlace = places[selectedIndex]
    const remembered = this.coverRecoveries?.get(placeId)
    const recovery = remembered && (!selectedPlace.latestMomentId || sameMapPlaceCover(selectedPlace, remembered.place))
      ? remembered : undefined
    this.revisitRevision++
    this.setData({
      revisitOpen: false, revisit: null, revisitState: 'idle',
      selectedPlaceId: placeId, bookmark: null,
      movedMoments: this.movedMomentsAt(placeId),
      placeActionRevision: this.data.placeActionRevision + 1,
      ...chipWindow,
      selectedChipId,
      selectedPlace: recovery && (selectedPlace.latestMomentId || recovery.failedUrls.includes(selectedPlace.latestCover))
        ? { ...selectedPlace, latestCover: '' } : selectedPlace,
      mapOverview: false,
      journeyPolyline: [],
      coverAttempt: this.data.coverAttempt + 1,
      coverFailed: false,
    })
    void this.loadSelectedStory(selectedPlace, recovery)
  },

  onCoverLoad(event: WechatMiniprogram.BaseEvent) {
    const attempt = Number(event.currentTarget.dataset.coverAttempt)
    if (this.unloaded || this.data.revisitOpen || this.data.coverFailed || !this.isCurrentPlaceAction(event) ||
      !this.data.selectedPlace?.latestCover || getMapScope() !== this.displayedScope ||
      attempt !== this.data.coverAttempt || attempt === this.data.loadedCoverAttempt) return
    this.setData({ loadedCoverAttempt: attempt })
  },

  onCoverError(event: WechatMiniprogram.BaseEvent) {
    const place = this.data.selectedPlace
    if (this.unloaded || this.data.revisitOpen || !this.isCurrentPlaceAction(event) ||
      !place?.latestCover || getMapScope() !== this.displayedScope ||
      Number(event.currentTarget.dataset.coverAttempt) !== this.data.coverAttempt) return
    const recoveries = this.coverRecoveries ?? (this.coverRecoveries = new Map())
    recoveries.set(place.id, rememberMapPlaceCoverFailure(place, place.latestCover, recoveries.get(place.id)))
    this.setData({ coverFailed: true })
  },

  isCurrentPlaceAction(event?: WechatMiniprogram.BaseEvent) {
    return (!this.data.restoringPlace || this.restoredSelection?.isCurrent() === true) &&
      (!event || Number(event.currentTarget.dataset.placeActionRevision) === this.data.placeActionRevision)
  },

  onRetryCover(event?: WechatMiniprogram.BaseEvent) {
    if (event && (!this.isCurrentPlaceAction(event) ||
      Number(event.currentTarget.dataset.coverAttempt) !== this.data.coverAttempt)) return
    const place = this.data.selectedPlace
    if (this.unloaded || !place || !this.data.coverFailed || getMapScope() !== this.displayedScope) return
    this.setData({
      selectedPlace: { ...place, latestCover: '' },
      coverAttempt: this.data.coverAttempt + 1,
      coverFailed: false,
    })
    const recovery = rememberMapPlaceCoverFailure(place, place.latestCover, this.coverRecoveries?.get(place.id))
    void this.loadSelectedStory(place, { ...recovery, retry: true })
  },

  onRetryStoryRestore(event: WechatMiniprogram.BaseEvent) {
    if (!this.visible || !this.data.restoringPlace || this.data.loading || !this.data.loadError ||
      getMapScope() !== this.displayedScope || !this.isCurrentPlaceAction(event) ||
      Number(event.currentTarget.dataset.storyRetryRevision) !== this.data.storyRetryRevision) return
    return this.refresh()
  },

  onRetryStory(event?: WechatMiniprogram.BaseEvent) {
    if (event && (!this.isCurrentPlaceAction(event) ||
      Number(event.currentTarget.dataset.storyRetryRevision) !== this.data.storyRetryRevision)) return
    const place = this.data.selectedPlace
    if (this.unloaded || !this.visible || !place || this.data.storyState !== 'failed' || getMapScope() !== this.displayedScope) return
    void this.loadSelectedStory(place, this.coverRetry)
  },

  getLegacyStory(place: MapPlace): Promise<MapPlace> {
    // 同一批足迹复用补查中的请求和已确认的空结果，失败后可重试。
    const stories = this.legacyStories ?? (this.legacyStories = new Map())
    const existing = stories.get(place.id)
    if (existing) return existing
    const scope = this.displayedScope
    const isCurrent = () => !this.unloaded && this.legacyStories === stories && scope === getMapScope()
    const request = getMapPlaceStory(place, isCurrent).catch(error => {
      stories.delete(place.id)
      throw error
    })
    stories.set(place.id, request)
    return request
  },

  async loadSelectedStory(place: PlaceVO | null, recovery?: MapPlaceCoverRecovery) {
    const revision = ++this.storyRevision
    this.coverRetry = recovery
    if (this.unloaded) return
    if (!place) {
      this.setData({ storyState: 'idle' })
      return
    }
    const needsStory = !place.latestMomentId
    // 在当前快照中按地点保留错误和重签结果，切站时只更新当前卡片。
    if (recovery) {
      const recoveries = this.coverRecoveries ?? (this.coverRecoveries = new Map())
      recoveries.set(place.id, recovery)
    }
    const recoveries = this.coverRecoveries
    this.setData({ storyState: needsStory ? 'loading' : 'idle' })
    const scope = this.displayedScope
    let selected = place
    const isCurrent = () => {
      const current = this.data.selectedPlace
      return !this.unloaded && this.isCurrentPlaceAction() && revision === this.storyRevision && scope === getMapScope() &&
        current?.id === selected.id && current.latestMomentId === selected.latestMomentId
    }

    let preserveRecovery = false
    try {
      const story = await (needsStory
        ? this.getLegacyStory(place).then(result => {
          if (isCurrent()) this.setData({ storyState: 'idle' })
          return result
        }, () => {
          if (isCurrent()) this.setData({ storyState: 'failed', storyRetryRevision: this.data.storyRetryRevision + 1 })
          preserveRecovery = Boolean(recovery)
          return place
        })
        : getSelectedMapPlaceStory(place, recovery?.retry === true))
      // 补查失败时仍无法确认新版原文的封面，留给最近回忆重试继续核对。
      if (!isCurrent() || preserveRecovery) return
      const matchingRecovery = recovery && (place === recovery.place || sameMapPlaceCover(story, recovery.place))
        ? recovery : undefined
      if (!matchingRecovery) recoveries?.delete(place.id)
      const keepFailure = matchingRecovery?.retry === false
      const retry = matchingRecovery?.retry === true
      if (story !== place || keepFailure) {
        selected = story === place ? place : toPlaceVO(story)
        const coverChanged = place.latestCover !== selected.latestCover || place.latestMomentId !== selected.latestMomentId
        this.setData({
          selectedPlace: keepFailure ? { ...selected, latestCover: matchingRecovery.failedUrls[0] ?? '' }
            : retry ? { ...selected, latestCover: '' } : selected,
          placeActionRevision: this.data.placeActionRevision + Number(place.latestMomentId !== selected.latestMomentId),
          ...(coverChanged ? { coverAttempt: this.data.coverAttempt + 1 } : {}),
          ...(coverChanged || keepFailure ? { coverFailed: keepFailure } : {}),
        })
      }
      if (keepFailure || (!retry && selected.latestCover)) return
      const pending = matchingRecovery?.pending ?? resolveMapPlaceCover(selected, retry ? matchingRecovery.failedUrls : undefined)
      const activeRetry = retry ? { ...matchingRecovery, place: story, pending } : undefined
      this.coverRetry = activeRetry
      if (activeRetry) recoveries?.set(place.id, activeRetry)
      const url = await pending
      if (isCurrent()) {
        if (url) this.setData({
          selectedPlace: { ...selected, latestCover: url },
          coverAttempt: this.data.coverAttempt + 1,
          coverFailed: false,
        })
      }
    } catch {
      if (isCurrent()) {
        const failed = recoveries?.get(place.id)
        if (failed) recoveries?.set(place.id, { place: failed.place, failedUrls: failed.failedUrls, retry: false })
        this.setData({ coverFailed: true })
      }
    } finally {
      if (revision === this.storyRevision && !preserveRecovery) this.coverRetry = undefined
    }
  },

  onToggleRevisit(event?: WechatMiniprogram.BaseEvent) {
    if (!this.isCurrentPlaceAction(event) || !this.data.selectedPlace || !this.visible || getMapScope() !== this.displayedScope) return
    if (this.data.stationMenuOpen && !this.data.revisitOpen && !this.data.mapOverview) return this.showSelectedPlaceRevisit()
    if (this.data.revisitOpen) {
      this.revisitRevision++
      this.scrollRevision++
      this.setData({ revisitOpen: false, revisit: null, revisitState: 'idle', placeActionRevision: this.data.placeActionRevision + 1 })
      return
    }
    return this.openRevisit()
  },

  openRevisit(afterRender?: () => void) {
    const opening = !this.data.revisitOpen
    this.setData({ revisitOpen: true, placeActionRevision: this.data.placeActionRevision + Number(opening) }, afterRender)
    if (opening) return this.loadRevisit()
  },

  onOpenMapStory(event: WechatMiniprogram.BaseEvent) {
    const { selectedPlace, mapOverview, mapOverviewRevision, restoringPlace, storyState } = this.data
    if (!selectedPlace?.latestMomentId || mapOverview || restoringPlace || storyState !== 'idle' ||
      !this.isCurrentPlaceAction(event) || Number(event.currentTarget.dataset.mapOverviewRevision) !== mapOverviewRevision) return
    this.openStoryMoment(selectedPlace.latestMomentId, selectedPlace.id)
  },

  showSelectedPlaceRevisit() {
    const scope = getMapScope()
    const { selectedPlaceId, mapOverview } = this.data
    if (!this.visible || !selectedPlaceId || mapOverview || !scope || scope !== this.displayedScope) return
    const session = captureCoupleWriteSession()
    const revision = ++this.scrollRevision
    return this.openRevisit(() => {
      if (!this.visible || revision !== this.scrollRevision || !session.getCurrent() || scope !== getMapScope() ||
        selectedPlaceId !== this.data.selectedPlaceId || this.data.mapOverview || !this.data.revisitOpen) return
      wx.pageScrollTo({ selector: '#footprint-revisit', duration: 0 })
    })
  },

  onBackToFootprintMap(event: WechatMiniprogram.BaseEvent) {
    const scope = getMapScope()
    const { selectedPlaceId, revisitOpen, mapOverview, mapOverviewRevision } = this.data
    if (!this.visible || !selectedPlaceId || (!revisitOpen && mapOverview) || !scope || scope !== this.displayedScope ||
      !this.isCurrentPlaceAction(event) || Number(event.currentTarget.dataset.mapOverviewRevision) !== mapOverviewRevision) return
    this.scrollRevision++
    wx.pageScrollTo({ selector: '#footprint-map-card', duration: 0 })
  },

  async onRetryRevisit(event?: WechatMiniprogram.BaseEvent) {
    if (!this.visible || !this.isCurrentPlaceAction(event) ||
      (event && Number(event.currentTarget.dataset.revisitAttempt) !== this.data.revisitAttempt)) return
    const { selectedPlaceId, revisitOpen, revisitState, loading } = this.data
    const scope = this.displayedScope
    if (this.unloaded || loading || !selectedPlaceId || !revisitOpen || revisitState !== 'failed' ||
      !scope || scope !== getMapScope()) return

    const revision = ++this.revisitRevision
    const isCurrent = () => !this.unloaded && revision === this.revisitRevision &&
      scope === getMapScope() && this.data.revisitOpen && this.data.selectedPlaceId === selectedPlaceId
    this.revisitRetryRevision = revision
    this.setData({ revisitState: 'loading', revisitAttempt: this.data.revisitAttempt + 1 })
    try {
      await this.refreshMap(isCurrent)
      // A successful refresh replaces this attempt before loading visits with the new count.
      if (isCurrent()) this.setData({ revisitState: 'failed' })
    } finally {
      if (this.revisitRetryRevision === revision) this.revisitRetryRevision = null
    }
  },

  async loadRevisit() {
    const place = this.data.selectedPlace
    const scope = this.displayedScope
    if (!place || this.unloaded || !scope || scope !== getMapScope() ||
      (this.data.restoringPlace && this.data.loading) || !this.data.revisitOpen || this.data.revisitState === 'loading') return
    const revision = ++this.revisitRevision
    const refreshRevision = this.refreshRevision
    const session = captureCoupleWriteSession()
    const isCurrent = () => !this.unloaded && revision === this.revisitRevision && Boolean(session.getCurrent()) &&
      scope === getMapScope() && this.data.selectedPlaceId === place.id
    this.setData({ revisitState: 'loading', revisitAttempt: this.data.revisitAttempt + 1 })
    try {
      if (!this.mapSnapshot) throw new Error('无法确认足迹版本')
      const { mapProtocol, timelineVersion, cachedDate } = this.mapSnapshot
      let first: Visit
      let recent: Visit[]
      const monthKey = this.data.monthKey
      if (mapProtocol === undefined) {
        const visits = await findLegacyPlaceVisits(place, isCurrent, monthKey)
        if (!visits || !isCurrent()) return
        if (timelineVersion !== undefined) await assertMapTimelineVersion(timelineVersion, cachedDate)
        first = toVisit(visits.first)
        recent = visits.preview.map(toVisit)
      } else {
        if (mapProtocol !== MAP_PROTOCOL || timelineVersion === undefined) throw new Error('无法确认足迹版本')
        const visits = await listMapPlaceVisits(place.id, timelineVersion, monthKey || undefined)
        if (!isCurrent()) return
        const { recent: preview, first: oldest, total } = visits
        if ((monthKey && (visits.month !== monthKey || !oldest?.momentDate.startsWith(`${monthKey}-`) ||
            preview.some(visit => !visit.momentDate.startsWith(`${monthKey}-`)))) ||
          visits.timelineVersion !== timelineVersion || total !== place.momentCount || !oldest ||
          preview.length !== Math.min(total, VISIT_PREVIEW_SIZE) || !preview[0]?.id ||
          (place.latestMomentId && preview[0].id !== place.latestMomentId) ||
          (preview.some(visit => visit.id === oldest.id) !== (total <= VISIT_PREVIEW_SIZE))) {
          throw new Error('未能确认本站的完整到访记录')
        }
        first = { id: oldest.id, date: formatPlaceDate(oldest.momentDate), content: oldest.content }
        recent = preview.map(({ id, momentDate, content }) => ({ id, date: formatPlaceDate(momentDate), content }))
      }
      if (!isCurrent()) return
      const latest = recent[0]
      const records = recent.filter(visit => visit.id !== first.id && visit.id !== latest.id)
      this.confirmPlaceMembership(place.id, [first.id, ...recent.map(visit => visit.id)], refreshRevision, timelineVersion)
      const returningToVisit = this.visitReturn?.scrollRevision !== undefined
      this.setData({ revisit: { first, latest, records }, revisitState: 'idle', movedMoments: this.movedMomentsAt(place.id) },
        returningToVisit ? () => this.restoreVisitReturn() : undefined)
    } catch {
      if (isCurrent()) {
        if (this.visitReturn?.scrollRevision !== undefined) this.visitReturn = null
        this.setData({ revisitState: 'failed' })
      }
    }
  },

  visitRowAnchor(id: string) {
    const { revisit, deletedMoments, movedMoments } = this.data
    if (!revisit || deletedMoments[id] || movedMoments[id]) return ''
    if (revisit.first.id === id) return 'footprint-visit-first'
    if (revisit.latest.id === id) return 'footprint-visit-latest'
    const index = revisit.records.findIndex(visit => visit.id === id)
    return index < 0 ? '' : `footprint-visit-${index}`
  },

  restoreVisitReturn() {
    const target = this.visitReturn
    if (!target || target.scrollRevision === undefined || !this.visible || this.data.revisitState === 'loading') return
    this.visitReturn = null
    if (!target.confirmed || !target.isCurrent() || target.scrollRevision !== this.scrollRevision ||
        !this.data.revisitOpen || this.data.revisitState !== 'idle' || this.data.selectedPlaceId !== target.placeId) return
    const anchor = this.visitRowAnchor(target.id)
    if (!anchor || anchor === target.anchor) return
    wx.nextTick(() => {
      if (this.visible && target.isCurrent() && target.scrollRevision === this.scrollRevision &&
          this.data.revisitOpen && this.data.revisitState === 'idle' && this.data.selectedPlaceId === target.placeId &&
          this.visitRowAnchor(target.id) === anchor) {
        wx.pageScrollTo({ selector: `#${anchor}`, duration: 0 })
      }
    })
  },

  onOpenVisit(event: WechatMiniprogram.BaseEvent) {
    if (!this.isCurrentPlaceAction(event) || (this.data.restoringPlace && this.data.loading)) return
    const { id, placeId } = event.currentTarget.dataset
    const { revisit, selectedPlaceId, selectedPlace, revisitOpen, revisitState } = this.data
    if (typeof id !== 'string' || !id || !revisitOpen || placeId !== selectedPlaceId ||
      (revisit && revisitState !== 'idle')) return
    const visible = revisit
      ? id === revisit.first.id || id === revisit.latest.id || revisit.records.some(visit => visit.id === id)
      : id === selectedPlace?.latestMomentId
    if (visible) this.openStoryMoment(id, selectedPlaceId, this.visitRowAnchor(id))
  },

  onCopyPlaceAddress(event: WechatMiniprogram.BaseEvent) {
    const address = this.data.selectedPlace?.address
    const scope = getMapScope()
    const isCurrent = () => this.visible && scope && scope === this.displayedScope && scope === getMapScope() &&
      !this.data.restoringPlace && this.isCurrentPlaceAction(event) &&
      Number(event.currentTarget.dataset.mapOverviewRevision) === this.data.mapOverviewRevision
    if (!address || !isCurrent()) return

    const session = captureCoupleWriteSession()
    const attempt = Symbol()
    this.clipboardAttempt = attempt
    const finish = (failed: boolean) => {
      if (this.clipboardAttempt !== attempt) return
      this.clipboardAttempt = null
      if (failed && session.getCurrent() && isCurrent()) wx.showToast({ title: '未能复制地址，请重试', icon: 'none' })
    }
    try {
      wx.setClipboardData({
        data: address,
        success: () => finish(false),
        fail: () => finish(true),
        complete: result => finish(result?.errMsg?.startsWith('setClipboardData:fail') === true),
      })
    } catch {
      finish(true)
    }
  },

  onOpenPlaceLocation(event: WechatMiniprogram.BaseEvent) {
    const { selectedPlace, restoringPlace, loading } = this.data
    const { source, mapRevision } = event.currentTarget.dataset
    const fromRevisit = source === 'revisit' || (source === undefined && (mapRevision === undefined || mapRevision === ''))
    const scope = getMapScope()
    const isCurrentAction = () => this.isCurrentPlaceAction(event) && (fromRevisit
      ? this.data.revisitOpen
      : (source === undefined || source === 'overview') && !this.data.revisitOpen && !this.data.mapOverview && Number(mapRevision) === this.data.mapOverviewRevision)
    if (!this.visible || !scope || scope !== this.displayedScope || !isCurrentAction() ||
      !selectedPlace || (restoringPlace && loading) ||
      this.locationNavigation?.getCurrent() || this.storyNavigation?.getCurrent() || isOpeningMomentsContext()) return

    const { latitude, longitude, name, address } = selectedPlace
    if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
      !Number.isFinite(longitude) || Math.abs(longitude) > 180) return
    const navigation = captureCoupleWriteSession()
    this.locationNavigation = navigation
    const finish = (failed: boolean) => {
      if (this.locationNavigation !== navigation) return
      this.locationNavigation = null
      if (failed && this.visible && navigation.getCurrent() && scope === getMapScope() && isCurrentAction()) {
        wx.showToast({ title: '未能打开微信地图，请重试', icon: 'none' })
      }
    }
    try {
      wx.openLocation({
        latitude, longitude, name, address, scale: 16,
        success: () => finish(false),
        fail: () => finish(true),
        complete: result => finish(result?.errMsg !== 'openLocation:ok'),
      })
    } catch {
      finish(true)
    }
  },

  onPlaceSearchInput(event: WechatMiniprogram.Input) {
    const query = event.detail.value
    this.updatePlaceSearch(query.trim() ? query : '')
  },

  onClearPlaceSearch(event: WechatMiniprogram.BaseEvent) {
    if (!this.data.placeSearchQuery || event.currentTarget.dataset.searchRevision !== this.data.placeSearchRevision) return
    this.updatePlaceSearch('')
  },

  updatePlaceSearch(query: string) {
    if (!this.visible || this.data.empty || getMapScope() !== this.displayedScope) return
    this.scrollRevision++
    const allResults = findPlaces(this.fullPlaces(), query)
    this.allPlaceSearchResults = allResults
    this.placeSearchWindowLimit = MAP_SEARCH_RESULT_WINDOW
    const placeSearchResults = allResults.slice(0, this.placeSearchWindowLimit)
    this.setData({
      placeSearchOpen: true,
      activeCity: null,
      placeSearchQuery: query, placeSearchResults,
      placeSearchTotal: allResults.length,
      placeSearchHasMore: allResults.length > placeSearchResults.length,
      placeSearchAddressOnly: false,
      placeSearchRevision: this.data.placeSearchRevision + 1,
    })
  },

  onShowMorePlaceSearchResults(event: WechatMiniprogram.BaseEvent) {
    if (!this.visible || !this.data.placeSearchHasMore || getMapScope() !== this.displayedScope ||
      event.currentTarget.dataset.searchRevision !== this.data.placeSearchRevision) return
    const start = this.data.placeSearchResults.length
    const nextLimit = Math.min(this.allPlaceSearchResults.length, start + MAP_SEARCH_RESULT_WINDOW)
    this.placeSearchWindowLimit = nextLimit
    const patch: Record<string, unknown> = { placeSearchHasMore: nextLimit < this.allPlaceSearchResults.length }
    this.allPlaceSearchResults.slice(start, nextLimit).forEach((item, offset) => {
      patch[`placeSearchResults[${start + offset}]`] = item
    })
    this.setData(patch)
  },

  onOpenPassport() {
    const { placeCount, memoryCount } = this.data
    const cities = this.fullCities()
    const places = this.fullPlaces()
    if (!this.visible || !cities.length || getMapScope() !== this.displayedScope) return
    const passportCities = passportCityViews(cities, places)
    const key = this.data.monthKey
    const months = 'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(' ')
    const passportPeriod = key ? months[Number(key.slice(5)) - 1] + ' ' + key.slice(0, 4) + ' · TRAVEL PASSPORT' : 'OUR JOURNEYS'
    if (key) passportCities.forEach(city => { city.firstDate = '' })
    const passportSummary = `${key ? '本月到访' : '走过'} ${cities.length} 座城 · ${placeCount} 处足迹 · ${memoryCount} 篇故事`
    lightHaptic()
    this.setData({ passportOpen: true, passportCities, passportSummary, passportPeriod })
  },

  onClosePassport() { this.setData({ passportOpen: false }) },

  onSavePassport() {
    if (!this.data.passportOpen || !this.visible || getMapScope() !== this.displayedScope) return
    lightHaptic()
    const { me, partner } = getRelationshipMembers()
    this.setData({ passportOpen: false, passportPostcardOpen: true,
      passportYouName: me.nickname?.trim() || '', passportThemName: partner?.nickname?.trim() || '',
      sheetAttempt: openCuratedSheet(this, () => this.onCloseTravelPostcard()) })
  },

  onPassportCity(event: WechatMiniprogram.BaseEvent) {
    if (this.data.passportOpen) this.onFindCityPlaces(event, true)
  },

  onFindCityPlaces(event: WechatMiniprogram.BaseEvent, fromPassport = false) {
    const scope = getMapScope()
    if (!this.visible || !scope || scope !== this.displayedScope) return
    const city = this.fullCities().find(item => item.name === event.currentTarget.dataset.city)
    if (!city || (!fromPassport && !city.addressStationCount)) return
    if (fromPassport) lightHaptic()
    const places = this.fullPlaces()
    const allResults = findPlaces(places, city.name, true)
    this.allPlaceSearchResults = allResults
    this.placeSearchWindowLimit = MAP_SEARCH_RESULT_WINDOW
    const results = allResults.slice(0, this.placeSearchWindowLimit)
    const revision = ++this.scrollRevision
    this.setData({
      ...(fromPassport ? { passportOpen: false, placeSearchOpen: true } : {}),
      activeCity: cityBoardingPass(city, places),
      placeSearchQuery: city.name, placeSearchResults: results,
      placeSearchTotal: allResults.length,
      placeSearchHasMore: allResults.length > results.length,
      placeSearchAddressOnly: true,
      placeSearchRevision: this.data.placeSearchRevision + 1,
    }, () => {
      if (!this.visible || revision !== this.scrollRevision || scope !== getMapScope()) return
      wx.pageScrollTo({ selector: '#footprint-place-search', duration: 0 })
    })
  },

  onBackToPlaceSearch(event: WechatMiniprogram.BaseEvent) {
    const { placeSearchQuery, placeSearchRevision, placeSearchResults, placeSearchAddressOnly } = this.data
    const collapsed = this.isPlaceSearchCollapsed()
    if (!this.visible || getMapScope() !== this.displayedScope || !this.isCurrentPlaceAction(event) ||
      !(placeSearchResults.length || (collapsed && placeSearchQuery)) ||
      event.currentTarget.dataset.searchRevision !== placeSearchRevision) return
    const revision = ++this.scrollRevision
    const scrollToSearch = () => {
      if (this.visible && revision === this.scrollRevision) {
        wx.pageScrollTo({ selector: '#footprint-place-search', duration: 0 })
      }
    }
    if (collapsed) {
      const allResults = findPlaces(this.fullPlaces(), placeSearchQuery, placeSearchAddressOnly)
      this.allPlaceSearchResults = allResults
      this.placeSearchWindowLimit = MAP_SEARCH_RESULT_WINDOW
      const windowed = allResults.slice(0, this.placeSearchWindowLimit)
      this.setData({ placeSearchCollapsedRevision: -1,
        placeSearchResults: windowed,
        placeSearchTotal: allResults.length,
        placeSearchHasMore: allResults.length > windowed.length }, scrollToSearch)
    } else {
      scrollToSearch()
    }
  },

  currentPlaceSearchResult(event: WechatMiniprogram.BaseEvent) {
    const scope = getMapScope()
    const { id, searchRevision } = event.currentTarget.dataset
    if (!this.visible || !scope || scope !== this.displayedScope || !this.isCurrentPlaceAction() ||
      searchRevision !== this.data.placeSearchRevision) return undefined
    return this.data.placeSearchResults.find(place => place.id === id)
  },

  onPickPlaceSearchResult(event: WechatMiniprogram.BaseEvent) {
    const result = this.currentPlaceSearchResult(event)
    if (!result) return
    const { id } = result
    const scope = getMapScope()
    this.selectPlace(id, true)
    const revision = ++this.scrollRevision
    wx.nextTick(() => {
      if (!this.visible || revision !== this.scrollRevision || scope !== getMapScope() || this.data.selectedPlaceId !== id) return
      wx.pageScrollTo({ selector: '#footprint-place-story', duration: 0 })
    })
  },

  onOpenPlaceSearchMemories(event: WechatMiniprogram.BaseEvent) {
    const result = this.currentPlaceSearchResult(event)
    if (!result || result.momentCount <= 1 || !this.isCurrentPlaceAction(event) ||
      isOpeningMomentsContext() || this.storyNavigation?.getCurrent()) return
    this.selectPlace(result.id, true)
    if (this.data.selectedPlaceId === result.id) this.onOpenPlace()
  },

  onOpenPlaceSearchPhotos(event: WechatMiniprogram.BaseEvent) {
    const result = this.currentPlaceSearchResult(event)
    if (!result || !this.isCurrentPlaceAction(event) || isOpeningMomentsContext() || this.storyNavigation?.getCurrent()) return
    this.selectPlace(result.id, true)
    if (this.data.selectedPlaceId === result.id) this.onOpenPlace(undefined, 'image')
  },

  onOpenPlaceSearchRevisit(event: WechatMiniprogram.BaseEvent) {
    const result = this.currentPlaceSearchResult(event)
    if (!result || result.momentCount <= 1 || !this.isCurrentPlaceAction(event) ||
      isOpeningMomentsContext() || this.storyNavigation?.getCurrent()) return
    this.selectPlace(result.id, true)
    if (this.data.selectedPlaceId === result.id) return this.showSelectedPlaceRevisit()
  },

  onOpenPlaceSearchStory(event: WechatMiniprogram.BaseEvent) {
    const result = this.currentPlaceSearchResult(event)
    if (!result?.latestMomentId || !this.isCurrentPlaceAction(event) || this.data.restoringPlace ||
      isOpeningMomentsContext() || this.storyNavigation?.getCurrent()) return
    const { id, latestMomentId } = result
    if (this.data.deletedMoments[latestMomentId] || this.placeMembershipObservations?.get(id)?.has(latestMomentId)) return
    this.selectPlace(id, true)
    if (this.data.selectedPlaceId === id) this.openStoryMoment(latestMomentId, id)
  },

  onTogglePlaceSearch() {
    const { placeSearchOpen, placeSearchQuery, placeSearchRevision, placeSearchCollapsedRevision,
      placeSearchAddressOnly } = this.data
    const open = placeSearchOpen || (!!placeSearchQuery && placeSearchCollapsedRevision !== placeSearchRevision)
    const allResults = open ? [] : findPlaces(this.fullPlaces(), placeSearchQuery, placeSearchAddressOnly)
    this.allPlaceSearchResults = allResults
    this.placeSearchWindowLimit = MAP_SEARCH_RESULT_WINDOW
    const placeSearchResults = allResults.slice(0, this.placeSearchWindowLimit)
    this.setData({ placeSearchOpen: !open, placeSearchCollapsedRevision: open ? placeSearchRevision : -1,
      placeSearchResults,
      placeSearchTotal: allResults.length,
      placeSearchHasMore: allResults.length > placeSearchResults.length })
  },

  onOpenStationMenu(event: WechatMiniprogram.BaseEvent) {
    if (!this.visible || !this.data.selectedPlace || !this.isCurrentPlaceAction(event)) return
    if (!this.data.stationMenuOpen) lightHaptic()
    this.setData({ stationMenuOpen: true })
  },

  onCloseStationMenu() {
    this.setData({ stationMenuOpen: false })
  },

  rememberFrame(event: ReelEvent) {
    const { reelSlides } = this.data
    const index = reelSlides.findIndex(frame => frame.id === event.detail.slide.id)
    if (index < 0) return
    const { pace = 'slow', ambient = 'off', paused = false } = event.detail
    const bookmark = { ...(this.reelCursor ? { cursor: this.reelCursor } : {}), source: this.data.selectedPlaceId, id: reelSlides[index].id, index, total: reelSlides.length, pace, ambient, paused }
    this.setData({ bookmark })
    return reelSlides[index]
  },
  showReel(slides: ReelSlide[], resume: boolean, pauseOnReturn = false) {
    const mark = resume ? this.data.bookmark : null
    const index = mark ? slides.findIndex(slide => slide.id === mark.id) : -1
    const reelStart = mark && index >= 0 ? { ...mark, index, paused: pauseOnReturn || mark.paused } : null
    const sheetAttempt = openCuratedSheet(this, () => {
      if (this.data.sheetAttempt === sheetAttempt) this.onCloseStationReel()
    })
    this.pendingResume = mark && reelStart ? { attempt: sheetAttempt, mark } : null
    this.setData({ reelSlides: slides, reelStart, bookmark: mark, sheetAttempt })
  },
  onReelReady(event: WechatMiniprogram.CustomEvent<{ attempt: number }>) {
    if (event.detail.attempt !== this.data.sheetAttempt || !this.data.reelSlides.length || !this.visible ||
        this.displayedScope !== getMapScope()) return
    onCuratedSheetReady.call(this, event)
    const pending = this.pendingResume
    if (!pending || pending.attempt !== event.detail.attempt || pending.mark.source !== this.data.selectedPlaceId) return
    this.pendingResume = null
    this.setData({ bookmark: null })
    const start = this.data.reelStart
    if (start?.paused && this.data.reelSlides[start.index]?.id === start.id) {
      this.selectComponent?.('#story-reel')?.setPlayback(false)
    }
  },
  resumeReel(event: WechatMiniprogram.BaseEvent) {
    if (!this.data.bookmark || this.data.bookmark.source !== this.data.selectedPlaceId) return
    return this.onOpenStationReel(event, true)
  },
  returnFromCard() {
    const slides = this.postcardSlides
    this.postcardSlides = []
    const mark = this.data.bookmark
    if (!slides.length || !mark || mark.source !== this.data.selectedPlaceId || !this.visible || getMapScope() !== this.displayedScope) return
    const valid = slides.filter((slide: ReelSlide) => !this.data.deletedMoments[slide.id] && !this.data.movedMoments[slide.id])
    if (!valid.some((slide: ReelSlide) => slide.id === mark.id)) return this.setData({ bookmark: null })
    this.showReel(valid, true, true)
  },
  onOpenStationReel(event: WechatMiniprogram.BaseEvent, resume = false) {
    if (this.data.reelSlides.length || !this.isCurrentPlaceAction(event)) return
    const start = resume ? this.data.bookmark?.cursor : null
    return this.loadStationVolume(start || firstReelCursor(), resume)
  },
  onLoadMoreReel() {
    if (this.data.reelLoading || !this.data.reelHasMore || this.data.reelLoadMoreFailed || !this.nextReelCursor) return
    return this.loadStationVolume(this.nextReelCursor, false)
  },
  onRetryMoreReel() {
    if (this.data.reelLoading || !this.data.reelLoadMoreFailed || !this.nextReelCursor) return
    return this.loadStationVolume(this.nextReelCursor, false)
  },
  async loadStationVolume(cursor: ReelCursor, resume: boolean) {
    const place = this.data.selectedPlace
    const scope = this.displayedScope
    if (!place || !scope || scope !== getMapScope() || !this.visible || !this.isCurrentPlaceAction()) return
    const { placeActionRevision, monthKey, coverFailed, deletedMoments, movedMoments } = this.data
    if (this.stationReelRequest || this.data.restoringPlace || this.data.postcardFrame || this.data.passportPostcardOpen) return
    lightHaptic()
    if (this.data.stationMenuOpen) this.onCloseStationMenu()
    const request = Symbol()
    this.stationReelRequest = request
    this.setData({ reelLoading: true })
    // Keep bookmarks anchored at the start of the volume, including partial retries.
    let position = cursor
    let changed = false
    let failed = false
    let more = true
    const isCurrent = () => this.stationReelRequest === request && this.visible && getMapScope() === scope &&
      this.data.placeActionRevision === placeActionRevision && this.data.monthKey === monthKey && this.data.selectedPlaceId === place.id
    const [year, month] = monthKey.split('-').map(Number)
    const frames = new Map<string, ReelSlide>()
    const allowed = (id: string) => id && !deletedMoments[id] && !movedMoments[id]
    const latestId = place.latestMomentId || ''
    try {
      while (position.pages > 0 && more && isCurrent()) {
        const { nextCursor, skip, timelineVersion, expectedDate, knownTotal } = position
        const page = await listMomentsPage({ ...(monthKey ? { year, month } : {}), locationKey: place.id,
          reelProjection: true, limit: 20, fresh: true,
          ...(nextCursor === undefined ? { skip } : { cursor: nextCursor, expectedTimelineVersion: timelineVersion,
            expectedDate, knownTotal }),
        })
        if (!isCurrent()) return
        if (page.timelineChanged || (timelineVersion !== undefined && page.timelineVersion !== timelineVersion)) {
          changed = true
          break
        }
        const scanned = page.scannedCount ?? page.items.length
        const legacy = page.nextCursor === undefined && page.timelineVersion === undefined && !nextCursor
        if (page.hasMore && (!(scanned > 0) || (!legacy && (!page.nextCursor ||
            page.nextCursor.id === nextCursor?.id || page.timelineVersion === undefined)))) {
          throw new Error('未能读取后续页')
        }
        const candidates = page.items.flatMap(moment => {
          if (moment.capsuleLocked) frames.delete(moment.id)
          if (!allowed(moment.id) || moment.kind === 'system' || moment.capsuleLocked ||
              visitLocationKey(moment.location) !== place.id || (monthKey && !momentDateOf(moment).startsWith(`${monthKey}-`))) return []
          const existing = frames.get(moment.id)
          const cover = moment.id === latestId && !coverFailed ? place.latestCover : ''
          const visuals = moment.images?.length ? moment.images.slice(0, 9).filter(Boolean)
            : moment.livePhotos?.map(photo => photo.cover).filter(Boolean).slice(0, 9) || []
          const visual = visuals[0] || moment.videoCover
          const thumbnail = moment.imagePreviews?.find(row => row.image === visual)?.fileID
          const matchingCover = cover && place.latestMomentCoverFileID &&
            (place.latestMomentCoverFileID === visual || place.latestMomentCoverFileID === thumbnail) ? cover : ''
          const src = existing?.src || [moment.coverUrl, moment.previewImages?.[0], matchingCover, thumbnail, visual, cover]
            .map(source => source?.trim() || '').find(source => reelImage(source) || source.startsWith('cloud://'))
          if (!src) return []
          // A failed signature compacts previewImages. Only a complete projection preserves positions.
          const fromCover = src === matchingCover && src !== moment.coverUrl && !moment.previewImages?.includes(src)
          const aligned = moment.previewImages?.[0] === src && moment.previewImages.length === (visuals.length || 1)
          const original = [existing?.src === src && existing.printSource, moment.previewOriginals?.[src],
            moment.imagePreviews?.find(row => row.fileID === src)?.image,
            (aligned || fromCover) && visual]
            .find(value => value && (value.startsWith('cloud://') || reelImage(value))) || src
          const fileID = original.startsWith('cloud://') ? original : ''
          return [{ id: moment.id, momentId: moment.id, src, printSource: original, fileID, dateLabel: formatPlaceDate(momentDateOf(moment)),
            location: place.name, excerpt: moment.content || existing?.excerpt || '',
            moodLabel: moodLabel(moment.mood), voice: moment.voices?.[0] }]
        })
        if (!isCurrent()) return
        const fileIDs = candidates.flatMap(({ src, voice }) => [src.startsWith('cloud://') ? src : '', voice?.fileID || '']).filter(Boolean)
        const urls = fileIDs.length ? await resolveCloudUrls(fileIDs).catch(() => ({} as Record<string, string>)) : {}
        if (!isCurrent()) return
        for (const { voice, ...frame } of candidates) {
          const resolved = urls[frame.src] || frame.src
          const src = reelImage(resolved) ? resolved : ''
          const fileID = frame.fileID || (frame.src.startsWith('cloud://') ? frame.src : '')
          const voiceUrl = voice?.fileID ? urls[voice.fileID] || '' : ''
          frames.set(frame.id, { ...frame, fileID, src, voiceUrl, voiceDuration: voiceUrl ? voice?.duration : undefined })
        }
        more = !!page.hasMore
        position = { skip: skip + scanned, pages: position.pages - 1, volume: cursor.volume,
          ...(legacy ? {} : { nextCursor: page.nextCursor, timelineVersion: page.timelineVersion,
            expectedDate: expectedDate ?? page.cachedDate ?? todayKey(),
            knownTotal: knownTotal ?? (page.totalUnconfirmed ? undefined : page.total) }) }
      }
    } catch {
      failed = true
    } finally {
      const release = () => {
        if (this.stationReelRequest !== request) return
        this.stationReelRequest = null
        this.setData({ reelLoading: false })
      }
      let swapping = false
      if (isCurrent()) {
        const slides = Array.from(frames.values()).filter(frame =>
          !this.data.deletedMoments[frame.momentId] && !this.data.movedMoments[frame.momentId])
        const label = '第 ' + cursor.volume + ' 卷' + (cursor.pages === 1 ? ' · 续' : '')
        const missingBookmark = resume && !slides.some(slide => slide.id === this.data.bookmark?.id)
        if (changed) {
          // Discard even a successful first page if the second belongs to another timeline.
          const reelNotice = '这里有了新回忆，重新放映'
          this.nextReelCursor = firstReelCursor()
          this.setData({ reelRestart: true, reelHasMore: true, reelLoadMoreFailed: false, reelNotice,
            ...(resume ? { bookmark: null } : {}) })
          wx.showToast({ title: reelNotice, icon: 'none' })
        } else if (failed && this.data.reelSlides.length) {
          // An open reel swaps volumes atomically. Retry from the same boundary, never past unshown rows.
          this.nextReelCursor = cursor
          this.setData({ reelHasMore: true, reelLoadMoreFailed: true, reelNotice: '后续照片加载失败，请重试' })
        } else if (missingBookmark) {
          if (!failed) this.setData({ bookmark: null })
          wx.showToast({ title: failed ? '续播加载失败，请重试' : '这一帧暂时不可用', icon: 'none' })
        } else {
          this.nextReelCursor = failed ? position
            : more ? { ...position, pages: 2, volume: cursor.volume + 1 } : null
          const reelNotice = slides.length ? '' : failed ? '照片加载失败，请重试'
            : more ? '本卷没有照片，可以继续往前翻' : '没有更多可放映的照片'
          this.setData({ reelRestart: false, reelHasMore: more || failed, reelLoadMoreFailed: failed, reelNotice,
            reelVolumeLabel: slides.length ? label : this.data.reelVolumeLabel })
          if (slides.length) {
            this.reelCursor = cursor
            if (this.data.reelSlides.length) {
              // Keep loadingMore true until the child observes even a same-prefix restart.
              this.setData({ reelSlides: slides, reelStart: null }, release)
              swapping = true
            } else this.showReel(slides, resume)
          } else if (this.data.reelSlides.length) {
            wx.showToast({ title: reelNotice, icon: 'none' })
          }
        }
      }
      if (!swapping) release()
    }
  },

  closeTravelMedia() {
    this.postcardSlides = []
    this.postcardPreviewing = ''
    cancelCuratedSheet(this)
    this.stationReelRequest = null
    this.pendingResume = null
    this.nextReelCursor = null
    if (this.data.reelNotice || this.data.passportOpen || this.data.passportPostcardOpen || this.data.reelLoading ||
        this.data.reelSlides.length || this.data.postcardFrame) {
      this.setData({ passportOpen: false, passportPostcardOpen: false, passportCities: [], passportSummary: '',
        reelLoading: false, reelSlides: [], reelStart: null, reelNotice: '', postcardFrame: null })
    }
  },

  onCloseStationReel() {
    cancelCuratedSheet(this)
    this.stationReelRequest = null
    const pending = this.pendingResume
    this.pendingResume = null
    this.setData({ reelSlides: [], reelStart: null, reelLoading: false, reelNotice: '',
      ...(pending && pending.attempt === this.data.sheetAttempt && pending.mark.source === this.data.selectedPlaceId
        ? { bookmark: pending.mark } : {}) })
  },
  onPostcardPreviewStart() {
    if (this.visible && (this.data.passportPostcardOpen || this.data.postcardFrame)) this.postcardPreviewing = 'starting'
  },
  onPostcardPreviewCancel() {
    if (this.postcardPreviewing === 'starting') this.postcardPreviewing = ''
  },
  onCloseTravelPostcard() {
    this.postcardPreviewing = ''
    cancelCuratedSheet(this)
    this.setData({ passportPostcardOpen: false, postcardFrame: null })
    this.returnFromCard()
  },
  onReelMoment(event: ReelEvent) {
    const slide = this.rememberFrame(event)
    if (!slide) return
    this.onCloseStationReel()
    this.openStoryMoment(slide.momentId, this.data.selectedPlaceId)
  },
  onReelPostcard(event: ReelEvent) {
    const slide = this.rememberFrame(event)
    if (!slide) return
    this.postcardSlides = this.data.reelSlides
    this.onCloseStationReel()
    this.setData({ postcardFrame: slide, sheetAttempt: openCuratedSheet(this, () => this.onCloseTravelPostcard()) })
  },

  onShowStationStory(event: WechatMiniprogram.BaseEvent) {
    if (!this.visible || !this.data.selectedPlace || this.data.mapOverview || getMapScope() !== this.displayedScope ||
      !this.isCurrentPlaceAction(event) || Number(event.currentTarget.dataset.mapOverviewRevision) !== this.data.mapOverviewRevision) return
    if (this.data.revisitOpen) return this.showSelectedPlaceRevisit()
    this.scrollRevision++
    wx.pageScrollTo({ selector: '#footprint-place-story', duration: 0 })
  },

  onTapPlace(e: WechatMiniprogram.BaseEvent) {
    const { id, monthRevision } = e.currentTarget.dataset
    if (monthRevision !== undefined && monthRevision !== this.data.monthRevision) return
    this.selectPlace(String(id || ''))
  },

  onSelectMapPlace(e: WechatMiniprogram.CustomEvent<{ id: string; fromCallout?: boolean }>) {
    const revision = e.currentTarget?.dataset.monthRevision
    if (this.data.monthKey && revision !== undefined && revision !== this.data.monthRevision) return
    const { id, fromCallout } = e.detail
    if (fromCallout && !this.data.mapOverview && id === this.data.selectedPlaceId) {
      this.onOpenPlace(undefined, 'image')
      return
    }
    this.selectPlace(id, true)
  },

  onShowAllMapPlaces(event: WechatMiniprogram.BaseEvent) {
    if (!this.visible || this.data.mapOverview || this.displayedScope !== getMapScope() ||
      !this.isCurrentPlaceAction(event) ||
      Number(event.currentTarget.dataset.mapOverviewRevision) !== this.data.mapOverviewRevision) return
    this.scrollRevision++
    this.setData({ mapOverview: true, journeyPolyline: this.data.journeyEnabled ? buildJourneyPolyline(this.fullPlaces(), this.data.themeId) : [],
      mapOverviewRevision: this.data.mapOverviewRevision + 1 })
  },

  onOpenPlacePhotos(event: WechatMiniprogram.BaseEvent) {
    this.onOpenPlace(event, 'image')
  },

  onSearchFootprintText(event: WechatMiniprogram.BaseEvent) {
    const { placeSearchQuery, placeSearchRevision } = this.data
    if (event.currentTarget.dataset.searchRevision !== placeSearchRevision || !placeSearchQuery.trim() ||
        !this.visible || getMapScope() !== this.displayedScope) return
    this.onOpenPlace(undefined, undefined, placeSearchQuery.trim(), 'search', false, true)
  },

  onSearchStationText(event: WechatMiniprogram.BaseEvent) {
    if (!this.isCurrentPlaceAction(event) || !this.data.selectedPlace) return
    this.onOpenPlace(event, undefined, this.data.placeSearchQuery.trim(), 'search')
  },

  onOpenAllPlaceVisits(event: WechatMiniprogram.BaseEvent) {
    this.onOpenPlace(event, undefined, '', undefined, true)
  },

  onOpenPlace(event?: WechatMiniprogram.BaseEvent, mediaFilter?: 'image', keyword = '', mode?: 'search',
    allMonths = false, allStations = false) {
    if (!this.isCurrentPlaceAction(event)) return
    const place = this.data.selectedPlace
    const scope = getMapScope()
    if (!this.visible || !place || this.storyNavigation?.getCurrent() || !scope || scope !== this.displayedScope) return
    if (pendingPlaceNavigation && !pendingPlaceNavigation.isCurrent()) pendingPlaceNavigation.cancel()
    const session = captureCoupleWriteSession()
    const isCurrent = () => Boolean(session.getCurrent())
    const snapshot = this.mapSnapshot
    const previousPreview = this.data.restoringPlace ? this.restoredSelection?.preview : undefined
    // 再次打开筛选时延续未确认的返页预览，不用当前卡片冒充已确认数据。
    const canPreview = (!this.data.restoringPlace || previousPreview?.snapshot === snapshot) &&
      !this.deletionNeedsRead && !this.membershipNeedsRead &&
      !Object.keys(this.data.deletedMoments).length && !Object.keys(this.data.movedMoments).length
    const monthKey = this.data.monthKey
    const selection: PlaceSelection = { scope, month: monthKey, placeId: place.id, chipSort: this.data.placeChipSort,
      overview: this.data.mapOverview, journeyEnabled: this.data.journeyEnabled, revisitOpen: this.data.revisitOpen, isCurrent,
      search: { query: this.data.placeSearchQuery, addressOnly: this.data.placeSearchAddressOnly,
        collapsed: this.isPlaceSearchCollapsed() },
      ...(snapshot && canPreview ? { preview: {
        snapshot, places: this.fullPlaces(), selectedPlace: place,
        revisit: this.data.revisitState === 'idle' || previousPreview?.selectedPlace.id === place.id ? this.data.revisit : null,
        coverFailed: this.data.coverFailed,
        coverRetry: this.coverRetry ?? (previousPreview && this.coverRecoveries?.get(place.id)),
        storyState: this.data.storyState,
        scrollTop: this.pageScrollTop,
      } } : {}),
    }
    let navigation: PlaceNavigation | undefined
    const clearHandoff = () => {
      if (returnSelection === selection) returnSelection = null
      if (navigation && pendingPlaceNavigation === navigation) pendingPlaceNavigation = undefined
      if (this.placeNavigation === navigation) this.placeNavigation = undefined
    }
    const label = place.chipAddress ? `${place.name} · ${place.chipAddress}` : place.name
    const [year, month] = monthKey.split('-').map(Number)
    const [recapYear, recapMonth] = this.recapOriginMonthKey.split('-').map(Number)
    const context = { locationKey: allStations ? '' : place.id, label: allStations ? '' : label, isCurrent, mediaFilter,
      ...(mode ? { mode, keyword } : {}),
      footprintReturn: { month: monthKey, originMonth: this.recapOriginMonthKey, placeId: place.id },
      ...(monthKey && !allMonths ? { dateFilter: { year, month }, recapMonth: { year: recapYear, month: recapMonth } } : {}) }
    const cancel = openMomentsContext(context, {
      start: () => { returnSelection = selection },
      fail: () => {
        clearHandoff()
        if (this.visible && isCurrent()) wx.showToast({
          title: mode === 'search' ? '未能打开正文查找，请重试' : mediaFilter ? '未能打开本站照片，请重试' : '未能打开本站回忆，请重试', icon: 'none',
        })
      },
    })
    if (cancel && returnSelection === selection) {
      navigation = {
        isCurrent,
        cancel: () => {
          if (cancel({ discardStale: true })) clearHandoff()
          else if (pendingPlaceNavigation === navigation && (!isCurrent() || !isOpeningMomentsContext())) pendingPlaceNavigation = undefined
        },
      }
      this.placeNavigation = pendingPlaceNavigation = navigation
    }
  },

  onTapStory(event?: WechatMiniprogram.BaseEvent) {
    if (!this.isCurrentPlaceAction(event) || this.data.restoringPlace || this.data.storyState !== 'idle' || this.data.revisitOpen) return
    const place = this.data.selectedPlace
    if (!place) return
    if (!place.latestMomentId) {
      this.onOpenPlace()
      return
    }
    this.openStoryMoment(place.latestMomentId, place.id)
  },

  movedMomentsAt(placeId: string): Record<string, true> {
    const observations = this.placeMembershipObservations?.get(placeId)
    if (!observations) return {}
    return Object.fromEntries(Array.from(observations.keys(), id => [id, true] as const))
  },

  confirmPlaceMembership(placeId: string, ids: string[], refreshRevision: number, timelineVersion?: number) {
    const byPlace = this.placeMembershipObservations
    const observations = byPlace?.get(placeId)
    if (!observations) return
    for (const id of ids) {
      const observation = observations.get(id)
      // A stale snapshot may still include the moved memory, even when its read finishes later.
      if (observation && refreshRevision > observation.refreshRevision &&
        timelineVersion !== undefined && timelineVersion > (observation.timelineVersion ?? -1)) observations.delete(id)
    }
    if (!observations.size) byPlace?.delete(placeId)
  },

  observePlaceMembership(placeId: string, momentId: string, key: string, restore = false) {
    if (!momentId || this.data.deletedMoments[momentId] === true) return
    const byPlace = this.placeMembershipObservations ?? (this.placeMembershipObservations = new Map())
    const observations = byPlace.get(placeId) ?? new Map<string, PlaceMembershipObservation>()
    if (key === placeId) {
      if (!restore || !observations.delete(momentId)) return
    } else {
      if (observations.has(momentId)) return
      observations.set(momentId, { refreshRevision: this.refreshRevision, timelineVersion: this.mapSnapshot?.timelineVersion })
    }
    if (observations.size) byPlace.set(placeId, observations)
    else byPlace.delete(placeId)
    this.membershipNeedsRead = true
    if (placeId === this.data.selectedPlaceId) this.setData({ movedMoments: this.movedMomentsAt(placeId) })
    if (this.visible) void this.refreshMap()
    else this.refreshRevision++
  },

  openStoryMoment(id: string, placeId: string, returnAnchor = '') {
    const scope = getMapScope()
    if (!this.visible || !scope || scope !== this.displayedScope || this.data.deletedMoments[id] === true ||
      this.placeMembershipObservations?.get(placeId)?.has(id) ||
      this.storyNavigation?.getCurrent() || isOpeningMomentsContext()) return

    const [year, month] = this.data.monthKey.split('-').map(Number)
    const filters = encodeURIComponent(JSON.stringify({ locationKey: placeId, ...(month ? { year, month } : {}) }))
    const navigation = captureCoupleWriteSession()
    this.storyNavigation = navigation
    const isCurrent = () => !this.unloaded && Boolean(navigation.getCurrent()) && this.displayedScope === scope && getMapScope() === scope
    const target = returnAnchor ? { id, placeId, anchor: returnAnchor, confirmed: false, isCurrent } : null
    this.visitReturn = target
    let opened = false
    const succeed = () => {
      if (!isCurrent()) return
      opened = true
      if (target && this.visitReturn === target) target.confirmed = true
    }
    const fail = () => {
      if (opened) return
      if (target && this.visitReturn === target) this.visitReturn = null
      if (this.storyNavigation !== navigation || !navigation.getCurrent()) return
      this.storyNavigation = null
      wx.showToast({ title: '未能打开回忆，请重试', icon: 'none' })
    }
    try {
      wx.navigateTo({
        url: `/pages/moment-detail/moment-detail?id=${encodeURIComponent(id)}&filters=${filters}`,
        success: succeed,
        fail,
        complete: result => {
          if (result?.errMsg === 'navigateTo:ok') succeed()
          else fail()
        },
        events: {
          placeMembershipObserved: (momentId: string, key: string) => {
            if (isCurrent() && key !== placeId) this.observePlaceMembership(placeId, momentId, key)
          },
          placeMembershipChanged: (before: string, after: string, momentId: string) => {
            if (isCurrent() && before !== after && (before === placeId || after === placeId)) {
              this.observePlaceMembership(placeId, momentId, after, true)
            }
          },
          momentDeleted: (momentId: string) => {
            // The detail can confirm a deletion after the map is visible again.
            if (!momentId || !isCurrent() || this.data.deletedMoments[momentId] === true) return
            this.deletionNeedsRead = true
            this.setData({ deletedMoments: { ...this.data.deletedMoments, [momentId]: true } })
            if (this.visible) void this.refreshMap()
          },
        },
      })
    } catch {
      fail()
    }
  },

  onTapCompose(event?: WechatMiniprogram.BaseEvent) {
    const scope = getMapScope()
    const { empty, loading, loadError, selectedPlace, mapOverview, monthKey } = this.data
    if (!this.visible || loading || loadError || !scope || scope !== this.displayedScope ||
      this.composeNavigation?.getCurrent()) return
    const place = !empty && !mapOverview && this.isCurrentPlaceAction(event) ? selectedPlace : null
    if (!empty && !place) return
    lightHaptic()

    // 成功打开后由 onHide 解锁，防止页面切换期间的连点。
    const navigation = captureCoupleWriteSession()
    const isCurrent = () => !this.unloaded && !!navigation.getCurrent() && getMapScope() === scope &&
      this.data.selectedPlaceId === place?.id && this.data.monthKey === monthKey
    this.composeNavigation = navigation
    const handoff = place && prepareFootprintVisit({
      location: { name: place.name, address: place.address, latitude: place.latitude, longitude: place.longitude },
      month: monthKey,
      isCurrent,
      onSaved: (date, location) => {
        if (!isCurrent()) return
        const samePlace = location && `${location.latitude.toFixed(4)},${location.longitude.toFixed(4)}` === place.id
        const message = !samePlace ? '已保存，地点已更改' : monthKey && date && !date.startsWith(`${monthKey}-`)
          ? `已保存至 ${date.slice(0, 7)} 足迹` : ''
        this.savedVisit = { isCurrent, message }
      },
    })
    this.cancelVisitHandoff = handoff ? handoff.cancel : null
    let opened = false
    const succeed = () => { opened = true }
    const fail = () => {
      if (opened) return
      handoff?.cancel()
      if (this.composeNavigation !== navigation || !navigation.getCurrent()) return
      this.composeNavigation = null
      wx.showToast({ title: '未能打开写回忆，请重试', icon: 'none' })
    }
    try {
      wx.navigateTo({
        url: '/pages/compose/compose' + (handoff ? `?footprintVisit=${handoff.token}` : ''),
        success: succeed,
        fail,
        complete: result => {
          if (result?.errMsg === 'navigateTo:ok') succeed()
          else fail()
        },
      })
    } catch {
      fail()
    }
  },
})
