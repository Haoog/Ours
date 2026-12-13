const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

const mini = path.join(__dirname, '../miniprogram')
const pageFile = (page, ext) => path.join(mini, 'pages', page, `${page}.${ext}`)
const devToolsCompiler = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
const bundledCompiler = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }[process.platform]
const compiler = process.env.WXML_COMPILER ||
  (process.platform === 'darwin' && fs.existsSync(devToolsCompiler) ? devToolsCompiler :
    require.resolve(`miniprogram-compiler/bin/${bundledCompiler}`))
if (process.platform !== 'win32' && !(fs.statSync(compiler).mode & 0o100)) {
  fs.chmodSync(compiler, (fs.statSync(compiler).mode & 0o777) | 0o100)
}

function renderPage(page, directory = 'pages') {
  const file = path.join(mini, directory, page, `${page}.wxml`)
  return renderTemplate(file)
}

function renderTemplate(file) {
  const template = `./${path.basename(file)}`
  const view = vm.createContext({ window: {}, console })
  vm.runInContext(execFileSync(compiler, [template], { cwd: path.dirname(file), encoding: 'utf8' }), view)
  return view.$gwx(template)
}

function runTs(file, wx, globals = {}, mocks = {}) {
  const exports = {}
  const imports = new Proxy(mocks, { get: (target, name) => target[name] ?? (() => undefined) })
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText
  vm.runInNewContext(code, { exports, wx, setTimeout, clearTimeout, require: () => imports, ...globals })
  return exports
}

function loadPage(name, wx, mocks, globals) {
  let page
  runTs(pageFile(name, 'ts'), wx, { ...globals, Page: value => { page = value } }, mocks)
  page.setData = values => Object.assign(page.data, values)
  return page
}

const nodes = node => node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(nodes)] : []
const classes = (root, name) => nodes(root).filter(node => node.attr?.class?.split(/\s+/).includes(name))
const attrs = (root, name) => classes(root, name)[0].attr
const touch = (clientX, clientY, dataset = {}) => ({ touches: [{ clientX, clientY }], currentTarget: { dataset } })

function sharedComponent(name, globals, mocks) {
  let definition
  runTs(path.join(mini, 'components', name, `${name}.ts`), {}, {
    ...globals, Component: value => { definition = value },
  }, mocks)
  const instance = { ...definition.methods, data: { ...definition.data },
    properties: Object.fromEntries(Object.entries(definition.properties).map(([key, prop]) => [key, prop.value])),
    setData(patch) { Object.assign(this.data, patch) },
  }
  return { instance, definition }
}

function verifySheetAndDivider() {
  const { instance: nav } = sharedComponent('nav-bar')
  const draw = renderPage('nav-bar', 'components')
  assert.equal(nav.properties.divider, true)
  const glass = draw({ ...nav.properties, divider: false })
  assert.equal(classes(glass, 'nav-bar--no-divider').length, 1)
  assert.equal(classes(glass, 'nav-bar--translucent').length, 1)
  assert.equal(classes(glass, 'nav-bar--borderless').length, 0)
  assert.equal(classes(draw({ ...nav.properties, borderless: true }), 'nav-bar--borderless').length, 1)
  const pending = new Set()
  const { instance: sheet, definition } = sharedComponent('bottom-sheet', {
    setTimeout(fn) { pending.add(fn); return fn }, clearTimeout(fn) { pending.delete(fn) },
  })
  const closes = []
  sheet.triggerEvent = name => closes.push([name, sheet.data.dragY])
  Object.assign(sheet.properties, { visible: true, draggable: true })
  definition.lifetimes.attached.call(sheet)
  const pull = dy => {
    sheet.onGripStart({ ...touch(0, 0), timeStamp: 0 })
    sheet.onGripMove(touch(0, dy))
    sheet.onGripEnd({ changedTouches: touch(0, dy).touches, timeStamp: 300, touches: [] })
  }
  pull(32)
  assert.equal(sheet.data.dragY, 0)
  pull(85)
  assert.deepEqual(closes, [['close', 85]])
  assert.equal(sheet.data.dragY, 85)
  sheet.properties.visible = false
  definition.observers.visible.call(sheet, false)
  assert.equal(sheet.data.dragY, 0)
  assert.equal(pending.size, 0)
  sheet.properties.visible = true
  pull(90)
  assert.equal(pending.size, 1)
  for (const reset of pending) reset()
  assert.equal(sheet.data.dragY, 0)
  pull(100)
  definition.lifetimes.detached.call(sheet)
  assert.equal(sheet.data.dragY, 0)
  assert.equal(pending.size, 0)
  console.log('底板立即关闭、父级拒绝复位、卸载清理和独立分隔线通过')
}
verifySheetAndDivider()

async function verifyCoverRecovery() {
  const timers = new Map()
  const clock = {
    setTimeout(fn, delay) { timers.set(fn, delay); return fn }, clearTimeout(fn) { timers.delete(fn) },
  }
  const advance = async delay => {
    assert.deepEqual([...timers.values()], [delay])
    const [fn] = timers.keys()
    timers.delete(fn)
    await fn()
    await Promise.resolve()
  }
  const session = { status: 'ready', coupleId: 'space', openid: 'reader', role: 'A' }
  const getSession = () => session
  const reads = []
  const service = runTs(path.join(mini, 'services/collection-covers.ts'), {}, clock, {
    getSession, captureCoupleWriteSession: () => ({ ...session, getCurrent: getSession }),
    async callOurs(_, { ids }) {
      reads.push(ids[0])
      if (ids[0] === 'missing') throw new Error('offline')
      return [{ id: ids[0], src: 'https://example.test/shared.jpg', excerpt: '' }]
    },
  })
  const { instance: cover, definition } = sharedComponent('collection-cover', clock, { ...service, getSession })
  let observe
  cover.createIntersectionObserver = () => ({ relativeToViewport() { return this },
    observe(_, fn) { observe = ratio => fn({ intersectionRatio: ratio }) }, disconnect() {} })
  Object.assign(cover.properties, { sourceId: 'reader', lead: true, photo: true, hideExcerpt: true })
  definition.lifetimes.ready.call(cover)
  observe(1)
  await advance(24)
  const draw = renderPage('collection-cover', 'components')
  const render = patch => draw({ ...cover.data, ...cover.properties, ...patch })
  const error = () => {
    const image = attrs(render(), 'jacket__image')
    return { currentTarget: { dataset: { src: image['data-src'], attempt: image['data-attempt'] } } }
  }
  const first = error()
  cover.onImageError(first)
  assert.equal(classes(render(), 'jacket--photo').length, 1)
  assert.equal(classes(render(), 'jacket--placeholder').length, 1)
  assert.equal(classes(render({ lead: false, fill: true }), 'jacket__mark').length, 0)
  for (const fill of [true, false]) {
    const card = render({ lead: false, compact: true, fill })
    assert.equal(nodes(card).find(node => node.tag === 'wx-ui-icon').attr.name, fill ? 'pin' : 'book')
  }
  observe(0)
  assert.equal(timers.size, 0)
  observe(1)
  await advance(600)
  await advance(24)
  assert.deepEqual(reads, ['reader', 'reader'], '重试绕过图片失败的 60 秒缓存')
  cover.onImageError(first)
  assert.equal(cover.data.photoFailed, false)
  cover.onImageError(error())
  observe(0)
  observe(1)
  assert.equal(timers.size, 0)
  cover.properties.sourceId = 'missing'
  cover.updateCover()
  await advance(24)
  definition.pageLifetimes.hide.call(cover)
  assert.equal(timers.size, 0)
  definition.pageLifetimes.show.call(cover)
  await advance(600)
  await advance(24)
  assert.equal(timers.size, 0)
  assert.deepEqual(reads, ['reader', 'reader', 'missing', 'missing'])
  cover.properties.sourceId = 'new'
  cover.updateCover()
  await advance(24)
  cover.onImageError(first)
  assert.equal(cover.data.photoFailed, false)
  cover.onImageError(error())
  definition.lifetimes.detached.call(cover)
  assert.equal(timers.size, 0)
  console.log('合辑封面四种占位、过期事件、失败缓存与视口单次重试通过')
}
verifyCoverRecovery().catch(error => { console.error(error); process.exitCode = 1 })

