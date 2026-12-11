const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')

const root = path.join(__dirname, '../miniprogram')

function load(relativePath, globals, dependencies = {}) {
  const filename = path.join(root, relativePath)
  const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  })
  const exports = {}
  vm.runInNewContext(outputText, { exports, require: id => dependencies[id], Error, ...globals }, { filename })
  return exports
}

test('主题读取走内存，页面同步和显式失效都能读取外部写入', () => {
  let stored = 'mint'
  let reads = 0
  const theme = load('services/theme.ts', { wx: {
    getStorageSync(key) { assert.equal(key, 'OURS_THEME_ID'); reads++; return stored },
    setStorageSync(key, id) { assert.equal(key, 'OURS_THEME_ID'); stored = id },
  } })
  assert.equal(theme.getThemeId(), 'mint')
  for (let i = 0; i < 160; i++) theme.getThemeIconColor('muted')
  assert.equal(reads, 1)

  const changes = []
  theme.subscribeThemeChange(() => changes.push(theme.getThemeId()))
  stored = 'darkroom'
  assert.equal(theme.getThemeId(), 'mint')
  theme.syncTheme()
  assert.equal(reads, 2)
  assert.equal(theme.getThemeId(), 'darkroom')
  theme.syncTheme({ setData: data => assert.equal(data.themeStyle, theme.getThemeStyle('darkroom')) })
  assert.equal(reads, 3)
  assert.deepEqual(changes, ['darkroom'])

  stored = 'peach'
  assert.equal(theme.getThemeId(), 'darkroom')
  theme.invalidateStoredTheme()
  assert.equal(theme.getThemeId(), 'peach')
  assert.equal(reads, 4)
  assert.deepEqual(changes, ['darkroom', 'peach'])

  theme.setTheme('sky')
  assert.equal(theme.getThemeId(), 'sky')
  assert.equal(stored, 'sky')
  assert.equal(reads, 4)
})

test('主题同步仅在页面样式变化时写入，原生样式按页面缓存并在失败后重试', () => {
  const chrome = []
  const record = options => chrome.push(options)
  const theme = load('services/theme.ts', { wx: {
    getStorageSync: () => 'mint',
    setNavigationBarColor: record, setBackgroundColor: record,
    setBackgroundTextStyle: record, setTabBarStyle: record,
  } })
  const styles = []
  const page = {
    data: { themeStyle: theme.getThemeStyle('lavender') },
    setData({ themeStyle }) {
      styles.push(themeStyle)
      this.data.themeStyle = themeStyle
    },
  }
  theme.syncTheme(page)
  theme.syncTheme(page)
  assert.deepEqual(styles, [theme.getThemeStyle('mint')])
  assert.equal(chrome.length, 4)
  chrome[0].fail()
  theme.syncTheme(page)
  assert.equal(chrome.length, 8)
  theme.syncTheme({})
  assert.equal(chrome.length, 12)
  theme.setTheme('sky')
  theme.syncTheme(page)
  theme.syncTheme(page)
  assert.equal(chrome.length, 20)
  assert.deepEqual(styles, ['mint', 'sky'].map(id => theme.getThemeStyle(id)))
})

test('自定义底栏失败保留主题缓存，全屏跳过导航栏且可显式恢复', () => {
  let stored = 'mint'
  const nav = []
  const page = { data: {}, setData(patch) { Object.assign(this.data, patch) } }
  const theme = load('services/theme.ts', { getCurrentPages: () => [page], wx: {
    getStorageSync: () => stored,
    setStorageSync: (_, id) => { stored = id },
    setNavigationBarColor: options => nav.push(options),
    setTabBarStyle: ({ fail }) => fail(),
  } })
  theme.syncTheme(page)
  theme.syncTheme(page)
  assert.equal(nav.length, 1)
  theme.setTheme('darkroom')
  theme.syncTheme(page)
  assert.equal(nav.length, 2)
  assert.equal(page.data.themeStyle, theme.getThemeStyle('darkroom'))
  theme.syncTheme(page, { skipNavColor: true })
  assert.equal(nav.length, 2)
  theme.syncTheme(page)
  assert.equal(nav.length, 3)
  theme.invalidateThemeChrome()
  theme.syncTheme(page)
  assert.equal(nav.length, 4)
})

