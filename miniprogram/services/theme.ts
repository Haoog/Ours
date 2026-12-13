export type ThemeId = 'lavender' | 'peach' | 'mint' | 'sky' | 'darkroom'

interface ThemeOption {
  id: ThemeId
  label: string
  hint: string
  paper: string
  edge: string
  ink: string
  dot: string
}

interface ThemeDefinition extends Pick<ThemeOption, 'id' | 'label' | 'hint'> {
  navText: '#000000' | '#ffffff'
  tabText: string
  tabSelectedText: string
  vars: Record<string, string>
}

const STORAGE_KEY = 'OURS_THEME_ID'
const AUTO_DARKROOM_KEY = 'ours_auto_darkroom_v1'
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000
const DARKROOM_START_HOUR = 21
const DARKROOM_END_HOUR = 6
const DEFAULT_THEME_ID: ThemeId = 'lavender'
let currentThemeId: ThemeId = DEFAULT_THEME_ID
let effectiveThemeId: ThemeId = DEFAULT_THEME_ID
let autoDarkroomEnabled: boolean | undefined
let autoDarkroomWritePending = false
let themeLoaded = false
let themeWritePending = false
const themeListeners = new Set<() => void>()
type ThemeTarget = {
  data?: { themeStyle?: string }
  setData?: (data: { themeStyle: string }) => void
  onThemeBoundary?: () => void
}
type ThemeChromeOptions = { skipNavColor?: boolean }
const pageChrome = new WeakMap<object, { id: ThemeId; skipNavColor: boolean }>()
let boundaryTimer: ReturnType<typeof setTimeout> | undefined
let watchingAppHide = false

