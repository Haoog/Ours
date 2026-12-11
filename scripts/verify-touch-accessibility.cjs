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
  vm.runInNewContext(code, { exports, wx, require: () => imports, ...globals })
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
    ['wx-button', 'onTapAnniversaries', '纪念日'],
    ['wx-button', 'onTapMap', '我们的足迹'],
    ['wx-button', 'onTapWishes', '未赴之约，一起想做的小事与赴约印记'],
    ['wx-button', 'onTapBackup', '备份回忆'],
    ['wx-button', 'onEditNickname', '编辑我的昵称，当前昵称小甲'],
  ])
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
  const [button] = classes(tree, 'memory-prompt')
  assert.equal(button.tag, 'wx-button')
  assert.equal(button.attr.ariaLabel, '记录一条回忆')
  assert.equal(button.attr.bindtap, 'onTapCompose')
  assert.match(fs.readFileSync(pageFile('home', 'wxss'), 'utf8'), /button\.memory-prompt--new\s*\{[^}]*min-height:\s*44px/)
  const nav = []
  const frames = new Map()
  let windowInfoReads = 0
  const flushFrame = () => {
    const pending = [...frames.values()]
    frames.clear()
    pending.forEach(callback => callback())
  }
  let saved
  let windowInfo = { screenTop: 80, windowWidth: 375, windowHeight: 700, safeArea: { top: 104, bottom: 740 } }
  const home = loadPage('home', {
    getWindowInfo: () => { windowInfoReads++; return windowInfo },
    getStorageSync: () => saved,
    setStorageSync: (key, value) => { assert.equal(key, 'OURS_HOME_FAB_POSITION_V1'); saved = { ...value } },
    navigateTo: ({ url, complete }) => { nav.push(url); complete?.() },
  }, {}, {
    setTimeout(callback, delay) {
      assert.equal(delay, 16)
      const id = Symbol()
      frames.set(id, callback)
      return id
    },
    clearTimeout: id => frames.delete(id),
  })
  let positionWrites = 0
  home.setData = patch => {
    if ('fabLeft' in patch) positionWrites++
    Object.assign(home.data, patch)
  }
  const position = () => [home.data.fabLeft, home.data.fabTop]
  const url = '/pages/compose/compose'
  home.syncFabPosition()
  assert.deepEqual(position(), [303, 582])
  home.onFabTap({})
  home.onFabTouchStart(touch(350, 600))
  home.onFabTouchEnd()
  assert.deepEqual(nav, [url])
  home.onFabTap(touch(350, 600))
  assert.deepEqual(nav, [url, url])
  home.onFabTouchStart(touch(350, 600))
  home.onFabTouchMove(touch(345, 600))
  assert.equal(home.data.fabDragging, false)
  const writesBeforeBurst = positionWrites
  const windowReadsBeforeBurst = windowInfoReads
  for (let move = 0; move < 120; move++) home.onFabTouchMove(touch(340 - move, 580 - move))
  home.onFabTouchMove(touch(-500, -500))
  assert.deepEqual(position(), [303, 582])
  assert.equal(positionWrites, writesBeforeBurst)
  assert.equal(frames.size, 1)
  assert.equal(windowInfoReads, windowReadsBeforeBurst)
  flushFrame()
  assert.equal(positionWrites, writesBeforeBurst + 1)
  assert.deepEqual(position(), [18, 42])
  home.onFabTouchEnd()
  home.onFabTap({ touches: [], changedTouches: [] })
  assert.deepEqual(nav, [url, url, url], 'a touch-free activation immediately after drag must navigate')
  home.onFabTap({ touches: [], changedTouches: [{ clientX: 18, clientY: 42 }] })
  assert.deepEqual(nav, [url, url, url], 'a trailing touch tap from the drag must not navigate')
  assert.deepEqual(saved, { left: 18, top: 42 })
  home.onFabTouchStart(touch(40, 60))
  home.onFabTouchMove(touch(999, 999))
  flushFrame()
  assert.deepEqual(position(), [303, 582])
  home.onFabTouchMove(touch(70, 80))
  home.onFabTouchCancel()
  assert.equal(frames.size, 0)
  flushFrame()
  assert.deepEqual(position(), [18, 42])
  assert.deepEqual(saved, { left: 18, top: 42 })
  home.onFabTap(touch(40, 60))
  assert.equal(nav.length, 3, 'a trailing touch tap from a cancelled drag must not navigate')
  home.onFabTouchStart(touch(40, 60))
  home.onFabTouchEnd()
  home.onFabTap(touch(40, 60))
  assert.equal(nav.length, 4, 'a new touch activates normally after cancellation')
  home.onFabTouchStart(touch(40, 60))
  home.onFabTouchMove(touch(60, 60))
  home.onFabTouchEnd({ touches: [], changedTouches: [{ clientX: 66, clientY: 60 }] })
  assert.equal(frames.size, 0)
  assert.deepEqual(saved, { left: 44, top: 42 }, '落盘采用抬手坐标，即使队列中的帧还没有执行')
  home.onFabTouchStart(touch(60, 60))
  home.onFabTouchEnd()
  home.onFabTap({ touches: [], changedTouches: [{ clientX: 60, clientY: 60 }] })
  assert.equal(nav.length, 5, 'a fresh activation using the keyboard touch sequence works after a drag')
  saved = { left: -900, top: 999 }
  home.syncFabPosition()
  assert.deepEqual(position(), [18, 582])
  windowInfo = { ...windowInfo, safeArea: { top: 47, bottom: 820 } }
  home.onResize()
  assert.deepEqual(position(), [18, 622], 'safe area outside the viewport adds no inset')
  windowInfo = { ...windowInfo, safeArea: undefined }
  saved = { left: 999, top: -900 }
  home.onResize()
  assert.deepEqual(position(), [303, 18], 'missing safe area uses the viewport')
  const point = (identifier, clientX, clientY) => ({ identifier, clientX, clientY })
  home.onFabTouchStart({ changedTouches: [point(1, 310, 30)] })
  home.onFabTouchMove({ changedTouches: [point(2, 10, 650)] })
  home.onFabTouchEnd({ changedTouches: [point(2, 10, 650)] })
  assert.equal(frames.size, 0, '非主触点的移动和抬手不改变浮钮')
  home.onFabTouchMove({ changedTouches: [point(1, 10, 650)] })
  assert.equal(frames.size, 1)
  home.onHide()
  assert.equal(frames.size, 0)
  assert.deepEqual(position(), [303, 18])
  home.onFabTouchStart({ changedTouches: [point(1, 310, 30)] })
  home.onFabTouchMove({ changedTouches: [point(1, 10, 650)] })
  assert.equal(frames.size, 1)
  home.onUnload()
  assert.equal(frames.size, 0)
  console.log('#110–111 native button activation, bounds, and drag frame coalescing (121 moves → 1 setData)')
  verifyHomeFabDragEnd()
}