test('后台图标延后刷新，恢复时补齐空色图标的主题兜底色', () => {
  let definition
  let ink = '#123456'
  let notify
  load('components/ui-icon/ui-icon.ts', { Component: options => { definition = options } }, {
    '../../services/theme': {
      getThemeIconColor: () => ink,
      subscribeThemeChange(listener) { notify = listener; return () => {} },
    },
  })
  const sources = []
  const icon = {
    ...definition.methods,
    data: { ...definition.data, name: 'search', color: '' },
    setData({ src }) { this.data.src = src; sources.push(decodeURIComponent(src)) },
  }
  definition.lifetimes.attached.call(icon)
  definition.pageLifetimes.hide.call(icon)
  ink = '#abcdef'
  notify()
  notify()
  assert.equal(sources.length, 1)
  definition.pageLifetimes.show.call(icon)
  definition.pageLifetimes.show.call(icon)
  assert.equal(sources.length, 2)
  assert.match(sources[0], /stroke="#123456"/)
  assert.match(sources[1], /stroke="#abcdef"/)
})

test('顶栏接受 Android 亚像素偏差，仅写入变化的布局和主题字段', () => {
  let definition
  let notifyThemeChange
  let style = 'theme:first'
  let right = 393.5
  load('components/nav-bar/nav-bar.ts', {
    Component: options => { definition = options },
    wx: {
      getWindowInfo: () => ({ windowWidth: 393, statusBarHeight: 32 }),
      getMenuButtonBoundingClientRect: () => ({ left: 306, right, top: 40, width: 87.5, height: 32 }),
    },
  }, { '../../services/theme': {
    getThemeStyle: () => style,
    subscribeThemeChange(listener) { notifyThemeChange = listener; return () => {} },
  } })
  const patches = []
  const nav = {
    ...definition.methods,
    data: { ...definition.data },
    setData(patch) { patches.push({ ...patch }); Object.assign(this.data, patch) },
  }
  definition.lifetimes.attached.call(nav)
  definition.pageLifetimes.show.call(nav)
  style = 'theme:next'
  notifyThemeChange()
  right = 395.5
  definition.pageLifetimes.resize.call(nav)
  definition.pageLifetimes.show.call(nav)
  assert.deepEqual(patches, [
    { statusBarHeight: 32, navHeight: 48, capsuleReserve: 95, themeStyle: 'theme:first' },
    { themeStyle: 'theme:next' },
    { statusBarHeight: 20, navHeight: 44, capsuleReserve: 96 },
  ])
})

test('原生主题设置接管失败回调，刷新圆点随暗房切换', async () => {
  const calls = []
  const record = name => options => calls.push({ name, ...options })
  const theme = load('services/theme.ts', { wx: {
    setNavigationBarColor: record('navigation'),
    setBackgroundColor: record('background'),
    setBackgroundTextStyle: record('refresh'),
    setTabBarStyle: record('tabbar'),
  } })
  theme.applyThemeChrome('darkroom')
  theme.applyThemeChrome('lavender')
  assert.deepEqual(calls.map(({ name }) => name), [
    'navigation', 'background', 'refresh', 'tabbar',
    'navigation', 'background', 'refresh', 'tabbar',
  ])
  assert.deepEqual(calls.filter(({ name }) => name === 'refresh').map(({ textStyle }) => textStyle), ['light', 'dark'])
  await Promise.resolve()
  for (const { fail } of calls) {
    assert.equal(typeof fail, 'function')
    fail({ errMsg: 'native style unavailable' })
  }
})

