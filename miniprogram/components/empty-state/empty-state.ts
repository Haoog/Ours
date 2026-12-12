import { getThemeColor, getThemeId, getThemeStyle, subscribeThemeChange } from '../../services/theme'

const illustrations: Record<string, string> = {
  polaroid: '<path d="m72 30 15 5a3 3 0 0 1 2 4l-14 47a3 3 0 0 1-4 2l-25-8"/><rect x="34" y="29" width="43" height="57" rx="3" fill="HIGHLIGHT" transform="rotate(-9 55 57)"/><g transform="rotate(-9 55 57)"><rect x="39" y="34" width="33" height="36" rx="1.5"/><circle cx="63" cy="44" r="3"/><path d="m39 62 10-11 9 10 5-5 9 10M49 78h13"/></g>',
  stamp: '<g transform="rotate(8 60 60)"><rect x="35" y="28" width="50" height="64" rx="4" stroke-dasharray="2 3"/><rect x="40" y="33" width="40" height="54" rx="2" fill="HIGHLIGHT"/><path d="M60 64s-12-7-12-14a6 6 0 0 1 12-1 6 6 0 0 1 12 1c0 7-12 14-12 14ZM52 75h16m-12 5h8"/></g><path d="M23 75q4-3 8-1m-10 6q4-3 8-1m-6 6q4-3 8-1" opacity=".6"/>',
  book: '<path d="M60 43c-9-7-20-10-32-7v39c12-3 24 0 32 7 8-7 20-10 32-7V36c-12-3-23 0-32 7Z" fill="HIGHLIGHT"/><path d="M60 43v39M33 79c9-1 19 1 27 6 8-5 18-7 27-6M37 47q9-1 16 4m-16 3q9-1 16 4m-16 3q9-1 14 3m23-15-6 7-3-3"/><path d="M80 35v28l4-3 4 3V35" fill="HIGHLIGHT"/>',
  map: '<path d="m29 49 20-8 23 8 19-8v39l-19 8-23-8-20 8Z" fill="HIGHLIGHT"/><path d="M49 41v39m23-31v39" opacity=".55"/><path d="M71 39c0 7-11 17-11 17S49 46 49 39a11 11 0 0 1 22 0Z" fill="HIGHLIGHT"/><circle cx="60" cy="39" r="3.5"/><path d="M39 74q3-14 12-11t13 7q5 4 17-9" stroke-dasharray="2 4"/>',
  heart: '<path d="M60 82S34 66 34 50a14 14 0 0 1 26-7 14 14 0 0 1 26 7c0 16-26 32-26 32Z" fill="HIGHLIGHT"/><path d="M40 50c0-4 2-7 6-9m35-7 3-5m4 9 5-2M28 55l-5 1m8 6-5 3m39 19 2 6"/><path d="M56 64q4 3 8-1" opacity=".6"/>',
}
const themeSubscriptions = new WeakMap<object, () => void>()

Component({
  properties: {
    size: { type: String, value: 'default' },
    illustration: { type: String, value: 'polaroid' },
    title: { type: String, value: '' },
    subtitle: { type: String, value: '' },
    actionText: { type: String, value: '' },
  },
  data: { themeStyle: '', illustrationSrc: '' },
  observers: {
    'illustration, size'() { this.refreshTheme() },
  },
  lifetimes: {
    attached() {
      this.refreshTheme()
      themeSubscriptions.set(this, subscribeThemeChange(() => this.refreshTheme()))
    },
    detached() {
      themeSubscriptions.get(this)?.()
      themeSubscriptions.delete(this)
    },
  },
  pageLifetimes: {
    show() { this.refreshTheme() },
  },
  methods: {
    refreshTheme() {
      const id = getThemeId()
      const ink = getThemeColor('--c-accent', id)
      const light = getThemeColor('--c-accent-light', id)
      const surface = getThemeColor('--c-surface', id)
      const illustration = this.data.illustration
      const art = Object.prototype.hasOwnProperty.call(illustrations, illustration) ? illustrations[illustration] : illustrations.polaroid
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="120" height="120"><defs><radialGradient id="wash"><stop offset="0" stop-color="${light}" stop-opacity="${this.data.size === 'compact' ? '.07' : id === 'darkroom' ? '.11' : '.24'}"/><stop offset="1" stop-color="${light}" stop-opacity="0"/></radialGradient></defs><ellipse cx="60" cy="63" rx="54" ry="49" fill="url(#wash)"/><g fill="none" stroke="${ink}" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">${art.replace(/HIGHLIGHT/g, surface)}</g></svg>`
      const themeStyle = getThemeStyle(id)
      const illustrationSrc = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
      if (themeStyle !== this.data.themeStyle || illustrationSrc !== this.data.illustrationSrc) {
        this.setData({ themeStyle, illustrationSrc })
      }
    },
    onActionTap() { this.triggerEvent('action') },
  },
})