function verifyHomeFabDragEnd() {
  const storageKey = 'OURS_HOME_FAB_POSITION_V1'
  const primary = { identifier: 1, clientX: 330, clientY: 600 }
  const secondary = { identifier: 2, clientX: 350, clientY: 610 }
  const moved = { ...primary, clientX: 290, clientY: 540 }
  const released = { ...primary, clientX: 230, clientY: 480 }
  const origin = [303, 582]
  const duringDrag = [263, 522]
  const destination = [203, 462]
  const bindingsByType = {
    touchstart: 'onFabTouchStart',
    touchmove: 'onFabTouchMove',
    touchend: 'onFabTouchEnd',
    touchcancel: 'onFabTouchCancel',
  }

  function fixture({ savedPosition, failedWrites = 0, readFails = false, startDragging = true, loadAtStart = true } = {}) {
    const frames = new Map()
    const storage = new Map()
    const notices = []
    const defaultWindow = { screenTop: 80, windowWidth: 375, windowHeight: 700, safeArea: { top: 104, bottom: 740 } }
    let windowInfo = defaultWindow
    if (savedPosition) storage.set(storageKey, savedPosition)
    let writes = 0
    const viewportReads = { modern: 0, legacy: 0 }
    const getWindowInfo = () => {
      viewportReads.modern++
      if (windowInfo instanceof Error) throw windowInfo
      return windowInfo
    }
    const wx = {
      getWindowInfo,
      getStorageSync(key) {
        assert.equal(key, storageKey)
        if (readFails) throw new Error('synthetic storage read failure')
        return storage.get(key)
      },
      setStorageSync(key, value) {
        writes++
        if (writes <= failedWrites) throw new Error('synthetic storage failure')
        storage.set(key, { ...value })
      },
      showToast: notice => notices.push({ ...notice }),
    }
    const mocks = {
      getAppInstance: () => ({ waitBoot: () => Promise.resolve() }),
      todayKey: () => '2026-01-02',
    }
    const timers = {
      setTimeout(callback, delay) {
        assert.equal(delay, 16)
        const id = Symbol()
        frames.set(id, callback)
        return id
      },
      clearTimeout: id => frames.delete(id),
    }
    const position = page => [page.data.fabLeft, page.data.fabTop]
    const open = () => {
      const page = loadPage('home', wx, mocks, timers)
      page.onLoad({})
      return page
    }
    const home = loadAtStart ? open() : loadPage('home', wx, mocks, timers)
    const dispatch = (type, event) => home[bindingsByType[type]]({ type, ...event })
    const flush = () => {
      const pending = [...frames.values()]
      frames.clear()
      pending.forEach(callback => callback())
    }
    const snapshot = () => ({
      position: position(home), dragging: home.data.fabDragging, pending: frames.size,
      stored: storage.get(storageKey) ?? null, writes,
    })
    const drag = () => {
      dispatch('touchstart', { touches: [primary], changedTouches: [primary] })
      dispatch('touchstart', { touches: [primary, secondary], changedTouches: [secondary] })
      dispatch('touchmove', { touches: [secondary, moved], changedTouches: [moved] })
    }
    if (startDragging) drag()
    return {
      home, dispatch, drag, flush, snapshot, notices,
      release: () => dispatch('touchend', { touches: [secondary], changedTouches: [released] }),
      reload: () => position(open()),
      setReadFailure: value => { readFails = value },
      clearSavedPosition: () => storage.delete(storageKey),
      viewportReads,
      setViewportApis(modern, legacy) {
        windowInfo = modern
        wx.getWindowInfo = modern === undefined ? undefined : getWindowInfo
        wx.getSystemInfoSync = legacy === undefined ? undefined : () => {
          viewportReads.legacy++
          if (legacy instanceof Error) throw legacy
          return legacy
        }
      },
      resize(narrow = false, windowHeight = 400) {
        windowInfo = narrow ? { windowWidth: 250, windowHeight, screenTop: 80 } : defaultWindow
        home.onResize()
        return snapshot()
      },
    }
  }

  const resting = { position: origin, dragging: false, pending: 0, stored: null, writes: 0 }
  const moving = { ...resting, position: duringDrag, dragging: true }
  const finished = { ...resting, position: destination, stored: { left: 203, top: 462 }, writes: 1 }
  const failures = []
  let passed = 0
  function check(name, observe, expected, round = 24, options) {
    try {
      const actual = observe(fixture(options))
      console.log(`#${round} ${name}: ${JSON.stringify(actual)}`)
      assert.deepEqual(actual, expected)
      passed++
    } catch (error) {
      failures.push(new Error(name, { cause: error }))
    }
  }

  const secondaryCancel = { touches: [moved], changedTouches: [secondary] }
  for (const [name, renderFirst, event] of [
    ['secondary cancel before frame', false, secondaryCancel],
    ['secondary cancel after frame', true, secondaryCancel],
    ['secondary-only changedTouches without an active touch list', true, { changedTouches: [secondary] }],
    ['empty changedTouches with primary still active', false, { touches: [moved], changedTouches: [] }],
    ['missing changedTouches with primary still active', true, { touches: [moved] }],
  ]) {
    check(name, ({ dispatch, flush, snapshot, release, reload }) => {
      if (renderFirst) flush()
      dispatch('touchcancel', event)
      const afterCancel = snapshot()
      flush()
      const afterFrame = snapshot()
      release()
      flush()
      return { afterCancel, afterFrame, afterRelease: snapshot(), reloaded: reload() }
    }, {
      afterCancel: renderFirst ? moving : { ...resting, pending: 1 },
      afterFrame: moving, afterRelease: finished, reloaded: destination,
    })
  }

  for (const [name, event] of [
    ['primary second in mixed changedTouches', { touches: [], changedTouches: [secondary, moved] }],
    ['empty changedTouches with only secondary active', { touches: [secondary], changedTouches: [] }],
    ['missing changedTouches with no active touches', { touches: [] }],
    ['cancel event without touch lists', {}],
  ]) {
    check(name, ({ dispatch, flush, snapshot, release, reload }) => {
      flush()
      dispatch('touchmove', { touches: [secondary, released], changedTouches: [released] })
      dispatch('touchcancel', event)
      const afterCancel = snapshot()
      flush()
      release()
      return { afterCancel, afterRelease: snapshot(), reloaded: reload() }
    }, { afterCancel: resting, afterRelease: resting, reloaded: origin })
  }

  check('normal drag and reload', ({ flush, snapshot, release, reload }) => {
    flush()
    const afterFrame = snapshot()
    release()
    flush()
    return { afterFrame, afterRelease: snapshot(), reloaded: reload() }
  }, { afterFrame: moving, afterRelease: finished, reloaded: destination })

  for (const method of ['onHide', 'onResize', 'onUnload']) {
    check(`${method} clears pending drag`, ({ home, dispatch, flush, snapshot, release, reload }) => {
      if (method !== 'onUnload') {
        flush()
        dispatch('touchmove', { touches: [secondary, released], changedTouches: [released] })
      }
      home[method]()
      const afterCancel = snapshot()
      flush()
      release()
      return { afterCancel, afterRelease: snapshot(), reloaded: reload() }
    }, { afterCancel: resting, afterRelease: resting, reloaded: origin })
  }

  console.log(`#24 home FAB cancellation: ${passed} passed, ${failures.length} failed, 0 skipped`)
  const cancellationPassed = passed
  const cancellationFailed = failures.length
  for (const [name, event] of [
    ['missing changedTouches', { touches: [moved] }],
    ['empty changedTouches', { touches: [moved], changedTouches: [] }],
    ['secondary explicitly released', { touches: [moved], changedTouches: [secondary] }],
  ]) {
    for (const renderFirst of [false, true]) {
      check(`${name} ${renderFirst ? 'after' : 'before'} frame`, ({ dispatch, flush, snapshot, release, reload }) => {
        if (renderFirst) flush()
        dispatch('touchend', event)
        const afterSecondaryEnd = snapshot()
        const reopenedBeforePrimaryEnd = reload()
        flush()
        const afterFrame = snapshot()
        release()
        release()
        return { afterSecondaryEnd, reopenedBeforePrimaryEnd, afterFrame, afterPrimaryEnd: snapshot(), reloaded: reload() }
      }, {
        afterSecondaryEnd: renderFirst ? moving : { ...resting, pending: 1 },
        reopenedBeforePrimaryEnd: origin, afterFrame: moving, afterPrimaryEnd: finished, reloaded: destination,
      }, 25)
    }
  }

  const lastMove = { ...resting, position: duringDrag, stored: { left: 263, top: 522 }, writes: 1 }
  for (const [name, event, expected, reloaded] of [
    ['primary second in changedTouches', { touches: [], changedTouches: [secondary, released] }, finished, destination],
    ['empty changedTouches and only secondary remains', { touches: [secondary], changedTouches: [] }, lastMove, duringDrag],
    ['missing changedTouches and no touches remain', { touches: [] }, lastMove, duringDrag],
    ['absent touch lists', {}, lastMove, duringDrag],
  ]) {
    check(name, ({ dispatch, flush, snapshot, reload }) => {
      dispatch('touchend', event)
      dispatch('touchend', event)
      flush()
      return { afterPrimaryEnd: snapshot(), reloaded: reload() }
    }, { afterPrimaryEnd: expected, reloaded }, 25)
  }
  console.log(`#25 home FAB touchend: ${passed - cancellationPassed} passed, ${failures.length - cancellationFailed} failed, 0 skipped`)
  const endPassed = passed
  const endFailed = failures.length
  const savedPosition = { left: 250, top: 500 }
  const saved = [250, 500]
  const nextPosition = { left: 150, top: 380 }
  const next = [150, 380]
  const failureNotice = { title: '按钮位置未能保存，请重试', icon: 'none' }
  for (const [name, options, renderFirst, expected] of [
    ['first save fails before frame', { failedWrites: 1 }, false,
      { afterRelease: { ...resting, writes: 1 }, reloaded: origin, notices: [failureNotice] }],
    ['replacement save fails after frame', { savedPosition, failedWrites: 1 }, true,
      { afterRelease: { ...resting, position: saved, stored: savedPosition, writes: 1 }, reloaded: saved, notices: [failureNotice] }],
    ['replacement save succeeds', { savedPosition }, true,
      { afterRelease: { ...resting, position: next, stored: nextPosition, writes: 1 }, reloaded: next, notices: [] }],
  ]) {
    check(name, ({ flush, release, snapshot, reload, notices }) => {
      if (renderFirst) flush()
      release()
      release()
      flush()
      return { afterRelease: snapshot(), reloaded: reload(), notices }
    }, expected, 26, options)
  }
  check('retry starts from the restored position', ({ drag, flush, release, snapshot, reload, notices }) => {
    flush()
    release()
    drag()
    flush()
    release()
    return { afterRetry: snapshot(), reloaded: reload(), notices }
  }, {
    afterRetry: { ...resting, position: next, stored: nextPosition, writes: 2 },
    reloaded: next, notices: [failureNotice],
  }, 26, { savedPosition, failedWrites: 1 })
  console.log(`#26 home FAB storage: ${passed - endPassed} passed, ${failures.length - endFailed} failed, 0 skipped`)
  const writePassed = passed
  const writeFailed = failures.length
  const idle = { startDragging: false }
  const withSavedPosition = { ...idle, savedPosition }
  const savedAtRest = { ...resting, position: saved, stored: savedPosition }
  const narrowDefault = { ...resting, position: [202, 348] }
  const narrowSaved = { ...narrowDefault, stored: savedPosition }
  check('resize storage failure and recovery', ({ setReadFailure, resize }) => {
    setReadFailure(true)
    const failed = resize()
    setReadFailure(false)
    return { failed, recovered: resize() }
  }, { failed: savedAtRest, recovered: savedAtRest }, 27, withSavedPosition)

  check('confirmed missing position clears the saved fallback', ({ setReadFailure, clearSavedPosition, resize }) => {
    clearSavedPosition()
    const missing = resize(true)
    setReadFailure(true)
    return { missing, failed: resize() }
  }, { missing: narrowDefault, failed: resting }, 27, withSavedPosition)

  for (const readFails of [false, true]) {
    check(`repeated narrowing and widening with ${readFails ? 'failed' : 'successful'} reads`, ({ resize, setReadFailure }) => {
      const initialNarrow = resize(true)
      setReadFailure(readFails)
      return [initialNarrow, resize(true), resize(), resize(true), resize()]
    }, [narrowSaved, narrowSaved, savedAtRest, narrowSaved, savedAtRest], 27, withSavedPosition)
  }

  for (const readFails of [false, true]) {
    const widthClamped = { ...savedAtRest, position: [202, 500] }
    check(`resize cancels uncommitted drag with ${readFails ? 'failed' : 'successful'} read`, ({ dispatch, drag, flush, resize, setReadFailure, snapshot, release }) => {
      drag()
      flush()
      dispatch('touchmove', { touches: [secondary, released], changedTouches: [released] })
      const dragging = snapshot()
      setReadFailure(readFails)
      const resized = resize(true, 700)
      flush()
      release()
      const afterRelease = snapshot()
      return { dragging, resized, afterRelease, widened: resize() }
    }, {
      dragging: { ...savedAtRest, position: [210, 440], dragging: true, pending: 1 },
      resized: widthClamped, afterRelease: widthClamped, widened: savedAtRest,
    }, 27, withSavedPosition)
  }

  for (const readFails of [false, true]) {
    check(`cold onLoad with ${readFails ? 'failed read' : 'no saved position'}`, ({ resize, snapshot }) => ({
      loaded: snapshot(), narrowed: resize(true), widened: resize(),
    }), { loaded: resting, narrowed: narrowDefault, widened: resting }, 27, { ...idle, readFails })
  }

  check('a committed drag refreshes the fallback before another read', ({ drag, release, setReadFailure, resize }) => {
    drag()
    release()
    setReadFailure(true)
    return resize()
  }, { ...resting, position: next, stored: nextPosition, writes: 1 }, 27, withSavedPosition)

  check('a failed write preserves the previous fallback', ({ drag, release, setReadFailure, resize }) => {
    drag()
    release()
    setReadFailure(true)
    return resize()
  }, { ...savedAtRest, writes: 1 }, 27, { ...withSavedPosition, failedWrites: 1 })

  check('onShow shares the fallback when returning to the existing home', ({ home, setReadFailure, snapshot }) => {
    // Isolate position sync from session refresh and midnight scheduling.
    home.refresh = () => undefined
    home.scheduleMidnightUpdate = () => undefined
    home.onHide()
    setReadFailure(true)
    home.onShow()
    return snapshot()
  }, savedAtRest, 27, withSavedPosition)
  console.log(`#27 home FAB storage reads: ${passed - writePassed} passed, ${failures.length - writeFailed} failed, 0 skipped`)
  const readPassed = passed
  const readFailed = failures.length
  const modernError = new Error('modern viewport unavailable')
  const legacyError = new Error('legacy viewport unavailable')
  const narrowWindow = { screenTop: 80, windowWidth: 250, windowHeight: 400, safeArea: { top: 104, bottom: 480 } }
  const narrowed = { ...savedAtRest, position: [202, 348] }
  const viewportCase = (name, run, expected, options = withSavedPosition, round = 28) => {
    check(name, scenario => {
      const { home, viewportReads, snapshot, setViewportApis, dispatch } = scenario
      home.refresh = () => undefined
      home.scheduleMidnightUpdate = () => undefined
      const step = action => {
        const { modern, legacy } = viewportReads
        let error = null
        try {
          action()
        } catch (failure) {
          error = failure.message
        }
        return { error, reads: [viewportReads.modern - modern, viewportReads.legacy - legacy], ...snapshot() }
      }
      const failBoth = () => setViewportApis(modernError, legacyError)
      const single = (type, point) => dispatch(type, {
        changedTouches: [point], touches: type === 'touchend' ? [] : [point],
      })
      return run({ ...scenario, step, failBoth, single })
    }, expected, round, options)
  }
  const observed = (state, modern = 1, legacy = 1) => ({ error: null, reads: [modern, legacy], ...state })
  viewportCase('modern throw falls back to legacy on resize', ({ home, setViewportApis, step }) => {
    setViewportApis(modernError, { ...narrowWindow, statusBarHeight: 80 })
    return step(() => home.onResize())
  }, observed(narrowed))
  viewportCase('missing modern API uses legacy bounds on cold load', ({ home, setViewportApis, step }) => {
    setViewportApis(undefined, { ...narrowWindow, statusBarHeight: 80, safeArea: { top: 104, bottom: 450 } })
    return step(() => home.onLoad({}))
  }, observed({ ...narrowed, position: [202, 318] }, 0, 1), { ...withSavedPosition, loadAtStart: false })
  viewportCase('modern API takes priority over a failing legacy API', ({ home, setViewportApis, step }) => {
    setViewportApis(narrowWindow, legacyError)
    return step(() => home.onResize())
  }, observed(narrowed, 1, 0))
  viewportCase('invalid modern dimensions fall back to valid legacy dimensions', ({ home, setViewportApis, step }) => {
    setViewportApis({ ...narrowWindow, windowHeight: NaN }, narrowWindow)
    return step(() => home.onResize())
  }, observed(narrowed))
  for (const stored of [null, savedPosition]) {
    viewportCase(`cold load with both APIs failing and ${stored ? 'saved' : 'empty'} storage`, ({
      home, failBoth, step, setViewportApis, single,
    }) => {
      failBoth()
      const loaded = step(() => home.onLoad({}))
      const blocked = step(() => {
        single('touchstart', primary)
        single('touchmove', moved)
        single('touchend', released)
      })
      setViewportApis(narrowWindow, legacyError)
      return { loaded, blocked, shown: step(() => home.onShow()) }
    }, {
      loaded: observed({ ...resting, position: [null, null], stored }),
      blocked: observed({ ...resting, position: [null, null], stored }),
      shown: observed({ ...narrowed, stored }, 1, 0),
    }, { ...idle, loadAtStart: false, savedPosition: stored })
  }
  viewportCase('dual failure with no size retains trusted bounds across onShow and onResize', ({ home, failBoth, step }) => {
    home.onHide()
    failBoth()
    return {
      shown: step(() => home.onShow()),
      resized: step(() => home.onResize({ size: { windowWidth: 0, windowHeight: 400 } })),
    }
  }, { shown: observed(savedAtRest), resized: observed(savedAtRest) })
  viewportCase('dual failure during resize cancels a pending drag and uses event dimensions', ({
    home, single, failBoth, step, flush, setViewportApis,
  }) => {
    single('touchstart', primary)
    single('touchmove', moved)
    const pending = step(() => {})
    failBoth()
    const resized = step(() => home.onResize({ size: { windowWidth: 250, windowHeight: 400 } }))
    const late = step(() => {
      flush()
      single('touchend', released)
    })
    const shown = step(() => home.onShow())
    setViewportApis(narrowWindow, legacyError)
    return { pending, resized, late, shown, recovered: step(() => home.onResize()) }
  }, {
    pending: observed({ ...savedAtRest, pending: 1 }, 0, 0), resized: observed(narrowed),
    late: observed(narrowed, 0, 0), shown: observed(narrowed), recovered: observed(narrowed, 1, 0),
  })
  viewportCase('dual failure blocks a new drag and legacy recovery allows a bounded single-finger save', ({
    home, single, failBoth, step, setViewportApis, reload,
  }) => {
    failBoth()
    const blocked = step(() => {
      single('touchstart', primary)
      single('touchmove', moved)
      single('touchend', released)
    })
    setViewportApis(modernError, { ...narrowWindow, statusBarHeight: 80 })
    const resized = step(() => home.onResize())
    const recoveredDrag = step(() => {
      single('touchstart', primary)
      single('touchmove', moved)
      single('touchend', { ...released, clientX: -1000, clientY: 2000 })
    })
    let reloaded
    const reopen = step(() => { reloaded = reload() })
    return { blocked, resized, recoveredDrag, reopen, reloaded }
  }, {
    blocked: observed(savedAtRest), resized: observed(narrowed),
    recoveredDrag: observed({ ...narrowed, position: [12, 348], stored: { left: 12, top: 348 }, writes: 1 }),
    reopen: observed({ ...narrowed, position: [12, 348], stored: { left: 12, top: 348 }, writes: 1 }),
    reloaded: [12, 348],
  })
  console.log(`#28 home FAB viewport reads: ${passed - readPassed} passed, ${failures.length - readFailed} failed, 0 skipped`)
  const resizePassed = passed
  const resizeFailed = failures.length
  const resizeCase = (name, run, expected) => viewportCase(name, run, expected, withSavedPosition, 29)
  const narrowSize = { windowWidth: 250, windowHeight: 400 }
  const narrowSafeWindow = { ...narrowWindow, safeArea: { top: 104, bottom: 450 } }
  const narrowSafe = { ...narrowed, position: [202, 318] }
  const staleWindow = { screenTop: 80, windowWidth: 375, windowHeight: 700, safeArea: { top: 260, bottom: 380 } }
  resizeCase('matching modern metrics preserve the safe area', ({ home, setViewportApis, step }) => {
    setViewportApis(narrowSafeWindow, staleWindow)
    return step(() => home.onResize({ size: narrowSize }))
  }, observed(narrowSafe, 1, 0))
  resizeCase('matching legacy metrics win while modern lags, including onShow and touch', ({
    home, setViewportApis, step, single,
  }) => {
    setViewportApis(staleWindow, { ...narrowSafeWindow, statusBarHeight: 80 })
    const resized = step(() => home.onResize({ size: narrowSize }))
    const shown = step(() => home.onShow())
    const dragged = step(() => {
      single('touchstart', primary)
      single('touchmove', moved)
      single('touchend', { ...released, clientX: -1000, clientY: 2000 })
    })
    return { resized, shown, dragged }
  }, {
    resized: observed(narrowSafe), shown: observed(narrowSafe),
    dragged: observed({ ...narrowSafe, position: [12, 318], stored: { left: 12, top: 318 }, writes: 1 }),
  })
  resizeCase('lagging APIs use event bounds, cancel pending drag and block stale touch writes', ({
    home, setViewportApis, step, single, flush,
  }) => {
    single('touchstart', primary)
    single('touchmove', moved)
    const pending = step(() => {})
    setViewportApis(staleWindow, staleWindow)
    const resized = step(() => home.onResize({ size: narrowSize }))
    const late = step(() => {
      flush()
      single('touchend', released)
    })
    const shown = step(() => home.onShow())
    const blocked = step(() => {
      single('touchstart', primary)
      single('touchmove', moved)
      single('touchend', released)
    })
    return { pending, resized, late, shown, blocked }
  }, {
    pending: observed({ ...savedAtRest, pending: 1 }, 0, 0), resized: observed(narrowed),
    late: observed(narrowed, 0, 0), shown: observed(narrowed), blocked: observed(narrowed),
  })
  resizeCase('consecutive resize events supersede lagging dimensions until APIs catch up', ({
    home, setViewportApis, step,
  }) => {
    setViewportApis({ ...staleWindow, safeArea: undefined }, staleWindow)
    const first = step(() => home.onResize({ size: narrowSize }))
    const smaller = { windowWidth: 125, windowHeight: 300 }
    setViewportApis(narrowSafeWindow, narrowWindow)
    const second = step(() => home.onResize({ size: smaller }))
    const repeated = step(() => home.onResize({ size: smaller }))
    const withoutSize = step(() => home.onResize())
    setViewportApis({ ...smaller, screenTop: 80, safeArea: { top: 104, bottom: 350 } }, legacyError)
    const caughtUp = step(() => home.onShow())
    setViewportApis(narrowSafeWindow, legacyError)
    const changed = step(() => home.onResize())
    setViewportApis({ windowWidth: 375, windowHeight: 700 }, legacyError)
    const expanded = step(() => home.onResize({ size: { windowWidth: 375, windowHeight: 700 } }))
    return { first, second, repeated, withoutSize, caughtUp, changed, expanded }
  }, {
    first: observed(narrowed), second: observed({ ...narrowed, position: [101, 274] }),
    repeated: observed({ ...narrowed, position: [101, 274] }),
    withoutSize: observed({ ...narrowed, position: [101, 274] }),
    caughtUp: observed({ ...narrowed, position: [101, 244] }, 1, 0),
    changed: observed(narrowSafe, 1, 0), expanded: observed(savedAtRest, 1, 0),
  })
  resizeCase('touch resumes with matching bounds when modern catches up', ({ home, setViewportApis, step, single }) => {
    setViewportApis({ ...staleWindow, safeArea: undefined }, legacyError)
    const resized = step(() => home.onResize({ size: narrowSize }))
    setViewportApis(narrowSafeWindow, legacyError)
    const dragged = step(() => {
      single('touchstart', primary)
      single('touchmove', moved)
      single('touchend', { ...released, clientX: -1000, clientY: 2000 })
    })
    return { resized, dragged }
  }, {
    resized: observed(narrowed),
    dragged: observed({ ...narrowSafe, position: [12, 318], stored: { left: 12, top: 318 }, writes: 1 }, 1, 0),
  })
  resizeCase('repeated event retains the last matching safe area during API lag', ({ home, setViewportApis, step }) => {
    setViewportApis(narrowSafeWindow, legacyError)
    const matched = step(() => home.onResize({ size: narrowSize }))
    setViewportApis(staleWindow, staleWindow)
    const repeated = step(() => home.onResize({ size: narrowSize }))
    const shown = step(() => home.onShow())
    return { matched, repeated, shown }
  }, { matched: observed(narrowSafe, 1, 0), repeated: observed(narrowSafe), shown: observed(narrowSafe) })
  console.log(`#29 home FAB resize timing: ${passed - resizePassed} passed, ${failures.length - resizeFailed} failed, 0 skipped`)
  if (failures.length) throw new AggregateError(failures, 'Home FAB touch and position regression')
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
  page.setData({
    ...moments, searchKeyword, draftKeyword, filterTag: 'travel',
    locationKey: '30,121', contextLabel: '周末地点', dateYear: 2026, dateMonth: 11,
  })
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
const tabs = root => nodes(root).filter(node => node.attr?.bindtap === 'onSwitchView')
assert.deepEqual(Array.from(tabs(timeline), ({ attr }) => [attr.ariaRole, attr.ariaSelected]),
  [['tab', true], ['tab', false], ['tab', false], ['tab', false]])
assert.equal(tabs(renderMoments({ ...moments, viewMode: 'map' }))[1].attr.ariaSelected, true)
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
assert.deepEqual(Array.from(tabs(momentsNav), ({ attr }) => attr.ariaLabel), ['回忆', '足迹', '合辑', '回顾'])
assert.match(fs.readFileSync(pageFile('moments', 'wxss'), 'utf8'), /\.view-tabs \.seg-sticker\s*\{[^}]*min-height:\s*44px;/)

for (const navigating of [false, true]) {
  const home = renderPage('home')({ ready: true, navigating, hasRecent: true, recent: [
    { id: 'fixture', coverState: 'error', coverToken: 1 },
  ] })
  for (const [name, label] of [['memory-prompt', '记录一条回忆'], ['recent__more', '全部回忆'], ['recent-card__cover-retry', '重试加载回忆封面']]) {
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
assert.deepEqual(subpackages.find(({ name }) => name === 'wishes'), { root: 'subpages/wishes', name: 'wishes', pages: ['wishes'] })
assert.deepEqual(pages, [
  'pages/home/home',
  'pages/moments/moments',
  'pages/profile/profile',
  'pages/setup/setup',
])
assert.deepEqual(preloadRule, {
  'pages/home/home': { network: 'all', packages: ['moment-detail', 'compose', 'anniversaries', 'wishes'] },
  'pages/moments/moments': { network: 'all', packages: ['moment-detail', 'compose', 'curated', 'map'] },
  'pages/profile/profile': { network: 'all', packages: ['anniversaries', 'map', 'bind', 'wishes'] },
})
console.log('Home, setup and profile native actions, legacy character boundaries, main package pages and all-network preload rules verified')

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
    listWishes: async () => response,
    async updateWish(payload) {
      writes.push(payload)
      if (payload.version === 2) {
        response = { ...response, version: 3, items: [{ ...open, note: '记得带相机' }, done] }
        throw new Error('心愿清单版本冲突，请刷新后再试')
      }
      response = { ...response, version: 4, items: [{ ...response.items[0], title: payload.title }, done] }
    },
    prepareWishFulfillDraft(draft) { handoffs.push(draft); return { token: 'wish/1', cancel() {} } },
  })
  page.setData = patch => Object.assign(page.data, patch)
  await page.onShow()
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
  assert.match(fs.readFileSync(pageFile('profile', 'wxss'), 'utf8'), /button\.quick-card--wishes\s*\{[^}]*min-height:\s*44px;/)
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