test('主题存储首读失败时下次重读，成功后走内存', () => {
  let reads = 0
  const theme = load('services/theme.ts', { wx: {
    getStorageSync() {
      if (++reads === 1) throw new Error('storage unavailable')
      return 'darkroom'
    },
  } })
  assert.equal(theme.getThemeId(), 'lavender')
  assert.equal(theme.getThemeId(), 'darkroom')
  assert.equal(theme.getThemeId(), 'darkroom')
  assert.equal(reads, 2)
})

const flush = () => new Promise(resolve => setImmediate(resolve))
const space = 'synthetic-space'
const sessionData = (openid, role = 'A', coupleId = space) => ({ status: 'ready', openid, role, couple: { id: coupleId } })

function mount() {
  const calls = []
  const toasts = []
  const timers = new Map()
  const firstPage = { route: 'pages/moments/moments' }
  let page = firstPage
  let now = 0
  const wx = {
    getStorageSync: () => ({ ...sessionData('synthetic-A'), coupleId: space }),
    setStorageSync() {},
    showToast: options => toasts.push({ ...options, at: now }),
    cloud: {
      callFunction({ data }) {
        return new Promise((resolve, reject) => calls.push({
          ...data, accept: value => resolve({ result: { ok: true, data: value } }),
          fail: (error, transient) => resolve({ result: { ok: false, error, transient } }), reject,
        }))
      },
    },
  }
  const api = load('services/cloud-api.ts', {
    wx, getCurrentPages: () => page ? [page] : [],
    setTimeout(callback, ms) {
      const timer = Symbol()
      timers.set(timer, { run: callback, at: now + ms })
      return timer
    },
    clearTimeout: timer => timers.delete(timer),
  })
  const session = load('services/session.ts', { wx }, { './cloud-api': api })
  async function verify(identity) {
    const ready = session.bootstrapSession({ confirmIdentity: true })
    assert.equal(calls.at(-1).action, 'bootstrap')
    calls.at(-1).accept(identity)
    await ready
  }
  async function advance(ms) {
    const target = now + ms
    while (true) {
      const next = [...timers].filter(([, timer]) => timer.at <= target).sort(([, a], [, b]) => a.at - b.at)[0]
      if (!next) break
      const [id, timer] = next
      now = timer.at
      timers.delete(id)
      timer.run()
      await flush()
    }
    now = target
    await flush()
  }
  return { ...api, calls, toasts, verify, advance, firstPage, setPage: value => { page = value }, now: () => now, pendingTimers: () => timers.size }
}

test('E4 仅合并同一已确认账号、页面实例、动作和完整参数的在途读取', async t => {
  const h = mount()
  const payload = { coupleId: space, limit: 12, cursor: { id: 'one', date: '2026-11-01' }, exactDay: '2026-11-01' }
  const read = (input = payload) => h.callOurs('listMoments', input)
  const beforeA = read()
  const beforeB = read()
  assert.equal(h.calls.length, 2, 'persisted identity has not been confirmed')
  h.calls.splice(0).forEach(call => call.accept('before verification'))
  await Promise.all([beforeA, beforeB])
  await h.verify(sessionData('synthetic-A'))
  h.calls.length = 0

  const first = read()
  const identical = read({ exactDay: payload.exactDay, cursor: { date: payload.cursor.date, id: 'one' }, limit: 12, coupleId: space })
  assert.equal(first, identical)
  assert.equal(h.calls.length, 1)
  const anotherCursor = read({ ...payload, cursor: { ...payload.cursor, id: 'two' } })
  const anotherDay = read({ ...payload, exactDay: '2026-11-02' })
  const anotherAction = h.callOurs('searchMoments', payload)
  const beforePageChange = h.calls.length
  h.setPage({ route: h.firstPage.route })
  const anotherPage = read()
  assert.equal(h.calls.length, beforePageChange + 1)
  h.setPage(h.firstPage)
  assert.equal(read(), first)
  h.setPage(undefined)
  const unknownPage = [read(), read()]
  assert.equal(h.calls.length, 7)
  h.calls.splice(0).forEach((call, index) => call.accept(index))
  assert.deepEqual(await Promise.all([first, identical, anotherCursor, anotherDay, anotherAction, anotherPage, ...unknownPage]), [0, 0, 1, 2, 3, 4, 5, 6])
  h.setPage(h.firstPage)
  const after = read()
  assert.equal(h.calls.length, 1)
  h.calls.at(-1).accept('new response')
  assert.equal(await after, 'new response')
  t.diagnostic('E4 相同读取 2 次 → 云调用 1 次，页实例、游标、精确日期、动作与无页面上下文分别验证')
})

