import { MapPlace } from '../../../../services/types'
import { getMapTheme, ThemeId } from '../../../../services/theme'

declare global {
  namespace WechatMiniprogram {
    // The installed API typings omit the native <map> polyline property.
    interface MapPolyline {
      points: Array<{ latitude: number; longitude: number }>
      color: string
      width: number
      dottedLine: boolean
    }
  }
}

type MarkerState = {
  nextId: number
  ids: Map<string, number>
  indices: Map<string, number>
  selectedIndex: number
  colors: ReturnType<typeof getMapTheme>
  signature: string
}

const markerStates = new WeakMap<object, MarkerState>()
const mapContexts = new WeakMap<object, WechatMiniprogram.MapContext>()
const clusteredMaps = new WeakSet<object>()

function markerSignature(places: (MapPlace & { chipAddress?: string })[], themeId: ThemeId): string {
  return `${themeId}|${places.map(place =>
    `${place.id}:${place.latitude}:${place.longitude}:${place.name}:${place.momentCount}:${place.chipAddress ?? place.address ?? ''}`
  ).join('\n')}`
}

function calloutStyle(selected: boolean, colors: MarkerState['colors']) {
  return {
    color: selected ? colors.selectedText : colors.text,
    bgColor: selected ? colors.selectedBg : colors.surface,
    display: selected ? 'ALWAYS' : 'BYCLICK',
  }
}