function verifyHomeAndProfileControls() {
  const renderProfile = renderPage('profile')
  const profile = renderProfile({
    themes: [{ id: 'peach', label: '暖杏', hint: '温暖' }, { id: 'mint', label: '薄荷', hint: '清爽' }], themeId: 'mint',
  })
  assert.equal(attrs(profile, 'theme-options').ariaRole, 'radiogroup')
  assert.deepEqual(Array.from(classes(profile, 'theme-option'), ({ attr }) =>
    [attr.ariaRole, attr.ariaChecked, attr.ariaLabel, attr.bindtap]), [
    ['radio', false, '暖杏，温暖', 'onSelectTheme'], ['radio', true, '薄荷，清爽', 'onSelectTheme'],
  ])

  const profileSummary = {
    hasProfile: true, profileConfirmation: 'confirmed', youName: '小甲', startDate: '2026-02-01', avatarSheetOpen: false,
  }
  const summary = renderProfile(profileSummary)
  const commonActions = classes(summary, 'profile-action')
  assert.deepEqual(Array.from(commonActions, ({ tag, attr }) => [tag, attr.bindtap ?? attr.catchtap, attr.ariaLabel]), [
    ['wx-button', 'onOpenAvatarSheet', '我的头像，打开头像操作'],
    ['wx-button', 'onEditNickname', '修改我的昵称，当前昵称小甲'],
    ['wx-button', 'onTapAuthorMemories', '查看小甲写的回忆'],
    ['wx-button', 'onTapInvite', '邀请 TA 加入这个空间'],
    ['wx-button', 'onTapCurated', '一起编的合辑，重温我们选进合辑的回忆'],
    ['wx-button', 'onTapAnniversaries', '纪念日，重要日子与倒计时'],
    ['wx-button', 'onTapMap', '我们的足迹，一起走过的城与地'],
    ['wx-button', 'onTapWishes', '未赴之约，一起想做的小事与赴约印记'],
    ['wx-button', 'onTapLoverNotes', '偏爱手账，记下关于 TA 的小偏好'],
    ['wx-button', 'onTapPicks', '今日签筒，今晚吃什么 · 周末去哪，摇一签'],
    ['wx-button', 'onTapZine', '年度特刊，翻阅我们的时光年鉴'],
    ['wx-button', 'onToggleAutoDarkroom', '入夜自动切暗房，21:00 至次日 06:00 自动护眼'],
    ['wx-button', 'onTapBackup', '备份回忆'],
    ['wx-button', 'onEditNickname', '编辑我的昵称，当前昵称小甲'],
  ])
  for (const autoDarkroom of [false, true]) {
    const toggle = attrs(renderProfile({ ...profileSummary, autoDarkroom }), 'theme-auto')
    assert.equal(toggle.ariaRole, 'switch')
    assert.equal(toggle.ariaChecked, autoDarkroom)
  }
  assert.equal(attrs(summary, 'is-editable').ariaExpanded, false)
  assert.equal(nodes(summary).some(node => node.tag === 'wx-bottom-sheet'), false)
  const openAvatar = renderProfile({ ...profileSummary, avatarSheetOpen: true })
  assert.equal(attrs(openAvatar, 'is-editable').ariaExpanded, true)
  const avatarSheet = nodes(openAvatar).find(node => node.tag === 'wx-bottom-sheet')
  assert.equal(avatarSheet?.attr.visible, true)
  assert.equal(avatarSheet.attr['bind:close'], 'onCloseAvatarSheet')
  for (const youName of [profileSummary.youName, '今天也在认真收藏每一个平凡的好日子'.repeat(4), 'LongUnbrokenNickname'.repeat(6)]) {
    const [nicknameRow, extraRow] = classes(renderProfile({ ...profileSummary, youName }), 'settings-row--nickname')
    assert.equal(extraRow, undefined)
    assert.equal(nicknameRow.tag, 'wx-button')
    assert.equal(nicknameRow.attr.bindtap, 'onEditNickname')
    assert.equal(nicknameRow.attr.ariaLabel, `编辑我的昵称，当前昵称${youName}`)
    const [copy, edit] = nicknameRow.children
    assert.equal(classes(copy, 'settings-nickname')[0].children[0], youName)
    assert.equal(edit.tag, 'wx-ui-icon')
    assert.equal(edit.attr.name, 'chevron-right')
    assert.equal(edit.attr.ariaHidden, true)
    assert.deepEqual(nodes(nicknameRow).flatMap(node => Array.from(node.children ?? []).filter(child => typeof child === 'string')),
      ['我的昵称', youName])
  }
  const profileStyle = fs.readFileSync(pageFile('profile', 'wxss'), 'utf8')
  assert.doesNotMatch(profileStyle, /head__settings|hero__status-dot/)
  assert.match(profileStyle, /\.quick-card-row\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/)
  assert.match(profileStyle, /button\.quick-card\s*\{[^}]*min-height:\s*max\(44px,\s*128rpx\);/)
  const [quickGrid] = classes(summary, 'quick-card-row')
  assert.deepEqual(Array.from(classes(quickGrid, 'quick-card'), ({ tag, attr }) => [tag, attr.bindtap]), [
    ['wx-button', 'onTapCurated'], ['wx-button', 'onTapAnniversaries'], ['wx-button', 'onTapMap'], ['wx-button', 'onTapWishes'],
    ['wx-button', 'onTapLoverNotes'], ['wx-button', 'onTapPicks'], ['wx-button', 'onTapZine'],
  ])
  assert.match(profileStyle, /\.settings-copy\s*\{[^}]*min-width:\s*0;/)
  assert.match(profileStyle, /button\.settings-row\s*\{[^}]*min-height:\s*44px;/)
  assert.match(profileStyle, /\.settings-nickname,[^{}]*\{[^}]*overflow-wrap:\s*anywhere;/)
  assert.match(profileStyle, /\.settings-row ui-icon\s*\{[^}]*flex:\s*none;/)
  assert.match(profileStyle, /button\.hero__name-edit\s*\{[^}]*min-width:\s*44px;/)
  assert.match(profileStyle, /button\.avatar-sheet-action\s*\{[^}]*min-height:\s*max\(44px,\s*96rpx\);/)
  for (const profileConfirmation of ['checking', 'cached', 'confirmed']) {
    for (const bound of [false, true]) {
      const tree = renderProfile({ ...profileSummary, profileConfirmation, bound })
      assert.equal(classes(tree, 'hero__invite').length, Number(profileConfirmation === 'confirmed' && !bound))
      assert.equal(classes(tree, 'hero__connected').length, 0)
      const statuses = classes(tree, 'hero__status')
      const label = profileConfirmation === 'checking' ? '正在连线…' :
        profileConfirmation === 'cached' ? '离线浏览中' : bound ? undefined : '等待 TA 加入'
      assert.equal(statuses.length, Number(label !== undefined))
      if (label !== undefined) {
        assert.equal(statuses[0].attr.ariaRole, 'status')
        assert.equal(statuses[0].children.find(node => node.tag === 'wx-text').children[0], label)
      }
    }
  }
  const createdProfile = renderProfile({ ...profileSummary, spaceCreatedDate: '2026-02-02' })
  assert.equal(classes(createdProfile, 'hero__connected')[0].children[0].children[0], '空间创建于 2026-02-02')
  for (const dateLocked of [false, true]) {
    const picker = nodes(renderProfile({ ...profileSummary, dateLocked, dateNeedsRefresh: false })).find(node => node.tag === 'wx-picker')
    assert.equal(picker.attr.bindchange, 'onPickStartDate')
    assert.equal(picker.attr.ariaRole, 'button')
    assert.equal(picker.attr.ariaLabel, '修改开始日期，当前日期2026-02-01')
    assert.equal(picker.attr.disabled, dateLocked)
    assert.equal(picker.attr.ariaDisabled, dateLocked)
  }
  console.log('我们页常用入口的原生控件、标签和日期锁定语义')

  const renderHome = renderPage('home')
  const tree = renderHome({ ready: true })
  assert.equal(classes(tree, 'fab').length, 0)
  assert.equal(classes(tree, 'home-picks').length, 0)
  assert.equal(classes(renderHome({ ready: true, bound: true, sessionError: '离线' }), 'home-picks').length, 0)
  const [picks] = classes(renderHome({ ready: true, bound: true, navigating: true }), 'home-picks')
  assert.deepEqual([picks.tag, picks.attr.bindtap, picks.attr.ariaLabel, picks.attr.disabled],
    ['wx-button', 'onOpenPicks', '今日签筒，今晚吃什么 · 周末去哪，摇一签', true])
  assert.ok(picks.attr.class.split(/\s+/).includes('home-ritual-button'))
  assert.match(fs.readFileSync(pageFile('home', 'wxss'), 'utf8'), /button\.home-ritual-button\s*\{[^}]*min-height:\s*44px;/)
  assert.equal(classes(tree, 'home-compose').length, 0)
  const [button] = classes(renderHome({ ready: true, recentError: '加载失败' }), 'memory-prompt--new')
  assert.equal(button.tag, 'wx-button')
  assert.equal(button.attr.ariaLabel, '记录一条回忆')
  assert.equal(button.attr.bindtap, 'onTapCompose')
  assert.match(fs.readFileSync(pageFile('home', 'wxss'), 'utf8'), /button\.memory-prompt--new\s*\{[^}]*min-height:\s*44px/)
  const nav = []
  const home = loadPage('home', {
    navigateTo: ({ url, complete }) => { nav.push(url); complete?.() },
  })
  home[button.attr.bindtap]()
  assert.deepEqual(nav, ['/pages/compose/compose'])
}

