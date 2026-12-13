import { callOurs } from '../../services/cloud-api'
import { coupleId, getSession } from '../../services/session'
import {
  getMoment,
  listMomentsPage,
  mapLocationKey,
  readLegacyMonthLocatedMoments,
  resolveCloudUrl,
  todayKey,
} from '../../services/store'
import type { MapCityStat, MapPlace, Moment } from '../../services/types'
import { invalidateCachedUrl, peekCachedUrl, resolveCloudUrl as resolveCachedCloudUrl } from '../../utils/cloud-url-cache'
import { truncateText } from '../../utils/truncate-text'

export const mapSnapshotProtocol = 2
export const MAP_PROTOCOL = mapSnapshotProtocol

export type MapVisitRecord = { id: string; momentDate: string; content: string }

export type MapPlaceCoverRecovery = {
  place: MapPlace
  failedUrls: readonly string[]
  retry: boolean
  pending?: Promise<string>
}

export type MapPlacesSnapshot = {
  cachedDate?: string
  places: MapPlace[]; cities: MapCityStat[]; unknownCityMomentCount?: number; timelineVersion?: number; mapProtocol?: number; month?: string
}

let mapPlacesCache: { scope: string; snapshot: MapPlacesSnapshot } | undefined
let mapPlacesRead: { scope: string; date: string; result: Promise<MapPlacesSnapshot> } | undefined

function summarizeMapContent(value: string, limit: number): string {
  return truncateText(value.trim(), limit, '…')
}

function withMapPlaceStory(place: MapPlace, latest: Moment): MapPlace {
  const fileID = place.latestMomentCoverFileID ?? (
    latest.images?.[0] || latest.livePhotos?.[0]?.cover || latest.videoCover ||
      [latest.coverUrl, latest.previewImages?.[0]].find(cover => cover?.startsWith('cloud://')) || ''
  )
  return {
    ...place,
    latestMomentId: latest.id,
    latestMomentDate: place.latestMomentDate || latest.momentDate || '',
    latestMomentContent: place.latestMomentContent || summarizeMapContent(latest.content || '', 56),
    latestMomentCover: place.latestMomentCover || latest.coverUrl || latest.previewImages?.[0] || undefined,
    latestMomentCoverFileID: fileID,
    latestMomentHasVideo: place.latestMomentHasVideo ?? (latest.videos?.length ?? 0) > 0,
  }
}

// 旧云函数可能忽略地点参数，保留原有的有限分页回退。
async function findMapPlaceStories(
  placeIds: Set<string>, spaceId: string,
  { fresh = false, isCurrent = () => true }: { fresh?: boolean; isCurrent?: () => boolean } = {},
): Promise<Map<string, Moment>> {
  const latestByLocation = new Map<string, Moment>()
  let skip = 0
  for (let page = 0; page < 10 && isCurrent() && getSession()?.coupleId === spaceId; page++) {
    const result = await listMomentsPage({ limit: 50, skip, fresh })
    for (const moment of result.items) {
      const key = mapLocationKey(moment.location)
      if (moment.kind !== 'system' && placeIds.has(key) && !latestByLocation.has(key)) latestByLocation.set(key, moment)
    }
    const scannedCount = result.scannedCount ?? result.items.length
    if (latestByLocation.size === placeIds.size || !result.hasMore || !scannedCount) break
    skip += scannedCount
  }
  return latestByLocation
}

/** 按需补齐足迹页选中的旧版地点故事，云封面交由页面单独解析。 */
export async function getMapPlaceStory(place: MapPlace, isCurrent = () => true): Promise<MapPlace> {
  if (place.latestMomentId) {
    const latest = await getMoment(place.latestMomentId)
    return latest?.id === place.latestMomentId && mapLocationKey(latest.location) === place.id
      ? withMapPlaceStory(place, latest)
      : place
  }

  const spaceId = coupleId()
  let latest: Moment | undefined
  try {
    // 页面按足迹快照和地点复用补查，云调用层不能合并不同快照的读取。
    const { items } = await listMomentsPage({ limit: 1, locationKey: place.id, fresh: true })
    latest = items.find(moment => moment.kind !== 'system' && mapLocationKey(moment.location) === place.id)
  } catch {
    // 部分旧云函数可能不支持地点筛选。
  }
  if (!latest) latest = (await findMapPlaceStories(new Set([place.id]), spaceId, { fresh: true, isCurrent })).get(place.id)
  return latest ? withMapPlaceStory(place, latest) : place
}

export function mapPlaceCoverUrl(place: MapPlace): string {
  const cover = place.latestMomentCover || place.latestMomentCoverFileID || ''
  return cover.startsWith('cloud://') ? '' : cover
}

