import { getSession } from '../../../../services/session'
import type { MapCityStat, MapPlace } from '../../../../services/types'
import { lightHaptic } from '../../../../utils/haptics'
import { labelMapPlaces } from '../../../../utils/place-labels'
import {
  getMapPlaceStory,
  getSelectedMapPlaceStory,
  listMapPlaces,
  mapPlaceCoverUrl,
  rememberMapPlaceCoverFailure,
  resolveMapPlaceCover,
  sameMapPlaceCover,
  type MapPlaceCoverRecovery,
} from '../../map-store'

const MAP_PLACE_FULL_THRESHOLD = 60
const MAP_CHIP_WINDOW_SIZE = 60

type MapPlaceVO = MapPlace & { chipAddress: string }
type SlimMapPlace = Pick<MapPlaceVO, 'id' | 'name' | 'latitude' | 'longitude' | 'momentCount' | 'chipAddress'>
type MapPlaceChip = Pick<MapPlaceVO, 'id' | 'name' | 'chipAddress' | 'momentCount' | 'latestMomentDate'>

type EmbeddedMapState = {
  attached: boolean
  detached: boolean
  secondaryRevision: number
  mapLoaded: boolean
  mapSnapshot: Awaited<ReturnType<typeof listMapPlaces>> | null
  mapInvalidationRevision: number
  mapRead: { revision: number; sessionKey: string; done: Promise<void> } | null
  mapStoryRevision: number
  mapLegacyStories?: { sessionKey: string; stories: Map<string, Promise<MapPlace>> }
  mapCoverRecoveries?: { sessionKey: string; recoveries: Map<string, MapPlaceCoverRecovery> }
  mapCoverRetry?: MapPlaceCoverRecovery & { sessionKey: string }
  mapChipScrollRevision: number
  mapSpaceId?: string | null
  mapOwner: string
  allMapPlaces: MapPlaceVO[]
  mapChipWindowLimit: number
}

const states = new WeakMap<object, EmbeddedMapState>()

function stateOf(instance: object): EmbeddedMapState {
  let state = states.get(instance)
  if (!state) {
    state = {
      attached: false,
      detached: false,
      secondaryRevision: 0,
      mapLoaded: false,
      mapSnapshot: null,
      mapInvalidationRevision: 0,
      mapRead: null,
      mapStoryRevision: 0,
      mapChipScrollRevision: 0,
      mapSpaceId: undefined,
      mapOwner: '',
      allMapPlaces: [],
      mapChipWindowLimit: MAP_CHIP_WINDOW_SIZE,
    }
    states.set(instance, state)
  }
  return state
}

function toSlimMapPlace(place: MapPlaceVO): SlimMapPlace {
  return {
    id: place.id,
    name: place.name,
    latitude: place.latitude,
    longitude: place.longitude,
    momentCount: place.momentCount,
    chipAddress: place.chipAddress,
  }
}

function toMapPlaceChip(place: MapPlaceVO): MapPlaceChip {
  return {
    id: place.id,
    name: place.name,
    chipAddress: place.chipAddress,
    momentCount: place.momentCount,
    ...(place.latestMomentDate ? { latestMomentDate: place.latestMomentDate } : {}),
  }
}

function mapSessionKey(): string {
  const session = getSession()
  return JSON.stringify([session?.status, session?.coupleId, session?.openid, session?.role])
}

function currentMapOwner(): string {
  const session = getSession()
  return JSON.stringify([session?.openid ?? '', session?.coupleId ?? '', session?.role ?? ''])
}

