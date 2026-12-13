import { lightHaptic } from '../../../../utils/haptics'

const detachedWaves = new WeakSet<object>()
const heights = [12, 19, 27, 16, 30, 41, 25, 48, 36, 20, 33, 43, 26, 36, 22, 31, 19, 12]
type Drag = { left?: number; width?: number; x?: number; ended?: boolean }
const drags = new WeakMap<object, Drag>()
const suppressTap = new WeakSet<object>()

function seconds(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0
}

function clock(value: number): string {
  const total = Math.floor(value)
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}

Component({
  properties: {
    playing: Boolean,
    loading: Boolean,
    recording: Boolean,
    elapsed: Number,
    duration: Number,
    label: String,
    notice: String,
    disabled: Boolean,
    externalControl: Boolean,
  },
  data: {
    bars: heights.map((height, index) => ({ height, delay: -index * 65 })),
    playedBars: 0, dragBars: 0, dragLabel: '',
    timeLabel: '00:00 / 00:00',
  },
  observers: {
    'disabled, loading, recording, duration': function () {
      if (drags.has(this) && !this.canSeek()) this.cancelDrag()
    },
    'elapsed, duration, recording': function (elapsed: number, duration: number, recording: boolean) {
      const total = seconds(duration)
      const current = total && !recording ? Math.min(seconds(elapsed), total) : seconds(elapsed)
      const playedBars = total && !recording ? Math.floor(current / total * heights.length) : 0
      const timeLabel = recording && !total ? clock(current) : `${clock(current)} / ${clock(total)}`
      if (playedBars !== this.data.playedBars || timeLabel !== this.data.timeLabel) this.setData({ playedBars, timeLabel })
    },
  },
  lifetimes: {
    ready() { this.triggerEvent('mediaready') },
    detached() { detachedWaves.add(this); drags.delete(this) },
  },
  pageLifetimes: {
    hide() { this.cancelDrag() },
  },
  methods: {
    canSeek() {
      return !detachedWaves.has(this) && !this.data.recording && !this.data.disabled && !this.data.loading && seconds(this.data.duration) > 0
    },
    startDrag() {
      this.cancelDrag()
      if (!this.canSeek()) return
      suppressTap.delete(this)
      const drag: Drag = {}
      drags.set(this, drag)
      this.createSelectorQuery().select('.wave__bars').boundingClientRect(rect => {
        if (drags.get(this) !== drag) return
        if (!rect || Array.isArray(rect) || !Number.isFinite(rect.left) || !(rect.width > 0)) return this.cancelDrag()
        drag.left = rect.left
        drag.width = rect.width
        this.updateDrag()
      }).exec()
    },
    moveDrag({ x }: { x: number }) {
      const drag = drags.get(this)
      if (!drag || drag.ended || !Number.isFinite(x)) return
      suppressTap.add(this)
      drag.x = x
      this.updateDrag()
    },
    updateDrag() {
      const drag = drags.get(this)
      if (!drag?.width || drag.left === undefined || drag.x === undefined || !this.canSeek()) return
      const ratio = Math.max(0, Math.min(1, (drag.x - drag.left) / drag.width))
      const target = this.data.duration * ratio
      if (drag.ended) {
        this.cancelDrag()
        lightHaptic()
        this.triggerEvent('seek', { seconds: target, ratio })
        return
      }
      const dragLabel = `${clock(target)} / ${clock(this.data.duration)}`
      const dragBars = Math.floor(ratio * heights.length)
      if (dragLabel !== this.data.dragLabel || dragBars !== this.data.dragBars) this.setData({ dragLabel, dragBars })
    },
    endDrag(event: WechatMiniprogram.TouchEvent) {
      const drag = drags.get(this)
      if (!drag || drag.x === undefined || drag.ended) return
      const x = event.changedTouches?.[0]?.clientX
      if (Number.isFinite(x)) drag.x = x
      drag.ended = true
      this.updateDrag()
    },
    cancelDrag() {
      drags.delete(this)
      suppressTap.add(this)
      if (this.data.dragLabel) this.setData({ dragLabel: '' })
    },
    onTapBars(event: WechatMiniprogram.TouchEvent) {
      if (suppressTap.has(this) || !this.canSeek()) return
      const x = event.changedTouches?.[0]?.clientX ?? (event.detail as { x?: number }).x
      if (typeof x !== 'number' || !Number.isFinite(x)) return
      if (!drags.has(this)) this.startDrag()
      const drag = drags.get(this)
      if (!drag) return
      drag.x = x
      drag.ended = true
      this.updateDrag()
    },
    onToggle() {
      if (this.data.disabled || this.data.loading) return
      lightHaptic()
      this.triggerEvent('toggle')
    },
  },
})