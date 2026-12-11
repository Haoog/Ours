const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')

const mini = path.join(__dirname, '../miniprogram')
const dir = path.join(mini, 'components/memory-reel')
const devToolsCompiler = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
const bundled = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }
function resolveCompiler() {
  if (process.env.WXML_COMPILER) return process.env.WXML_COMPILER
  if (fs.existsSync(devToolsCompiler)) return devToolsCompiler
  const file = require.resolve(`miniprogram-compiler/bin/${bundled[process.platform]}`)
  if (process.platform !== 'win32') {
    const mode = fs.statSync(file).mode & 0o777
    if ((mode & 0o100) === 0) fs.chmodSync(file, mode | 0o100)
  }
  return file
}
const template = './memory-reel.wxml'
const view = vm.createContext({ window: {}, console })
vm.runInContext(execFileSync(resolveCompiler(),
  [template], { cwd: dir, encoding: 'utf8' }), view)
const render = view.$gwx(template)
const nodes = node => node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(nodes)] : []
const compile = id => ts.transpileModule(fs.readFileSync(path.join(mini, `${id}.ts`), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText
const sources = {
  theme: compile('services/theme'), tab: compile('custom-tab-bar/index'), reel: compile('components/memory-reel/memory-reel'),
}

function fixture(total = 3) {
  const startedAt = 1_000
  let now = startedAt, timerId = 0, navColor, storedTheme = 'mint'
  const clocks = new Map(), ticks = [], events = [], audio = []
  const wx = {
    getStorageSync: () => storedTheme,
    setStorageSync(_key, value) { storedTheme = value },
    setNavigationBarColor({ frontColor, backgroundColor }) { navColor = { frontColor, backgroundColor } },
    nextTick(callback) { ticks.push(callback) },
    createInnerAudioContext() {
      const actions = []
      const context = { actions, onEnded(callback) { this.end = callback }, onError(callback) { this.error = callback },
        play() { actions.push('play') }, pause() { actions.push('pause') }, stop() { actions.push('stop') }, destroy() { actions.push('destroy') } }
      audio.push(context)
      return context
    },
  }
  function advance(delta) {
    const limit = now + delta
    for (;;) {
      const next = [...clocks].sort((left, right) => left[1].at - right[1].at)[0]
      if (!next || next[1].at > limit) break
      const [id, { at, callback }] = next
      clocks.delete(id)
      now = at
      callback()
    }
    now = limit
  }
  const owner = { route: 'pages/moments/moments', getPageId: () => 'owner', getTabBar: () => tab }
  const unrelated = { getPageId: () => 'other', getTabBar() { assert.fail('unrelated tab bar selected') } }
  const themes = {}
  function evaluate(source, exports, dependencies, Component) {
    vm.runInNewContext(source, {
      wx, exports, Component, getCurrentPages: () => [owner, unrelated],
      Date: class extends Date { static now() { return now } },
      setTimeout(callback, delay) { const id = ++timerId; clocks.set(id, { at: now + delay, callback }); return id },
      clearTimeout(id) { clocks.delete(id) },
      require(id) { assert.ok(Object.hasOwn(dependencies, id), `Unexpected module ${id}`); return dependencies[id] },
    })
  }
  const haptics = { lightHaptic() {} }
  const instance = config => ({ ...config.methods, data: structuredClone(config.data), setData(patch) { Object.assign(this.data, patch) } })
  evaluate(sources.theme, themes, {})
  let tab
  evaluate(sources.tab, {}, { '../services/theme': themes, '../services/session': {}, '../utils/haptics': haptics }, config => { tab = instance(config) })
  const slides = Array.from({ length: total }, (_, i) => ({ id: `frame-${i}`, src: `img-${i}`, voiceUrl: `voice-${i}`, location: `地点${i}` }))
  let config, reel
  evaluate(sources.reel, {}, { '../../services/theme': themes, '../../utils/haptics': haptics }, value => { config = value })
  reel = { ...instance(config), properties: { visible: true, slides }, getPageId: owner.getPageId,
    triggerEvent(name, detail) { events.push({ name, detail }) } }
  const tree = () => render({ ...reel.properties, ...reel.data })
  const byClass = name => nodes(tree()).filter(node => node.attr?.class?.split(/\s+/).includes(name))
  const life = name => config.lifetimes[name].call(reel)
  const pageLife = name => config.pageLifetimes[name].call(reel)
  function dispatch(node, binding, extra = {}) {
    const name = node?.attr?.[binding]
    assert.equal(typeof reel[name], 'function', `missing ${binding} handler`)
    assert.ok(!node.attr.disabled, 'control should be enabled')
    reel[name]({ currentTarget: { dataset: { direction: node.attr['data-direction'], action: node.attr['data-action'] } }, ...extra })
  }
  const tap = name => dispatch(byClass(name)[0], 'bindtap')
  const direction = value => dispatch(byClass('reel__zone').find(node => Number(node.attr['data-direction']) === value), 'bindtap')
  function swipe(dx, dy) {
    const [screen] = byClass('reel__screen')
    dispatch(screen, 'bindtouchstart', { touches: [{ clientX: 80, clientY: 80 }] })
    dispatch(screen, 'bindtouchend', { changedTouches: [{ clientX: 80 + dx, clientY: 80 + dy }] })
  }
  themes.applyThemeChrome()
  const originalChrome = navColor
  return { reel, clocks, audio, events, themes, tab, advance, life, pageLife, byClass, tap, direction, swipe, originalChrome,
    color: () => navColor, flushTicks() { for (const tick of ticks.splice(0)) tick() } }
}

function progress(reel) {
  const match = /--reel-from:([\d.]+);--reel-to:([\d.]+);animation-duration:([\d.]+)ms;/.exec(reel.data.progressStyle)
  assert.ok(match)
  return match.slice(1).map(Number)
}

test('打开自动播放，到帧尾推进，播完可从头重播', () => {
  const run = fixture(2)
  run.life('attached')
  assert.equal(run.reel.data.playing, true)
  assert.equal(run.byClass('reel__track').length, 2)
  run.advance(5499)
  assert.equal(run.reel.data.index, 0)
  run.advance(1)
  assert.equal(run.reel.data.index, 1)
  run.advance(5500)
  assert.equal(run.reel.data.ended, true)
  assert.equal(run.clocks.size, 0)
  run.tap('reel__play')
  assert.equal(run.reel.data.index, 0)
  assert.equal(run.reel.data.playing, true)
})

test('暂停保留剩余时间，慢板和轻快切换保留进度比例', () => {
  const run = fixture()
  run.life('attached')
  run.advance(1375)
  run.direction(0)
  assert.equal(run.reel.data.playing, false)
  assert.deepEqual(progress(run.reel), [0.25, 0.25, 4125])
  run.advance(8000)
  run.tap('reel__tempo')
  assert.equal(run.reel.data.duration, 3200)
  assert.deepEqual(progress(run.reel), [0.25, 0.25, 2400])
  run.tap('reel__play')
  assert.deepEqual(progress(run.reel), [0.25, 1, 2400])
  run.advance(800)
  run.tap('reel__tempo')
  assert.deepEqual(progress(run.reel), [0.5, 1, 2750])
  run.advance(2749)
  assert.equal(run.reel.data.index, 0)
  run.advance(1)
  assert.equal(run.reel.data.index, 1)
})

test('点击、水平滑动、垂直误触与滑动后的去抖', () => {
  const run = fixture(4)
  run.life('attached')
  assert.equal(run.byClass('reel__zone')[0].attr.disabled, true)
  run.direction(1)
  assert.equal(run.reel.data.index, 1)
  run.swipe(-50, 80)
  assert.equal(run.reel.data.index, 1)
  run.swipe(-50, 5)
  assert.equal(run.reel.data.index, 2)
  run.advance(349)
  run.direction(-1)
  assert.equal(run.reel.data.index, 2)
  run.advance(1)
  run.direction(-1)
  assert.equal(run.reel.data.index, 1)
  run.swipe(55, 4)
  assert.equal(run.reel.data.index, 0)
})

test('24 帧保留分段，25 帧渲染为一条全程进度', () => {
  const limit = fixture(24)
  limit.life('attached')
  assert.equal(limit.byClass('reel__track').length, 24)
  const run = fixture(25)
  run.life('attached')
  assert.equal(run.byClass('reel__track').length, 1)
  assert.equal(run.byClass('reel__fill').length, 1)
  assert.equal(run.byClass('reel__counter')[0].children.join(''), '当前第 1 / 25 帧')
  run.direction(1)
  assert.deepEqual(progress(run.reel), [1 / 25, 2 / 25, 5500])
})

test('现场声随切帧、隐藏和卸载销毁，旧回调不能关闭新播放', () => {
  const run = fixture()
  run.life('attached')
  run.tap('reel__voice')
  assert.equal(run.audio[0].src, 'voice-0')
  run.direction(1)
  assert.deepEqual(run.audio[0].actions, ['play', 'stop', 'destroy'])
  run.tap('reel__voice')
  run.audio[0].error()
  assert.equal(run.reel.data.voiceOn, true)
  run.pageLife('hide')
  assert.deepEqual(run.audio[1].actions, ['play', 'stop', 'destroy'])
  assert.equal(run.clocks.size, 0)
  run.pageLife('show')
  run.tap('reel__voice')
  assert.equal(run.audio[2].src, 'voice-1')
  run.life('detached')
  assert.deepEqual(run.audio[2].actions, ['play', 'stop', 'destroy'])
  assert.equal(run.clocks.size, 0)
})

for (const exit of ['close', 'hide', 'detached']) {
  test(`${exit} 精确归还底栏隐藏计数并恢复导航栏色`, () => {
    const run = fixture()
    run.tab.setHidden(true)
    run.tab.setHidden(true)
    run.life('attached')
    assert.deepEqual(run.color(), { frontColor: '#ffffff', backgroundColor: '#141210' })
    if (exit === 'close') {
      run.tap('reel__close')
      assert.equal(run.events[0].name, 'close')
      run.pageLife('hide')
    } else if (exit === 'hide') {
      run.pageLife('hide')
      run.life('detached')
    } else run.life('detached')
    run.flushTicks()
    assert.deepEqual(run.color(), run.originalChrome)
    assert.equal(run.clocks.size, 0)
    run.tab.setHidden(false)
    assert.equal(run.tab.data.hidden, true)
    run.tab.setHidden(false)
    assert.equal(run.tab.data.hidden, false)
  })
}
