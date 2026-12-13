import { callOurs, getHomeWriteRevision } from '../../../../services/cloud-api'
import { todayKey } from '../../../../services/date'
import { getSession } from '../../../../services/session'
import { getAnniversaryScope, getCouple, getIdentity, getYearHeatmap } from '../../../../services/store'
import type { Anniversary, YearHeatmap, YearHeatmapDay } from '../../../../services/types'
import { lightHaptic } from '../../../../utils/haptics'

const HEATMAP_CACHE_TTL_MS = 60_000

type HeatmapCell = YearHeatmapDay & { key: string; label: string }
type HeatmapCacheEntry = {
  result: YearHeatmap
  cachedAt: number
  writeRevision: number
  timelineVersion?: number
  anniversaryVersion?: number
  hostTimelineVersion: number
}

type ImprintState = {
  detached: boolean
  heatmapCache: Map<string, HeatmapCacheEntry>
  heatmapWriteRevision: number | null
  heatmapWriteTimer: ReturnType<typeof setTimeout> | undefined
  staleHeatmapKeys: Set<string>
  heatmapReads: Map<string, Promise<YearHeatmap>>
  heatmapFailures: Set<string>
  anniversaryOpening: symbol | undefined
}

const states = new WeakMap<object, ImprintState>()

function stateOf(instance: object): ImprintState {
  let state = states.get(instance)
  if (!state) {
    state = {
      detached: false,
      heatmapCache: new Map(),
      heatmapWriteRevision: null,
      heatmapWriteTimer: undefined,
      staleHeatmapKeys: new Set(),
      heatmapReads: new Map(),
      heatmapFailures: new Set(),
      anniversaryOpening: undefined,
    }
    states.set(instance, state)
  }
  return state
}

function recapMonthKey(year: number, month: number): string {
  return `${year}-${String(month).padStart(2, '0')}`
}

function heatmapMonths(result: YearHeatmap) {
  const { year } = result
  const days = new Map(result.days.map(day => [day.date, day]))
  return Array.from({ length: 12 }, (_, month) => {
    const prefix = recapMonthKey(year, month + 1)
    const offset = (new Date(Date.UTC(year, month, 1)).getUTCDay() + 6) % 7
    const length = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
    const cells: HeatmapCell[] = Array.from({ length: Math.ceil((offset + length) / 7) * 7 }, (_, index) => {
      const day = index - offset + 1
      if (day < 1 || day > length) return { key: String(index), date: '', label: '', count: 0, level: 0 }
      const date = `${prefix}-${String(day).padStart(2, '0')}`
      const value = days.get(date) ?? { date, count: 0, level: 0 as const }
      return { ...value, key: date, label: `${year} 年 ${month + 1} 月 ${day} 日` }
    })
    return { month: month + 1, cells }
  })
}

function currentHeatmapOwner(): string {
  try {
    const { openid, role } = getIdentity()
    return JSON.stringify([openid, role, getCouple()?.id ?? getSession()?.coupleId])
  } catch {
    return ''
  }
}

function sessionVersions() {
  try {
    const session = getSession()
    const timelineVersion = session?.timelineVersion ?? session?.couple?.timelineVersion
    const anniversaryVersion = session?.anniversaryVersion ?? session?.couple?.anniversaryVersion
    return {
      timelineVersion: typeof timelineVersion === 'number' ? timelineVersion : undefined,
      anniversaryVersion: typeof anniversaryVersion === 'number' ? anniversaryVersion : undefined,
    }
  } catch {
    return { timelineVersion: undefined, anniversaryVersion: undefined }
  }
}