const THEME_DEFINITIONS: ThemeDefinition[] = [
  {
    id: 'lavender',
    label: '暖纸',
    hint: '宣纸静谧',
    navText: '#000000',
    tabText: '#78716A',
    tabSelectedText: '#6E3629',
    vars: {
      '--c-bg': '#F6F2EC',
      '--c-paper': '#FBF5EB',
      '--c-paper-edge': '#D9CBBB',
      '--c-surface': '#FFFDFA',
      '--c-surface-soft': '#EDE7DE',
      '--c-accent': '#8B4A3B',
      '--c-accent-light': '#C98C7C',
      '--c-accent-deep': '#6E3629',
      '--c-accent-soft': 'rgba(139, 74, 59, 0.11)',
      '--c-you': '#2F5263',
      '--c-them': '#7A4458',
      '--c-text': '#231F1D',
      '--c-muted': '#5B534C',
      '--c-divider': 'rgba(35, 31, 29, 0.06)',
      '--c-shadow-rgb': '35, 31, 29',
      '--c-sheet-backdrop': 'rgba(35, 31, 29, 0.36)',
      '--c-sheet-edge': 'rgba(35, 31, 29, 0.08)',
      '--c-grip': 'rgba(123, 114, 106, 0.28)',
      '--c-tray': '#EFEAE2',
      '--c-shadow': '0 10rpx 36rpx rgba(35, 31, 29, 0.045)',
      '--c-accent-gradient': 'linear-gradient(160deg, #8B4A3B 0%, #6E3629 100%)',
      '--c-accent-shadow': 'rgba(110, 54, 41, 0.20)',
    },
  },
  {
    id: 'peach',
    label: '暮紫',
    hint: '静谧薄暮',
    navText: '#000000',
    tabText: '#6D6371',
    tabSelectedText: '#40325B',
    vars: {
      '--c-bg': '#F8F5F7',
      '--c-paper': '#F7F2F7',
      '--c-paper-edge': '#D8C9DA',
      '--c-surface': '#FFFEFF',
      '--c-surface-soft': '#EEE6ED',
      '--c-accent': '#564575',
      '--c-accent-light': '#9E89B2',
      '--c-accent-deep': '#40325B',
      '--c-accent-soft': 'rgba(86, 69, 117, 0.11)',
      '--c-you': '#36556B',
      '--c-them': '#77495E',
      '--c-text': '#26202A',
      '--c-muted': '#5D525E',
      '--c-divider': 'rgba(38, 32, 42, 0.06)',
      '--c-shadow-rgb': '38, 32, 42',
      '--c-sheet-backdrop': 'rgba(38, 32, 42, 0.36)',
      '--c-sheet-edge': 'rgba(38, 32, 42, 0.08)',
      '--c-grip': 'rgba(93, 82, 94, 0.28)',
      '--c-tray': '#ECE4EC',
      '--c-shadow': '0 10rpx 36rpx rgba(38, 32, 42, 0.045)',
      '--c-accent-gradient': 'linear-gradient(160deg, #564575 0%, #40325B 100%)',
      '--c-accent-shadow': 'rgba(64, 50, 91, 0.20)',
    },
  },
  {
    id: 'mint',
    label: '林雾',
    hint: '青苔松弛',
    navText: '#000000',
    tabText: '#596760',
    tabSelectedText: '#224739',
    vars: {
      '--c-bg': '#F3F6F3',
      '--c-paper': '#F0F5F0',
      '--c-paper-edge': '#C4D4C8',
      '--c-surface': '#FDFEFD',
      '--c-surface-soft': '#E6ECE5',
      '--c-accent': '#2F5C4B',
      '--c-accent-light': '#87A897',
      '--c-accent-deep': '#224739',
      '--c-accent-soft': 'rgba(47, 92, 75, 0.11)',
      '--c-you': '#30556B',
      '--c-them': '#764858',
      '--c-text': '#202721',
      '--c-muted': '#505D54',
      '--c-divider': 'rgba(32, 39, 33, 0.06)',
      '--c-shadow-rgb': '32, 39, 33',
      '--c-sheet-backdrop': 'rgba(32, 39, 33, 0.36)',
      '--c-sheet-edge': 'rgba(32, 39, 33, 0.08)',
      '--c-grip': 'rgba(80, 93, 84, 0.28)',
      '--c-tray': '#E4ECE6',
      '--c-shadow': '0 10rpx 36rpx rgba(32, 39, 33, 0.045)',
      '--c-accent-gradient': 'linear-gradient(160deg, #2F5C4B 0%, #224739 100%)',
      '--c-accent-shadow': 'rgba(34, 71, 57, 0.20)',
    },
  },
  {
    id: 'sky',
    label: '海盐',
    hint: '晴空微凉',
    navText: '#000000',
    tabText: '#566570',
    tabSelectedText: '#1E445E',
    vars: {
      '--c-bg': '#F3F6F9',
      '--c-paper': '#F1F6FA',
      '--c-paper-edge': '#C3D5E2',
      '--c-surface': '#FDFEFF',
      '--c-surface-soft': '#E4ECF2',
      '--c-accent': '#2B5A7A',
      '--c-accent-light': '#82A6BE',
      '--c-accent-deep': '#1E445E',
      '--c-accent-soft': 'rgba(43, 90, 122, 0.11)',
      '--c-you': '#2B5A7A',
      '--c-them': '#6E4761',
      '--c-text': '#1D2630',
      '--c-muted': '#505E69',
      '--c-divider': 'rgba(29, 38, 48, 0.06)',
      '--c-shadow-rgb': '29, 38, 48',
      '--c-sheet-backdrop': 'rgba(29, 38, 48, 0.36)',
      '--c-sheet-edge': 'rgba(29, 38, 48, 0.08)',
      '--c-grip': 'rgba(80, 94, 105, 0.28)',
      '--c-tray': '#E6EEF4',
      '--c-shadow': '0 10rpx 36rpx rgba(29, 38, 48, 0.045)',
      '--c-accent-gradient': 'linear-gradient(160deg, #2B5A7A 0%, #1E445E 100%)',
      '--c-accent-shadow': 'rgba(30, 68, 94, 0.20)',
    },
  },
  {
    id: 'darkroom',
    label: '暗房',
    hint: '胶片夜色',
    navText: '#ffffff',
    tabText: '#A69D95',
    tabSelectedText: '#E6A885',
    vars: {
      '--c-bg': '#171514',
      '--c-paper': '#24201E',
      '--c-paper-edge': '#695041',
      '--c-surface': '#221F1D',
      '--c-surface-soft': '#2D2926',
      '--c-text': '#F3EDE6',
      '--c-muted': '#B5ACA3',
      '--c-accent': '#E09F7D',
      '--c-accent-light': '#F0C1A8',
      '--c-accent-deep': '#F0B896',
      '--c-accent-soft': 'rgba(224, 159, 125, 0.16)',
      '--c-you': '#8CC2DC',
      '--c-them': '#E3A4B8',
      '--c-divider': 'rgba(243, 237, 230, 0.09)',
      '--c-shadow-rgb': '0, 0, 0',
      '--c-sheet-backdrop': 'rgba(0, 0, 0, 0.66)',
      '--c-sheet-edge': 'rgba(243, 237, 230, 0.13)',
      '--c-grip': 'rgba(243, 237, 230, 0.28)',
      '--c-tray': '#161412',
      '--c-shadow': 'inset 0 1rpx 0 rgba(255, 248, 240, 0.06), 0 8rpx 28rpx rgba(0, 0, 0, 0.24)',
      '--c-accent-gradient': 'linear-gradient(160deg, #A3533D 0%, #863F2C 100%)',
      '--c-accent-shadow': 'rgba(0, 0, 0, 0.42)',
    },
  },
]

