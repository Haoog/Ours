import { getThemeIconColor, subscribeThemeChange } from '../../services/theme'

const heart = 'M20.8 5.6a4.9 4.9 0 0 0-6.9 0L12 7.5l-1.9-1.9a4.9 4.9 0 0 0-6.9 6.9l1.9 1.9 6.9 6.9 6.9-6.9 1.9-1.9a4.9 4.9 0 0 0 0-6.9Z'
const icons: Record<string, string> = {
  search: 'M15.8 15.8 21 21 M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Z',
  plus: 'M12 5v14 M5 12h14',
  home: 'M3 10.5 12 3l9 7.5 M5 9v11h5v-5h4v5h5V9',
  album: 'M7 3h12a2 2 0 0 1 2 2v12 M5 6h11a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z M3 17l4-4 3 3 2.5-2.5L18 19 M13.5 10.5h.1',
  rings: 'M14 12a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0Z M14.2 7.1A5.5 5.5 0 1 1 12 16.2 M16 4V2 M19 5l1.5-1.5',
  more: 'M5 11.5a.5.5 0 1 0 0 1 .5.5 0 0 0 0-1Z M12 11.5a.5.5 0 1 0 0 1 .5.5 0 0 0 0-1Z M19 11.5a.5.5 0 1 0 0 1 .5.5 0 0 0 0-1Z',
  heart,
  'heart-fill': heart,
  comment: 'M21 11.5a8.8 8.8 0 0 1-9 8.5c-1.3 0-2.6-.3-3.7-.8L3 21l1.7-4.7A8.1 8.1 0 0 1 3 11.5 8.8 8.8 0 0 1 12 3a8.8 8.8 0 0 1 9 8.5Z',
  pin: 'M19 10c0 4.4-7 10.5-7 10.5S5 14.4 5 10a7 7 0 1 1 14 0Z M14.5 10a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z',
  calendar: 'M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z M7.5 3v4 M16.5 3v4 M3 9.5h18 M7.5 14h2 M14.5 14h2',
  camera: 'M3 8.5a2 2 0 0 1 2-2h2.5L9 4h6l1.5 2.5H19a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z M15.5 12.8a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Z',
  photo: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z M3 16l4.5-4.5 4.5 4.5 3-3 5.8 5.8 M15.5 8.5h.1',
  live: 'M21 12a9 9 0 1 1-9-9 M18.4 5.6h.1 M20.4 8.6h.1 M15.4 3.7h.1 M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0Z',
  video: 'M5 6h9a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z M16 10l5-3v10l-5-3',
  mic: 'M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3Z M6 11v1a6 6 0 0 0 12 0v-1 M12 18v3 M9 21h6',
  play: 'M8 5l12 7-12 7Z',
  pause: 'M9 5v14 M15 5v14',
  'chevron-right': 'm9 6 6 6-6 6',
  'chevron-left': 'm15 6-6 6 6 6',
  'chevron-down': 'm6 9 6 6 6-6',
  'chevron-up': 'm6 15 6-6 6 6',
  edit: 'm14.5 5.5 4 4 M4 20l1-4.5L17.3 3.2a1.6 1.6 0 0 1 2.2 0l1.3 1.3a1.6 1.6 0 0 1 0 2.2L8.5 19Z',
  trash: 'M4 6.5h16 M9 6.5V4h6v2.5 M6 6.5l1 13h10l1-13 M10 10v6 M14 10v6',
  share: 'M8.2 10.85l8.1-4.2 M8.2 13.15l8.1 4.2 M8.5 12a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z M21 5.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z M21 18.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z',
  copy: 'M9 8h10a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z M16 5V4a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h1',
  close: 'm6 6 12 12 M18 6 6 18',
  sparkles: 'M10 4l1.9 5.1L17 11l-5.1 1.9L10 18l-1.9-5.1L3 11l5.1-1.9Z M18.5 14v6 M15.5 17h6 M18.5 3v4 M16.5 5h4',
  map: 'm3 6 6-2 6 2 6-2v14l-6 2-6-2-6 2Z M9 4v14 M15 6v14',
  book: 'M12 6c-3-2-6-2.5-9-1.5V19c3-1 6-.5 9 1.5 3-2 6-2.5 9-1.5V4.5c-3-1-6-.5-9 1.5v14.5',
  check: 'm5 12 4 4L19 6',
  compass: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z M15.5 8.5 14 14l-5.5 1.5L10 10Z',
  refresh: 'M20 9a8 8 0 1 0 .2 5 M20 4v5h-5',
  sliders: 'M3 6h7 m4 0h7 M3 12h12 m4 0h2 M3 18h3 m4 0h11 M14 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z M19 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z M10 18a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z',
}