test('E4 会话切换、写入及写后查询各自保持独立', async () => {
  const h = mount()
  await h.verify(sessionData('synthetic-A'))
  const query = { coupleId: space, momentId: 'synthetic-photo' }
  const read = () => h.callOurs('getMoment', query)
  const old = read()
  const oldRequest = h.calls.at(-1)
  const changed = assert.rejects(old, /当前空间已变化/)
  await h.verify(sessionData('synthetic-B', 'B'))
  const current = read()
  assert.notEqual(current, old)
  oldRequest.accept('wrong account')
  await changed
  h.calls.at(-1).accept('current account')
  assert.equal(await current, 'current account')

  const beforeWrite = read()
  const beforeWriteRequest = h.calls.at(-1)
  const modify = () => h.callOurs('setMomentLike', { ...query, liked: true })
  const write = modify()
  const anotherWrite = modify()
  const writes = h.calls.filter(call => call.action === 'setMomentLike')
  assert.equal(writes.length, 2)
  const duringWrite = read()
  const duringWriteRequest = h.calls.at(-1)
  assert.notEqual(duringWrite, beforeWrite)
  writes.forEach(call => call.accept('saved'))
  await Promise.all([write, anotherWrite])
  const afterWrite = read()
  assert.notEqual(afterWrite, duringWrite)
  h.calls.at(-1).accept('new version')
  beforeWriteRequest.accept('old version')
  duringWriteRequest.accept('previous snapshot')
  assert.deepEqual(await Promise.all([beforeWrite, duringWrite, afterWrite]), ['old version', 'previous snapshot', 'new version'])

  const confirmation = () => h.callOurs('getPublishedMoment', { coupleId: space, requestId: 'synthetic-write' })
  const confirmations = [confirmation(), confirmation()]
  const checks = h.calls.filter(call => call.action === 'getPublishedMoment')
  assert.equal(checks.length, 2)
  checks.forEach(call => call.accept(null))
  await Promise.all(confirmations)
})

async function mountPageRead() {
  const h = mount()
  await h.verify(sessionData('synthetic-A'))
  h.calls.length = 0
  const read = () => h.callOurs('listMoments', { coupleId: space, limit: 12 })
  return { ...h, read }
}

test('详情读保留同页在途列表并在 5.4 秒发出补读', async () => {
  const h = await mountPageRead()
  const payload = { coupleId: space, id: 'moment-1' }
  const list = h.read()
  const detail = h.callOurs('getMomentDetail', payload)
  assert.equal(h.read(), list)
  assert.equal(h.callOurs('getMomentDetail', payload), detail)
  h.calls[0].accept('list response')
  await h.advance(5399)
  assert.equal(h.calls.length, 2)
  await h.advance(1)
  assert.equal(h.calls[2].action, 'getMomentDetail')
  h.calls[2].accept('detail response')
  assert.deepEqual(await Promise.all([list, detail]), ['list response', 'detail response'])
  assert.equal(h.pendingTimers(), 0)
})