export function rememberMapPlaceCoverFailure(place: MapPlace, url: string, previous?: MapPlaceCoverRecovery): MapPlaceCoverRecovery {
  const earlier = previous && sameMapPlaceCover(place, previous.place) ? previous.failedUrls : []
  const failedUrls = url ? [url, ...earlier.filter(value => value !== url)] : earlier
  return { place, failedUrls, retry: false }
}

export function sameMapPlaceCover(place: MapPlace | null | undefined, previous: MapPlace | null | undefined): boolean {
  return Boolean(place?.latestMomentId && previous && place.id === previous.id &&
    place.latestMomentId === previous.latestMomentId &&
    place.latestMomentCoverFileID === previous.latestMomentCoverFileID &&
    place.latestMomentCover === previous.latestMomentCover)
}

export async function getSelectedMapPlaceStory(place: MapPlace, retryCover: boolean): Promise<MapPlace> {
  if (!place.latestMomentId ||
    ((!place.latestMomentCover || retryCover) && place.latestMomentCoverFileID == null)) {
    return getMapPlaceStory(place).catch(() => place)
  }
  return place
}

/** An empty result for a known file is a cover failure on either footprint surface. */
export async function resolveMapPlaceCover(place: MapPlace, failedUrls?: readonly string[]): Promise<string> {
  const directUrl = mapPlaceCoverUrl(place)
  const fileID = place.latestMomentCoverFileID
  if ((failedUrls === undefined && directUrl) || !fileID?.startsWith('cloud://')) return directUrl
  const cached = failedUrls?.length ? peekCachedUrl(fileID) : undefined
  if (cached && failedUrls?.includes(cached)) invalidateCachedUrl(fileID)
  const url = await resolveCachedCloudUrl(fileID)
  if (url && !failedUrls?.includes(url)) return url
  if (url && peekCachedUrl(fileID) === url) invalidateCachedUrl(fileID)
  throw new Error('封面加载失败')
}

async function readLegacyMonthMap(month: string, spaceId: string): Promise<MapPlacesSnapshot> {
  const memories = await readLegacyMonthLocatedMoments(month, spaceId)
  const places = new Map<string, MapPlace>()
  const cities = new Map<string, number>()
  let unknownCityMomentCount = 0
  const ordered = memories.sort((a, b) =>
    (b.momentDate ?? '').localeCompare(a.momentDate ?? '') || b.createdAt - a.createdAt || b.id.localeCompare(a.id))
  for (const moment of ordered) {
    const location = moment.location!
    const id = mapLocationKey(location)
    if (!id) continue
    const place = places.get(id)
    if (place) place.momentCount++
    else places.set(id, withMapPlaceStory({
      id, name: location.name, address: location.address, latitude: Number(location.latitude),
      longitude: Number(location.longitude), momentCount: 1,
    }, moment))
    const address = location.address || ''
    const city = location.city || location.addressComponent?.city || location.address_component?.city ||
      address.match(/^(北京市|上海市|天津市|重庆市)|(?:省|自治区)([^省]+?市)/)?.slice(1).find(Boolean)
    if (city) cities.set(city, (cities.get(city) ?? 0) + 1)
    else unknownCityMomentCount++
  }
  return { month, places: [...places.values()], unknownCityMomentCount,
    cities: [...cities].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count) }
}

