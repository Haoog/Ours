import { lightHaptic } from '../../utils/haptics'

const detachedWaves = new WeakSet<object>()
const heights = [12, 19, 27, 16, 30, 41, 25, 48, 36, 20, 33, 43, 26, 36, 22, 31, 19, 12]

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
    playedBars: 0,
    timeLabel: '00:00 / 00:00',
  },
  observers: {
    'elapsed, duration, recording': function (elapsed: number, duration: number, recording: boolean) {
      const total = seconds(duration)
      const current = total && !recording ? Math.min(seconds(elapsed), total) : seconds(elapsed)
      const playedBars = total && !recording ? Math.floor(current / total * heights.length) : 0
      const timeLabel = recording && !total ? clock(current) : `${clock(current)} / ${clock(total)}`
      if (playedBars !== this.data.playedBars || timeLabel !== this.data.timeLabel) this.setData({ playedBars, timeLabel })
    },
  },
  lifetimes: {
    detached() { detachedWaves.add(this) },
  },
  methods: {
    onTapBars(event: WechatMiniprogram.TouchEvent) {
      const canSeek = () => !this.data.recording && !this.data.disabled && !this.data.loading && this.data.duration > 0
      const tapX = event.changedTouches?.[0]?.clientX ?? (event.detail as { x?: number }).x
      if (!canSeek() || typeof tapX !== 'number' || !Number.isFinite(tapX)) return
      this.createSelectorQuery().select('.wave__bars').boundingClientRect(rect => {
        if (detachedWaves.has(this) || !canSeek() || !rect || Array.isArray(rect) || rect.width <= 0) return
        const ratio = Math.max(0, Math.min(1, (tapX - rect.left) / rect.width))
        const seconds = Math.round(ratio * this.data.duration)
        lightHaptic()
        this.triggerEvent('seek', { seconds, ratio })
      }).exec()
    },
    onToggle() {
      if (this.data.disabled || this.data.loading) return
      lightHaptic()
      this.triggerEvent('toggle')
    },
  },
})
