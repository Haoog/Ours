export type ThemeId = 'lavender' | 'peach' | 'mint' | 'sky' | 'darkroom'

export interface ThemeOption {
  id: ThemeId
  label: string
  hint: string
  swatch: string
}

interface ThemeDefinition extends ThemeOption {
  navText: '#000000' | '#ffffff'
  tabText: string
  tabSelectedText: string
  vars: Record<string, string>
}

const STORAGE_KEY = 'OURS_THEME_ID'
const DEFAULT_THEME_ID: ThemeId = 'lavender'
let currentThemeId: ThemeId = DEFAULT_THEME_ID
let themeLoaded = false
let themeWritePending = false
const themeListeners = new Set<() => void>()
type ThemeTarget = { data?: { themeStyle?: string }; setData?: (data: { themeStyle: string }) => void }
type ThemeChromeOptions = { skipNavColor?: boolean }
const pageChrome = new WeakMap<object, { id: ThemeId; skipNavColor: boolean }>()

const THEME_DEFINITIONS: ThemeDefinition[] = [
  {
    id: 'lavender',
    label: '暖纸',
    hint: '宣纸静谧',
    swatch: 'linear-gradient(135deg, #C98C7C, #6E3629)',
    navText: '#000000',
    tabText: '#78716A',
    tabSelectedText: '#6E3629',
    vars: {
      '--c-bg': '#F6F2EC',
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
    swatch: 'linear-gradient(135deg, #9E89B2, #40325B)',
    navText: '#000000',
    tabText: '#6D6371',
    tabSelectedText: '#40325B',
    vars: {
      '--c-bg': '#F8F5F7',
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
    swatch: 'linear-gradient(135deg, #87A897, #224739)',
    navText: '#000000',
    tabText: '#596760',
    tabSelectedText: '#224739',
    vars: {
      '--c-bg': '#F3F6F3',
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
    swatch: 'linear-gradient(135deg, #82A6BE, #1E445E)',
    navText: '#000000',
    tabText: '#566570',
    tabSelectedText: '#1E445E',
    vars: {
      '--c-bg': '#F3F6F9',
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
    swatch: 'linear-gradient(135deg, #3B332E, #171514)',
    navText: '#ffffff',
    tabText: '#A69D95',
    tabSelectedText: '#E6A885',
    vars: {
      '--c-bg': '#171514',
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
      '--c-shadow': '0 12rpx 36rpx rgba(0, 0, 0, 0.36)',
      '--c-accent-gradient': 'linear-gradient(160deg, #A3533D 0%, #863F2C 100%)',
      '--c-accent-shadow': 'rgba(0, 0, 0, 0.42)',
    },
  },
]

export const THEME_OPTIONS: ThemeOption[] = THEME_DEFINITIONS.map(({ id, label, hint, swatch }) => ({
  id,
  label,
  hint,
  swatch,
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

function readStoredTheme(): ThemeId {
  const previousId = currentThemeId
  try {
    const stored = wx.getStorageSync(STORAGE_KEY)
    if (!themeWritePending) {
      currentThemeId = THEME_DEFINITIONS.find(theme => theme.id === stored)?.id ?? DEFAULT_THEME_ID
      themeLoaded = true
    }
  } catch {
    /* Keep the last known theme while storage is unavailable. */
  }
  if (currentThemeId !== previousId) themeListeners.forEach(listener => listener())
  return currentThemeId
}

export function getThemeId(): ThemeId {
  return themeLoaded ? currentThemeId : readStoredTheme()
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
  currentThemeId = theme.id
  themeLoaded = true
  persistTheme()
  const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : []
  syncThemeChrome(theme.id, pages[pages.length - 1])
  themeListeners.forEach(listener => listener())
  return getThemeStyle(theme.id)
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

export function syncTheme(page?: ThemeTarget | null, options?: ThemeChromeOptions): void {
  if (themeWritePending) persistTheme()
  const id = readStoredTheme()
  syncThemeChrome(id, page, options)
  const style = getThemeStyle(id)
  if (page?.data?.themeStyle !== style) page?.setData?.({ themeStyle: style })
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