export const THEME_OPTIONS: ThemeOption[] = THEME_DEFINITIONS.map(({ id, label, hint, vars }) => ({
  id,
  label,
  hint,
  paper: vars['--c-paper'],
  edge: vars['--c-paper-edge'],
  ink: vars['--c-text'],
  dot: vars['--c-accent'],
}))

function findTheme(id: ThemeId): ThemeDefinition {
  return THEME_DEFINITIONS.find(theme => theme.id === id) ?? THEME_DEFINITIONS[0]
}

function persistTheme(): void {
  try {
    wx.setStorageSync(STORAGE_KEY, currentThemeId)
    themeWritePending = false
  } catch {
    themeWritePending = true
  }
}

function readStoredTheme(): void {
  try {
    const stored = wx.getStorageSync(STORAGE_KEY)
    if (!themeWritePending) {
      currentThemeId = THEME_DEFINITIONS.find(theme => theme.id === stored)?.id ?? DEFAULT_THEME_ID
      themeLoaded = true
    }
  } catch {
    /* Keep the last known theme while storage is unavailable. */
  }
}

export function isAutoDarkroomEnabled(): boolean {
  if (autoDarkroomEnabled === undefined) {
    try {
      autoDarkroomEnabled = wx.getStorageSync(AUTO_DARKROOM_KEY) === true
    } catch {
      return false
    }
  }
  return autoDarkroomEnabled
}

function persistAutoDarkroom(): void {
  try {
    wx.setStorageSync(AUTO_DARKROOM_KEY, autoDarkroomEnabled)
    autoDarkroomWritePending = false
  } catch {
    autoDarkroomWritePending = true
  }
}

function saveAutoDarkroom(enabled: boolean): void {
  autoDarkroomEnabled = enabled
  persistAutoDarkroom()
  if (!enabled) clearThemeBoundary()
}

export function setAutoDarkroomEnabled(enabled: boolean): void {
  saveAutoDarkroom(enabled)
  getThemeId()
}

function beijingHour(now: number): number {
  return new Date(now + BEIJING_OFFSET_MS).getUTCHours()
}

export function isNightHours(now = Date.now()): boolean {
  const hour = beijingHour(now)
  return hour >= DARKROOM_START_HOUR || hour < DARKROOM_END_HOUR
}