Component({
  options: {
    styleIsolation: 'apply-shared',
  },
  properties: {
    year: { type: Number, value: 0 },
    years: { type: Array, value: [] as number[] },
    yearIndex: { type: Number, value: 0 },
    yearPickerRevision: { type: Number, value: 0 },
    active: { type: Boolean, value: false },
    openingZine: { type: Boolean, value: false },
    today: { type: String, value: '' },
    timelineVersion: { type: Number, value: -1 },
    refreshToken: { type: Number, value: 0 },
    invalidateToken: { type: Number, value: 0 },
    checkToken: { type: Number, value: 0 },
    mountAttempt: { type: Number, value: 0 },
  },
  data: {
    yearHeatmap: null as { year: number; totalMoments: number; activeDays: number; longestStreak: number; months: ReturnType<typeof heatmapMonths> } | null,
    heatmapErrorYear: 0,
    heatmapDay: null as (HeatmapCell & { year: number }) | null,
  },
  lifetimes: {
    attached() {
      const state = stateOf(this)
      state.detached = false
      if (this.properties.mountAttempt) {
        this.triggerEvent('ready', { attempt: this.properties.mountAttempt })
      }
      if (this.properties.active && this.properties.year) {
        void this.loadYearHeatmap(this.properties.year)
      }
    },
    detached() {
      const state = stateOf(this)
      state.detached = true
      state.anniversaryOpening = undefined
      this.clearHeatmapWriteTimer()
    },
  },
  observers: {
    mountAttempt(attempt: number) {
      if (attempt) this.triggerEvent('ready', { attempt })
    },
    'active, year'(active: boolean, year: number) {
      if (!active) {
        stateOf(this).anniversaryOpening = undefined
        this.clearHeatmapWriteTimer()
        return
      }
      if (year) void this.loadYearHeatmap(year)
    },
    invalidateToken(token: number) {
      if (token > 0) this.invalidateYearHeatmap(false)
    },
    checkToken(token: number) {
      if (token > 0 && this.properties.active && this.properties.year) {
        void this.loadYearHeatmap(this.properties.year)
      }
    },
    refreshToken(token: number) {
      if (token <= 0) return
      this.invalidateYearHeatmap(true)
      if (this.properties.active && this.properties.year) {
        void this.loadYearHeatmap(this.properties.year)
      }
    },
  },
  methods: {
    clearHeatmapWriteTimer() {
      const state = stateOf(this)
      if (state.heatmapWriteTimer !== undefined) clearTimeout(state.heatmapWriteTimer)
      state.heatmapWriteTimer = undefined
    },

    invalidateYearHeatmap(forceCurrent = false) {
      const state = stateOf(this)
      for (const keys of [state.heatmapCache.keys(), state.heatmapReads.keys(), state.heatmapFailures.keys()]) {
        for (const key of keys) state.staleHeatmapKeys.add(key)
      }
      const owner = currentHeatmapOwner()
      if (forceCurrent && owner && this.properties.year) {
        state.staleHeatmapKeys.add(JSON.stringify([owner, this.properties.year]))
      }
      state.heatmapCache.clear()
      state.heatmapReads.clear()
      state.heatmapFailures.clear()
      if (this.data.yearHeatmap || this.data.heatmapErrorYear || this.data.heatmapDay) {
        this.setData({ yearHeatmap: null, heatmapErrorYear: 0, heatmapDay: null })
      }
    },

    async loadYearHeatmap(year: number, retry = false) {
      const state = stateOf(this)
      if (typeof getYearHeatmap !== 'function' || !year || state.detached || !this.properties.active) return
      const owner = currentHeatmapOwner()
      if (!owner || this.properties.year !== year) return
      const writeRevision = getHomeWriteRevision()
      this.clearHeatmapWriteTimer()
      if (writeRevision === undefined) {
        const timer = setTimeout(() => {
          if (state.heatmapWriteTimer !== timer) return
          state.heatmapWriteTimer = undefined
          if (!state.detached && owner === currentHeatmapOwner()) void this.loadYearHeatmap(year, retry)
        }, 250)
        state.heatmapWriteTimer = timer
        return
      }
      const versions = sessionVersions()
      const hostTimelineVersion = this.properties.timelineVersion
      if (state.heatmapWriteRevision !== null && state.heatmapWriteRevision !== writeRevision) {
        this.invalidateYearHeatmap(true)
      }
      state.heatmapWriteRevision = writeRevision
      const key = JSON.stringify([owner, year])
      const isCurrent = () => this.properties.active && !state.detached &&
        this.properties.year === year && owner === currentHeatmapOwner()
      const versionsMatch = () => {
        const current = sessionVersions()
        return current.timelineVersion === versions.timelineVersion &&
          current.anniversaryVersion === versions.anniversaryVersion &&
          this.properties.timelineVersion === hostTimelineVersion
      }
      const canApply = () => {
        if (state.heatmapReads.get(key) !== read || state.detached || owner !== currentHeatmapOwner()) return false
        if (getHomeWriteRevision() === writeRevision && versionsMatch()) return true
        state.staleHeatmapKeys.add(key)
        state.heatmapReads.delete(key)
        if (isCurrent()) void this.loadYearHeatmap(year, retry)
        return false
      }
      const show = (result: YearHeatmap) => {
        if (!isCurrent() || this.data.yearHeatmap?.year === year) return
        const { totalMoments, activeDays, longestStreak } = result
        this.setData({ yearHeatmap: { year, totalMoments, activeDays, longestStreak, months: heatmapMonths(result) }, heatmapErrorYear: 0 })
      }
      const cached = state.heatmapCache.get(key)
      if (cached) {
        const expired = Date.now() - cached.cachedAt >= HEATMAP_CACHE_TTL_MS
        const versionChanged = cached.writeRevision !== writeRevision ||
          cached.timelineVersion !== versions.timelineVersion ||
          cached.anniversaryVersion !== versions.anniversaryVersion ||
          cached.hostTimelineVersion !== hostTimelineVersion
        if (!expired && !versionChanged) {
          show(cached.result)
          return
        }
        state.heatmapCache.delete(key)
        state.staleHeatmapKeys.add(key)
        if (this.data.yearHeatmap?.year === year) {
          this.setData({ yearHeatmap: null, heatmapDay: null })
        }
      }
      if (state.heatmapFailures.has(key) && !retry) {
        if (isCurrent() && this.data.heatmapErrorYear !== year) this.setData({ heatmapErrorYear: year })
        return
      }
      if (retry) {
        state.heatmapFailures.delete(key)
        this.setData({ heatmapErrorYear: 0 })
      }
      let read = state.heatmapReads.get(key)
      if (!read) {
        const fresh = retry || state.staleHeatmapKeys.has(key)
        read = Promise.resolve().then(() => fresh ? getYearHeatmap(year, { fresh: true }) : getYearHeatmap(year))
        state.heatmapReads.set(key, read)
      }
      try {
        const result = await read
        if (result.year !== year || !Array.isArray(result.days)) throw new Error('年度印记暂不可用')
        if (!canApply()) return
        state.heatmapCache.set(key, {
          result,
          cachedAt: Date.now(),
          writeRevision,
          timelineVersion: versions.timelineVersion,
          anniversaryVersion: versions.anniversaryVersion,
          hostTimelineVersion,
        })
        state.staleHeatmapKeys.delete(key)
        show(result)
      } catch {
        if (!canApply()) return
        state.heatmapFailures.add(key)
        if (isCurrent()) this.setData({ heatmapErrorYear: year })
      } finally {
        if (state.heatmapReads.get(key) === read) state.heatmapReads.delete(key)
      }
    },

    onPickYear(e: WechatMiniprogram.PickerChange) {
      this.triggerEvent('pickyear', {
        value: e.detail.value,
        revision: e.currentTarget.dataset.revision,
      })
    },

    onOpenZine(e: WechatMiniprogram.BaseEvent) {
      this.triggerEvent('openzine', { year: Number(e.currentTarget.dataset.year) })
    },

    onRetryYearHeatmap() {
      void this.loadYearHeatmap(this.properties.year, true)
    },

    onPickHeatmapDay(e: WechatMiniprogram.BaseEvent) {
      const { yearHeatmap, heatmapDay } = this.data
      const { year, active } = this.properties
      const { date, month } = e.currentTarget.dataset
      if (!active || yearHeatmap?.year !== year) return
      const day = yearHeatmap.months[Number(month) - 1]?.cells.find(cell => cell.date === date)
      if (!day?.date || !(day.count || day.anniversaryTitle)) return
      lightHaptic()
      if (day.anniversaryTitle && date > todayKey()) {
        if (stateOf(this).anniversaryOpening) return
        this.setData({ heatmapDay: { ...day, year } })
        return this.openHeatmapAnniversary(day)
      }
      this.setData({ heatmapDay: heatmapDay?.date === date ? null : { ...day, year } })
    },

    onOpenHeatmapDay(e: WechatMiniprogram.BaseEvent) {
      const { date } = e.currentTarget.dataset
      const { heatmapDay } = this.data
      const { year, active } = this.properties
      if (!active || !heatmapDay || heatmapDay.date !== date || heatmapDay.year !== year) return
      lightHaptic()
      if (heatmapDay.count) {
        this.triggerEvent('openrecapdate', { date })
        return
      }
      if (date > todayKey()) return this.openHeatmapAnniversary(heatmapDay)
      this.triggerEvent('opencompose', { date })
    },

    async openHeatmapAnniversary(cell: HeatmapCell) {
      const state = stateOf(this)
      const scope = getAnniversaryScope()
      const day = todayKey()
      const coupleId = getSession()?.coupleId
      if (!scope || !coupleId || state.anniversaryOpening) return
      const request = state.anniversaryOpening = Symbol()
      const release = () => { if (state.anniversaryOpening === request) state.anniversaryOpening = undefined }
      const occurrenceDate = cell.date
      let url = '/subpages/anniversaries/anniversaries'
      try {
        // Heatmap rows carry titles only. The list uses the same stable date/id ordering.
        const records = await callOurs<Anniversary[]>('listAnniversaries', { coupleId })
        const days = (Date.parse(occurrenceDate) - Date.parse(day)) / 86400000
        const id = records.find(row => row.title === cell.anniversaryTitle && row.daysLeft === days)?.id
        if (id) url += '?focus=' + encodeURIComponent(JSON.stringify({ id, scope, day, occurrenceDate }))
      } catch { /* The list can still load independently. */ }
      if (!this.properties.active || state.detached || state.anniversaryOpening !== request ||
          this.data.heatmapDay?.date !== occurrenceDate ||
          this.data.heatmapDay.anniversaryTitle !== cell.anniversaryTitle ||
          this.properties.year !== this.data.heatmapDay.year ||
          scope !== getAnniversaryScope() || day !== todayKey()) return release()
      wx.navigateTo({ url, complete: release })
    },
  },
})