if (process.argv.includes('--home-profile')) {
  verifyHomeAndProfileControls()
  return
}

const renderMap = renderPage('map', 'subpages')
const sameNamePlaces = [
  { id: 'shanghai', name: '万达广场', address: '上海市', chipAddress: '上海市', momentCount: 1 },
  { id: 'suzhou', name: '万达广场', address: '苏州市吴中区', chipAddress: '苏州市吴中区', momentCount: 1 },
  { id: 'unique', name: '另一站', address: '北京市', momentCount: 1 },
]
const renderedMap = renderMap({ empty: false, mapOverview: true, places: sameNamePlaces, selectedPlaceId: 'suzhou' })
const mapChips = classes(renderedMap, 'place-chip')
assert.deepEqual(Array.from(mapChips, chip => classes(chip, 'place-chip__address')[0]?.children[0]),
  ['上海市', '苏州市吴中区', undefined])
assert.deepEqual(Array.from(mapChips, ({ attr }) => [attr.bindtap, attr.ariaChecked, attr.ariaLabel]), [
  ['onTapPlace', false, '万达广场，上海市，1 条回忆'],
  ['onTapPlace', true, '万达广场，苏州市吴中区，1 条回忆'],
  ['onTapPlace', false, '另一站，北京市，1 条回忆'],
])

// #107–108: compiled bindings and geometry, then the existing drag and draft flow.
const renderCompose = renderPage('compose')
const photos = ['a.jpg', 'b.gif', 'c.jpg']
const idleCompose = renderCompose({ images: photos, draggingImageIndex: -1 })
assert.equal(nodes(idleCompose)[1].tag, 'wx-page-meta')
assert.equal(nodes(idleCompose)[1].attr.pageStyle, '')
assert.equal(attrs(idleCompose, 'grid').bindtouchmove, 'onImageTouchMove')
assert.equal(attrs(idleCompose, 'grid').bindtouchcancel, 'onImageTouchEnd')
assert.doesNotMatch(fs.readFileSync(pageFile('compose', 'wxml'), 'utf8'), /\bcatch:?touch(move|end|cancel)\s*=/)
assert.equal(nodes(renderCompose({ images: photos, draggingImageIndex: 1 }))[1].attr.pageStyle, 'overflow: hidden;')
assert.equal(classes(idleCompose, 'grid__remove').length, 0)
assert.equal(classes(idleCompose, 'grid__order-action').length, 0)
assert.equal(attrs(idleCompose, 'compose-photo-grid__toggle').bindtap, 'onTogglePhotoTools')
const openComposeTools = renderCompose({ images: photos, photoToolsOpen: true })
assert.deepEqual(Array.from(classes(openComposeTools, 'grid__remove'), node => node.attr.ariaLabel),
  ['删除第 1 张照片', '删除第 2 张照片', '删除第 3 张照片'])
assert.equal(attrs(openComposeTools, 'grid__remove').catchtap, 'onRemoveImage')
assert.deepEqual(Array.from(classes(openComposeTools, 'grid__order-action'), node => node.attr.ariaLabel),
  ['后移第 1 张照片', '前移第 2 张照片', '后移第 2 张照片', '前移第 3 张照片'])
assert.equal(classes(renderCompose({ images: photos, editing: true, photoToolsOpen: true }), 'grid__order-action').length, 4)
assert.equal(classes(renderCompose({ images: photos, editing: true, photoToolsOpen: true, pendingResult: true }), 'grid__order-action').length, 0)
assert.match(fs.readFileSync(pageFile('compose', 'wxss'), 'utf8'), /\.grid__remove\s*\{[^}]*\bwidth:\s*88rpx;[^}]*\bheight:\s*88rpx;/)

let measureGrid
let vibrations = 0
let draftSaves = 0
const composeSession = { status: 'ready', coupleId: 'space', role: 'A', openid: 'author' }
const compose = loadPage('compose', {
  getSystemInfoSync: () => ({ windowWidth: 375 }),
  createSelectorQuery: () => ({
    select() { return this },
    boundingClientRect(callback) { measureGrid = callback; return this },
    exec() {},
  }),
  vibrateShort: () => { vibrations++ },
}, {
  getSession: () => composeSession,
  captureCoupleWriteSession: () => ({ getCurrent: () => composeSession }),
  todayKey: (date = new Date()) => new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 10),
})
compose.draftIdentity = { coupleId: 'space', role: 'A', openid: 'author' }
compose.scheduleDraftSave = () => { draftSaves++ }
compose.data.images = photos
const photoPoint = (clientX, clientY) => ({ identifier: 0, clientX, clientY, pageX: clientX, pageY: clientY })
const pressFirstImage = () => {
  const { attr } = nodes(renderCompose(compose.data)).find(node => node.attr?.bindlongpress === 'onLongPressImage')
  const currentTarget = { dataset: { index: attr['data-index'], src: attr['data-src'] } }
  const start = photoPoint(30, 70)
  assert.equal(attr.bindtouchstart, 'onImageTouchStart')
  compose[attr.bindtouchstart]({ type: 'touchstart', currentTarget, touches: [start], changedTouches: [start] })
  compose[attr.bindlongpress]({ type: 'longpress', currentTarget, detail: { x: 30, y: 70 } })
}
const grid = { left: 10, top: 40, width: 312 }
const gridBindings = attrs(idleCompose, 'grid')
const movedPoint = photoPoint(270, 70)
const movePhoto = () => compose[gridBindings.bindtouchmove]({ touches: [movedPoint], changedTouches: [movedPoint] })
const endPhoto = point => compose[gridBindings.bindtouchend]({ touches: [], changedTouches: [point] })
movePhoto()
assert.equal(compose.data.images, photos)
assert.equal(compose.data.draggingImageIndex, -1)
pressFirstImage()
endPhoto(photoPoint(30, 70))
measureGrid(grid)
assert.equal(vibrations, 0, 'late measurement must not activate a finished gesture')
pressFirstImage()
measureGrid(grid)
assert.equal(compose.data.draggingImageIndex, 0)
assert.equal(vibrations, 1)
movePhoto()
assert.deepEqual(Array.from(compose.data.images), ['b.gif', 'c.jpg', 'a.jpg'])
assert.equal(compose.data.draggingImageIndex, 2)
endPhoto(movedPoint)
assert.equal(compose.data.draggingImageIndex, -1)
const toggle = attrs(renderCompose(compose.data), 'compose-photo-grid__toggle')
compose[toggle.bindtap](touch(0, 0, { toolsVersion: toggle['data-tools-version'], recovery: toggle['data-recovery'] }))
assert.equal(compose.data.photoToolsOpen, true)
for (const [index, step] of [[2, -1], [0, 1]]) {
  const { attr } = classes(renderCompose(compose.data), 'grid__order-action').find(({ attr }) =>
    Number(attr['data-index']) === index && Number(attr['data-step']) === step)
  compose[attr.catchtap](touch(0, 0, {
    index: attr['data-index'], step: attr['data-step'], src: attr['data-src'], neighbor: attr['data-neighbor'],
    toolsVersion: attr['data-tools-version'], recovery: attr['data-recovery'],
  }))
}
compose.onStepImage(touch(0, 0, { index: 0, step: -1, src: compose.data.images[0] }))
assert.deepEqual(Array.from(compose.data.images), ['a.jpg', 'b.gif', 'c.jpg'])
assert.equal(draftSaves, 3)
console.log('#107 drag activation/order/release and step actions; #108 delete target and per-photo labels')

