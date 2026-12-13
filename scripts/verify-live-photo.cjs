const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')

const componentPath = path.join(__dirname, '../miniprogram/pages/moment-detail/components/live-photo/live-photo')
const source = ts.transpileModule(fs.readFileSync(`${componentPath}.ts`, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText
const template = fs.readFileSync(`${componentPath}.wxml`, 'utf8')
const tapHandler = template.match(/<view\s[^>]*\bbindtap="([^"]+)"/)?.[1]
const videoTag = template.match(/<video\s[^>]+>/)?.[0]

const cloudVideo = 'cloud://test/live.mp4'
const nextVideo = 'cloud://test/next.mp4'
const firstUrl = 'https://media.test/first.mp4'
const nextUrl = 'https://media.test/next.mp4'
const localVideo = 'wxfile://local/live.mp4'
const playbackError = '实况播放失败'

function compileTemplate(t) {
  const devToolsWcc = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
  const bundledWcc = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }[process.platform]
  let compiler = process.env.WXML_COMPILER || (process.platform === 'darwin' && fs.existsSync(devToolsWcc)
    ? devToolsWcc : require.resolve(`miniprogram-compiler/bin/${bundledWcc}`))
  if (!process.env.WXML_COMPILER && process.platform !== 'win32' && !(fs.statSync(compiler).mode & 0o100)) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ours-live-wcc-'))
    t.after(() => fs.rmSync(scratch, { recursive: true, force: true }))
    const executable = path.join(scratch, 'wcc')
    fs.copyFileSync(compiler, executable)
    fs.chmodSync(executable, 0o700)
    compiler = executable
  }
  const filename = './live-photo.wxml'
  const wxml = { window: {}, console }
  vm.runInNewContext(execFileSync(compiler, ['-d', '-cc', '0', filename], {
    cwd: path.dirname(componentPath), encoding: 'utf8',
  }), wxml)
  return wxml.$gwx(filename)
}

const nodes = node => node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(nodes)] : []