function resolveThemeId(now?: number): ThemeId {
  if (!isAutoDarkroomEnabled()) return currentThemeId
  if (isNightHours(now)) return 'darkroom'
  return currentThemeId === 'darkroom' ? DEFAULT_THEME_ID : currentThemeId
}

function updateEffectiveTheme(id = resolveThemeId(), forceNotify = false): ThemeId {
  if (effectiveThemeId !== id || forceNotify) {
    effectiveThemeId = id
    themeListeners.forEach(listener => listener())
  }
  return id
}

export function getThemeId(): ThemeId {
  if (!themeLoaded) readStoredTheme()
  return updateEffectiveTheme()
}

export function getDaylightGlow(now = Date.now()): string {
  if (!themeLoaded) readStoredTheme()
  const id = resolveThemeId(now)
  if (id === 'darkroom') {
    return 'radial-gradient(ellipse at 76% 24%, rgba(244, 179, 116, 0.055), transparent 70%)'
  }
  const tone = { lavender: '240, 167, 118', peach: '207, 147, 192', mint: '136, 190, 138', sky: '121, 188, 239' }[id]
  const hour = beijingHour(now)
  const [at, alpha, stop] = hour < 6 || hour >= 20 ? ['79% 28%', 0.04, 68]
    : hour < 11 ? ['82% 16%', 0.05, 68]
    : hour < 17 ? ['86% 30%', 0.04, 72] : ['92% 50%', 0.06, 72]
  return `radial-gradient(ellipse at ${at}, rgba(${tone}, ${alpha}), transparent ${stop}%)`
}

export function isDarkTheme(id: ThemeId = getThemeId()): boolean {
  return id === 'darkroom'
}

export function getThemeColor(varName: string, id: ThemeId = getThemeId()): string {
  return findTheme(id).vars[varName] ?? ''
}

export function getThemeStyle(id: ThemeId = getThemeId()): string {
  const theme = findTheme(id)
  const rgb = (hex: string) => [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16)).join(',')
  return Object.entries({
    ...theme.vars,
    '--c-accent-rgb': rgb(theme.vars['--c-accent']),
    '--c-deep-rgb': rgb(theme.vars['--c-accent-deep']),
    '--c-text-rgb': rgb(theme.vars['--c-text']),
    '--c-bg-rgb': rgb(theme.vars['--c-bg']),
    '--c-surface-rgb': rgb(theme.vars['--c-surface']),
    '--c-cover-dim': isDarkTheme(id) ? '0.12' : '0',
  })
    .map(([name, value]) => `${name}:${value}`)
    .join(';')
}

export function getMapTheme(id: ThemeId = getThemeId()) {
  const { vars } = findTheme(id)
  return {
    accent: vars['--c-accent-deep'],
    surface: isDarkTheme(id) ? vars['--c-surface'] : '#FFFFFF',
    text: vars['--c-text'],
    selectedBg: isDarkTheme(id) ? '#A3533D' : vars['--c-accent-deep'],
    selectedText: '#FFFFFF',
  }
}

export function getThemeIconColor(color: 'text' | 'muted' | 'accent' | 'them' | 'danger'): string {
  return getThemeColor(`--c-${color === 'danger' ? 'them' : color}`)
}

export function subscribeThemeChange(listener: () => void): () => void {
  themeListeners.add(listener)
  return () => { themeListeners.delete(listener) }
}

export function setTheme(id: ThemeId): string {
  const theme = findTheme(id)
  if (isAutoDarkroomEnabled()) {
    const night = isNightHours()
    if (night && theme.id === 'darkroom') return getThemeStyle(getThemeId())
    if (night || theme.id === 'darkroom') saveAutoDarkroom(false)
  }
  currentThemeId = theme.id
  themeLoaded = true
  persistTheme()
  const effectiveId = resolveThemeId()
  const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : []
  syncThemeChrome(effectiveId, pages[pages.length - 1])
  updateEffectiveTheme(effectiveId, true)
  return getThemeStyle(effectiveId)
}

export function invalidateStoredTheme(): void {
  if (!themeWritePending) themeLoaded = false
}

