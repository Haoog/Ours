const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')
const { loadCuratedSheet } = require('./curated-sheet-fixture.cjs')

const mini = path.join(__dirname, '../miniprogram')
const dir = path.join(mini, 'subpages/curated/components/memory-reel')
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
  theme: compile('services/theme'), tab: compile('custom-tab-bar/index'), reel: compile('subpages/curated/components/memory-reel/memory-reel'),
  ambient: compile('subpages/curated/components/memory-reel/ambient-audio'),
}

function fixture(total = 3, { filesystem = true, autoPlayReceipt = true } = {}) {
  const startedAt = 1_000
  let now = startedAt, timerId = 0, navColor, storedTheme = 'mint'
  const clocks = new Map(), ticks = [], events = [], audio = [], playback = [], files = new Map()
  const wx = {
    getStorageSync: () => storedTheme,
    setStorageSync(_key, value) { storedTheme = value },
    setNavigationBarColor({ frontColor, backgroundColor }) { navColor = { frontColor, backgroundColor } },
    nextTick(callback) { ticks.push(callback) },
    createInnerAudioContext() {
      const actions = []
      const context = {
        actions,
        onPlay(callback) { this.didPlay = callback }, onPause(callback) { this.didPause = callback },
        onStop(callback) { this.didStop = callback }, onEnded(callback) { this.end = callback },
        onTimeUpdate(callback) { this.update = callback },
        onError(callback) { this.error = callback },
        play() {
          actions.push('play')
          playback.push(['play', this.src])
          if (autoPlayReceipt) this.didPlay()
        },
        pause() { actions.push('pause'); playback.push(['pause', this.src]); this.didPause() },
        stop() { actions.push('stop'); this.didStop() }, destroy() { actions.push('destroy') },
      }
      audio.push(context)
      return context
    },
  }
  if (filesystem) {
    wx.env = { USER_DATA_PATH: 'wxfile://usr' }
    wx.getFileSystemManager = () => ({
      statSync(file) {
        if (!files.has(file)) throw new Error('file missing')
        return { size: files.get(file).length }
      },
      readFileSync(file, encoding, position, length) {
        assert.equal(encoding, undefined)
        assert.equal(position, 0)
        assert.equal(length, 12)
        return Uint8Array.from(files.get(file).subarray(position, position + length)).buffer
      },
      unlinkSync(file) { if (!files.delete(file)) throw new Error('file missing') },
      writeFileSync(file, data) { assert.ok(!files.has(file)); files.set(file, Buffer.from(data)) },
    })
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
  let lightTaps = 0
  const haptics = { lightHaptic() { lightTaps++ } }
  const instance = config => ({ ...config.methods, data: structuredClone(config.data), setData(patch) { Object.assign(this.data, patch) } })
  evaluate(sources.theme, themes, {})
  let tab
  evaluate(sources.tab, {}, { '../services/theme': themes, '../services/session': {}, '../utils/haptics': haptics }, config => { tab = instance(config) })
  const slides = Array.from({ length: total }, (_, i) => ({ id: `frame-${i}`, src: `img-${i}`, voiceUrl: `voice-${i}`, location: `地点${i}` }))
  let config, reel
  const ambient = {}
  evaluate(sources.ambient, ambient, {})
  evaluate(sources.reel, {}, {
    '../../../../services/theme': themes, '../../../../utils/haptics': haptics, './ambient-audio': ambient,
  }, value => { config = value })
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
  const tap = name => dispatch(byClass(name)[0], 'catchtap')
  const direction = value => dispatch(byClass('reel__zone').find(node => Number(node.attr['data-direction']) === value), 'catchtap')
  function startHold(x = 80) {
    const [screen] = byClass('reel__screen')
    dispatch(screen, 'bindtouchstart', { touches: [{ clientX: x, clientY: 80 }] })
    advance(350)
    dispatch(screen, 'bindlongpress')
  }
  function releaseHold({ cancel = false, x = 80 } = {}) {
    dispatch(byClass('reel__screen')[0], cancel ? 'bindtouchcancel' : 'bindtouchend', {
      changedTouches: [{ clientX: x, clientY: 80 }],
    })
  }
  function swipe(dx, dy) {
    const [screen] = byClass('reel__screen')
    dispatch(screen, 'bindtouchstart', { touches: [{ clientX: 80, clientY: 80 }] })
    dispatch(screen, 'bindtouchend', { changedTouches: [{ clientX: 80 + dx, clientY: 80 + dy }] })
  }
  themes.applyThemeChrome()
  const originalChrome = navColor
  function visible(value) {
    reel.properties.visible = value
    config.observers.visible.call(reel, value)
  }
  return { reel, clocks, audio, files, playback, events, themes, tab, advance, life, pageLife, visible, byClass, tap, direction, swipe, originalChrome,
    startHold, releaseHold, dispatch, lightTaps: () => lightTaps,
    updateSlides: () => config.observers.slides.call(reel),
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
  run.tap('reel__play')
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
  assert.equal(run.byClass('reel__zone--prev')[0].attr.ariaDisabled, true)
  run.direction(-1)
  assert.equal(run.reel.data.index, 0)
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

test('全屏仅有左三分之一、右三分之二两个触区，成功翻帧各触感一次', () => {
  const run = fixture()
  run.life('attached')
  const [left, right] = run.byClass('reel__zone')
  assert.equal(run.byClass('reel__zone').length, 2)
  assert.match(left.attr.class, /reel__zone--prev/)
  assert.match(right.attr.class, /reel__zone--next/)
  const css = fs.readFileSync(path.join(mini, 'subpages/curated/components/memory-reel/memory-reel.wxss'), 'utf8')
  assert.match(css, /\.reel__zone--prev\s*\{[^}]*width: 33\.333333%/)
  assert.match(css, /\.reel__zone--next\s*\{[^}]*width: 66\.666667%/)
  run.direction(-1)
  assert.equal(run.reel.data.index, 0)
  assert.equal(run.lightTaps(), 0)
  run.direction(1)
  assert.equal(run.reel.data.index, 1)
  run.direction(-1)
  assert.equal(run.reel.data.index, 0)
  assert.equal(run.lightTaps(), 2)
})

test('长按暂停计时和细雨并隐藏控件，松手恢复剩余时长且不跳帧', () => {
  const run = fixture()
  run.life('attached')
  run.tap('reel__ambient')
  run.advance(650)
  run.startHold()
  assert.equal(run.reel.data.holdingPause, true)
  assert.equal(run.reel.data.playing, false)
  assert.equal(run.reel.data.ambientStatus, 'idle')
  assert.equal(run.clocks.size, 0)
  assert.equal(run.byClass('reel--holding').length, 1)
  for (const name of ['reel__header', 'reel__footer', 'reel__caption']) {
    assert.equal(run.byClass(name)[0].attr.ariaHidden, true)
  }
  assert.match(run.byClass('reel__frame--current')[0].attr.style, /animation-play-state:paused/)
  run.advance(8000)
  assert.equal(run.reel.data.index, 0)
  run.releaseHold({ x: 20 })
  assert.equal(run.reel.data.holdingPause, false)
  assert.equal(run.reel.data.playing, true)
  assert.equal(run.reel.data.ambientStatus, 'playing')
  assert.equal(run.byClass('reel--holding').length, 0)
  assert.equal(run.byClass('reel__footer')[0].attr.ariaHidden, false)
  assert.equal(progress(run.reel)[2], 4500)
  run.direction(1)
  assert.equal(run.reel.data.index, 0)
  assert.equal(run.lightTaps(), 1)
  run.advance(4499)
  assert.equal(run.reel.data.index, 0)
  run.advance(1)
  assert.equal(run.reel.data.index, 1)
})

test('长按取消保留手动暂停，换帧和离页清理手势且旧释放不跳帧', () => {
  const run = fixture()
  run.life('attached')
  run.tap('reel__play')
  run.startHold(290)
  run.releaseHold({ cancel: true })
  run.direction(1)
  assert.equal(run.reel.data.holdingPause, false)
  assert.equal(run.reel.data.playing, false)
  assert.equal(run.reel.data.index, 0)
  assert.equal(run.clocks.size, 0)
  run.startHold()
  run.updateSlides()
  run.advance(700)
  run.releaseHold({ x: 20 })
  run.direction(1)
  assert.equal(run.reel.data.holdingPause, false)
  assert.equal(run.reel.data.index, 0)
  run.startHold()
  run.pageLife('hide')
  assert.equal(run.reel.data.holdingPause, false)
  assert.equal(run.clocks.size, 0)
  run.pageLife('show')
  assert.equal(run.reel.data.holdingPause, false)
  run.startHold()
  run.tap('reel__close')
  assert.equal(run.reel.data.holdingPause, false)
  assert.equal(run.clocks.size, 0)
  run.visible(false)
  run.visible(true)
  run.startHold()
  run.life('detached')
  assert.equal(run.clocks.size, 0)
  run.life('attached')
  assert.equal(run.reel.data.holdingPause, false)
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

test('声场默认静音，细雨与黑胶各缓存一段有声 PCM，并可切回静音', () => {
  const run = fixture()
  run.life('attached')
  assert.equal(run.reel.data.ambientMode, 'off')
  assert.equal(run.audio.length, 0)
  for (const [mode, label] of [['rain', '细雨'], ['vinyl', '黑胶'], ['off', '静音']]) {
    run.tap('reel__ambient')
    assert.equal(run.reel.data.ambientMode, mode)
    assert.match(run.byClass('reel__ambient')[0].attr.ariaLabel, new RegExp(label))
  }
  assert.equal(run.files.size, 2)
  const waves = [...run.files.values()]
  assert.notDeepEqual(waves[0], waves[1])
  for (const [i, wav] of waves.entries()) {
    assert.equal(wav.length, 48044)
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
    assert.equal(wav.readUInt32LE(4), wav.length - 8)
    assert.equal(wav.toString('ascii', 8, 16), 'WAVEfmt ')
    assert.equal(wav.readUInt32LE(16), 16)
    assert.equal(wav.readUInt16LE(20), 1)
    assert.equal(wav.readUInt16LE(22), 1)
    assert.equal(wav.readUInt32LE(24), 8000)
    assert.equal(wav.readUInt32LE(28), 16000)
    assert.equal(wav.readUInt16LE(32), 2)
    assert.equal(wav.readUInt16LE(34), 16)
    assert.equal(wav.toString('ascii', 36, 40), 'data')
    assert.equal(wav.readUInt32LE(40), wav.length - 44)
    assert.ok(wav.subarray(44).some(byte => byte !== 0))
    assert.equal(wav.readInt16LE(44), wav.readInt16LE(wav.length - 2), '循环接缝没有突跳')
    assert.equal(run.audio[i].loop, true)
    assert.deepEqual(run.audio[i].actions, ['play', 'stop', 'destroy'])
  }
  run.tap('reel__ambient')
  assert.equal(run.files.size, 2)
  assert.equal(run.audio[2].src, run.audio[0].src)
  run.life('detached')
})

test('原声先获得声场让位，播完或切到无语音帧后恢复，放映暂停则静音', () => {
  const run = fixture()
  delete run.reel.properties.slides[1].voiceUrl
  run.life('attached')
  run.tap('reel__ambient')
  const [ambient] = run.audio
  run.tap('reel__voice')
  assert.deepEqual(run.playback.slice(-2), [['pause', ambient.src], ['play', 'voice-0']])
  run.audio[1].end()
  assert.deepEqual(ambient.actions, ['play', 'pause', 'play'])
  run.tap('reel__voice')
  run.direction(1)
  assert.deepEqual(run.audio[2].actions, ['play', 'stop', 'destroy'])
  assert.deepEqual(ambient.actions.slice(-2), ['pause', 'play'])
  run.tap('reel__play')
  assert.equal(ambient.actions.at(-1), 'pause')
  run.tap('reel__play')
  assert.equal(ambient.actions.at(-1), 'play')
  run.life('detached')
})

for (const interrupt of ['didPause', 'didStop']) {
  test(`系统 ${interrupt} 释放原声并恢复氛围声，旧回调不干扰新原声`, () => {
    const run = fixture(3, { autoPlayReceipt: false })
    run.life('attached')
    run.tap('reel__ambient')
    const [ambient] = run.audio
    assert.equal(run.reel.data.ambientStatus, 'starting')
    ambient.didPlay()
    run.tap('reel__voice')
    const voice = run.audio[1]
    assert.equal(run.reel.data.voiceOn, false)
    voice.didPlay()
    assert.equal(run.reel.data.voiceOn, true)
    assert.equal(run.reel.data.ambientStatus, 'idle')
    voice[interrupt]()
    assert.equal(run.reel.data.voiceOn, false)
    assert.deepEqual(voice.actions, ['play', 'stop', 'destroy'])
    assert.equal(run.reel.data.ambientStatus, 'starting')
    assert.deepEqual(ambient.actions, ['play', 'pause', 'play'])
    ambient.didPlay()
    assert.equal(run.reel.data.ambientStatus, 'playing')
    run.tap('reel__voice')
    run.audio[2].didPlay()
    voice.didPlay()
    voice[interrupt]()
    assert.equal(run.reel.data.voiceOn, true)
    run.life('detached')
  })
}

test('放映按钮主动暂停原声，继续放映时等播放回执再恢复指示', () => {
  const run = fixture(3, { autoPlayReceipt: false })
  run.life('attached')
  run.tap('reel__voice')
  const [voice] = run.audio
  voice.didPlay()
  run.tap('reel__play')
  assert.equal(run.reel.data.voiceOn, false)
  run.tap('reel__play')
  assert.equal(run.reel.data.voiceOn, false)
  assert.deepEqual(voice.actions, ['play', 'pause', 'play'])
  voice.didPlay()
  assert.equal(run.reel.data.voiceOn, true)
  run.life('detached')
})

for (const interrupt of ['error', 'didPause', 'didStop']) {
  test(`氛围声 ${interrupt} 后点重试，收到 onPlay 才显示播放中`, () => {
    const run = fixture(3, { autoPlayReceipt: false })
    const button = () => run.byClass('reel__ambient')[0]
    run.life('attached')
    run.tap('reel__ambient')
    const [ambient] = run.audio
    assert.match(button().attr.ariaLabel, /启动中/)
    assert.doesNotMatch(button().attr.class, /reel__ambient--on/)
    if (interrupt !== 'error') ambient.didPlay()
    ambient[interrupt]()
    assert.match(button().attr.ariaLabel, /点此重试/)
    assert.ok(nodes(button()).some(node => node.children?.includes('声场重试')))
    assert.doesNotMatch(button().attr.class, /reel__ambient--on/)
    run.tap('reel__ambient')
    assert.equal(run.audio[1].src, ambient.src)
    ambient.didPlay()
    assert.match(button().attr.ariaLabel, /启动中/)
    run.audio[1].didPlay()
    assert.match(button().attr.ariaLabel, /细雨播放中/)
    assert.match(button().attr.class, /reel__ambient--on/)
    run.life('detached')
  })
}

test('氛围声缓存截断或魔数损坏时删除重建，完整文件可复用', () => {
  const run = fixture()
  run.life('attached')
  run.tap('reel__ambient')
  const file = run.audio[0].src
  const original = run.files.get(file)
  const badHeader = Buffer.from(original)
  badHeader.write('FAIL', 8)
  for (const damaged of [original.subarray(0, 100), badHeader]) {
    run.files.set(file, damaged)
    run.tap('reel__ambient') // 黑胶
    run.tap('reel__ambient') // 静音
    run.tap('reel__ambient') // 细雨
    assert.notEqual(run.files.get(file), damaged)
    assert.deepEqual(run.files.get(file), original)
  }
  const rebuilt = run.files.get(file)
  run.tap('reel__ambient')
  run.tap('reel__ambient')
  run.tap('reel__ambient')
  assert.equal(run.files.get(file), rebuilt)
  run.life('detached')
})

for (const exit of ['close', 'visible=false', 'hide', 'detached']) {
  test(`声场在 ${exit} 回收并忽略旧回调`, () => {
    const run = fixture()
    run.life('attached')
    run.tap('reel__ambient')
    const [ambient] = run.audio
    if (exit === 'close') run.tap('reel__close')
    else if (exit === 'visible=false') run.visible(false)
    else if (exit === 'hide') run.pageLife('hide')
    else run.life('detached')
    assert.deepEqual(ambient.actions, ['play', 'stop', 'destroy'])
    ambient.error()
    assert.equal(run.audio.length, 1)
    assert.deepEqual(ambient.actions, ['play', 'stop', 'destroy'])
  })
}

test('异步放映首次故障、超时和返页旧回执可恢复，实际挂载后底栏计数归零', () => {
  const run = fixture()
  const listeners = new Set(), timers = new Map(), toasts = [], loading = []
  let clockId = 0
  const sheet = loadCuratedSheet({
    onLazyLoadError: listener => listeners.add(listener),
    offLazyLoadError: listener => listeners.delete(listener),
    showToast: toast => toasts.push(toast.title),
    showLoading: ({ title, mask }) => loading.push([title, mask]),
    hideLoading: () => loading.push('hidden'),
  }, {
    setTimeout(callback, delay) {
      assert.ok([250, 8000].includes(delay))
      timers.set(++clockId, { callback, delay })
      return clockId
    },
    clearTimeout: id => timers.delete(id),
  })
  const page = { visible: false }
  const open = () => {
    const id = sheet.openCuratedSheet(page, () => { page.visible = false })
    page.visible = true
    return id
  }
  const ready = attempt => sheet.onCuratedSheetReady.call(page, { detail: { attempt } })
  const first = open()
  const [oldError] = listeners
  oldError({ type: 'subpackage', subpackage: ['map'] })
  assert.equal(page.visible, true)
  oldError({ type: 'subpackage', subpackage: [{ root: 'subpages/curated/' }] })
  assert.deepEqual([page.visible, listeners.size, timers.size, run.tab.data.hidden], [false, 0, 0, false])

  assert.deepEqual(loading, [])
  const timer = delay => [...timers.values()].find(entry => entry.delay === delay).callback
  open()
  const oldLoading = timer(250)
  const oldTimer = timer(8000)
  oldLoading()
  oldTimer()
  assert.deepEqual([page.visible, listeners.size, timers.size, toasts.length], [false, 0, 0, 2])
  assert.deepEqual(loading, [['正在准备…', false], 'hidden'])

  const beforeHide = open()
  sheet.cancelCuratedSheet(page, true)
  assert.equal(page.visible, false)
  const retry = open()
  oldError({ type: 'subpackage', subpackage: ['curated'] })
  oldTimer()
  oldLoading()
  ready(first)
  ready(beforeHide)
  assert.deepEqual([page.visible, listeners.size, timers.size, run.tab.data.hidden], [true, 1, 2, false])
  assert.equal(loading.length, 2)
  timer(250)()

  run.reel.properties.mountAttempt = retry
  run.life('attached')
  run.life('ready')
  assert.equal(run.events.at(-1).name, 'sheetready')
  assert.equal(run.events.at(-1).detail.attempt, retry)
  ready(run.events.at(-1).detail.attempt)
  assert.deepEqual([page.visible, listeners.size, timers.size, run.tab.data.hidden], [true, 0, 0, true])
  assert.deepEqual(loading, [['正在准备…', false], 'hidden', ['正在准备…', false], 'hidden'])
  run.life('detached')
  assert.deepEqual([run.tab.data.hidden, run.clocks.size], [false, 0])
  run.tab.setHidden(true)
  run.tab.setHidden(false)
  assert.equal(run.tab.data.hidden, false, '不能留下额外的持有计数')
})

test('年度特刊空 complete 解锁，第二次可打开，成功后等页面返回再解锁', async () => {
  let options
  let page
  let calls = 0
  const toasts = []
  const session = { openid: 'a', role: 'A', coupleId: 'space' }
  const modules = {
    '../../services/store': { getIdentity: () => session, getCouple: () => null },
    '../../services/session': { getSession: () => session },
    '../../services/theme': { getThemeStyle: () => '', getThemeId: () => 'mint', syncTheme() {} },
    '../../services/date': { todayKey: () => '2026-12-11' },
    '../../services/moments-list-state': { takeMomentsContext() {} },
    '../../utils/haptics': { lightHaptic() {} },
  }
  vm.runInNewContext(compile('pages/moments/moments'), {
    exports: {}, require: id => id === '../../utils/curated-sheet' ? loadCuratedSheet({}) : modules[id] ?? {}, Page: definition => { page = definition },
    wx: {
      navigateTo(value) { calls++; options = value },
      showToast({ title }) { toasts.push(title) },
    },
  })
  page.setData = patch => Object.assign(page.data, patch)
  page.loadPage = async () => {}
  page.syncAuthorProfiles = page.scheduleOnThisDayUpdate = () => {}
  page.setData({ bootState: 'ready', viewMode: 'recap', recapYear: 2026 })
  page.pageVisible = true
  page.likeOwner = page.currentLikeOwner()
  const tap = () => page.onOpenZine({ currentTarget: { dataset: { year: 2026 } } })

  tap()
  assert.equal(page.data.openingAnnualZine, true)
  tap()
  assert.equal(calls, 1)
  const incomplete = options
  incomplete.complete({})
  assert.equal(page.data.openingAnnualZine, false)
  assert.deepEqual(toasts, ['未能打开年度特刊，请重试'])
  tap()
  assert.equal(calls, 2)
  assert.equal(options.url, '/subpages/zine/zine?year=2026')
  incomplete.fail()
  assert.equal(page.data.openingAnnualZine, true)
  options.success()
  options.complete({})
  assert.equal(page.data.openingAnnualZine, true)
  assert.equal(toasts.length, 1)
  await page.onShow()
  assert.equal(page.data.openingAnnualZine, false)
  tap()
  assert.equal(calls, 3)
  options.complete({ errMsg: 'navigateTo:ok' })
  options.fail()
  assert.equal(page.data.openingAnnualZine, true)
  await page.onShow()
  assert.equal(page.data.openingAnnualZine, false)
})

test('没有文件系统时展示声场重试，放映继续', () => {
  const run = fixture(3, { filesystem: false })
  run.life('attached')
  run.tap('reel__ambient')
  run.tap('reel__ambient')
  assert.equal(run.reel.data.ambientMode, 'rain')
  assert.match(run.byClass('reel__ambient')[0].attr.ariaLabel, /点此重试/)
  assert.equal(run.audio.length, 0)
  run.advance(5500)
  assert.equal(run.reel.data.index, 1)
  run.life('detached')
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

test('原图比例控制实际 image 模式，邻帧预载、暂停重绘和过期回执不改变当前构图', () => {
  const run = fixture(4)
  run.life('attached')
  const load = (i, width) => run.dispatch(run.byClass('reel__frame').find(n => n.attr.src === 'img-' + i), 'bindload', {
    currentTarget: { dataset: { index: i, src: 'img-' + i } }, detail: { width, height: 100 },
  })
  const current = () => run.byClass('reel__frame--current')[0].attr
  load(0, 72)
  load(1, 115)
  assert.equal(current().mode, 'aspectFill')
  assert.match(current().class, /frame--in/)
  run.direction(1)
  assert.equal(current().mode, 'aspectFit')
  assert.match(current().class, /frame--wide/)
  run.direction(1)
  load(2, 100)
  run.tap('reel__play')
  assert.equal(current().mode, 'aspectFit')
  assert.match(current().class, /frame--gallery/)
  run.direction(1)
  load(3, 200)
  run.reel.onPhotoLoad({ currentTarget: { dataset: { index: 3, src: 'old' } }, detail: { width: 50, height: 100 } })
  assert.equal(current().mode, 'aspectFit')
  assert.match(current().class, /frame--panorama/)
  const css = fs.readFileSync(path.join(dir, 'memory-reel.wxss'), 'utf8')
  assert.match(css, /frame--panorama[^{]*\{[^}]*left: 28rpx;[^}]*animation-name: reel-gallery/)
  assert.match(css, /@keyframes reel-gallery\s*\{\s*from \{ transform: scale\(1\); \}\s*to \{ transform: scale\(1.025\); \}/)
  assert.match(css, /max-width: 339px[\s\S]*?font-size: 18px[\s\S]*?ambient-label \{ display: none/)
  assert.match(run.byClass('reel__ambient')[0].attr.ariaLabel, /切换细雨/)
  run.life('detached')
})

test('原声等待回执即停表，按真实时长推进，尾音 450ms 后续播剩余时间', () => {
  const run = fixture(3, { autoPlayReceipt: false })
  run.life('attached')
  run.advance(1375)
  run.tap('reel__voice')
  assert.equal(run.clocks.size, 0)
  assert.match(run.byClass('reel__frame--current')[0].attr.style, /animation-play-state:paused/)
  const [voice] = run.audio
  voice.didPlay()
  Object.assign(voice, { currentTime: 8, duration: 10 })
  voice.update()
  run.advance(10000)
  assert.equal(run.reel.data.index, 0)
  assert.deepEqual(progress(run.reel), [0.8, 0.8, 0])
  voice.end()
  run.advance(449)
  assert.deepEqual(progress(run.reel), [1, 1, 0])
  run.advance(1)
  assert.deepEqual(progress(run.reel), [0.25, 1, 4125])
  run.advance(4124)
  assert.equal(run.reel.data.index, 0)
  run.advance(1)
  assert.equal(run.reel.data.index, 1)
  run.tap('reel__play')
  run.tap('reel__voice')
  run.audio[1].end()
  run.advance(8000)
  assert.equal(run.reel.data.playing, false)
  assert.equal(run.reel.data.index, 1)
  assert.equal(run.clocks.size, 0)
  run.life('detached')
})

test('原声可被点按或滑动切断，退后台清除尾音，旧进度不覆盖下一帧', () => {
  const run = fixture()
  run.life('attached')
  run.tap('reel__voice')
  run.direction(1)
  run.tap('reel__voice')
  run.swipe(-80, 2)
  for (const voice of run.audio) {
    assert.deepEqual(voice.actions, ['play', 'stop', 'destroy'])
    Object.assign(voice, { currentTime: 4, duration: 5 })
    voice.update()
    voice.end()
  }
  assert.equal(run.reel.data.index, 2)
  assert.deepEqual(progress(run.reel), [0, 1, 5500])
  run.tap('reel__voice')
  run.audio[2].end()
  run.pageLife('hide')
  assert.equal(run.clocks.size, 0)
  run.life('detached')
})

test('字幕轻点阅读，长按松手仍可继续读，收起时尊重原暂停状态', () => {
  const run = fixture()
  run.reel.properties.slides[0].excerpt = '这一页的小事'.repeat(6)
  run.life('attached')
  run.advance(1100)
  run.tap('reel__caption')
  assert.equal(run.byClass('reel__caption--reading').length, 1)
  assert.equal(run.reel.data.playing, false)
  run.startHold()
  run.releaseHold()
  run.advance(6000)
  assert.equal(run.reel.data.reading, true)
  run.tap('reel__caption')
  assert.deepEqual(progress(run.reel), [0.2, 1, 4400])
  run.tap('reel__play')
  run.tap('reel__caption')
  run.tap('reel__caption')
  assert.equal(run.reel.data.playing, false)
  run.tap('reel__caption')
  run.tap('reel__play')
  assert.equal(run.reel.data.reading, false)
  assert.equal(run.reel.data.playing, true)
  run.life('detached')
})

test('两种出口传回操作前断点，初始索引越界安全回退', () => {
  for (const [action, paused] of [['open', true], ['postcard', false]]) {
    const run = fixture()
    Object.assign(run.reel.properties, { initialIndex: 99, initialPace: 'brisk', initialAmbient: 'vinyl' })
    run.life('attached')
    assert.equal(run.reel.data.index, 2)
    assert.equal(run.reel.data.duration, 3200)
    assert.equal(run.reel.data.ambientStatus, 'playing')
    run.direction(-1)
    if (paused) run.tap('reel__play')
    run.dispatch(run.byClass('reel__action').find(n => n.attr['data-action'] === action), 'catchtap')
    assert.deepEqual(structuredClone(run.events[0]), { name: action, detail: {
      slide: run.reel.properties.slides[1], index: 1, pace: 'brisk', ambient: 'vinyl', paused,
    } })
    assert.equal(run.clocks.size, 0)
    run.life('detached')
  }
})

test('长合辑的单根进度条临时显示完整录音比例，换速后恢复原帧百分比', () => {
  const run = fixture(25)
  run.reel.properties.initialIndex = 9
  run.life('attached')
  run.advance(2750)
  run.tap('reel__voice')
  const [voice] = run.audio
  Object.assign(voice, { currentTime: 6, duration: 8 })
  voice.update()
  run.tap('reel__tempo')
  assert.deepEqual(progress(run.reel), [0.75, 0.75, 0])
  assert.equal(run.clocks.size, 0)
  voice.end()
  run.advance(450)
  assert.deepEqual(progress(run.reel), [9.5 / 25, 10 / 25, 1600])
  run.life('detached')
})