async function readMapPlaces(
  spaceId: string, deferCoverUrls: boolean, previous?: MapPlacesSnapshot, month = '',
): Promise<MapPlacesSnapshot> {
  const cachedDate = todayKey()
  // 延迟封面的足迹请求在 store 合并，避免云调用层复用已被替代的请求。
  const data = await callOurs<MapPlacesSnapshot & { unchanged?: boolean; contentEdits?: { id: string; content: string }[] }>('listMapPlaces', {
    coupleId: spaceId,
    ...(month ? { month } : {}),
    ...(deferCoverUrls ? { deferCoverUrls: true, versioned: true, mapProtocol: mapSnapshotProtocol } : {}),
    ...(previous?.mapProtocol !== undefined ? { expectedMapProtocol: previous.mapProtocol } : {}),
    ...(previous?.timelineVersion !== undefined ? { expectedTimelineVersion: previous.timelineVersion } : {}),
    ...(previous?.timelineVersion !== undefined && previous.cachedDate !== undefined ? { expectedDate: previous.cachedDate } : {}),
    ...(previous?.mapProtocol === mapSnapshotProtocol && previous.timelineVersion !== undefined ? { acceptContentEdits: true } : {}),
  }, { fresh: deferCoverUrls, readDate: cachedDate })
  if (month && data.month !== month) return { ...await readLegacyMonthMap(month, spaceId), cachedDate }
  if (data.unchanged && previous) {
    if (data.mapProtocol === previous.mapProtocol) return previous
    return readMapPlaces(spaceId, deferCoverUrls, undefined, month)
  }
  if ('contentEdits' in data) {
    const edits = data.contentEdits
    if (!previous || previous.mapProtocol !== mapSnapshotProtocol || data.mapProtocol !== previous.mapProtocol ||
        previous.timelineVersion === undefined || !Number.isSafeInteger(data.timelineVersion) ||
        data.timelineVersion! <= previous.timelineVersion || !Array.isArray(edits) ||
        !edits.every(edit => edit && typeof edit.id === 'string' && typeof edit.content === 'string')) {
      if (!previous) throw new Error('无法确认足迹版本')
      return readMapPlaces(spaceId, deferCoverUrls, undefined, month)
    }
    const summaries = new Map(edits.map(edit => [edit.id, edit.content]))
    const places = previous.places.map(place => {
      const content = summaries.get(place.latestMomentId ?? '')
      return content === undefined || place.latestMomentContent === content ? place : { ...place, latestMomentContent: content }
    })
    return { ...previous, timelineVersion: data.timelineVersion, places }
  }
  let places: MapPlace[] = data.places.map(place => {
    const cover = place.latestMomentCover
    const alias = place.latestMomentCoverUrl
    return {
      ...place,
      ...(deferCoverUrls && data.mapProtocol === undefined && place.latestMomentContent
        ? { latestMomentContent: summarizeMapContent(place.latestMomentContent, 56) } : {}),
      latestMomentCover: cover && !cover.startsWith('cloud://') ? cover : alias || cover,
      latestMomentCoverFileID: place.latestMomentCoverFileID ||
        ([cover, alias].find(value => value?.startsWith('cloud://')) ?? place.latestMomentCoverFileID),
    }
  })
  if (deferCoverUrls) return { ...data, places, cachedDate }

  const missingStory = places.filter(place => !place.latestMomentId || (
    place.latestMomentCover == null && place.latestMomentCoverFileID == null
  ))
  if (missingStory.length) {
    try {
      const stories = await findMapPlaceStories(new Set(missingStory.map(place => place.id)), spaceId)
      places = places.map(place => {
        const latest = stories.get(place.id)
        return latest && (!place.latestMomentId || place.latestMomentId === latest.id)
          ? withMapPlaceStory(place, latest)
          : place
      })
    } catch {
      // 补充失败时仍返回地点统计。
    }
  }
  return {
    ...data, cachedDate,
    places: await Promise.all(places.map(async place => {
      const cover = place.latestMomentCover ?? place.latestMomentCoverFileID
      if (!cover) return place
      if (!cover.startsWith('cloud://')) return { ...place, latestMomentCover: cover }
      const latestMomentCover = await resolveCloudUrl(cover).catch(() => '')
      return { ...place, latestMomentCover }
    })),
  }
}

export async function listMapPlaces({ deferCoverUrls = false, force = false, independent = false, month = '' } = {}): Promise<MapPlacesSnapshot> {
  const session = getSession()
  const spaceId = coupleId()
  if (!deferCoverUrls) return readMapPlaces(spaceId, false, undefined, month)
  const scope = JSON.stringify([session?.openid, spaceId, session?.role, month])
  const date = todayKey()
  if (!force && !independent && mapPlacesRead?.scope === scope && mapPlacesRead.date === date) return mapPlacesRead.result
  const previous = !force && mapPlacesCache?.scope === scope ? mapPlacesCache.snapshot : undefined
  const result = readMapPlaces(spaceId, true, previous, month).then(snapshot => {
    if (mapPlacesRead?.result === result) mapPlacesCache = { scope, snapshot }
    return snapshot
  }).finally(() => {
    if (mapPlacesRead?.result === result) mapPlacesRead = undefined
  })
  mapPlacesRead = { scope, date, result }
  return result
}

export async function listMapPlaceVisits(placeId: string, expectedTimelineVersion: number, month?: string) {
  return callOurs<{ total: number; timelineVersion: number; recent: MapVisitRecord[]; first: MapVisitRecord | null; month?: string }>(
    'listMapPlaceVisits', { coupleId: coupleId(), placeId, expectedTimelineVersion, ...(month ? { month } : {}) }, { fresh: true },
  )
}

export async function assertMapTimelineVersion(expectedTimelineVersion: number, expectedDate?: string): Promise<void> {
  const data = await callOurs<{ timelineVersion?: number; unchanged?: boolean }>('listMapPlaces', {
    coupleId: coupleId(), deferCoverUrls: true, versioned: true, validateVersionOnly: true, expectedTimelineVersion,
    ...(expectedDate !== undefined ? { expectedDate } : {}),
  }, { fresh: true })
  if (!data.unchanged || data.timelineVersion !== expectedTimelineVersion) {
    throw new Error('足迹已有更新，请重试')
  }
}