export function invalidateThemeChrome(page?: unknown): void {
  const target = page ?? (typeof getCurrentPages === 'function' ? getCurrentPages().slice(-1)[0] : undefined)
  if (target && typeof target === 'object') pageChrome.delete(target)
}

function syncThemeChrome(id: ThemeId, page?: object | null, options?: ThemeChromeOptions): void {
  const skipNavColor = !!options?.skipNavColor
  const previous = page ? pageChrome.get(page) : undefined
  if (previous?.id === id && previous.skipNavColor === skipNavColor) return
  const applied = { id, skipNavColor }
  if (page) pageChrome.set(page, applied)
  applyThemeChrome(id, () => {
    if (page && pageChrome.get(page) === applied) pageChrome.delete(page)
  }, options)
}

function clearThemeBoundary(): void {
  if (boundaryTimer !== undefined) clearTimeout(boundaryTimer)
  boundaryTimer = undefined
}

function scheduleThemeBoundary(): void {
  if (boundaryTimer !== undefined || !isAutoDarkroomEnabled() || typeof getCurrentPages !== 'function' ||
      typeof setTimeout !== 'function') return
  if (!watchingAppHide && typeof wx.onAppHide === 'function') {
    wx.onAppHide(clearThemeBoundary)
    watchingAppHide = true
  }
  const now = Date.now()
  const beijing = new Date(now + BEIJING_OFFSET_MS)
  const hour = beijing.getUTCHours()
  const nextHour = hour < DARKROOM_END_HOUR ? DARKROOM_END_HOUR : DARKROOM_START_HOUR
  beijing.setUTCHours(hour >= DARKROOM_START_HOUR ? 24 + DARKROOM_END_HOUR : nextHour, 0, 0, 0)
  boundaryTimer = setTimeout(() => {
    boundaryTimer = undefined
    const page = getCurrentPages().slice(-1)[0] as ThemeTarget | undefined
    if (!page) return
    syncTheme(page, pageChrome.get(page))
    page.onThemeBoundary?.()
  }, beijing.getTime() - BEIJING_OFFSET_MS - now)
}

export function syncTheme(page?: ThemeTarget | null, options?: ThemeChromeOptions): void {
  if (themeWritePending) persistTheme()
  if (autoDarkroomWritePending) persistAutoDarkroom()
  readStoredTheme()
  const id = updateEffectiveTheme()
  syncThemeChrome(id, page, options)
  const style = getThemeStyle(id)
  if (page?.data?.themeStyle !== style) page?.setData?.({ themeStyle: style })
  if (page) scheduleThemeBoundary()
}

function applyChromeStyle(update: () => void, fail: () => void): void {
  try {
    update()
  } catch {
    // One failing native API must leave the remaining updates eligible.
    fail()
  }
}

export function applyThemeChrome(id: ThemeId = getThemeId(), fail = () => {}, options?: ThemeChromeOptions): void {
  const theme = findTheme(id)
  const bg = theme.vars['--c-bg']
  if (!options?.skipNavColor) applyChromeStyle(() => wx.setNavigationBarColor?.({
    frontColor: theme.navText,
    backgroundColor: bg,
    fail,
  }), fail)
  applyChromeStyle(() => wx.setBackgroundColor?.({
    backgroundColor: bg,
    backgroundColorTop: bg,
    backgroundColorBottom: bg,
    fail,
  }), fail)
  applyChromeStyle(() => wx.setBackgroundTextStyle?.({
    textStyle: isDarkTheme(id) ? 'light' : 'dark',
    fail,
  }), fail)
  applyChromeStyle(() => wx.setTabBarStyle?.({
    color: theme.tabText,
    selectedColor: theme.tabSelectedText,
    backgroundColor: theme.vars['--c-surface'],
    borderStyle: isDarkTheme(id) ? 'black' : 'white',
    fail: () => {}, // 自定义底栏通过主题订阅更新。
  }), () => {})
}