function setup({ cached = false, createVideoContext, createIntersectionObserver } = {}) {
  let definition
  const requests = []
  const toasts = []
  const urls = new Map()
  const invalidated = []
  const startupTimers = new Map()
  let timerId = 0
  vm.runInNewContext(source, {
    setTimeout(callback, delay) {
      const id = ++timerId
      startupTimers.set(id, { callback, delay })
      return id
    },
    clearTimeout(id) { startupTimers.delete(id) },
    Component(options) { definition = options },
    exports: {},
    require(id) {
      if (id === '../../../../utils/cloud-url-cache') return {
        peekCachedUrl: fileID => urls.get(fileID) || '',
        invalidateCachedUrl(fileID) {
          invalidated.push(fileID)
          urls.delete(fileID)
        },
      }
      assert.equal(id, '../../../../services/store')
      return {
        async resolveCloudUrl(fileID) {
          if (cached && urls.has(fileID)) return urls.get(fileID)
          const url = await new Promise((resolve, reject) => requests.push({ fileID, resolve, reject }))
          if (cached && url) urls.set(fileID, url)
          return url
        },
      }
    },
    wx: { showToast: ({ title }) => toasts.push(title), createVideoContext, createIntersectionObserver },
  })

  function mount(props = {}) {
    const data = { ...definition.data }
    for (const [key, prop] of Object.entries(definition.properties)) data[key] = prop.value
    const writes = []
    const events = []
    const component = {
      ...definition.methods,
      data,
      properties: data,
      setData(patch) {
        writes.push({ ...patch })
        Object.assign(data, patch)
      },
      triggerEvent(name, detail) { events.push({ name, detail: { ...detail } }) },
    }
    function setProperty(key, value) {
      const previous = data[key]
      data[key] = value
      if (previous !== value) definition.properties[key].observer?.call(component, value, previous, [key])
    }
    definition.lifetimes?.created?.call(component)
    for (const [key, value] of Object.entries(props)) setProperty(key, value)
    definition.lifetimes?.attached?.call(component)
    return {
      data, writes, events, setProperty,
      tap: () => component[tapHandler](),
      dispatch(node, binding) {
        assert.ok(node?.attr[binding], `找不到编译后的 ${binding}`)
        const dataset = Object.fromEntries(Object.entries(node.attr)
          .filter(([name]) => name.startsWith('data-'))
          .map(([name, value]) => [name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
        return component[node.attr[binding]]({ currentTarget: { dataset } })
      },
      stop: () => component.stop(),
      hide: () => definition.pageLifetimes.hide.call(component),
      show: () => definition.pageLifetimes.show?.call(component),
      detach: () => definition.lifetimes?.detached?.call(component),
      videoEvent() {
        assert.match(videoTag, /wx:for="{{\[playbackId\]}}"/)
        assert.match(videoTag, /wx:key="\*this"/)
        assert.match(videoTag, /data-playback-id="{{item}}"/)
        return { currentTarget: { dataset: { playbackId: data.playbackId } } }
      },
      emitVideoPlay(event) {
        const handler = videoTag?.match(/\bbindplay="(\w+)"/)?.[1]
        assert.ok(handler, '原生视频需绑定播放事件')
        component[handler](event)
      },
      emitVideoError(event) {
        const handler = videoTag?.match(/\bbinderror="(\w+)"/)?.[1]
        assert.ok(handler, '原生视频需绑定错误事件')
        component[handler](event)
      },
      coverError(attempt = data.coverAttempt) {
        const image = template.match(/<image\s[^>]+>/)?.[0]
        assert.match(image, /data-cover-attempt="{{item}}"/)
        const handler = image.match(/\bbinderror="(\w+)"/)?.[1]
        assert.ok(handler, '封面需绑定原生错误事件')
        component[handler]({ currentTarget: { dataset: { coverAttempt: attempt } } })
      },
      retryCover() {
        const handler = template.match(/\bcatchtap="(\w+)"/)?.[1]
        assert.ok(handler, '封面重试不能冒泡触发视频播放')
        component[handler]({ currentTarget: { dataset: { coverAttempt: data.coverAttempt } } })
      },
    }
  }
  function takeRequest(fileID) {
    const request = requests.shift()
    assert.equal(request?.fileID, fileID)
    return request
  }
  return { mount, requests, toasts, takeRequest, invalidated, urls, startupTimers }
}

test('离屏 200ms 停止实况和待签链，短暂滚出可恢复，停止和卸载撤销监听', async () => {
  const observers = []
  let pauses = 0
  const app = setup({ createVideoContext: () => ({ pause() { pauses++ } }),
    createIntersectionObserver() {
      const observer = { relativeToViewport() { return this }, observe(selector, listener) {
        this.selector = selector
        this.ratio = intersectionRatio => listener({ intersectionRatio })
      }, disconnect() { this.closed = true } }
      observers.push(observer)
      return observer
    } })
  const photo = app.mount({ video: cloudVideo })
  assert.equal(observers.length, 0)
  const pending = photo.tap()
  const [first] = observers
  assert.equal(first.selector, '.live-photo')
  first.ratio(0)
  const exit = () => [...app.startupTimers.values()].find(timer => timer.delay === 200)
  const late = exit()
  first.ratio(0.01)
  assert.equal(exit(), undefined)
  late.callback()
  assert.equal(photo.data.resolving, true)
  first.ratio(0)
  exit().callback()
  app.takeRequest(cloudVideo).resolve(firstUrl)
  await pending
  assertPlayback(photo)
  assert.equal(first.closed, true)
  first.ratio(1)
  assertPlayback(photo)
  photo.setProperty('video', 'wxfile://live.mp4')
  await photo.tap()
  observers[1].ratio(0)
  exit().callback()
  assert.equal(pauses, 1)
  assertPlayback(photo)
  assert.equal(observers[1].closed, true)
  await photo.tap()
  observers[2].ratio(0)
  photo.detach()
  assert.ok(observers.every(entry => entry.closed))
  assert.equal(app.startupTimers.size, 0)
  assert.deepEqual(app.toasts, [])
})

function assertPlayback(photo, src = '', message = '组件播放状态或链接不符合预期') {
  assert.deepEqual([photo.data.playing, photo.data.playSrc], [Boolean(src), src], message)
}

test('原生实况叠层在启动时可取消，开始播放后可停止', async t => {
  const render = compileTemplate(t)
  const app = setup({ cached: true })
  const photo = app.mount({ video: cloudVideo })
  const tapOverlay = label => {
    const overlay = nodes(render(photo.data)).find(node => node.tag === 'wx-cover-view')
    assert.equal(overlay?.attr.ariaLabel, label)
    return photo.dispatch(overlay, 'catchtap')
  }
  const request = photo.tap()
  assert.equal(photo.data.resolving, true)
  assert.equal(photo.data.starting, false)
  app.takeRequest(cloudVideo).resolve(firstUrl)
  await request
  assert.equal(photo.data.resolving, false)
  assert.equal(photo.data.starting, true)
  assertPlayback(photo, firstUrl)
  const oldPlay = photo.videoEvent()

  await tapOverlay('正在启动播放 · 轻触取消')
  assert.equal(photo.data.starting, false)
  assertPlayback(photo)
  await photo.tap()
  photo.emitVideoPlay(oldPlay)
  assert.equal(photo.data.starting, true)
  photo.emitVideoPlay(photo.videoEvent())
  assert.equal(photo.data.starting, false)
  assertPlayback(photo, firstUrl)

  await tapOverlay('轻触停止')
  assertPlayback(photo)
  photo.setProperty('video', nextVideo)
  const freshPlay = photo.tap()
  app.takeRequest(nextVideo).resolve(nextUrl)
  await freshPlay
  assert.equal(photo.data.starting, true)
  photo.emitVideoError(photo.videoEvent())
  assert.equal(photo.data.starting, false)
  assert.equal(photo.data.playbackFailed, true)
  assertPlayback(photo)
})

test('原生暂停在启动后收起实况，旧暂停事件不影响重播', async t => {
  const render = compileTemplate(t)
  const app = setup()
  const photo = app.mount({ video: localVideo })
  const player = () => nodes(render(photo.data)).find(node => node.tag === 'wx-video')
  await photo.tap()
  const firstPlayer = player()
  photo.dispatch(firstPlayer, 'bindpause')
  assert.equal(photo.data.starting, true)
  photo.dispatch(firstPlayer, 'bindplay')
  photo.dispatch(firstPlayer, 'bindpause')
  assertPlayback(photo)
  assert.equal(player(), undefined)
  assert.equal(photo.data.playbackFailed, false)
  assert.deepEqual(app.toasts, [])

  await photo.tap()
  photo.dispatch(player(), 'bindplay')
  photo.dispatch(firstPlayer, 'bindpause')
  assertPlayback(photo, localVideo)
})

test('页面隐藏后，挂起的云链接成功回包不能重新播放', async () => {
  const app = setup()
  const photo = app.mount({ video: cloudVideo })
  const playing = photo.tap()
  const pending = app.takeRequest(cloudVideo)
  assertPlayback(photo)
  photo.hide()
  assertPlayback(photo)
  const writes = photo.writes.length

  pending.resolve(firstUrl)
  await playing
  assertPlayback(photo, '', 'hide 后的旧回包不得设置 playing 或 playSrc')
  assert.equal(photo.writes.length, writes)
  assert.deepEqual(app.toasts, [])
})

test('取链中可点击取消，旧的成功回包不覆盖重新发起的播放', async () => {
  const app = setup()
  const photo = app.mount({ video: cloudVideo })
  const first = photo.tap()
  const oldest = app.takeRequest(cloudVideo)
  assert.equal(photo.data.resolving, true)
  assertPlayback(photo)
  await photo.tap()
  assert.equal(photo.data.resolving, false)
  assert.equal(app.requests.length, 0)
  const retry = photo.tap()
  app.takeRequest(cloudVideo).resolve(nextUrl)
  await retry
  assert.equal(photo.data.resolving, false)
  assertPlayback(photo, nextUrl)
  const writes = photo.writes.length

  oldest.resolve(firstUrl)
  await first
  assertPlayback(photo, nextUrl)
  assert.equal(photo.writes.length, writes)
  assert.deepEqual(app.toasts, [])
})

test('取消后旧回包失败时保持停止且无提示，新请求失败后仍可重试', async () => {
  const app = setup()
  const photo = app.mount({ video: cloudVideo })
  const first = photo.tap()
  const oldest = app.takeRequest(cloudVideo)
  await photo.tap()
  oldest.reject(new Error('stale request'))
  await first
  assertPlayback(photo)
  assert.equal(photo.data.resolving, false)
  assert.deepEqual(app.toasts, [])

  const latest = photo.tap()
  const newest = app.takeRequest(cloudVideo)
  newest.reject(new Error('temporary failure'))
  await latest
  assertPlayback(photo)
  assert.deepEqual(app.toasts, [playbackError])

  const retry = photo.tap()
  app.takeRequest(cloudVideo).resolve(nextUrl)
  await retry
  assertPlayback(photo, nextUrl)
  await photo.tap()
  assertPlayback(photo)
  assert.equal(app.requests.length, 0)
})

test('视频变化停止旧媒体，即使值改回旧视频也使旧请求失效', async () => {
  const app = setup()
  const photo = app.mount({ video: cloudVideo })
  const initial = photo.tap()
  const stale = app.takeRequest(cloudVideo)
  photo.setProperty('video', nextVideo)
  photo.setProperty('video', cloudVideo)
  stale.resolve(firstUrl)
  await initial
  assertPlayback(photo)

  const replacing = photo.tap()
  const previous = app.takeRequest(cloudVideo)
  photo.setProperty('video', nextVideo)
  const current = photo.tap()
  app.takeRequest(nextVideo).resolve(nextUrl)
  await current
  previous.resolve(firstUrl)
  await replacing
  assertPlayback(photo, nextUrl)

  photo.setProperty('video', localVideo)
  assertPlayback(photo)
  await photo.tap()
  assertPlayback(photo, localVideo)
  photo.setProperty('video', '')
  await photo.tap()
  assertPlayback(photo)
  assert.equal(app.requests.length, 0)
  assert.deepEqual(app.toasts, [])
})

test('封面、时长和相同视频重复赋值不打断取链接或播放', async () => {
  const app = setup()
  const photo = app.mount({ video: cloudVideo })
  const playing = photo.tap()
  photo.setProperty('cover', '/cover.jpg')
  photo.setProperty('duration', 4)
  photo.setProperty('video', cloudVideo)
  app.takeRequest(cloudVideo).resolve(firstUrl)
  await playing
  assertPlayback(photo, firstUrl)
  photo.setProperty('cover', '/new-cover.jpg')
  photo.setProperty('video', cloudVideo)
  assertPlayback(photo, firstUrl)
})

test('隐藏抑制旧请求的失败和隐藏期间的点击，显示后正常重放', async () => {
  const app = setup()
  const photo = app.mount({ video: cloudVideo })
  const playing = photo.tap()
  const stale = app.takeRequest(cloudVideo)
  photo.hide()
  const hiddenTap = photo.tap()
  assert.equal(app.requests.length, 0)
  await hiddenTap
  photo.show()
  const replay = photo.tap()
  app.takeRequest(cloudVideo).resolve(nextUrl)
  await replay
  stale.reject(new Error('hidden request'))
  await playing
  assertPlayback(photo, nextUrl)
  assert.deepEqual(app.toasts, [])

  photo.hide()
  assertPlayback(photo)
  photo.show()
  assertPlayback(photo)
})

test('显式停止和播放中的点击停止都会使旧请求失效', async () => {
  const app = setup()
  const photo = app.mount({ video: cloudVideo })
  const initial = photo.tap()
  const stopped = app.takeRequest(cloudVideo)
  photo.stop()

  const first = photo.tap()
  const stale = app.takeRequest(cloudVideo)
  stopped.resolve(firstUrl)
  await initial
  assertPlayback(photo)

  photo.stop()
  const latest = photo.tap()
  app.takeRequest(cloudVideo).resolve(nextUrl)
  await latest
  assertPlayback(photo, nextUrl)
  await photo.tap()
  assertPlayback(photo)
  stale.resolve(firstUrl)
  await first
  assertPlayback(photo)

  const replay = photo.tap()
  app.takeRequest(cloudVideo).resolve(nextUrl)
  await replay
  photo.stop()
  assertPlayback(photo)
  assert.deepEqual(app.toasts, [])
})

test('卸载时停止原生播放器且不再写入组件', async () => {
  const calls = []
  const app = setup({ createVideoContext(id) {
    assert.equal(id, 'live-photo-player')
    return { stop: () => calls.push('stop') }
  } })
  const photo = app.mount({ video: 'wxfile://live.mp4' })
  await photo.tap()
  assert.equal(photo.data.playing, true)
  const writes = photo.writes.length
  photo.detach()
  assert.deepEqual(calls, ['stop'])
  assert.equal(photo.writes.length, writes)
})

test('移除组件使所有挂起请求失效，同一页面的其他实况仍可播放', async () => {
  const app = setup()
  const removed = app.mount({ video: cloudVideo })
  const live = app.mount({ video: cloudVideo })
  const success = removed.tap()
  const lateSuccess = app.takeRequest(cloudVideo)
  await removed.tap()
  const failure = removed.tap()
  const lateFailure = app.takeRequest(cloudVideo)
  const other = live.tap()
  const current = app.takeRequest(cloudVideo)
  removed.detach()
  const writes = removed.writes.length
  lateSuccess.resolve(firstUrl)
  lateFailure.reject(new Error('detached request'))
  current.resolve(nextUrl)
  await Promise.all([success, failure, other])
  assertPlayback(removed)
  assertPlayback(live, nextUrl)
  assert.equal(removed.writes.length, writes)
  assert.deepEqual(app.toasts, [])

  const afterDetach = removed.tap()
  assert.equal(app.requests.length, 0)
  await afterDetach
  assert.equal(removed.writes.length, writes)
})

test('切换到另一张实况会停止播放并使旧的取链回包失效', async () => {
  const app = setup()
  const first = app.mount({ video: cloudVideo })
  const second = app.mount({ video: localVideo })
  const firstTap = first.tap()
  const pending = app.takeRequest(cloudVideo)
  await second.tap()
  pending.resolve(firstUrl)
  await firstTap
  assertPlayback(first)
  assert.equal(first.data.resolving, false)
  assertPlayback(second, localVideo)

  const replay = first.tap()
  const next = app.takeRequest(cloudVideo)
  assertPlayback(second)
  next.resolve(nextUrl)
  await replay
  assertPlayback(first, nextUrl)
  assert.deepEqual(app.toasts, [])
})

test('本地和直链实况使用原生视频，点击在播放和停止间切换', async () => {
  assert.match(videoTag, /wx:if="{{playing}}"/)
  assert.match(videoTag, /src="{{playSrc}}"/)
  assert.match(videoTag, /\bautoplay\b/)
  assert.match(videoTag, /\bloop\b/)
  const app = setup()
  const photo = app.mount()
  await photo.tap()
  assertPlayback(photo)
  for (const src of [localVideo, firstUrl]) {
    photo.setProperty('video', src)
    await photo.tap()
    assertPlayback(photo, src)
    await photo.tap()
    assertPlayback(photo)
    await photo.tap()
    assertPlayback(photo, src)
  }
  assert.equal(app.requests.length, 0)
  assert.deepEqual(app.toasts, [])
})

test('原生视频错误只结束对应的播放，旧事件不能中断同链接重放', async () => {
  const app = setup()
  const photo = app.mount({ video: localVideo })
  await photo.tap()
  const oldError = photo.videoEvent()
  await photo.tap()
  await photo.tap()
  const currentError = photo.videoEvent()
  assert.notEqual(oldError.currentTarget.dataset.playbackId, currentError.currentTarget.dataset.playbackId)
  photo.emitVideoError(oldError)
  assertPlayback(photo, localVideo)
  assert.deepEqual(app.toasts, [])

  photo.emitVideoError(currentError)
  assertPlayback(photo)
  assert.deepEqual(app.toasts, [playbackError])
  photo.emitVideoError(currentError)
  assert.deepEqual(app.toasts, [playbackError])

  await photo.tap()
  assertPlayback(photo, localVideo)
  const removedError = photo.videoEvent()
  photo.detach()
  const writes = photo.writes.length
  photo.emitVideoError(removedError)
  assert.equal(photo.writes.length, writes)
  assert.deepEqual(app.toasts, [playbackError])
})

test('云视频原生报错后重签，旧报错不能逐出新链接', async () => {
  const app = setup({ cached: true })
  const photo = app.mount({ video: cloudVideo })
  const firstPlay = photo.tap()
  app.takeRequest(cloudVideo).resolve(firstUrl)
  await firstPlay
  const failed = photo.videoEvent()
  photo.emitVideoError(failed)
  assertPlayback(photo)
  assert.equal(photo.data.playbackFailed, true)
  assert.match(template, /轻触重试播放/)
  assert.deepEqual(app.invalidated, [cloudVideo])

  const retry = photo.tap()
  app.takeRequest(cloudVideo).resolve(nextUrl)
  await retry
  photo.emitVideoError(failed)
  assertPlayback(photo, nextUrl)
  assert.equal(photo.data.playbackFailed, false)
  assert.deepEqual(app.invalidated, [cloudVideo])
  app.urls.set(cloudVideo, firstUrl)
  photo.emitVideoError(photo.videoEvent())
  assert.equal(app.urls.get(cloudVideo), firstUrl, '原生错误不能清除已被其他请求替换的链接')
})

test('原生视频无启动回调时超时退回封面，可以再次播放', async () => {
  const app = setup()
  const photo = app.mount({ video: localVideo })
  await photo.tap()
  const stalledEvent = photo.videoEvent()
  assert.equal(photo.data.starting, true)
  assert.equal(app.startupTimers.size, 1, '原生视频挂起时必须有启动超时兜底')
  const [timer] = app.startupTimers.values()
  assert.equal(timer.delay, 15000)
  timer.callback()
  assertPlayback(photo)
  assert.equal(photo.data.starting, false)
  assert.equal(photo.data.playbackFailed, true)
  assert.deepEqual(app.toasts, [playbackError])
  assert.equal(app.startupTimers.size, 0)

  await photo.tap()
  photo.emitVideoPlay(stalledEvent)
  timer.callback()
  assert.equal(photo.data.starting, true)
  photo.emitVideoPlay(photo.videoEvent())
  assertPlayback(photo, localVideo)
  assert.equal(photo.data.starting, false)
  assert.equal(photo.data.playbackFailed, false)
  assert.equal(app.startupTimers.size, 0)
  assert.deepEqual(app.toasts, [playbackError])
})

test('云实况原生启动超时后，返回前台再轻触会重签失败的视频', async () => {
  const app = setup({ cached: true })
  const cover = 'https://media.test/cover.jpg'
  const photo = app.mount({ cover, video: cloudVideo })
  assert.match(template, /wx:if="{{cover && !coverFailed}}"/)
  assert.match(template, /轻触重试播放/)
  assert.equal(app.requests.length, 0)

  const firstPlay = photo.tap()
  app.takeRequest(cloudVideo).resolve(firstUrl)
  await firstPlay
  assertPlayback(photo, firstUrl)
  const timedOut = photo.videoEvent()
  const [timer] = app.startupTimers.values()
  timer.callback()
  assertPlayback(photo)
  assert.equal(photo.data.playbackFailed, true)
  assert.equal(photo.data.cover, cover)
  assert.equal(photo.data.coverFailed, false)
  assert.deepEqual(app.toasts, [playbackError])
  assert.equal(app.requests.length, 0, '超时后不能自行重签')

  photo.hide()
  photo.show()
  assertPlayback(photo)
  assert.equal(app.requests.length, 0, '返回前台不能自行重签或恢复播放')
  const retry = photo.tap()
  assert.equal(app.requests.length, 1, '一次轻触应重签，避免继续使用刚超时的 URL')
  app.takeRequest(cloudVideo).resolve(nextUrl)
  await retry
  photo.emitVideoError(timedOut)
  photo.emitVideoPlay(photo.videoEvent())
  assertPlayback(photo, nextUrl)
  assert.equal(photo.data.starting, false)
  assert.deepEqual(app.invalidated, [cloudVideo])
  assert.deepEqual(app.toasts, [playbackError])
})

test('云实况原生启动超时保留另一个请求已更新的链接', async () => {
  const app = setup({ cached: true })
  app.urls.set(cloudVideo, firstUrl)
  const photo = app.mount({ video: cloudVideo })
  await photo.tap()
  app.urls.set(cloudVideo, nextUrl)
  const [timer] = app.startupTimers.values()
  timer.callback()
  assert.equal(app.urls.get(cloudVideo), nextUrl)
  assert.deepEqual(app.invalidated, [])
  await photo.tap()
  assertPlayback(photo, nextUrl)
  assert.equal(app.requests.length, 0)
})

test('切后台、组件销毁或收到原生错误时清理启动定时器', async () => {
  for (const endStartup of [
    photo => photo.hide(),
    photo => photo.detach(),
    photo => photo.emitVideoError(photo.videoEvent()),
  ]) {
    const app = setup()
    const photo = app.mount({ video: localVideo })
    await photo.tap()
    assert.equal(app.startupTimers.size, 1)
    const [timer] = app.startupTimers.values()
    endStartup(photo)
    assert.equal(app.startupTimers.size, 0)
    const toastCount = app.toasts.length
    timer.callback()
    assert.equal(app.toasts.length, toastCount)
  }
})

test('实况组件重试：旧封面点击不会重建本地封面或重签详情的新封面', t => {
  const render = compileTemplate(t)
  const app = setup()
  const cover = '/same.jpg'
  for (const coverKey of [0, 1]) {
    const photo = app.mount({ cover, coverKey, video: localVideo })
    const retry = () => nodes(render(photo.data)).find(node => node.attr?.catchtap === 'retryCover')
    photo.coverError()
    const oldRetry = retry()
    photo.dispatch(oldRetry, 'catchtap')
    if (coverKey) {
      assert.deepEqual(photo.events.at(-1), { name: 'coverretry', detail: { key: coverKey, src: cover } })
      photo.setProperty('coverKey', coverKey + 1)
    }
    photo.coverError()
    const currentRetry = retry()
    const attempt = photo.data.coverAttempt
    const events = photo.events.length
    photo.dispatch(oldRetry, 'catchtap')
    t.diagnostic(`${coverKey ? '详情' : '发布'}：旧点击额外重建 ${photo.data.coverAttempt - attempt} 次，额外重签事件 ${photo.events.length - events} 次`)
    assert.deepEqual([photo.data.coverAttempt, photo.events.length, photo.data.coverFailed], [attempt, events, true])
    photo.dispatch(currentRetry, 'catchtap')
    if (coverKey) {
      assert.deepEqual(photo.events.at(-1), { name: 'coverretry', detail: { key: coverKey + 1, src: cover } })
      assert.equal(photo.events.length, events + 1)
    } else {
      assert.equal(photo.data.coverAttempt, attempt + 1)
      assert.equal(photo.data.coverFailed, false)
    }
    assertPlayback(photo)
    assert.equal(currentRetry.tag, 'wx-button')
    assert.ok([undefined, 'default'].includes(currentRetry.attr.type))
    assert.equal(currentRetry.attr['form-type'], undefined)
  }
})

test('实况组件重试：重复或过时的播放重试不会取消取链或重签新的失败', async t => {
  const render = compileTemplate(t)
  const app = setup({ cached: true })
  const photo = app.mount({ video: cloudVideo })
  const retry = () => {
    const tree = render(photo.data)
    const control = nodes(tree).find(node => node.attr?.catchtap === 'retryPlayback')
    return control ? [control, 'catchtap'] : [nodes(tree).find(node => node.attr?.bindtap === tapHandler), 'bindtap']
  }
  const initial = photo.tap()
  app.takeRequest(cloudVideo).resolve(firstUrl)
  await initial
  photo.emitVideoError(photo.videoEvent())
  const oldRetry = retry()
  const playing = photo.dispatch(...oldRetry)
  await photo.dispatch(...oldRetry)
  assert.equal(photo.data.resolving, true, '重复点击旧重试不能取消当前取链')
  app.takeRequest(cloudVideo).resolve(firstUrl)
  await playing
  photo.emitVideoError(photo.videoEvent())
  const currentRetry = retry()
  const ignored = photo.dispatch(...oldRetry)
  const extraRequests = app.requests.splice(0)
  for (const request of extraRequests) request.resolve(nextUrl)
  await ignored
  assert.equal(extraRequests.length, 0, '上一次失败的按钮不能替当前失败重签')
  assert.equal(photo.data.playbackFailed, true)
  const recovering = photo.dispatch(...currentRetry)
  app.takeRequest(cloudVideo).resolve(nextUrl)
  await recovering
  assertPlayback(photo, nextUrl)
  await photo.dispatch(...currentRetry)
  assertPlayback(photo, nextUrl, '旧重试不能停止正在播放的新尝试')
  assert.equal(currentRetry[0].tag, 'wx-button')
  assert.ok([undefined, 'default'].includes(currentRetry[0].attr.type))
  assert.equal(currentRetry[0].attr['form-type'], undefined)
})

for (const entry of [
  { name: '详情云实况', video: cloudVideo, coverKey: 1, scene: '图片预览' },
  { name: '发布本地实况', video: localVideo, coverKey: 0, scene: '媒体选择' },
]) {
  test(`第149轮 ${entry.name}：${entry.scene}返回后仍可重试失败的视频`, async t => {
    const render = compileTemplate(t)
    const app = setup({ cached: true })
    const photo = app.mount({ video: entry.video, coverKey: entry.coverKey, cover: '/cover.jpg' })
    const find = predicate => nodes(render(photo.data)).find(predicate)
    const tile = () => find(node => node.attr?.bindtap === tapHandler)
    const retry = () => find(node => node.attr?.catchtap === 'retryPlayback')
    const cloud = entry.video === cloudVideo
    const initial = photo.dispatch(tile(), 'bindtap')
    if (cloud) app.takeRequest(cloudVideo).resolve(firstUrl)
    await initial
    photo.dispatch(find(node => node.attr?.binderror === 'onVideoError'), 'binderror')
    const beforePreview = retry()
    assert.equal(beforePreview?.tag, 'wx-button')

    photo.hide()
    await photo.dispatch(beforePreview, 'catchtap')
    assert.equal(app.requests.length, 0, '预览期间不启动播放')
    assertPlayback(photo)
    photo.show()
    const afterPreview = retry()
    assert.equal(app.requests.length, 0, '返回后不自动取链')
    assertPlayback(photo)
    assert.deepEqual(app.toasts, [playbackError], '返回后不重复提示')
    t.diagnostic(`返回后播放重试按钮 ${Number(Boolean(afterPreview))} 个，自动取链 ${app.requests.length} 次`)

    const recovering = afterPreview ? photo.dispatch(afterPreview, 'catchtap') : photo.dispatch(tile(), 'bindtap')
    if (cloud) app.takeRequest(cloudVideo).resolve(nextUrl)
    await recovering
    assertPlayback(photo, cloud ? nextUrl : entry.video)
    assert.equal(retry(), undefined)
    assert.equal(afterPreview?.tag, 'wx-button', '预览往返后仍应显示可操作的失败重试按钮')
  })
}

for (const transition of ['取消启动后', '预览返回并重播后', '换源并播放后']) {
  test(`第149轮 原生实况叠层：${transition}忽略旧叠层点击`, async t => {
    const render = compileTemplate(t)
    const app = setup()
    const photo = app.mount({ video: localVideo })
    const find = predicate => nodes(render(photo.data)).find(predicate)
    const overlay = () => find(node => node.tag === 'wx-cover-view' && node.attr?.catchtap)
    const play = () => photo.dispatch(find(node => node.attr?.bindtap === tapHandler), 'bindtap')
    await play()
    assertPlayback(photo, localVideo)
    if (transition !== '取消启动后') {
      photo.dispatch(find(node => node.attr?.bindplay === 'onVideoPlay'), 'bindplay')
    }
    const oldOverlay = overlay()
    if (transition === '取消启动后') {
      await photo.dispatch(oldOverlay, 'catchtap')
    } else if (transition === '预览返回并重播后') {
      photo.hide()
      photo.show()
    } else {
      photo.setProperty('video', nextUrl)
    }
    assertPlayback(photo)
    assert.equal(overlay(), undefined)
    assert.equal(app.startupTimers.size, 0)

    const expected = transition === '取消启动后' ? '' : photo.data.video
    if (expected) await play()
    const current = overlay()
    const writes = photo.writes.length
    await photo.dispatch(oldOverlay, 'catchtap')
    t.diagnostic(`旧叠层点击额外写入 ${photo.writes.length - writes} 次，播放器 ${overlay() ? '显示' : '隐藏'}`)
    assertPlayback(photo, expected, '旧叠层点击不能重新播放已取消的实况或停止新尝试')
    assert.equal(photo.writes.length, writes)
    if (!expected) await play()
    const currentOverlay = current || overlay()
    photo.dispatch(find(node => node.attr?.bindplay === 'onVideoPlay'), 'bindplay')
    assertPlayback(photo, photo.data.video)
    await photo.dispatch(currentOverlay, 'catchtap')
    assertPlayback(photo)
    assert.equal(app.startupTimers.size, 0)
    assert.equal(app.requests.length, 0)
  })
}

test('第149轮 换源后不保留旧实况的失败重试入口', async t => {
  const render = compileTemplate(t)
  const app = setup()
  const photo = app.mount({ video: localVideo })
  const find = predicate => nodes(render(photo.data)).find(predicate)
  const tile = () => find(node => node.attr?.bindtap === tapHandler)
  await photo.dispatch(tile(), 'bindtap')
  photo.dispatch(find(node => node.attr?.binderror === 'onVideoError'), 'binderror')
  const retry = find(node => node.attr?.catchtap === 'retryPlayback')
  assert.equal(retry?.tag, 'wx-button')
  photo.hide()
  photo.setProperty('video', nextUrl)
  photo.show()
  assert.equal(find(node => node.attr?.catchtap === 'retryPlayback'), undefined)
  await photo.dispatch(retry, 'catchtap')
  assertPlayback(photo)
  await photo.dispatch(tile(), 'bindtap')
  assertPlayback(photo, nextUrl)
})

test('第179轮：打开旧云实况时，缓存链接启动报错可在一次点击内恢复', async t => {
  const render = compileTemplate(t)
  const app = setup({ cached: true })
  app.urls.set(cloudVideo, firstUrl)
  const photo = app.mount({ cover: '/old-cover.jpg', video: cloudVideo })
  const find = predicate => nodes(render(photo.data)).find(predicate)
  await photo.dispatch(find(node => node.attr?.bindtap === tapHandler), 'bindtap')
  assertPlayback(photo, firstUrl)
  const oldVideo = find(node => node.attr?.binderror === 'onVideoError')
  const refresh = photo.dispatch(oldVideo, 'binderror')
  t.diagnostic(`首次点击后自动重签 ${app.requests.length} 次，失败提示 ${app.toasts.length} 次`)
  assert.equal(app.requests.length, 1, '一次点击内应换掉失败的旧签链')
  assert.equal(photo.data.resolving, true)
  assertPlayback(photo)
  assert.ok(find(node => node.attr?.src === '/old-cover.jpg'), '换链时仍显示封面')
  assert.deepEqual(app.toasts, [])
  assert.deepEqual(app.invalidated, [cloudVideo])
  app.takeRequest(cloudVideo).resolve(nextUrl)
  await refresh
  assertPlayback(photo, nextUrl)
  photo.dispatch(oldVideo, 'binderror')
  assertPlayback(photo, nextUrl)
  photo.dispatch(find(node => node.attr?.binderror === 'onVideoError'), 'binderror')
  assertPlayback(photo)
  assert.equal(app.startupTimers.size, 0)
  assert.equal(app.requests.length, 0, '第二个链接启动失败后停止自动重签')
  assert.equal(photo.data.playbackFailed, true)
  assert.deepEqual(app.toasts, [playbackError])
})

for (const phase of ['取链', '启动']) {
  test(`第179轮：手动重试在${phase}时离页，返回还可重试且忽略旧事件`, async t => {
    const render = compileTemplate(t)
    const app = setup({ cached: true })
    const photo = app.mount({ cover: '/old-cover.jpg', video: cloudVideo })
    const find = predicate => nodes(render(photo.data)).find(predicate)
    const retryButton = () => find(node => node.attr?.catchtap === 'retryPlayback')
    const first = photo.tap()
    app.takeRequest(cloudVideo).resolve(firstUrl)
    await first
    photo.emitVideoError(photo.videoEvent())
    const retry = photo.dispatch(retryButton(), 'catchtap')
    const pending = app.takeRequest(cloudVideo)
    if (phase === '启动') {
      pending.resolve(nextUrl)
      await retry
    }
    const oldEvent = photo.videoEvent()
    photo.hide()
    photo.show()
    t.diagnostic(`${phase}离页返回后，重试按钮 ${Number(Boolean(retryButton()))} 个，自动取链 ${app.requests.length} 次`)
    assertPlayback(photo)
    assert.equal(app.requests.length, 0)
    assert.equal(retryButton()?.tag, 'wx-button')
    const replay = photo.dispatch(retryButton(), 'catchtap')
    if (phase === '取链') {
      pending.reject(new Error('旧请求失败'))
      await retry
    }
    if (app.requests.length) app.takeRequest(cloudVideo).resolve(nextUrl)
    await replay
    photo.emitVideoError(oldEvent)
    assertPlayback(photo, nextUrl)
    assert.deepEqual(app.toasts, [playbackError])
  })
}

test('第179轮：取链中有独立取消按钮，迟到点击不能取消下一次取链', async t => {
  const render = compileTemplate(t)
  const app = setup()
  const photo = app.mount({ video: cloudVideo })
  const cancelButtons = () => nodes(render(photo.data)).filter(node => node.tag === 'wx-button' &&
    node.children.some(label => typeof label === 'string' && label.includes('取消')))
  const first = photo.tap()
  const pendingFirst = app.takeRequest(cloudVideo)
  const [cancel] = cancelButtons()
  t.diagnostic(`取链中可单独操作的取消按钮 ${cancelButtons().length} 个`)
  assert.equal(cancelButtons().length, 1)
  photo.dispatch(cancel, 'catchtap')
  assert.equal(photo.data.resolving, false)
  assert.equal(cancelButtons().length, 0)
  const second = photo.tap()
  const pendingSecond = app.takeRequest(cloudVideo)
  photo.dispatch(cancel, 'catchtap')
  assert.equal(photo.data.resolving, true)
  pendingFirst.resolve(firstUrl)
  await first
  assertPlayback(photo)
  pendingSecond.resolve(nextUrl)
  await second
  assertPlayback(photo, nextUrl)
})

test('实况封面可单独重试，旧图片报错不能覆盖新封面', async () => {
  const app = setup()
  const photo = app.mount({ cover: '/old.jpg', video: localVideo })
  const original = photo.data.coverAttempt
  photo.coverError()
  assert.equal(photo.data.coverFailed, true)
  assert.match(template, /重试封面/)
  photo.retryCover()
  assert.equal(photo.data.coverFailed, false)
  assert.notEqual(photo.data.coverAttempt, original)
  photo.coverError(original)
  assert.equal(photo.data.coverFailed, false)
  assertPlayback(photo)
  photo.coverError()
  await photo.tap()
  assertPlayback(photo, localVideo)
  const previous = photo.data.coverAttempt
  photo.setProperty('cover', '/new.jpg')
  photo.coverError(previous)
  assert.equal(photo.data.coverFailed, false)
  assertPlayback(photo, localVideo)
})