Component({
  options: {
    styleIsolation: 'apply-shared',
  },
  properties: {
    active: { type: Boolean, value: false },
    themeId: { type: String, value: 'lavender' },
    deletedMoments: { type: Object, value: {} as Record<string, true> },
    refreshToken: { type: Number, value: 0 },
    invalidateToken: { type: Number, value: 0 },
    checkToken: { type: Number, value: 0 },
    resetToken: { type: Number, value: 0 },
    hideToken: { type: Number, value: 0 },
    restorePlaceId: { type: String, value: '' },
    restoreToken: { type: Number, value: 0 },
    mountAttempt: { type: Number, value: 0 },
  },
  data: {
    loading: false,
    loadError: '',
    retryRevision: 0,
    placeEntryRevision: 0,
    mapOverviewRevision: 0,
    mapEmpty: true,
    places: [] as (MapPlaceVO | SlimMapPlace)[],
    mapPlaceChips: null as (MapPlaceVO | MapPlaceChip)[] | null,
    mapPlaceChipsHasMore: false,
    cities: [] as MapCityStat[],
    mapPlaceCount: 0,
    mapMemoryCount: 0,
    mapCityCount: 0,
    unknownCityMomentCount: 0,
    selectedMapChipId: '',
    selectedMapPlaceId: '',
    selectedMapPlace: null as MapPlace | null,
    mapOverview: true,
    mapCoverUrl: '',
    mapCoverAttempt: 0,
    mapCoverFailed: false,
    mapStoryState: 'idle' as 'idle' | 'loading' | 'failed',
    mapStoryRetryRevision: 0,
  },
  lifetimes: {
    attached() {
      const state = stateOf(this)
      state.attached = true
      state.detached = false
      if (this.properties.mountAttempt) {
        this.triggerEvent('ready', { attempt: this.properties.mountAttempt })
      }
      if (this.properties.active) {
        void this.loadMap({ independent: true })
      }
    },
    detached() {
      const state = stateOf(this)
      state.attached = false
      state.detached = true
      state.secondaryRevision++
      state.mapStoryRevision++
    },
  },
  observers: {
    mountAttempt(attempt: number) {
      if (attempt) this.triggerEvent('ready', { attempt })
    },
    active(active: boolean) {
      const state = stateOf(this)
      if (!state.attached || state.detached) return
      state.secondaryRevision++
      if (!active) {
        this.setData({
          loading: false,
          loadError: '',
          retryRevision: this.data.retryRevision + 1,
          placeEntryRevision: this.data.placeEntryRevision + 1,
        })
        return
      }
      const restore = this.buildRestorePatch()
      this.setData({
        loading: false,
        loadError: '',
        retryRevision: this.data.retryRevision + 1,
        placeEntryRevision: this.data.placeEntryRevision + 1,
        mapCoverAttempt: this.data.mapCoverAttempt + 1,
        mapStoryRetryRevision: this.data.mapStoryRetryRevision + 1,
        ...restore,
      })
      void this.loadMap({ independent: true })
    },
    hideToken(token: number) {
      const state = stateOf(this)
      if (token <= 0 || !state.attached || state.detached) return
      this.setData({
        retryRevision: this.data.retryRevision + 1,
        placeEntryRevision: this.data.placeEntryRevision + 1,
        ...(this.data.mapCoverFailed ? { mapCoverAttempt: this.data.mapCoverAttempt + 1 } : {}),
        mapStoryRetryRevision: this.data.mapStoryRetryRevision + 1,
      })
    },
    resetToken(token: number) {
      if (token <= 0) return
      const state = stateOf(this)
      state.secondaryRevision++
      state.mapInvalidationRevision++
      state.mapRead = null
      state.mapLoaded = false
      state.mapSnapshot = null
      state.mapStoryRevision++
      state.mapLegacyStories = undefined
      state.mapCoverRecoveries = undefined
      state.mapCoverRetry = undefined
      state.mapSpaceId = undefined
      state.mapOwner = ''
      state.allMapPlaces = []
      state.mapChipWindowLimit = MAP_CHIP_WINDOW_SIZE
      this.setData({
        ...this.mapSelectionData(null),
        selectedMapChipId: '',
        mapOverview: true,
        mapEmpty: true,
        places: [],
        mapPlaceChips: null,
        mapPlaceChipsHasMore: false,
        cities: [],
        mapPlaceCount: 0,
        mapMemoryCount: 0,
        mapCityCount: 0,
        unknownCityMomentCount: 0,
        loading: false,
        loadError: '',
        placeEntryRevision: this.data.placeEntryRevision + 1,
        retryRevision: this.data.retryRevision + 1,
      })
    },
    invalidateToken(token: number) {
      if (token <= 0) return
      const state = stateOf(this)
      state.secondaryRevision++
      state.mapInvalidationRevision++
      state.mapRead = null
      state.mapLoaded = false
    },
    checkToken(token: number) {
      const state = stateOf(this)
      if (token <= 0 || !state.attached || state.detached || !this.properties.active) return
      if (state.mapRead && (state.mapRead.sessionKey !== mapSessionKey())) {
        void this.loadMap()
      } else if (!state.mapLoaded) {
        void this.loadMap()
      } else {
        void this.loadMap()
      }
    },
    refreshToken(token: number) {
      const state = stateOf(this)
      if (token <= 0 || !state.attached || state.detached || !this.properties.active) return
      void this.loadMap({ force: true, independent: true })
    },
    restoreToken(token: number) {
      const state = stateOf(this)
      if (token <= 0 || !state.attached || state.detached || !this.properties.active) return
      const restore = this.buildRestorePatch()
      if (Object.keys(restore).length) this.setData(restore)
    },
  },
  methods: {
    buildRestorePatch() {
      const state = stateOf(this)
      const restoreId = this.properties.restorePlaceId
      const sourcePlaces = state.allMapPlaces.length ? state.allMapPlaces : (this.data.places as MapPlaceVO[])
      const savedIndex = restoreId && restoreId === this.data.selectedMapPlaceId
        ? sourcePlaces.findIndex(place => place.id === restoreId)
        : -1
      if (savedIndex >= state.mapChipWindowLimit) {
        state.mapChipWindowLimit = Math.min(sourcePlaces.length, savedIndex + MAP_CHIP_WINDOW_SIZE)
      }
      const mapChipWindow = state.allMapPlaces.length > MAP_PLACE_FULL_THRESHOLD
        ? this.buildMapChipWindow(state.allMapPlaces, (savedIndex >= 0 ? restoreId : '') || this.data.selectedMapPlaceId)
        : null
      return {
        ...(mapChipWindow ?? {}),
        ...(savedIndex >= 0 ? { selectedMapChipId: `embedded-place-${savedIndex}` } : {}),
      }
    },

    isCurrentPlaceEntry(revision: unknown): boolean {
      const state = stateOf(this)
      return !state.detached && this.properties.active && revision === this.data.placeEntryRevision
    },

    loadMap(options: { force?: boolean; independent?: boolean } = {}) {
      const state = stateOf(this)
      if (state.detached || !this.properties.active) return Promise.resolve()
      const revision = ++state.secondaryRevision
      const sessionKey = mapSessionKey()
      this.triggerEvent('read')
      const done = this.readMap(revision, sessionKey, options)
      state.mapRead = { revision, sessionKey, done }
      return done
    },

    async readMap(revision: number, sessionKey: string, options: { force?: boolean; independent?: boolean }) {
      const state = stateOf(this)
      const coupleId = getSession()?.coupleId
      const isCurrent = () => !state.detached && revision === state.secondaryRevision &&
        this.properties.active && sessionKey === mapSessionKey()
      this.setData({ loading: true, loadError: '' })
      try {
        const snapshot = await listMapPlaces({ deferCoverUrls: true, ...options })
        if (!isCurrent()) return
        state.mapLoaded = true
        if (snapshot === state.mapSnapshot) return
        state.mapSnapshot = snapshot
        state.mapLegacyStories = undefined
        const covers = state.mapCoverRecoveries?.sessionKey === sessionKey ? state.mapCoverRecoveries.recoveries : undefined
        const { places: rawPlaces, cities, unknownCityMomentCount = 0 } = snapshot
        const places = labelMapPlaces(rawPlaces)
        const previous = state.mapSpaceId === coupleId
          ? places.find(place => place.id === this.data.selectedMapPlaceId)
          : undefined
        const samePlaceList = state.mapSpaceId === coupleId && places.length === state.allMapPlaces.length
        state.allMapPlaces = places
        state.mapSpaceId = coupleId
        state.mapOwner = currentMapOwner()
        const selectedMapPlace = previous ?? places[0] ?? null
        const previousIndex = previous ? places.indexOf(previous) : -1
        if (!samePlaceList || previousIndex < 0) {
          state.mapChipWindowLimit = Math.max(MAP_CHIP_WINDOW_SIZE, previousIndex >= 0 ? previousIndex + MAP_CHIP_WINDOW_SIZE : MAP_CHIP_WINDOW_SIZE)
        } else if (previousIndex >= state.mapChipWindowLimit) {
          state.mapChipWindowLimit = Math.min(places.length, previousIndex + MAP_CHIP_WINDOW_SIZE)
        }
        const recoveries = new Map<string, MapPlaceCoverRecovery>()
        if (covers?.size) {
          for (const place of places) {
            if (place.id === selectedMapPlace?.id) continue
            const recovery = covers.get(place.id)
            if (recovery && (!place.latestMomentId || sameMapPlaceCover(place, recovery.place))) {
              recoveries.set(place.id, recovery)
            }
          }
        }
        state.mapCoverRecoveries = { sessionKey, recoveries }
        const previousPlace = this.data.selectedMapPlace
        const remembered = selectedMapPlace ? covers?.get(selectedMapPlace.id) : undefined
        const coverRetry = state.mapCoverRetry?.sessionKey === sessionKey ? state.mapCoverRetry : undefined
        const coverRecovery = previousPlace && selectedMapPlace?.id === previousPlace.id
          ? coverRetry ?? (previousPlace.latestMomentId && this.data.mapCoverFailed
            ? rememberMapPlaceCoverFailure(previousPlace, this.data.mapCoverUrl, remembered)
            : remembered)
          : remembered
        const sameCover = !options.force && coverRecovery && sameMapPlaceCover(selectedMapPlace, coverRecovery.place)
        const keepCoverFailure = sameCover && coverRecovery.retry === false
        const legacyCover = !options.force && selectedMapPlace && !selectedMapPlace.latestMomentId &&
          selectedMapPlace.id === coverRecovery?.place.id ? coverRecovery : undefined
        const pendingCover = sameCover && coverRecovery?.retry ? coverRecovery : legacyCover
        const hideCover = pendingCover && selectedMapPlace &&
          (sameCover || pendingCover.failedUrls.includes(mapPlaceCoverUrl(selectedMapPlace)))
        const slimPlaces = places.length > MAP_PLACE_FULL_THRESHOLD
        const previousSelectedId = this.data.selectedMapPlaceId
        this.setData({
          mapEmpty: places.length === 0,
          places: slimPlaces ? places.map(toSlimMapPlace) : places,
          ...this.buildMapChipWindow(places, selectedMapPlace?.id ?? ''),
          cities: places.length ? cities : [],
          mapPlaceCount: places.length,
          mapMemoryCount: places.reduce((sum, place) => sum + place.momentCount, 0),
          mapCityCount: places.length ? cities.length : 0,
          unknownCityMomentCount,
          selectedMapChipId: previous && !this.data.mapOverview ? `embedded-place-${previousIndex}` : '',
          mapOverview: !previous || this.data.mapOverview,
          placeEntryRevision: this.data.placeEntryRevision + 1,
          ...this.mapSelectionData(selectedMapPlace),
          ...(keepCoverFailure ? { mapCoverUrl: coverRecovery.failedUrls[0] ?? '', mapCoverFailed: true } : {}),
          ...(hideCover ? { mapCoverUrl: '' } : {}),
        })
        if ((selectedMapPlace?.id ?? '') !== previousSelectedId) {
          this.triggerEvent('placeselect', { placeId: selectedMapPlace?.id ?? '' })
        }
        if (keepCoverFailure) {
          state.mapStoryRevision++
          state.mapCoverRetry = undefined
          recoveries.set(coverRecovery.place.id, coverRecovery)
        } else void this.loadMapStory(selectedMapPlace, pendingCover)
      } catch (err) {
        if (!isCurrent()) return
        const msg = err instanceof Error ? err.message : '地图加载失败'
        wx.showToast({ title: msg, icon: 'none' })
        this.setData({ loadError: msg, retryRevision: this.data.retryRevision + 1 })
      } finally {
        if (revision === state.secondaryRevision) this.setData({ loading: false })
      }
    },

    findMapPlace(id: string): MapPlaceVO | undefined {
      const state = stateOf(this)
      return (state.allMapPlaces.length ? state.allMapPlaces : (this.data.places as MapPlaceVO[])).find(item => item.id === id)
    },

    buildMapChipWindow(places: MapPlaceVO[], selectedId?: string, limit?: number) {
      const state = stateOf(this)
      const targetId = selectedId ?? this.data.selectedMapPlaceId
      const baseLimit = limit ?? state.mapChipWindowLimit
      if (places.length <= MAP_PLACE_FULL_THRESHOLD) {
        return {
          mapPlaceChips: null as MapPlaceChip[] | null,
          mapPlaceChipsHasMore: false,
        }
      }
      const selectedIndex = targetId ? places.findIndex(item => item.id === targetId) : -1
      const effectiveLimit = selectedIndex >= baseLimit
        ? Math.min(places.length, selectedIndex + MAP_CHIP_WINDOW_SIZE)
        : Math.min(places.length, baseLimit)
      state.mapChipWindowLimit = effectiveLimit
      return {
        mapPlaceChips: places.slice(0, effectiveLimit).map(toMapPlaceChip),
        mapPlaceChipsHasMore: places.length > effectiveLimit,
      }
    },

    onLoadMoreMapChips(e?: WechatMiniprogram.BaseEvent) {
      const state = stateOf(this)
      if (e?.currentTarget?.dataset?.placeEntryRevision !== undefined &&
          !this.isCurrentPlaceEntry(e.currentTarget.dataset.placeEntryRevision)) return
      if (!this.data.mapPlaceChipsHasMore || !state.allMapPlaces.length) return
      const currentLength = this.data.mapPlaceChips?.length ?? 0
      const nextLimit = Math.min(state.allMapPlaces.length, Math.max(state.mapChipWindowLimit, currentLength) + MAP_CHIP_WINDOW_SIZE)
      if (nextLimit <= currentLength) return
      state.mapChipWindowLimit = nextLimit
      const patch: Record<string, unknown> = { mapPlaceChipsHasMore: state.allMapPlaces.length > nextLimit }
      if (this.data.mapPlaceChips) {
        state.allMapPlaces.slice(currentLength, nextLimit).forEach((place, offset) => {
          patch[`mapPlaceChips[${currentLength + offset}]`] = toMapPlaceChip(place)
        })
      } else {
        patch.mapPlaceChips = state.allMapPlaces.slice(0, nextLimit).map(toMapPlaceChip)
      }
      this.setData(patch)
    },

    onTapMapPlace(e: WechatMiniprogram.BaseEvent) {
      const id = String(e.currentTarget.dataset.id || '')
      this.selectMapPlace(id)
    },

    mapSelectionData(place: MapPlace | null) {
      return {
        selectedMapPlaceId: place?.id ?? '',
        selectedMapPlace: place,
        mapCoverUrl: place ? mapPlaceCoverUrl(place) : '',
        mapCoverAttempt: this.data.mapCoverAttempt + 1,
        mapCoverFailed: false,
        mapStoryState: 'idle' as const,
      }
    },

    selectMapPlace(id: string, revealChip = false) {
      const state = stateOf(this)
      const sourcePlaces = state.allMapPlaces.length ? state.allMapPlaces : (this.data.places as MapPlaceVO[])
      const index = sourcePlaces.findIndex(item => item.id === id)
      const place = sourcePlaces[index]
      if (!place || state.mapSpaceId !== getSession()?.coupleId) return
      const scrollRevision = ++state.mapChipScrollRevision
      const chip = revealChip ? `embedded-place-${index}` : ''
      const repeat = chip && chip === this.data.selectedMapChipId
      const samePlace = id === this.data.selectedMapPlaceId
      if (!samePlace) lightHaptic()
      const covers = state.mapCoverRecoveries
      const remembered = covers?.sessionKey === mapSessionKey() ? covers.recoveries.get(id) : undefined
      const recovery = remembered && (!place.latestMomentId || sameMapPlaceCover(place, remembered.place))
        ? remembered : undefined
      const selection = this.mapSelectionData(place)
      if (recovery && (place.latestMomentId || recovery.failedUrls.includes(selection.mapCoverUrl))) selection.mapCoverUrl = ''
      const needsChipExpand = state.allMapPlaces.length > MAP_PLACE_FULL_THRESHOLD &&
        index >= (this.data.mapPlaceChips?.length ?? 0)
      const patch = {
        mapOverview: false,
        mapOverviewRevision: this.data.mapOverviewRevision + 1,
        selectedMapChipId: repeat ? '' : chip,
        ...(needsChipExpand ? this.buildMapChipWindow(state.allMapPlaces, id) : {}),
        ...(samePlace ? {} : { ...selection, placeEntryRevision: this.data.placeEntryRevision + 1 }),
      }
      if (repeat) {
        this.setData(patch, () => {
          const currentPlace = state.allMapPlaces.length ? state.allMapPlaces[index] : this.data.places[index]
          if (scrollRevision === state.mapChipScrollRevision && !state.detached && this.properties.active &&
              !this.data.mapOverview && currentPlace?.id === id && state.mapSpaceId === getSession()?.coupleId) {
            this.setData({ selectedMapChipId: chip })
          }
        })
      } else this.setData(patch)
      if (!samePlace) this.triggerEvent('placeselect', { placeId: id })
      if (samePlace) {
        if (this.data.mapStoryState === 'failed') this.onRetryMapStory()
        else if (this.data.mapCoverFailed) this.onRetryMapCover()
        return
      }
      void this.loadMapStory(place, recovery)
    },

    onShowAllMapPlaces(e: WechatMiniprogram.BaseEvent) {
      const state = stateOf(this)
      const { placeEntryRevision, mapOverviewRevision } = e.currentTarget.dataset
      if (this.data.mapOverview || !this.isCurrentPlaceEntry(placeEntryRevision) ||
          mapOverviewRevision !== this.data.mapOverviewRevision || state.mapSpaceId !== getSession()?.coupleId) return
      state.mapChipScrollRevision++
      this.setData({ mapOverview: true, selectedMapChipId: '' })
    },

    onMapCoverError(event: WechatMiniprogram.BaseEvent) {
      const state = stateOf(this)
      const place = this.data.selectedMapPlace
      const failedUrl = this.data.mapCoverUrl
      if (state.detached || !this.properties.active || !place || !failedUrl ||
        state.mapSpaceId !== getSession()?.coupleId ||
        Number(event.currentTarget.dataset.coverAttempt) !== this.data.mapCoverAttempt) return
      const recoveries = this.getMapCoverRecoveries(mapSessionKey())
      recoveries.set(place.id, rememberMapPlaceCoverFailure(place, failedUrl, recoveries.get(place.id)))
      this.setData({ mapCoverFailed: true })
    },

    onRetryMapCover(event?: WechatMiniprogram.BaseEvent) {
      const state = stateOf(this)
      const place = this.data.selectedMapPlace
      if (state.detached || !this.properties.active || !place || !this.data.mapCoverFailed ||
        state.mapSpaceId !== getSession()?.coupleId ||
        (event && Number(event.currentTarget.dataset.coverAttempt) !== this.data.mapCoverAttempt)) return
      const remembered = this.getMapCoverRecoveries(mapSessionKey()).get(place.id)
      const recovery = rememberMapPlaceCoverFailure(place, this.data.mapCoverUrl, remembered)
      this.setData({ mapCoverUrl: '', mapCoverAttempt: this.data.mapCoverAttempt + 1, mapCoverFailed: false })
      void this.loadMapStory(place, { ...recovery, retry: true })
    },

    onRetryMapStory(event?: WechatMiniprogram.BaseEvent) {
      const state = stateOf(this)
      if (state.detached || !this.properties.active || this.data.mapStoryState !== 'failed' ||
          state.mapSpaceId !== getSession()?.coupleId ||
          (event && Number(event.currentTarget.dataset.storyRetryRevision) !== this.data.mapStoryRetryRevision)) return
      const recovery = state.mapCoverRetry?.sessionKey === mapSessionKey() ? state.mapCoverRetry : undefined
      return this.loadMapStory(this.data.selectedMapPlace, recovery)
    },

    onRetryMap(e?: WechatMiniprogram.BaseEvent) {
      const state = stateOf(this)
      if (state.detached || !this.properties.active || this.data.loading || !this.data.loadError) return
      if (e && e.currentTarget?.dataset?.retryRevision !== this.data.retryRevision) return
      void this.loadMap()
    },

    getLegacyMapStory(place: MapPlace, sessionKey: string): Promise<MapPlace> {
      const state = stateOf(this)
      if (state.mapLegacyStories?.sessionKey !== sessionKey) {
        state.mapLegacyStories = { sessionKey, stories: new Map() }
      }
      const { stories } = state.mapLegacyStories
      const existing = stories.get(place.id)
      if (existing) return existing
      const isCurrent = () => !state.detached && state.mapLegacyStories?.stories === stories && sessionKey === mapSessionKey()
      const request = getMapPlaceStory(place, isCurrent).catch(() => place).then(story => {
        if (!story.latestMomentId) stories.delete(place.id)
        return story
      })
      stories.set(place.id, request)
      return request
    },

    getMapCoverRecoveries(sessionKey: string) {
      const state = stateOf(this)
      if (state.mapCoverRecoveries?.sessionKey !== sessionKey) {
        state.mapCoverRecoveries = { sessionKey, recoveries: new Map() }
      }
      return state.mapCoverRecoveries.recoveries
    },

    async loadMapStory(place: MapPlace | null, recovery?: MapPlaceCoverRecovery) {
      const state = stateOf(this)
      const revision = ++state.mapStoryRevision
      const sessionKey = mapSessionKey()
      state.mapCoverRetry = recovery && { ...recovery, sessionKey }
      if (!place || state.detached) return
      const isCurrent = () => !state.detached && revision === state.mapStoryRevision && sessionKey === mapSessionKey()
      const recoveries = this.getMapCoverRecoveries(sessionKey)
      if (recovery) recoveries.set(place.id, recovery)
      if (!place.latestMomentId) this.setData({ mapStoryState: 'loading' })
      let preserveRecovery = false
      try {
        const story = await (place.latestMomentId
          ? getSelectedMapPlaceStory(place, recovery?.retry === true)
          : this.getLegacyMapStory(place, sessionKey))
        if (!isCurrent()) return
        if (!story.latestMomentId) {
          preserveRecovery = Boolean(recovery)
          this.setData({ mapStoryState: 'failed', mapStoryRetryRevision: this.data.mapStoryRetryRevision + 1 })
          return
        }
        const matchingRecovery = recovery && (place === recovery.place || sameMapPlaceCover(story, recovery.place))
          ? recovery : undefined
        if (!matchingRecovery) recoveries.delete(place.id)
        const keepFailure = matchingRecovery?.retry === false
        this.setData({
          mapStoryState: 'idle',
          ...(story !== place ? { selectedMapPlace: story } : {}),
          ...(keepFailure ? { mapCoverUrl: matchingRecovery.failedUrls[0] ?? '', mapCoverFailed: true } : {}),
        })
        if (keepFailure) return
        const retry = matchingRecovery?.retry === true
        const pending = matchingRecovery?.pending ?? resolveMapPlaceCover(story, retry ? matchingRecovery.failedUrls : undefined)
        const activeRetry = retry ? { ...matchingRecovery, place: story, pending } : undefined
        state.mapCoverRetry = activeRetry && { ...activeRetry, sessionKey }
        if (activeRetry) recoveries.set(place.id, activeRetry)
        const url = await pending
        if (isCurrent()) {
          if (url !== this.data.mapCoverUrl) {
            this.setData({ mapCoverUrl: url, mapCoverAttempt: this.data.mapCoverAttempt + 1, mapCoverFailed: false })
          }
        }
      } catch {
        if (isCurrent()) {
          const failed = recoveries.get(place.id)
          if (failed) recoveries.set(place.id, { place: failed.place, failedUrls: failed.failedUrls, retry: false })
          this.setData({ mapCoverFailed: true })
        }
      } finally {
        if (revision === state.mapStoryRevision && !preserveRecovery) state.mapCoverRetry = undefined
      }
    },

    onSelectMapPlace(e: WechatMiniprogram.CustomEvent<{ id: string }>) {
      this.selectMapPlace(e.detail.id, true)
    },

    placeTimelinePayload(place: MapPlace) {
      const chipAddress = this.findMapPlace(place.id)?.chipAddress
      const label = chipAddress ? `${place.name} · ${chipAddress}` : place.name
      return { place, label }
    },

    onTapMapStory(event?: WechatMiniprogram.BaseEvent) {
      const state = stateOf(this)
      const place = this.data.selectedMapPlace
      if (!place || state.detached || !this.properties.active || state.mapSpaceId !== getSession()?.coupleId) return
      const target = event?.currentTarget?.dataset
      const id = place.latestMomentId || ''
      if (target && (target.placeId !== place.id || target.id !== id ||
          (!id && !this.isCurrentPlaceEntry(target.placeEntryRevision)))) return
      if (!id) {
        this.triggerEvent('openplace', this.placeTimelinePayload(place))
        return
      }
      this.triggerEvent('openstory', { id, locationKey: place.id })
    },

    onRecordMapVisit(e: WechatMiniprogram.BaseEvent) {
      const state = stateOf(this)
      const { selectedMapPlace: place, mapOverview, loading, loadError } = this.data
      const { placeId, placeEntryRevision } = e.currentTarget.dataset
      if (!place || mapOverview || loading || loadError || placeId !== place.id ||
          !this.isCurrentPlaceEntry(placeEntryRevision) || state.mapSpaceId !== getSession()?.coupleId) return
      this.triggerEvent('recordvisit', { place })
    },

    onOpenMapPlace(e: WechatMiniprogram.BaseEvent) {
      const state = stateOf(this)
      const place = this.data.selectedMapPlace
      if (!place || state.detached || !this.properties.active) return
      const { placeId, placeEntryRevision } = e.currentTarget.dataset
      if (placeEntryRevision !== undefined && (!this.isCurrentPlaceEntry(placeEntryRevision) || placeId !== place.id ||
          (state.mapSpaceId !== undefined && state.mapSpaceId !== getSession()?.coupleId))) return
      this.triggerEvent('openplace', this.placeTimelinePayload(place))
    },

    onOpenFullFootprint(e: WechatMiniprogram.BaseEvent) {
      const state = stateOf(this)
      const { placeId, placeEntryRevision } = e.currentTarget.dataset
      if (!this.isCurrentPlaceEntry(placeEntryRevision) || state.mapOwner !== currentMapOwner()) return
      if (placeId && (placeId !== this.data.selectedMapPlaceId || state.mapSpaceId !== getSession()?.coupleId)) return
      this.triggerEvent('openfootprint', { placeId: placeId || '' })
    },

    onTapCompose() {
      this.triggerEvent('compose')
    },
  },
})