// #108–109: verify roles and rendered state, including the unknown interaction state.
const renderMoments = renderPage('moments')
const moments = {
  bootState: 'ready', viewMode: 'timeline', searchActive: true, briefStats: { total: 3 }, filterTag: 'all',
  searchKeyword: '周末', draftKeyword: '周末', submittedKeyword: '周末',
  tagFilters: [{ key: 'all', label: '全部' }, { key: 'daily', label: '日常' }],
  feedActionRevision: 7,
  rows: [
    { type: 'moment', key: 'a', scene: { id: 'a', likedByMe: true, likeCount: 2, commentCount: 1 } },
    { type: 'moment', key: 'b', scene: { id: 'b', likedByMe: false, likeCount: 0, commentCount: 0 } },
    { type: 'moment', key: 'c', likesUnknown: true, scene: { id: 'c', commentCount: null } },
    { type: 'moment', key: 'd', likeBusy: true, scene: { id: 'd', likedByMe: true, likeCount: 1 } },
    { type: 'moment', key: 'e', likesUnknown: true, likeBusy: true, scene: { id: 'e' } },
  ],
}
const timeline = renderMoments({ ...moments, timelineFiltersOpen: true })
for (const [searchKeyword, draftKeyword, label, caption] of [
  ['周末', '周末', '清除搜索关键词', '清除'],
  ['旅行', '旅行', '清除搜索关键词', '清除'],
  ['   ', '', '清除搜索关键词', '清除'],
]) {
  const queries = []
  const page = loadPage('moments', { showToast() {} }, {
    getIdentity: () => ({ role: 'A' }),
    listMomentsPage: async options => {
      queries.push({ ...options })
      return { items: [], total: 0, hasMore: false }
    },
    buildTimelineRows: () => [],
    getMomentsBriefStats: async () => ({ total: 3 }),
  })
  page.pageVisible = true
  page.setData({
    ...moments, searchKeyword, draftKeyword, filterTag: 'travel',
    locationKey: '30,121', contextLabel: '周末地点', dateYear: 2026, dateMonth: 11,
  })
  if (draftKeyword !== page.data.submittedKeyword) {
    const editing = classes(renderMoments(page.data), 'search-bar')[0]
    const restore = attrs(editing, 'search-bar__clear')
    assert.equal(restore.ariaLabel, '恢复已提交的关键词')
    assert.equal(restore.bindtap, 'onRestoreSearchInput')
    assert.equal(classes(editing, 'search-bar__submit').length, draftKeyword ? 1 : 0)
    page[restore.bindtap]({ currentTarget: { dataset: { actionRevision: restore['data-action-revision'], inputRevision: restore['data-input-revision'] } } })
    assert.deepEqual(queries, [])
    assert.equal(page.data.draftKeyword, '周末')
  }
  const rendered = renderMoments(page.data)
  const bar = classes(rendered, 'search-bar')[0]
  const clear = classes(bar, 'search-bar__clear').filter(node => node.attr.bindtap === 'onClearSearch')
  assert.equal(clear.length, 1)
  const [button] = clear
  assert.ok(classes(bar, 'search-bar__field')[0].children.includes(button))
  assert.equal(attrs(bar, 'search-bar__input').bindconfirm, 'onSearchConfirm')
  assert.equal(button.attr.bindtap, 'onClearSearch')
  assert.equal(button.tag, 'wx-button')
  assert.equal(button.attr.ariaLabel, label)
  assert.equal(button.children[0], caption)
  assert.equal(classes(bar, 'search-bar__submit').length, 0)

  page[button.attr.bindtap]()
  assert.deepEqual(queries, [{
    tag: 'travel', keyword: undefined, locationName: undefined, locationKey: '30,121',
    year: 2026, month: 11, limit: 20, skip: 0, cursor: null,
  }])
  assert.deepEqual([page.data.searchKeyword, page.data.draftKeyword, page.data.submittedKeyword, page.data.searchActive],
    ['', '', '', false])
  assert.equal(page.data.contextLabel, '周末地点')
  assert.equal(classes(renderMoments(page.data), 'search-bar__clear').length, 0)
}
assert.match(fs.readFileSync(pageFile('moments', 'wxss'), 'utf8'), /\.search-bar__clear\s*\{[^}]*\bmin-width:\s*88rpx;[^}]*\bmin-height:\s*88rpx;/)
assert.equal(attrs(timeline, 'view-tabs').ariaRole, 'tablist')
const tabs = root => classes(classes(root, 'view-tabs')[0], 'seg-sticker')
assert.deepEqual(Array.from(tabs(timeline), ({ attr }) => [attr.bindtap, attr.ariaRole, attr.ariaSelected]),
  [['onSwitchView', 'tab', true], ['onSwitchView', 'tab', false], ['onSwitchView', 'tab', false], ['onSwitchView', 'tab', false]])
const photoWall = renderMoments({ ...moments, photoAlbumMode: true })
assert.deepEqual(Array.from(tabs(photoWall), ({ attr }) => [attr['data-mode'], attr.ariaSelected]),
  [['timeline', true], ['map', false], ['collections', false], ['recap', false]])
const [photoButton] = classes(photoWall, 'moments-tool--selected')
assert.deepEqual([photoButton.tag, photoButton.attr.bindtap, photoButton.attr.ariaPressed, photoButton.attr.ariaLabel],
  ['wx-button', 'onTogglePhotoWall', true, '照片墙'])
for (const viewMode of ['map', 'collections', 'recap']) {
  const view = renderMoments({ ...moments, viewMode, photoAlbumMode: true })
  assert.equal(tabs(view).find(tab => tab.attr.ariaSelected).attr['data-mode'], viewMode)
  assert.equal(classes(view, 'moments-tools').length, 0)
}
assert.match(fs.readFileSync(pageFile('moments', 'wxss'), 'utf8'),
  /\.moments-tools button\.moments-tool[^{}]*\{[^}]*\bwidth:\s*44px;[^}]*\bheight:\s*44px;/)
assert.equal(attrs(timeline, 'filters').ariaRole, 'radiogroup')
const tagChips = root => classes(classes(root, 'filters')[0], 'filter-chip')
assert.deepEqual(Array.from(tagChips(timeline), ({ attr }) => [attr.ariaRole, attr.ariaChecked, attr.ariaLabel]),
  [['radio', true, '全部'], ['radio', false, '日常']])
assert.equal(tagChips(renderMoments({ ...moments, filterTag: 'daily', timelineFiltersOpen: true }))[1].attr.ariaChecked, true)
assert.equal(classes(timeline, 'photo-filter')[0].tag, 'wx-button')
assert.equal(attrs(timeline, 'photo-filter').ariaPressed, false)
assert.deepEqual(Array.from(classes(timeline, 'scene__pulse-like'), ({ attr }) =>
  [attr.ariaRole, attr.ariaPressed, attr.ariaBusy, attr.ariaDisabled, attr.ariaLabel, attr.catchtap]), [
  ['button', true, false, false, '已点赞，取消点赞，2 个赞', 'onToggleSceneLike'],
  ['button', false, false, false, '未点赞，点赞，0 个赞', 'onToggleSceneLike'],
  ['button', undefined, false, false, '重试读取点赞', 'onToggleSceneLike'],
  ['button', true, true, true, '正在处理点赞状态', 'onToggleSceneLike'],
  ['button', undefined, true, true, '正在处理点赞状态', 'onToggleSceneLike'],
])

assert.deepEqual(Array.from(classes(timeline, 'scene__pulse-like'), button =>
  nodes(button).find(node => node.tag === 'wx-ui-icon')?.attr.name),
  ['heart-fill', 'heart', undefined, 'heart-fill', undefined])