test('E4 补读发出后，首读在第 6 秒成功可交付给所有等待方', async () => {
  const h = await mountPageRead()
  const first = h.read()
  const joined = h.read()
  assert.equal(first, joined)
  await h.advance(4999)
  assert.equal(h.toasts.length, 0)
  await h.advance(1)
  assert.equal(h.toasts.length, 1)
  assert.equal(h.toasts[0].at, 5000)
  assert.match(h.toasts[0].title, /正在加载/)
  assert.equal(h.calls.length, 1)
  await h.advance(400)
  assert.equal(h.calls.length, 2)
  assert.equal(h.read(), first)
  h.calls[1].reject(new Error('retry transport failed'))
  await h.advance(600)
  h.calls[0].accept('first response')
  await flush()
  assert.equal(h.pendingTimers(), 0)
  assert.deepEqual(await Promise.all([first, joined]), ['first response', 'first response'])
  await h.advance(20000)
  assert.equal(h.calls.length, 2)
})

test('E4 账号切换后拒绝已在途的首读和补读回包', async () => {
  const h = await mountPageRead()
  const old = h.read()
  const stale = assert.rejects(old, /当前空间已变化/)
  await h.advance(5400)
  assert.equal(h.calls.length, 2)
  await h.verify(sessionData('synthetic-B', 'B'))
  const current = h.read()
  h.calls[0].accept('old first response')
  h.calls[1].accept('old retry response')
  await stale
  assert.equal(h.pendingTimers(), 1)
  h.calls.at(-1).accept('current response')
  assert.equal(await current, 'current response')
  assert.equal(h.pendingTimers(), 0)
})

test('E4 首读在补读发出前成功时取消补读', async () => {
  const h = await mountPageRead()
  const pending = h.read()
  await h.advance(5200)
  h.calls[0].accept('first response')
  assert.equal(await pending, 'first response')
  assert.equal(h.pendingTimers(), 0)
  await h.advance(20000)
  assert.equal(h.calls.length, 1)
})

test('E4 只有补读成功时也可完成合并读取', async () => {
  const h = await mountPageRead()
  const pending = h.read()
  await h.advance(5400)
  assert.equal(h.calls.length, 2)
  assert.equal(h.read(), pending)
  h.calls[1].accept('second response')
  assert.equal(await pending, 'second response')
  assert.equal(h.pendingTimers(), 0)
  h.calls[0].reject(new Error('late first request failed'))
  await h.advance(20000)
  assert.equal(h.calls.length, 2)
})

test('E4 两次都无结果时在 10.4 秒结束，随后可人工重试', async () => {
  const h = await mountPageRead()
  const pending = h.read()
  let feedbackAt
  const error = assert.rejects(pending.catch(failure => { feedbackAt = h.now(); throw failure }), /网络较慢/)
  await h.advance(10399)
  assert.equal(h.calls.length, 2)
  assert.equal(feedbackAt, undefined)
  assert.equal(h.read(), pending)
  await h.advance(1)
  await error
  assert.equal(feedbackAt, 10400)
  assert.equal(h.pendingTimers(), 0)
  const manual = h.read()
  assert.notEqual(manual, pending)
  assert.equal(h.calls.length, 3)
  h.calls[0].accept('expired first response')
  h.calls[1].accept('expired second response')
  h.calls[2].accept('manual retry succeeded')
  assert.equal(await manual, 'manual retry succeeded')
  assert.equal(h.pendingTimers(), 0)
})

test('E4 明确的业务拒绝直接交付并清理计时器', async () => {
  const h = await mountPageRead()
  const refused = h.read()
  h.calls[0].fail('合成业务拒绝')
  await assert.rejects(refused, /合成业务拒绝/)
  assert.equal(h.pendingTimers(), 0)
  await h.advance(20000)
  assert.equal(h.calls.length, 1)

  const lateRefusal = h.read()
  await h.advance(5400)
  assert.equal(h.calls.length, 3)
  h.calls[1].fail('首读业务拒绝')
  await assert.rejects(lateRefusal, /首读业务拒绝/)
  assert.equal(h.pendingTimers(), 0)
  h.calls[2].accept('response after refusal')
  await h.advance(20000)
  assert.equal(h.calls.length, 3)
})