Component({
  properties: {
    places: { type: Array, value: [] },
    polyline: { type: Array, value: [] as WechatMiniprogram.MapPolyline[] },
    selectedId: { type: String, value: '' },
    overview: { type: Boolean, value: true },
    centerRevision: { type: Number, value: 0 },
    themeId: { type: String, value: 'lavender' },
  },
  data: {
    markers: [] as { latitude: number; longitude: number }[],
    points: [] as { latitude: number; longitude: number }[],
    latitude: 31.23,
    longitude: 121.47,
    overviewScale: 10,
  },
  lifetimes: {
    ready() {
      if (typeof wx === 'undefined') return
      try {
        const map = wx.createMapContext?.('footprint-map', this)
        if (!map) return
        mapContexts.set(this, map)
        this.initCluster()
        this.fitOverview()
      } catch { /* Map context may be unavailable on older clients. */ }
    },
    detached() {
      mapContexts.delete(this)
      clusteredMaps.delete(this)
    },
  },
  observers: {
    'places, themeId'(places: (MapPlace & { chipAddress?: string })[], themeId: ThemeId) {
      places = places.filter(({ latitude, longitude }) => Number.isFinite(latitude) && Math.abs(latitude) <= 90 &&
        Number.isFinite(longitude) && Math.abs(longitude) <= 180)
      const previous = markerStates.get(this)
      const signature = markerSignature(places, themeId)
      if (previous && previous.signature === signature && this.data.markers.length === places.length) {
        const nextIndex = previous.indices.get(this.properties.selectedId) ?? 0
        if (nextIndex !== previous.selectedIndex) {
          const selected = this.data.markers[nextIndex]
          if (selected) {
            const patch: Record<string, unknown> = { latitude: selected.latitude, longitude: selected.longitude }
            for (const position of [previous.selectedIndex, nextIndex]) {
              for (const [key, value] of Object.entries(calloutStyle(position === nextIndex, previous.colors))) {
                patch[`markers[${position}].callout.${key}`] = value
              }
            }
            previous.selectedIndex = nextIndex
            this.setData(patch)
          }
        }
        return
      }
      const state: MarkerState = {
        nextId: previous?.nextId ?? 1,
        ids: new Map(), indices: new Map(), selectedIndex: 0, colors: getMapTheme(themeId), signature,
      }
      const nameCounts = new Map<string, number>()
      for (const [index, { id, name }] of places.entries()) {
        state.ids.set(id, previous?.ids.get(id) ?? state.nextId++)
        state.indices.set(id, index)
        nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1)
      }
      state.selectedIndex = state.indices.get(this.properties.selectedId) ?? 0
      markerStates.set(this, state)
      const selected = places[state.selectedIndex]
      if (!selected) {
        this.setData({ markers: [], points: [] })
        return
      }
      const points = places.map(({ latitude, longitude }) => ({ latitude, longitude }))
      const coordinatesChanged = points.length !== this.data.points.length || points.some(({ latitude, longitude }, index) => {
        const previousPoint = this.data.points[index]
        return latitude !== previousPoint.latitude || longitude !== previousPoint.longitude
      })
      const centerChanged = selected.latitude !== this.data.latitude || selected.longitude !== this.data.longitude
      this.setData({
        ...(coordinatesChanged ? { overviewScale: places.length === 1 ? 14 : 8, points } : {}),
        ...(centerChanged ? { latitude: selected.latitude, longitude: selected.longitude } : {}),
        markers: places.map((place, index) => {
          const address = place.chipAddress?.trim() ?? ((nameCounts.get(place.name) ?? 0) > 1 ? place.address?.trim() : '')
          return {
            id: state.ids.get(place.id), latitude: place.latitude, longitude: place.longitude,
            title: place.name, iconPath: '/assets/footprint-pin.png', width: 24, height: 32,
            joinCluster: places.length > 1,
            callout: {
              content: `${place.name} · ${place.momentCount} 条回忆${address ? `\n${address}` : ''}`,
              fontSize: 12, padding: 8, borderRadius: 8,
              ...calloutStyle(index === state.selectedIndex, state.colors),
            },
          }
        }),
      }, () => {
        if (coordinatesChanged) this.initCluster()
      })
    },
    'places, overview'() {
      this.scheduleOverviewFit()
    },
    centerRevision() {
      if (typeof wx !== 'undefined' && wx.nextTick) wx.nextTick(() => this.recenter())
      else this.recenter()
    },
    selectedId(selectedId: string) {
      const state = markerStates.get(this)
      if (!state) return
      const index = state.indices.get(selectedId) ?? 0
      const selected = this.data.markers[index]
      if (!selected || index === state.selectedIndex) return
      const patch: Record<string, unknown> = { latitude: selected.latitude, longitude: selected.longitude }
      for (const position of [state.selectedIndex, index]) {
        for (const [key, value] of Object.entries(calloutStyle(position === index, state.colors))) {
          patch[`markers[${position}].callout.${key}`] = value
        }
      }
      state.selectedIndex = index
      this.setData(patch)
    },
  },
  methods: {
    recenter() {
      if (this.properties.overview) return
      const state = markerStates.get(this)
      const index = state?.indices.get(this.properties.selectedId)
      const selected = index === undefined ? undefined : this.data.markers[index]
      if (!selected) return
      const { latitude, longitude } = selected
      try { mapContexts.get(this)?.moveToLocation?.({ latitude, longitude }) }
      catch { /* The bound coordinates remain available on older clients. */ }
    },
    initCluster() {
      const map = mapContexts.get(this)
      if (!map || !map.initMarkerCluster || this.data.points.length < 2 || clusteredMaps.has(this)) return
      clusteredMaps.add(this)
      try {
        map.initMarkerCluster({ enableDefaultStyle: true, zoomOnClick: true, fail: () => { clusteredMaps.delete(this) } })
      } catch { clusteredMaps.delete(this) }
    },
    scheduleOverviewFit() {
      if (!this.properties.overview || !mapContexts.has(this)) return
      if (wx.nextTick) wx.nextTick(() => this.fitOverview())
      else this.fitOverview()
    },
    fitOverview() {
      const { points } = this.data
      if (!this.properties.overview || points.length < 2) return
      try {
        mapContexts.get(this)?.includePoints?.({ points, padding: [48, 48, 48, 48] })
      } catch { /* Keep the bound center and scale when positioning is unavailable. */ }
    },
    onMarkerTap(e: WechatMiniprogram.CustomEvent<{ markerId: number }>) {
      this.selectMarker(e)
    },
    onCalloutTap(e: WechatMiniprogram.CustomEvent<{ markerId: number }>) {
      this.selectMarker(e, true)
    },
    selectMarker(e: WechatMiniprogram.CustomEvent<{ markerId: number }>, fromCallout = false) {
      const markerId = Number(e.detail?.markerId)
      const ids = markerStates.get(this)?.ids
      if (!ids) return
      for (const [id, currentMarkerId] of ids) {
        if (currentMarkerId !== markerId) continue
        this.triggerEvent('select', fromCallout ? { id, fromCallout } : { id })
        return
      }
    },
  },
})