assert.deepEqual(Array.from(classes(timeline, 'scene__pulse-count'), node => String(node.children[0])), ['2', '1'])
assert.deepEqual(Array.from(classes(timeline, 'scene__pulse-comments'), ({ attr, children }) => [
  attr.ariaRole, attr.catchtap, attr['data-id'], attr['data-feed-scene-revision'], attr.ariaLabel,
  children.find(node => node.tag === 'wx-ui-icon')?.attr.name,
  children.find(node => node.tag === 'wx-text')?.children[0],
]), [
  ['button', 'onTapScene', 'a', 7, '查看详情，1 条留言', 'comment', '1 条留言'],
  ['button', 'onTapScene', 'c', 7, '查看详情，留言数暂未知', 'comment', '…'],
])
assert.match(fs.readFileSync(pageFile('moments', 'wxss'), 'utf8'),
  /\.scene__pulse-item\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/)

const renderDetail = renderPage('moment-detail')
const detail = { found: true, item: { id: 'a' }, canInteract: true, liked: true, likeCount: 2, liking: false }
const like = attrs(renderDetail(detail), 'like-btn')
assert.match(fs.readFileSync(pageFile('moment-detail', 'wxss'), 'utf8'),
  /\.like-btn\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/)
assert.equal(like.ariaRole, 'button')
assert.equal(like.bindtap, 'onToggleLike')
assert.equal(like.ariaPressed, true)
assert.equal(like.ariaLabel, '已点赞，取消点赞，2 个赞')
assert.equal(like.ariaDisabled, false)
assert.equal(attrs(renderDetail({ ...detail, liked: false, liking: true }), 'like-btn').ariaDisabled, true)
const unavailable = attrs(renderDetail({ ...detail, likeUnavailable: true }), 'like-btn')
assert.equal(unavailable.ariaPressed, undefined)
assert.equal(unavailable.ariaDisabled, true)
assert.equal(unavailable.ariaLabel, '点赞暂不可用')

const longComment = `首段\n\n${'LongUnbrokenToken'.repeat(40)}\n\n最后一段 👩‍❤️‍👩`
const detailWithComments = {
  ...detail, navIndex: 1, navTotal: 2, nextId: 'b', commentDraft: longComment, commentCanSend: true,
  commentAuthors: { A: { name: '我' }, B: { name: 'TA' } },
  comments: [{ id: 'mine', authorRole: 'A', content: longComment, canDelete: true, actionLabel: '评论操作：首段' },
    { id: 'theirs', authorRole: 'B', content: '另一条', canDelete: false }],
  commentsStatus: 'error', interactionError: '部分信息未加载，点此重试',
}
const detailError = renderDetail({ ...detailWithComments, hasNeighborContext: true })
const detailAction = (root, handler) => nodes(root).find(node => node.attr?.bindtap === handler)
const assertDetailButton = (root, handler, label) => {
  const button = detailAction(root, handler)
  assert.equal(button?.tag, 'wx-button', handler)
  assert.equal(button.attr.ariaLabel ?? button.children[0], label)
  return button.attr
}
assert.equal(assertDetailButton(detailError, 'onTapPrev', '上一条回忆').disabled, true)
assert.equal(assertDetailButton(detailError, 'onTapNext', '下一条回忆').disabled, false)
const lastDetail = renderDetail({ ...detailWithComments, hasNeighborContext: true, navIndex: 2, prevId: 'a', nextId: '' })
assert.equal(assertDetailButton(lastDetail, 'onTapPrev', '上一条回忆').disabled, false)
assert.equal(assertDetailButton(lastDetail, 'onTapNext', '下一条回忆').disabled, true)
assertDetailButton(renderDetail({ ...detail, outsideTag: true }), 'onTapAllMoments', '查看全部回忆')
const placeDetail = {
  ...detail, loading: false, item: { ...detail.item, location: '同名站', locationKey: '30.0000,121.0000' },
  placeMemories: { expanded: false, status: 'ready', items: [{ id: 'b', date: '2024-10-12', summary: '到站' }] },
}
const closedPlace = renderDetail(placeDetail)
assert.equal(!!assertDetailButton(closedPlace, 'onToggleMore', '更多回忆操作').ariaExpanded, false)
assert.equal(nodes(closedPlace).some(node => node.tag === 'wx-bottom-sheet'), false)
assert.equal(detailAction(closedPlace, 'onTogglePlaceMemories'), undefined)
assert.equal(detailAction(closedPlace, 'onTapPlaceMemory'), undefined)
const openMore = renderDetail({ ...placeDetail, moreOpen: true })
assert.equal(assertDetailButton(openMore, 'onToggleMore', '更多回忆操作').ariaExpanded, true)
const detailSheet = nodes(openMore).find(node => node.tag === 'wx-bottom-sheet')
assert.equal(detailSheet?.attr.visible, true)
assert.equal(detailSheet.attr['bind:close'], 'onToggleMore')
assert.equal(assertDetailButton(detailSheet, 'onTogglePlaceMemories', '同地点的回忆').ariaExpanded, false)
const renderPlace = patch => renderDetail({ ...placeDetail, moreOpen: true, placeMemories: { ...placeDetail.placeMemories, expanded: true, ...patch } })
const openPlace = renderPlace({ hasMore: true, nextCursor: null })
assert.equal(assertDetailButton(openPlace, 'onTogglePlaceMemories', '同地点的回忆').ariaExpanded, true)
const previewButton = detailAction(openPlace, 'onTapPlaceMemory')
assert.equal(previewButton.tag, 'wx-button')
assert.equal(previewButton.attr['data-id'], 'b')
assert.equal(classes(openPlace, 'place-memories__summary')[0].children[0], '到站')
assert.equal(assertDetailButton(openPlace, 'onLoadPlaceMemories', '加载更多').disabled, false)
const refreshingPlace = renderDetail({
  ...placeDetail, moreOpen: true, loading: true, placeMemories: { ...placeDetail.placeMemories, expanded: true, hasMore: true },
})
assert.equal(assertDetailButton(refreshingPlace, 'onTogglePlaceMemories', '同地点的回忆').disabled, true)
assert.equal(detailAction(refreshingPlace, 'onTapPlaceMemory').attr.disabled, true)
assert.equal(assertDetailButton(refreshingPlace, 'onLoadPlaceMemories', '加载更多').disabled, true)
assertDetailButton(renderPlace({ status: 'error' }), 'onLoadPlaceMemories', '回忆未能加载，点此重试')
assert.equal(classes(renderPlace({ items: [] }), 'place-memories__status')[0].children[0], '这里暂时没有其他回忆')
assert.equal(detailAction(renderDetail({ ...placeDetail, item: { location: '仅静态地点' } }), 'onTogglePlaceMemories'), undefined)
const retryPage = loadPage('moment-detail', {})
retryPage.showLoadError('本地加载失败')
let detailReloads = 0
retryPage.loadPage = () => { detailReloads++ }
const retryButton = assertDetailButton(renderDetail(retryPage.data), 'onRetry', '重试加载这条回忆')
retryPage[retryButton.bindtap]({ currentTarget: { dataset: {
  loadErrorRevision: retryButton['data-load-error-revision'],
} } })
assert.equal(detailReloads, 1)
assertDetailButton(detailError, 'onRetryInteractions', '部分信息未加载，点此重试')
assertDetailButton(detailError, 'onRetryComments', '留言未能加载，点此重试')
assert.equal(assertDetailButton(detailError, 'onCommentActions', '评论操作：首段')['data-id'], 'mine')
assert.equal(classes(detailError, 'comment__actions').length, 1)
assert.deepEqual(Array.from(classes(detailError, 'comment'), row => row.attr.bindlongpress || ''), ['onCommentActions', ''])
assert.equal(classes(detailError, 'comment__text')[0].children[0], longComment)
const textarea = classes(detailError, 'comment-compose__input')[0]
assert.equal(textarea.tag, 'wx-textarea')
assert.equal(textarea.attr.value, longComment)
assert.equal(Number(textarea.attr.maxlength), -1)
assert.equal(textarea.attr.confirmType, 'return')
assert.equal(textarea.attr.ariaLabel, '留言内容')
assert.equal(assertDetailButton(detailError, 'onSubmitComment', '发送').disabled, false)
const detailLoading = renderDetail({ ...detailWithComments, commentsStatus: 'loading', commentSubmitting: true })
assert.equal(detailAction(detailLoading, 'onRetryComments'), undefined)
assert.equal(classes(detailLoading, 'comments__empty')[0].children[0], '正在读取留言…')
assert.equal(classes(detailLoading, 'comment__text')[0].children[0], longComment)
assert.equal(assertDetailButton(detailLoading, 'onSubmitComment', '发送中…').disabled, true)
console.log('Detail: compiled multiline input, native actions and available retry states')