const fineLineIcons: Record<string, string> = {
  sun: 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5',
  'cloud-rain': 'M6 14a4 4 0 0 1-.7-7.9 6 6 0 0 1 11.4 1A3.5 3.5 0 1 1 18 14Z M7.5 17 6 20m7-3-2 4m7-4-1.5 3',
  snowflake: 'M12 2v20M3.34 7l17.32 10M3.34 17 20.66 7M9 4l3 3 3-3m-6 16 3-3 3 3M3.6 10.6l4.1-1.1-1.1-4.1m10.8 13.2-1.1-4.1 4.1-1.1M3.6 13.4l4.1 1.1-1.1 4.1M17.4 5.4l-1.1 4.1 4.1 1.1',
  sunset: 'M3 16h18M6 20h12M7 16a5 5 0 0 1 10 0M12 3v5m-2-2 2 2 2-2M4.5 9.5 6 11m12 0 1.5-1.5',
  coffee: 'M4 9h13v5a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5Z M17 10h1.5a2.5 2.5 0 0 1 0 5h-1.6M3 22h16M8 3v3m4-3v3',
  wine: 'M8 3h8l1.3 5.5a5.5 5.5 0 1 1-10.6 0Z M7 9h10m-5 6v6m-4 0h8',
  envelope: 'M5 5h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z M3.5 7.5l8.5 6 8.5-6',
  seal: 'M12 3c2 0 3 1.7 4.5 2.1 1.6.5 3.1.5 3.8 2.2.6 1.4-.3 3-.3 4.7s.9 3.3.3 4.7c-.7 1.7-2.2 1.7-3.8 2.2C15 19.3 14 21 12 21s-3-1.7-4.5-2.1c-1.6-.5-3.1-.5-3.8-2.2-.6-1.4.3-3 .3-4.7s-.9-3.3-.3-4.7C4.4 5.6 5.9 5.6 7.5 5.1 9 4.7 10 3 12 3Z M9 12l2 2 4-4',
  film: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z M7 3v18M17 3v18M3 8h4m10 0h4M3 16h4m10 0h4M7 12h10',
  disc: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z M14 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z M7 11a5 5 0 0 1 4-4m2 10a5 5 0 0 0 4-4',
  note: 'M5 3h14a2 2 0 0 1 2 2v9l-7 7H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z M14 21v-5a2 2 0 0 1 2-2h5M7 8h10M7 12h5',
  stamp: 'M14 12a6 6 0 1 1-12 0 6 6 0 0 1 12 0Z M6 12h4M15 8c2-2 4 2 7 0m-6 4c2-2 4 2 6 0m-7 4c2-2 4 2 7 0',
  checklist: 'M9 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-4M9 3h6v4H9Z M6.5 12l1 1 2-2m-3 6 1 1 2-2m3.5-4H17m-4 5h4',
  'play-circle': 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z M10 8.5l6 3.5-6 3.5Z',
}

const creativeIcons: Record<string, string> = {
  'book-open': 'M12 7C9 4 6 4 3 5v14c3-1 6-1 9 2 3-3 6-3 9-2V5c-3-1-6-1-9 2v14',
  ticket: 'M3 6h18v4a2 2 0 0 0 0 4v4H3v-4a2 2 0 0 0 0-4V6Z M15 8v1m0 2.5v1m0 2.5v1',
  volume: 'M11 5 6 9H3v6h3l5 4V5Z M15.5 9a4 4 0 0 1 0 6 M18 6a8 8 0 0 1 0 12',
  'volume-off': 'M11 5 6 9H3v6h3l5 4V5Z M16 9l5 6m0-6-5 6',
  navigation: 'm3 11 18-8-8 18-2-8-8-2Z',
  shuffle: 'M3 6h2c5 0 9 12 14 12h2m-3-3 3 3-3 3M3 18h2c1.4 0 2.7-1 4-2.5m6-7c1.3-1.4 2.6-2.5 4-2.5h2m-3-3 3 3-3 3',
}

const iconSources = new Map<string, string>()
const themeSubscriptions = new WeakMap<object, () => void>()
const hiddenPages = new WeakSet<object>()
const dirtyIcons = new WeakSet<object>()
const semanticColor = (color: string): color is 'text' | 'muted' | 'accent' | 'them' | 'danger' =>
  color === 'text' || color === 'muted' || color === 'accent' || color === 'them' || color === 'danger'

function iconSource(name: string, color: string): string {
  const narrow = Object.prototype.hasOwnProperty.call(creativeIcons, name)
  const fineLine = Object.prototype.hasOwnProperty.call(fineLineIcons, name)
  if (!narrow && !fineLine && !Object.prototype.hasOwnProperty.call(icons, name)) return ''
  let ink = color.trim()
  if (semanticColor(ink)) ink = getThemeIconColor(ink)
  if (!/^(?:#[0-9a-f]{3,8}|[a-z]+|(?:rgba?|hsla?)\([0-9.,% /+-]+\))$/i.test(ink)) ink = getThemeIconColor('muted')
  const key = `${name}:${ink}`
  const cached = iconSources.get(key)
  if (cached !== undefined) return cached
  const fill = name === 'heart-fill' ? ink : 'none'
  const path = narrow ? creativeIcons[name] : fineLine ? fineLineIcons[name] : icons[name]
  const width = narrow ? 1.5 : fineLine ? 1.65 : 1.6
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="${fill}" stroke="${ink}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`
  const src = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
  iconSources.set(key, src)
  return src
}

Component({
  properties: {
    name: { type: String, value: '' },
    size: { type: Number, value: 36 },
    color: { type: String, value: 'muted' },
  },
  data: { src: '', iconSize: 36 },
  observers: {
    'name, color': function (name: string, color: string) {
      this.updateIcon(name, color)
    },
    size(size: number) {
      const next = Number.isFinite(size) && size > 0 ? size : 36
      if (next !== this.data.iconSize) this.setData({ iconSize: next })
    },
  },
  lifetimes: {
    attached() {
      themeSubscriptions.set(this, subscribeThemeChange(() => this.updateIcon(this.data.name, this.data.color)))
      this.updateIcon(this.data.name, this.data.color)
    },
    detached() {
      themeSubscriptions.get(this)?.()
      themeSubscriptions.delete(this)
      hiddenPages.delete(this)
      dirtyIcons.delete(this)
    },
  },
  pageLifetimes: {
    hide() { hiddenPages.add(this) },
    show() {
      hiddenPages.delete(this)
      if (dirtyIcons.delete(this)) this.updateIcon(this.data.name, this.data.color)
    },
  },
  methods: {
    updateIcon(name: string, color: string) {
      if (hiddenPages.has(this)) {
        dirtyIcons.add(this)
        return
      }
      const src = iconSource(name, color)
      if (src !== this.data.src) this.setData({ src })
    },
  },
})