test('#27 transient cloud replies retry and keep an outstanding first read eligible', async () => {
  const h = await mountPageRead()
  const early = h.read()
  h.calls[0].fail('database timed out', true)
  await flush()
  await h.advance(399)
  assert.equal(h.calls.length, 1)
  await h.advance(1)
  h.calls[1].accept('second succeeded')
  assert.equal(await early, 'second succeeded')

  const late = h.read()
  await h.advance(5400)
  h.calls[3].fail('database temporarily unavailable', true)
  await h.advance(600)
  h.calls[2].accept('first succeeded within deadline')
  assert.equal(await late, 'first succeeded within deadline')
  assert.equal(h.pendingTimers(), 0)
})

function rgb(hex) {
  assert.match(hex, /^#[0-9a-f]{6}$/i)
  return hex.slice(1).match(/../g).map(byte => parseInt(byte, 16))
}

function luminance(color) {
  const channels = color.map(value => value / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722
}

function contrast(a, b) {
  const x = luminance(a)
  const y = luminance(b)
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}

const variables = value => Object.fromEntries([...value.matchAll(/(--[\w-]+):\s*([^;\n]+)/g)].map(([, key, content]) => [key, content.trim()]))

test('E5 五主题正文、辅助色、角色色和文字按钮达到 4.5∶1 对比度', t => {
  const theme = load('services/theme.ts', {})
  const css = readFileSync(path.join(root, 'app.wxss'), 'utf8')
  const defaults = variables(css.match(/\bpage\s*\{([^}]+)\}/)[1])
  const lavender = variables(theme.getThemeStyle('lavender'))
  const foregrounds = ['--c-text', '--c-muted', '--c-accent', '--c-accent-deep', '--c-you', '--c-them']
  const backgrounds = ['--c-bg', '--c-surface', '--c-surface-soft']
  for (const key of [...foregrounds, ...backgrounds, '--c-accent-soft', '--c-accent-gradient']) {
    assert.equal(defaults[key], lavender[key], `${key} matches the default theme before hydration`)
  }
  assert.equal(defaults['--fs-tag'], '24rpx')
  assert.match(css, /\.btn-action\[disabled\][^{]+\{\s*background: var\(--c-surface-soft\);\s*color: var\(--c-muted\)/)
  assert.match(css, /\.action-ring,\s*\.fab-sticker,\s*\.btn-action,\s*\.sticker-send\s*\{\s*min-height: 44px/)
  assert.deepEqual(Array.from(theme.THEME_OPTIONS, option => option.id), ['lavender', 'peach', 'mint', 'sky', 'darkroom'])
  for (const { id } of theme.THEME_OPTIONS) {
    const colors = variables(theme.getThemeStyle(id))
    const inks = theme.isDarkTheme(id) ? [...foregrounds, '--c-accent-light'] : foregrounds
    const textRatios = inks.flatMap(fg => backgrounds.map(bg => contrast(rgb(colors[fg]), rgb(colors[bg]))))
    const [, ...tint] = colors['--c-accent-soft'].match(/rgba\((\d+),\s*(\d+),\s*(\d+),\s*(0\.\d+)\)/).map(Number)
    const alpha = tint[3]
    const selectedRatios = backgrounds.map(bg => {
      const selected = rgb(colors[bg]).map((base, i) => (1 - alpha) * base + alpha * tint[i])
      return contrast(rgb(colors['--c-accent-deep']), selected)
    })
    const buttonRatios = colors['--c-accent-gradient'].match(/#[0-9a-f]{6}/gi).map(color => contrast(rgb(color), rgb('#FFFFFF')))
    const lowest = Math.min(...textRatios, ...selectedRatios, ...buttonRatios)
    assert.ok(lowest >= 4.5, `${id} contrast ${lowest}`)
    t.diagnostic(`${id} 最低 ${lowest.toFixed(2)}∶1，白字按钮最低 ${Math.min(...buttonRatios).toFixed(2)}∶1`)
  }
})