console.log('#108 search target; #109 compiled tab/filter/theme selection and both like buttons')
verifyHomeAndProfileControls()

// #112: assert contrast using the actual colors sent to WeChat, for both tab states.
function luminance(hex) {
  assert.match(hex, /^#[\da-f]{6}$/i)
  const [red, green, blue] = hex.slice(1).match(/../g).map(channel => {
    const value = parseInt(channel, 16) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}
const contrast = (foreground, background) => {
  const colors = [luminance(foreground), luminance(background)]
  return (Math.max(...colors) + 0.05) / (Math.min(...colors) + 0.05)
}
const startup = JSON.parse(fs.readFileSync(path.join(mini, 'app.json'), 'utf8')).tabBar
assert.equal(startup.custom, true)
assert.ok(startup.list.every(tab => !('iconPath' in tab) && !('selectedIconPath' in tab)))
assert.ok(contrast(startup.color, startup.backgroundColor) >= 4.5)
assert.ok(contrast(startup.selectedColor, startup.backgroundColor) >= 4.5)
let tabBar
const theme = runTs(path.join(mini, 'services/theme.ts'), {
  setNavigationBarColor() {}, setBackgroundColor() {}, setStorageSync() {},
  setTabBarStyle: style => { tabBar = style },
})
assert.deepEqual(Array.from(theme.THEME_OPTIONS, ({ id }) => id).sort(), ['darkroom', 'lavender', 'mint', 'peach', 'sky'])
const tabDir = path.join(mini, 'custom-tab-bar')
const emptyDir = path.join(mini, 'components/empty-state')
const renderTabBar = renderTemplate(path.join(tabDir, 'index.wxml'))
let tabComponent
runTs(path.join(tabDir, 'index.ts'), {}, { Component: value => { tabComponent = value } }, theme)
const tabCss = fs.readFileSync(path.join(tabDir, 'index.wxss'), 'utf8')
assert.match(tabCss, /grid-template-columns:\s*repeat\(4,\s*minmax\(44px,\s*1fr\)\)/)
assert.match(tabCss, /button\.tab-bar__tab,\s*button\.tab-bar__compose\s*\{[^}]*width:\s*100%\s*!important;[^}]*min-height:\s*44px;[^}]*padding:\s*0;/)
const emptyCss = fs.readFileSync(path.join(emptyDir, 'empty-state.wxss'), 'utf8')
assert.match(emptyCss, /\.empty-state__action\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/)
const composeNode = classes(renderTabBar(tabComponent.data), 'tab-bar__compose')[0]
const plusInk = nodes(composeNode).find(node => node.tag === 'wx-ui-icon').attr.color
const overlay = (hex, opacity, backdrop) => `#${hex.slice(1).match(/../g).map(pair =>
  Math.round(parseInt(pair, 16) * opacity + backdrop * (1 - opacity)).toString(16).padStart(2, '0')).join('')}`
const tabOpacity = Number(tabCss.match(/\.tab-bar__paper\s*\{[^}]*opacity:\s*([\d.]+);/)[1])
const navCss = fs.readFileSync(path.join(mini, 'components/nav-bar/nav-bar.wxss'), 'utf8')
const navOpacity = Number(navCss.match(/\.nav-bar--translucent \.nav-bar__paper\s*\{[^}]*opacity:\s*([\d.]+);/)[1])
assert.match(tabCss, /\.tab-bar__tab\s*\{[^}]*color:\s*var\(--c-muted\)/)
assert.match(tabCss, /\.tab-bar__tab--selected\s*\{[^}]*color:\s*var\(--c-accent-deep\)/)
assert.match(navCss, /\.nav-bar__paper\s*\{[^}]*background:\s*var\(--c-bg\)/)
assert.match(emptyCss, /background:\s*var\(--c-accent-gradient\);\s*color:\s*#fff;/)
assert.match(tabCss, /\.tab-bar__plus\s*\{[^}]*background:\s*var\(--c-accent-gradient\)/)
assert.deepEqual([composeNode.tag, composeNode.attr.ariaLabel, composeNode.attr['bind:tap'], composeNode.attr.ariaSelected],
  ['wx-button', '写一条回忆', 'onComposeTap', undefined])
for (const { id } of theme.THEME_OPTIONS) {
  tabBar = undefined
  theme.setTheme(id)
  assert.ok(tabBar, `the ${id} theme must update the native tab bar`)
  const { color, selectedColor, backgroundColor } = tabBar
  const off = contrast(color, backgroundColor)
  const on = contrast(selectedColor, backgroundColor)
  assert.ok(off >= 4.5 && on >= 4.5, `the ${id} theme must meet 4.5:1 in both states`)
  const component = { data: { ...tabComponent.data }, setData(values) { Object.assign(this.data, values) } }
  tabComponent.methods.refreshTheme.call(component)
  const labels = ['首页', '回忆', '我们']
  for (const selected of labels.keys()) {
    const tree = renderTabBar({ ...component.data, selected })
    const row = classes(tree, 'tab-bar__row')[0]
    assert.deepEqual([row.attr.ariaRole, row.attr.ariaLabel], ['tablist', '底部导航'])
    const renderedTabs = classes(row, 'tab-bar__tab')
    assert.deepEqual(Array.from(renderedTabs, ({ attr }) => [attr.ariaRole, attr.ariaLabel, attr.ariaSelected, attr['bind:tap']]),
      labels.map((label, index) => ['tab', label, index === selected, 'onTabTap']))
    assert.deepEqual(Array.from(renderedTabs, tab => nodes(tab).find(node => node.tag === 'wx-ui-icon').attr.color),
      labels.map((_label, index) => index === selected ? component.data.selectedInk : component.data.mutedInk))
  }
  const colorAt = token => theme.getThemeColor(token, id)
  if (id === 'darkroom') {
    assert.match(fs.readFileSync(path.join(mini, 'app.wxss'), 'utf8'), /\.page\s*\{[^}]*color:\s*var\(--c-text\)/)
    assert.match(fs.readFileSync(pageFile('home', 'wxss'), 'utf8'), /button\.desk-sheet__send\[disabled\]\s*\{[^}]*background: var\(--c-surface-soft\);[^}]*color: var\(--c-muted\);/)
    const ink = contrast(colorAt('--c-text'), colorAt('--c-surface'))
    const disabled = contrast(colorAt('--c-muted'), colorAt('--c-surface-soft'))
    assert.ok(ink >= 4.5 && disabled >= 4.5)
    console.log('暗房正文与禁用发送对比度', ink.toFixed(2), disabled.toFixed(2))
  }
  const customRatios = [0, 255].flatMap(backdrop => {
    const tabPaper = overlay(colorAt('--c-surface'), tabOpacity, backdrop)
    const navPaper = overlay(colorAt('--c-bg'), navOpacity, backdrop)
    return [contrast(component.data.mutedInk, tabPaper), contrast(component.data.selectedInk, tabPaper),
      ...['--c-text', '--c-muted', '--c-accent-deep'].map(token => contrast(colorAt(token), navPaper))]
  })
  const actionRatios = colorAt('--c-accent-gradient').match(/#[\da-f]{6}/gi)
    .flatMap(stop => [contrast(plusInk, stop), contrast('#ffffff', stop)])
  const wishMin = Math.min(
    ...['--c-bg', '--c-surface', '--c-surface-soft'].map(surface => contrast(colorAt('--c-text'), colorAt(surface))),
    contrast(colorAt('--c-surface'), colorAt('--c-accent-deep')),
    contrast(colorAt('--c-muted'), colorAt('--c-bg')),
  )
  assert.ok(wishMin >= 4.5, `${id} wish text minimum contrast ${wishMin.toFixed(2)}:1`)
  console.log(`G2-A ${id} 心愿页文本最低对比度 ${wishMin.toFixed(2)}:1`)
  const customMin = Math.min(...customRatios, ...actionRatios)
  assert.ok(customMin >= 4.5, `${id} shared controls minimum contrast ${customMin.toFixed(2)}:1`)
  console.log(`#112 ${id} native tabs ${off.toFixed(2)}:1/${on.toFixed(2)}:1, shared controls minimum ${customMin.toFixed(2)}:1`)
}

const chromeCalls = ['setNavigationBarColor', 'setBackgroundColor', 'setTabBarStyle']
for (const failedApi of chromeCalls) {
  const calls = []
  let shouldFail = true
  let stored = 'lavender'
  let selectedColor = startup.selectedColor
  const wx = {
    getStorageSync: () => stored,
    setStorageSync: (_key, id) => { stored = id },
  }
  for (const name of chromeCalls) {
    wx[name] = options => {
      calls.push(name)
      if (shouldFail && failedApi === name) throw new Error(`${name} unavailable`)
      if (name === 'setTabBarStyle') selectedColor = options.selectedColor
    }
  }
  const service = runTs(path.join(mini, 'services/theme.ts'), wx)
  assert.match(service.setTheme('mint'), /--c-bg:#F3F6F3;/)
  assert.equal(stored, 'mint')
  assert.deepEqual(calls, chromeCalls, `${failedApi} failure should not skip other native APIs`)
  assert.equal(selectedColor, failedApi === 'setTabBarStyle' ? startup.selectedColor : '#224739')
  shouldFail = false
  service.syncTheme({ setData: data => assert.match(data.themeStyle, /--c-bg:#F3F6F3;/) })
  assert.equal(selectedColor, '#224739', 'sync should reapply the saved theme after native failure')
}
console.log('Theme chrome failure isolation and recovery passed')

const emptyHome = renderPage('home')({ ready: true, recentLoaded: true, hasRecent: false, draftEntryToken: 7 })
assert.equal(nodes(emptyHome).find(node => node.tag === 'wx-nav-bar').children.length > 0, true)
const empty = nodes(emptyHome).find(node => node.tag === 'wx-empty-state')
assert.deepEqual([empty.attr['bind:action'], empty.attr['data-new-draft'], empty.attr['data-draft-entry-token']],
  ['onTapCompose', true, 7])
const renderEmptyState = renderTemplate(path.join(emptyDir, 'empty-state.wxml'))
const [emptyAction] = classes(renderEmptyState({ actionText: empty.attr.actionText }), 'empty-state__action')
assert.deepEqual([emptyAction.tag, emptyAction.attr.ariaLabel, emptyAction.attr['bind:tap']],
  ['wx-button', '记第一条回忆', 'onActionTap'])
assert.equal(classes(renderEmptyState({ actionText: '' }), 'empty-state__action').length, 0)
let emptyComponent
runTs(path.join(emptyDir, 'empty-state.ts'), {}, { Component: value => { emptyComponent = value } }, theme)
const emptyEvents = []
emptyComponent.methods.onActionTap.call({ triggerEvent: event => emptyEvents.push(event) })
assert.deepEqual(emptyEvents, ['action'])
const momentsNav = nodes(timeline).find(node => node.tag === 'wx-nav-bar')
assert.equal(classes(momentsNav, 'view-tabs').length, 1)
assert.deepEqual(Array.from(tabs(momentsNav), ({ attr }) => attr.ariaLabel), ['时间轴', '足迹', '合辑', '回顾'])
assert.match(fs.readFileSync(pageFile('moments', 'wxss'), 'utf8'), /\.view-tabs \.seg-sticker\s*\{[^}]*min-height:\s*44px;/)

const zineVisits = []
const zineToasts = []
const recapPage = loadPage('moments', {
  navigateTo: options => zineVisits.push(options),
  showToast: ({ title }) => zineToasts.push(title),
})
recapPage.pageVisible = true
recapPage.currentLikeOwner = () => recapPage.likeOwner
recapPage.setData({ bootState: 'ready', viewMode: 'recap', recapYear: 2025 })
const [imprintHost] = nodes(renderMoments(recapPage.data)).filter(node => node.tag === 'wx-year-imprint')
assert.ok(imprintHost, 'moments.wxml mounts extracted year-imprint host component')
assert.equal(imprintHost.attr.year, 2025)
assert.equal(imprintHost.attr['bind:openzine'], 'onYearImprintOpenZine')
const yearImprintDir = path.join(__dirname, '../miniprogram/subpages/zine/components/year-imprint')
const renderYearImprint = renderTemplate(path.join(yearImprintDir, 'year-imprint.wxml'))
const [zine] = classes(renderYearImprint({ year: 2025, years: [2025], yearIndex: 0 }), 'year-imprint__zine')
assert.deepEqual([zine.tag, zine.attr.ariaLabel, zine.attr.bindtap], ['wx-button', '翻阅 2025 年度特刊', 'onOpenZine'])
recapPage.setData({ yearImprintState: 'failed' })
const [fallbackZine] = classes(renderMoments(recapPage.data), 'year-imprint__zine')
assert.deepEqual([fallbackZine.tag, fallbackZine.attr.ariaLabel, fallbackZine.attr.bindtap], ['wx-button', '翻阅 2025 年度特刊', 'onOpenZine'])
assert.equal(classes(timeline, 'year-imprint__zine').length, 0)
const openZine = year => recapPage.onYearImprintOpenZine({ detail: { year } })
openZine(2026)
assert.equal(zineVisits.length, 0)
openZine(zine.attr['data-year'])
openZine(zine.attr['data-year'])
assert.deepEqual(zineVisits.map(({ url }) => url), ['/subpages/zine/zine?year=2025'])
zineVisits[0].fail()
openZine(fallbackZine.attr['data-year'])
assert.equal(zineVisits.length, 2)
assert.deepEqual(zineToasts, ['未能打开年度特刊，请重试'])

recapPage.setData({ viewMode: 'map', embeddedMapActivated: true, embeddedMapState: 'loading' })
const [embeddedMapHost] = nodes(renderMoments(recapPage.data)).filter(node => node.tag === 'wx-embedded-map')
assert.ok(embeddedMapHost, 'moments.wxml mounts extracted embedded-map host component')
assert.equal(embeddedMapHost.attr['bind:openfootprint'], 'onEmbeddedMapOpenFootprint')
const embeddedMapDir = path.join(__dirname, '../miniprogram/subpages/map/components/embedded-map')
const renderEmbeddedMap = renderTemplate(path.join(embeddedMapDir, 'embedded-map.wxml'))
const [embeddedOpenFootprint] = classes(renderEmbeddedMap({ active: true, mapEmpty: false, places: [], selectedMapPlace: null }), 'map-overview-action')
assert.equal(embeddedOpenFootprint.tag, 'wx-button')
recapPage.setData({ embeddedMapState: 'failed' })
const fallbackBtns = classes(renderMoments(recapPage.data), 'map-fallback__btn')
assert.equal(fallbackBtns.length, 2)
assert.deepEqual(fallbackBtns.map(node => [node.tag, node.attr.bindtap]), [
  ['wx-button', 'onRetryEmbeddedMapMount'],
  ['wx-button', 'onOpenFullFootprint'],
])
assert.match(fs.readFileSync(path.join(embeddedMapDir, 'embedded-map.wxss'), 'utf8'), /\.map-station-actions button\.map-station-action,[\s\S]*min-height:\s*44px;/)

for (const navigating of [false, true]) {
  const home = renderPage('home')({ ready: true, navigating, hasRecent: true, recentLoaded: true, canContinueDraft: true, recent: [
    { id: 'fixture', coverState: 'error', coverToken: 1 },
  ] })
  for (const [name, label] of [['memory-prompt--new', '记录一条回忆'], ['recent__more', '全部回忆'], ['recent-card__cover-retry', '重试加载回忆封面']]) {
    const [control] = classes(home, name)
    assert.equal(control.tag, 'wx-button')
    assert.equal(control.attr.ariaLabel, label)
    assert.equal(control.attr.disabled, navigating)
  }
  const setup = renderPage('setup')({ connection: 'needsInviteCode', submitting: navigating,
    activated: false, activationChecking: false, homeNavigationPending: false })
  const submit = nodes(setup).find(node => node.attr?.bindtap === 'onSubmit')
  assert.equal(submit.tag, 'wx-button')
  assert.equal(submit.attr.disabled, navigating)
  assert.equal(submit.children[0], navigating ? '正在激活…' : '激活并开始使用')
  const [setupAvatar] = classes(setup, 'avatar-pick')
  assert.equal(setupAvatar.tag, 'wx-button')
  assert.equal(setupAvatar.attr.ariaLabel, '选择我的头像')
  assert.equal(setupAvatar.attr.disabled, navigating)
  const profile = renderPage('profile')({ hasProfile: true, avatarSheetOpen: true, avatarSaving: navigating, avatarPicking: false })
  const avatarMenu = nodes(profile).find(node => node.attr?.catchtap === 'onOpenAvatarSheet')
  assert.equal(avatarMenu.attr.disabled, navigating)
  const sheet = nodes(profile).find(node => node.tag === 'wx-bottom-sheet')
  const avatar = nodes(sheet).find(node => node.attr?.catchtap === 'onTapAvatar')
  assert.equal(avatar.tag, 'wx-button')
  assert.equal(avatar.attr.ariaLabel, '更换头像')
  assert.equal(avatar.attr.disabled, navigating)
}
const { truncateText } = runTs(path.join(mini, 'utils/truncate-text.ts'), {}, { Intl: {} })
for (const character of ['👩🏽‍💻', '🇨🇳', 'e\u0301', '9\uFE0F\u20E3', '가', '간', '간', '\r\n']) {
  const sample = `甲${character}乙`
  assert.equal(truncateText(sample, 1, '…'), '甲…')
  assert.equal(truncateText(sample, 2, '…'), `甲${character}…`)
  assert.equal(truncateText(sample, 3, '…'), sample)
}
const { pages, preloadRule, subpackages } = JSON.parse(fs.readFileSync(path.join(mini, 'app.json'), 'utf8'))
for (const name of ['wishes', 'lover-notes', 'picks', 'zine', 'cover']) {
  assert.deepEqual(subpackages.find(pkg => pkg.name === name), { root: `subpages/${name}`, name, pages: [name] })
}
assert.deepEqual(pages, [
  'pages/home/home',
  'pages/moments/moments',
  'pages/profile/profile',
])
assert.deepEqual(subpackages.find(pkg => pkg.name === 'setup'), { root: 'pages/setup', name: 'setup', pages: ['setup'] })
assert.deepEqual(preloadRule, {
  'pages/home/home': { network: 'wifi', packages: ['moment-detail', 'compose'] },
  'pages/moments/moments': { network: 'wifi', packages: ['moment-detail', 'compose', 'map'] },
  'pages/profile/profile': { network: 'wifi', packages: ['anniversaries', 'curated'] },
})
for (const { packages } of Object.values(preloadRule)) {
  for (const name of ['setup', 'pages/setup', 'backup', 'subpages/backup', 'cos-trial']) assert.ok(!packages.includes(name), `禁止预载 ${name}`)
}
console.log('Home, setup and profile native actions, legacy character boundaries, main package pages and Wi-Fi preload rules verified')

async function verifyWishes() {
  const draw = renderPage('wishes', 'subpages')
  const done = { id: 'done', title: '散步', category: 'ritual', fulfilled: true, fulfilledDate: '2026-12-08', momentId: 'moment/a', coverUrl: 'https://fixture.invalid/cover.webp' }
  const open = { id: 'open', title: '看海', category: 'travel', fulfilled: false }
  let response = { version: 2, items: [open, done], counts: { total: 2, open: 1, done: 1 } }
  const writes = []
  const opened = []
  const messages = []
  const handoffs = []
  const session = { status: 'ready', coupleId: 'space', couple: { memberB: {} } }
  const owner = { coupleId: 'space', getCurrent: () => session }
  let page
  const file = path.join(mini, 'subpages/wishes/wishes.ts')
  runTs(file, {
    navigateTo({ url, complete }) { opened.push(url); complete() },
    showToast({ title }) { messages.push(title) },
  }, { Error, Page: value => { page = value } }, {
    getAppInstance: () => ({ waitBoot() {} }),
    getVerifiedReadySession: () => session,
    captureCoupleWriteSession: () => owner,
    readPickedTicketSnapshot: () => undefined,
    listWishes: async () => response,
    async updateWish(payload) {
      writes.push(payload)
      if (payload.version === 2) {
        response = { ...response, version: 3, items: [{ ...open, note: '记得带相机' }, done] }
        throw new Error('心愿清单版本冲突，请刷新后再试')
      }
      response = { ...response, version: 4, items: [{ ...response.items[0], title: payload.title }, done] }
      return { version: response.version, item: response.items[0] }
    },
    prepareWishFulfillDraft(draft) { handoffs.push(draft); return { token: 'wish/1', cancel() {} } },
  })
  page.setData = patch => Object.assign(page.data, patch)
  await page.onShow()
  assert.equal(page.data.ready, false, '缺少 openid 时不得展示心愿清单')
  assert.equal(classes(draw(page.data), 'wish-ticket__cover').length, 0)
  session.openid = 'member-a'
  await page.onShow()
  assert.equal(page.data.bound, true)
  const tree = draw(page.data)
  const [back] = classes(tree, 'wish-nav__back')
  assert.deepEqual([back.tag, back.attr.ariaLabel, back.attr.bindtap], ['wx-button', '返回', 'onBack'])
  const { attr: cover } = classes(tree, 'wish-ticket__cover')[0]
  assert.equal(cover.webp, true)
  assert.equal(cover.lazyLoad, true)
  const [writeButton] = classes(draw(page.data), 'wish-button--action')
  assert.equal(writeButton.tag, 'wx-button')
  const stylesheet = fs.readFileSync(file.replace(/\.ts$/, '.wxss'), 'utf8')
  assert.match(stylesheet, /button\.wish-button\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/)
  assert.match(fs.readFileSync(pageFile('home', 'wxss'), 'utf8'), /button\.home-ritual-button\s*\{[^}]*min-height:\s*44px;/)
  const momentsWxss = fs.readFileSync(pageFile('moments', 'wxss'), 'utf8')
  assert.match(momentsWxss, /button\.year-imprint__zine\s*\{[^}]*min-height:\s*44px;/)
  assert.match(momentsWxss, /button\.map-fallback__btn\s*\{[^}]*min-height:\s*44px;/)
  assert.match(momentsWxss, /button\.photo-album__tile::before[\s\S]*140ms[\s\S]*translate\(-4rpx,\s*-4rpx\)/)
  assert.match(momentsWxss, /button\.photo-album__tile\.is-returned::before[\s\S]*opacity:\s*1/)
  assert.match(momentsWxss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*photo-album__tile/)
  const event = id => ({ currentTarget: { dataset: { id } } })
  page.filterState(event('done'))
  assert.deepEqual(Array.from(page.data.cards, item => item.id), ['done'])
  assert.equal(page.data.cards[0].stampDate, '2026.12.08')
  page.openMoment(event('done'))
  page.filterState(event('all'))
  page.filterCategory(event('travel'))
  assert.deepEqual(Array.from(page.data.cards, item => item.id), ['open'])
  page.openMenu(event('open'))
  page.editWish()
  page.data.form.title = '去海边'
  await page.saveWish()
  assert.deepEqual(writes.map(({ version, title, note }) => [version, title, note]), [[2, '去海边', undefined], [3, '去海边', undefined]])
  assert.equal(page.data.cards[0].note, '记得带相机')
  page.writeMoment(event('open'))
  assert.deepEqual(opened, ['/pages/moment-detail/moment-detail?id=moment%2Fa', '/pages/compose/compose?wishFulfill=wish%2F1'])
  assert.deepEqual(JSON.parse(JSON.stringify(handoffs)), [{ coupleId: 'space', wishId: 'open', title: '去海边', version: 4 }])
  assert.deepEqual(messages, [])
  console.log('G2-A 心愿筛选、触控、回忆跳转、版本回读与发布令牌交接通过')
}
verifyWishes().catch(error => { console.error(error); process.exitCode = 1 })
