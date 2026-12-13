const assert = require('node:assert/strict')
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

const root = path.join(__dirname, '../miniprogram')
const sources = new Map()
const turn = () => new Promise(resolve => setImmediate(resolve))
const original = {
  id: 'space', startDate: '2026-01-01',
  memberA: { openid: 'a', nickname: '原昵称', avatarUrl: 'cloud://old-avatar' },
  memberB: null,
}
const offline = new Error('fixture offline')
const inviteToken = '2a'.repeat(24)

function runtime(initial = original, cloudMain) {
  let server = structuredClone(initial)
  let loadedPage
  let app
  let currentPage
  let networkChange
  const native = { modal: [], sheet: [], image: [], media: [], upload: [], tab: [], relaunch: [], toast: [], timer: [], navigate: [] }
  const requests = []
  const pageTimers = new Map()
  const missingFiles = new Set()
  const storage = new Map(initial ? [['OURS_SESSION_V1', {
    status: 'ready', openid: 'a', role: 'A', coupleId: initial.id, couple: structuredClone(initial),
  }]] : [])
  const state = { offline: false, avatarOffline: false, uploadOffline: false, write: async () => {} }
  const wx = {
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, structuredClone(value)),
    removeStorageSync: key => storage.delete(key),
    getRandomValues: ({ length, success }) => success({ randomValues: new Uint8Array(length).fill(42).buffer }),
    getSystemInfoSync: () => ({ windowWidth: 390, windowHeight: 720 }),
    getFileSystemManager: () => ({ accessSync(file) {
      if (missingFiles.has(file)) throw new Error('accessSync:fail no such file or directory')
    } }),
    navigateTo(options) {
      native.navigate.push(options)
      state.navigateTo?.(options)
    },
    showModal(options) {
      native.modal.push(options)
      state.showModal?.(options)
    },
    showActionSheet: options => native.sheet.push(options),
    chooseImage: options => native.image.push(options),
    chooseMedia: options => native.media.push(options),
    showToast: options => native.toast.push(options.title),
    showLoading() {}, hideLoading() {}, stopPullDownRefresh() {},
    switchTab(options) {
      native.tab.push(options)
      state.switchTab?.(options)
    },
    reLaunch(options) {
      native.relaunch.push(options.url)
      if (state.reLaunch) state.reLaunch(options)
      else options.success?.()
    },
    onNetworkStatusChange: callback => { networkChange = callback },
    cloud: {
      init() {},
      async callFunction({ name, data: { action, payload } }) {
        assert.equal(name, 'ours')
        if (cloudMain) {
          requests.push({ action, payload })
          return { result: await cloudMain(action, payload) }
        }
        assert.equal(action, 'redeemAccessCode')
        requests.push({ action, payload })
        if (state.beforeRedeem) await state.beforeRedeem()
        if (state.offline) throw { errMsg: 'cloud.callFunction:fail network unavailable' }
        const error = {
          'OURS-EXPIRED': '邀请码已过期',
          'OURS-MISSING': '邀请码不存在',
        }[payload.code] || (payload.startDate === '2099-01-01' ? '开始日期不能晚于今天' : '')
        if (error) return { result: { ok: false, error } }
        server = { ...structuredClone(original), startDate: payload.startDate }
        if (state.afterRedeem) await state.afterRedeem()
        return { result: { ok: true, data: structuredClone(server) } }
      },
      uploadFile(options) {
        native.upload.push(options.filePath)
        if (state.profileUpload) state.profileUpload(options)
        else if (state.uploadOffline) options.fail(offline)
        else options.success({ fileID: 'cloud://new-avatar' })
      },
    },
  }
  const mocks = {
    'app.ts': { getAppInstance: () => ({
      waitBoot: async () => {}, resolvePendingInvite: async () => 'none', takeDetailReturn: () => undefined,
      getSetupConnection: () => 'needsInviteCode',
    }) },
    'config/env.ts': { CLOUD_ENV_ID: 'fixture' },
    'services/upload-cleanup.ts': {
      holdUpload() {}, releaseUploads() {}, retryUploadCleanup() {},
    },
    'utils/cloud-url-cache.ts': {
      peekCachedUrl: fileID => load('utils/cloud-url-cache.ts', true).peekCachedUrl(fileID),
      async resolveCloudUrl(file) { return state.avatarOffline ? '' : `/display/${file.slice(8)}` },
      async resolveCloudUrls(files) {
        return state.avatarOffline ? {} : Object.fromEntries(files.map(file => [file, `/display/${file.slice(8)}`]))
      },
    },
    'services/cloud-api.ts': {
      getHomeWriteRevision: () => load('services/cloud-api.ts', true).getHomeWriteRevision(),
      async callOurs(action, payload) {
        if (cloudMain || action === 'redeemAccessCode') return load('services/cloud-api.ts', true).callOurs(action, payload)
        requests.push({ action, payload })
        if (state.offline) throw offline
        if (action === 'bootstrap') {
          if (state.bootstrap) return state.bootstrap(payload)
          return server
            ? { status: 'ready', openid: 'a', role: 'A', couple: structuredClone(server) }
            : { status: 'needsInviteCode', openid: 'a' }
        }
        if (action === 'listMoments') return []
        if (action === 'getNextAnniversary') return null
        if (action === 'getPartnerInviteBaseline') return { status: 'ready', baseline: 'a'.repeat(64) }
        if (action === 'createPartnerInviteOnce') {
          assert.equal(payload.token, inviteToken)
          assert.equal(payload.baseline, 'a'.repeat(64))
          assert.equal(payload.ownerOpenid, 'a')
          assert.equal(payload.coupleId, original.id)
          assert.match(payload.requestId, /^\d{13}-[a-f0-9]{32}$/)
          if (state.createInvite) return state.createInvite(payload)
          return { status: 'created', expiresAt: Date.now() + 60000 }
        }
        if (action === 'validatePartnerInvite') {
          if (state.validateInvite) return state.validateInvite(payload)
          return { status: 'valid' }
        }
        if (action === 'updateProfile') {
          await state.write(payload)
          const { coupleId, writeId, writeBase, ...fields } = payload
          assert.equal(coupleId, server.id)
          Object.assign(server.memberA, fields)
          return structuredClone(server)
        }
        if (action === 'updateStartDate') {
          if (state.profileDateWrite) await state.profileDateWrite(payload)
          server.startDate = payload.startDate
          return structuredClone(server)
        }
        if (state.detail) return state.detail(action, payload)
        throw new Error(`Unexpected local API action: ${action}`)
      },
    },
  }
  const context = vm.createContext({
    wx, Error, console, Page: definition => { loadedPage = definition },
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [state.now ?? Date.now()])) }
      static now() { return state.now ?? Date.now() }
    },
    App: definition => { app = definition }, getApp: () => app,
    getCurrentPages: () => currentPage ? [currentPage] : [],
    setTimeout(fn, delay) {
      if (delay === 20000 || (cloudMain && delay === 400)) return setTimeout(fn, delay)
      if (delay === 400) return native.timer.push(fn)
      const timer = Symbol()
      pageTimers.set(timer, { fn, delay })
      return timer
    },
    clearTimeout(timer) {
      if (typeof timer === 'object') clearTimeout(timer)
      else pageTimers.delete(timer)
    },
  })
  const modules = new Map()
  const pageDefinitions = new Map()
  function load(relative, bypassMock = false) {
    if (!bypassMock && Object.hasOwn(mocks, relative)) return mocks[relative]
    if (modules.has(relative)) return modules.get(relative)
    let script = sources.get(relative)
    if (!script) {
      const code = ts.transpileModule(fs.readFileSync(path.join(root, relative), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
      }).outputText
      script = new vm.Script(`(function(exports, require) {\n${code}\n})`, { filename: relative })
      sources.set(relative, script)
    }
    const exports = {}
    modules.set(relative, exports)
    script.runInContext(context)(exports, id => load(path.join(path.dirname(relative), `${id}.ts`)))
    return exports
  }
  return {
    state, native, requests, pageTimers, missingFiles, server: () => server,
    runPageTimer(delay) {
      const [id, timer] = [...pageTimers].find(([, timer]) => timer.delay === delay) ?? []
      assert.ok(timer, `找不到 ${delay} ms 的页面定时器`)
      pageTimers.delete(id)
      timer.fn()
    },
    session: () => load('services/session.ts'),
    ensureCloudReadyState: () => load('services/page-boot.ts').ensureCloudReadyState(),
    setServer: couple => { server = structuredClone(couple) },
    launch(options) {
      delete mocks['app.ts']
      load('app.ts')
      app.onLaunch(options)
      return app
    },
    reconnect: () => networkChange({ isConnected: true }),
    page(name, options) {
      const file = `pages/${name}/${name}.ts`
      if (!pageDefinitions.has(name)) {
        load(file)
        pageDefinitions.set(name, loadedPage)
      }
      const definition = pageDefinitions.get(name)
      const page = { ...definition, data: structuredClone(definition.data) }
      page.route = `pages/${name}/${name}`
      page.options = options
      currentPage = page
      page.setData = (patch, callback) => {
        Object.assign(page.data, patch)
        callback?.()
      }
      page.dispatch = (method, event) => {
        const wxml = fs.readFileSync(path.join(root, `pages/${name}/${name}.wxml`), 'utf8')
        assert.match(wxml, new RegExp(`(?:bind|catch)[-:\\w]*="${method}"`), `${method} must be bound in ${name}.wxml`)
        return page[method](event)
      }
      return page
    },
  }
}

const bindTemplate = './pages/bind/bind.wxml'
const setupTemplate = './pages/setup/setup.wxml'
const profileTemplate = './pages/profile/profile.wxml'
let compiledViews

function getCompiledViews() {
  if (compiledViews) return compiledViews
  const devTools = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
  const bundled = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }[process.platform]
  const compiler = process.env.WXML_COMPILER || (fs.existsSync(devTools) ? devTools :
    require.resolve(`miniprogram-compiler/bin/${bundled}`))
  if (process.platform !== 'win32' && !(fs.statSync(compiler).mode & 0o100)) {
    fs.chmodSync(compiler, (fs.statSync(compiler).mode & 0o777) | 0o100)
  }
  const view = vm.createContext({ window: {}, console })
  vm.runInContext(execFileSync(compiler, [setupTemplate, profileTemplate, bindTemplate], { cwd: root, encoding: 'utf8' }), view)
  compiledViews = view
  return compiledViews
}

const nodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : []

function renderedButton(template, page, binding, handler) {
  const render = getCompiledViews().$gwx(template)
  return nodes(render(page.data)).find(node => node.tag === 'wx-button' && node.attr?.[binding] === handler)
}

function setupButton(page, binding, handler) {
  const button = renderedButton(setupTemplate, page, binding, handler)
  assert.ok(button, `找不到激活页的 ${handler} 按钮`)
  return button
}

function chooseSetupAvatar(page, avatarUrl) {
  const binding = 'bind:chooseavatar'
  const button = setupButton(page, binding, 'onChooseAvatar')
  assert.equal(button.attr.openType, 'chooseAvatar')
  assert.equal(button.attr.disabled, false)
  page.dispatch(button.attr[binding], { detail: { avatarUrl } })
  assert.equal(page.data.avatarUrl, avatarUrl)
  const preview = setupButton(page, binding, 'onChooseAvatar').children.find(node => node.tag === 'wx-image')
  assert.equal(preview?.attr.src, avatarUrl)
}

async function verifyInviteModalRecovery(mode) {
  const run = runtime()
  const page = run.page('bind')
  await page.onShow()
  const generate = () => {
    const button = renderedButton(bindTemplate, page, 'bindtap', 'onGenerateInvite')
    assert.equal(button?.children.join(''), '生成邀请链接')
    assert.ok(!button.attr.disabled)
    page.dispatch(button.attr.bindtap)
  }
  const counts = () => ({
    modals: run.native.modal.length,
    writes: run.requests.filter(({ action }) => action === 'createPartnerInviteOnce').length,
  })
  if (mode === 'throw') run.state.showModal = () => { throw offline }
  let threw = false
  try {
    generate()
  } catch (error) {
    assert.equal(error, offline)
    threw = true
  }
  const first = run.native.modal[0]
  if (mode === 'fail') first.fail(offline)
  if (mode === 'complete') first.complete()
  const beforeRetry = { ...counts(), error: page.data.inviteError, threw }
  run.state.showModal = undefined
  generate()
  assert.deepEqual({ beforeRetry, afterRetry: counts() }, {
    beforeRetry: { modals: 1, writes: 0, error: '无法打开确认窗口，请重试', threw: false },
    afterRetry: { modals: 2, writes: 0 },
  })

  const second = run.native.modal[1]
  await first.success({ confirm: true })
  first.fail(offline)
  first.complete()
  generate()
  assert.deepEqual(counts(), { modals: 2, writes: 0 }, '旧回调不能确认或释放新弹窗')

  const confirming = second.success({ confirm: true })
  second.complete()
  assert.equal(page.data.inviteLoading, true)
  assert.equal(renderedButton(bindTemplate, page, 'bindtap', 'onGenerateInvite'), undefined)
  page.dispatch('onGenerateInvite')
  await confirming
  await second.success({ confirm: true })
  first.fail(offline)
  assert.deepEqual(counts(), { modals: 2, writes: 1 })
  assert.equal(page.data.inviteError, '')
  assert.equal(page.data.inviteReady, true)
}

async function verifySetupNavigationRecovery(target) {
  const run = runtime(null)
  const path = 'pages/moment-detail/moment-detail'
  const query = { id: 'shared?&', tag: 'travel', filters: '{"year":2026}' }
  const detail = target !== 'home'
  const originalUrl = `/${path}?${new URLSearchParams(query).toString()}`
  const homeUrl = '/pages/home/home'
  const app = run.launch(detail ? { path, query } : {})
  await app.waitBoot()
  const page = run.page('setup')
  await page.onLoad()
  const submitButton = () => setupButton(page, 'bindtap', 'onSubmit')
  const fallbackButton = () => renderedButton(setupTemplate, page, 'bindtap', 'onFallbackHome')
  const counts = () => ({
    navigations: [...run.native.relaunch.filter(url => url === originalUrl), ...run.native.tab.map(({ url }) => url)],
    redemptions: run.requests.filter(({ action }) => action === 'redeemAccessCode').length,
  })
  page.dispatch('onCodeInput', { detail: { value: 'OURS-VALID' } })
  await page.dispatch(submitButton().attr.bindtap)
  assert.equal(submitButton().children.join(''), detail ? '打开原回忆' : '进入首页')
  assert.equal(submitButton().attr.disabled, true)

  const attempts = []
  const navigate = options => {
    attempts.push(options)
    if (attempts.length === 1) throw offline
  }
  run.state.reLaunch = run.state.switchTab = navigate
  let threw = false
  try {
    run.native.timer.shift()()
  } catch (error) {
    assert.equal(error, offline)
    threw = true
  }
  const firstUrl = detail ? originalUrl : homeUrl
  const error = detail ? '未能打开原回忆，请重试' : '未能进入首页，请重试'
  const beforeRetry = {
    ...counts(), threw, toast: run.native.toast.at(-1),
    disabled: submitButton().attr.disabled, fallbackDisabled: fallbackButton()?.attr.disabled,
  }
  const retryButton = () => target === 'fallback' ? fallbackButton() : submitButton()
  const retry = retryButton()
  if (retry) await page.dispatch(retry.attr.bindtap)
  assert.deepEqual({ beforeRetry, afterRetry: counts() }, {
    beforeRetry: {
      navigations: [firstUrl], redemptions: 1, threw: false, toast: error,
      disabled: false, fallbackDisabled: detail ? false : undefined,
    },
    afterRetry: { navigations: [firstUrl, target === 'fallback' ? homeUrl : firstUrl], redemptions: 1 },
  })

  const toasts = [...run.native.toast]
  attempts[0].fail(offline)
  assert.equal(retryButton().attr.disabled, true, '迟到的失败回调不能释放新导航')
  await page.dispatch(retryButton().attr.bindtap)
  assert.equal(attempts.length, 2)
  attempts[1].success?.()
  attempts[1].fail(offline)
  assert.equal(retryButton().attr.disabled, true, '已成功导航的迟到失败回调不能恢复按钮')
  assert.deepEqual(run.native.toast, toasts)
}

async function verifyRecoveredAvatar(scenario) {
  const run = runtime(null)
  run.launch({})
  const page = run.page('setup')
  await page.onLoad()
  const newPath = '/recovery-new.jpg'
  const oldPath = '/recovery-old.jpg'
  const retry = scenario === 'retry'
  if (scenario !== 'first') chooseSetupAvatar(page, oldPath)
  page.dispatch('onCodeInput', { detail: { value: 'OURS-VALID' } })
  if (retry) run.state.beforeRedeem = () => { throw offline }
  else run.state.afterRedeem = () => { throw offline }
  let releaseCheck
  run.state.bootstrap = () => new Promise(resolve => { releaseCheck = resolve })
  const submitButton = () => setupButton(page, 'bindtap', 'onSubmit')
  assert.equal(submitButton().attr.disabled, false)
  const checking = page.dispatch(submitButton().attr.bindtap)
  await turn()
  assert.equal(page.data.activationChecking, true)
  assert.equal(page.data.submitting, false)
  assert.equal(page.data.activated, false)
  assert.equal(submitButton().attr.disabled, true)
  const code = nodes(getCompiledViews().$gwx(setupTemplate)(page.data)).find(node => node.attr?.bindinput === 'onCodeInput')
  assert.equal(code.attr.disabled, true)
  page.dispatch('onCodeInput', { detail: { value: 'LATE' } })
  assert.equal(page.data.accessCode, 'OURS-VALID')
  await page.dispatch(submitButton().attr.bindtap)
  if (scenario !== 'unchanged') chooseSetupAvatar(page, newPath)
  assert.equal(Boolean(run.server()), !retry)
  const actions = () => run.requests.map(({ action }) => action)
  const initialActions = ['bootstrap', 'redeemAccessCode', 'bootstrap']
  assert.deepEqual(actions(), initialActions)
  assert.deepEqual(run.native.upload, [])
  assert.deepEqual(run.native.tab, [])

  const needsInvite = { status: 'needsInviteCode', openid: 'a' }
  let releaseProfile
  run.state.write = () => new Promise(resolve => { releaseProfile = resolve })
  releaseCheck(retry ? needsInvite : { status: 'ready', openid: 'a', couple: run.server() })
  let finishing = checking
  if (retry) {
    await checking
    assert.equal(page.data.activationChecking, false)
    assert.equal(page.data.activated, false)
    assert.equal(page.data.submissionError?.message, '暂时无法连接，请稍后重试')
    assert.equal(submitButton().attr.disabled, false)
    assert.deepEqual(actions(), initialActions)
    assert.deepEqual(run.native.upload, [])
    assert.equal(page.data.avatarUrl, newPath)
    run.state.beforeRedeem = undefined
    finishing = page.dispatch(submitButton().attr.bindtap)
    await turn()
    assert.equal(submitButton().attr.disabled, true)
    assert.deepEqual(actions(), [...initialActions, 'bootstrap'])
    releaseCheck(needsInvite)
  }
  await turn()
  const expectedPath = scenario === 'unchanged' ? oldPath : newPath
  assert.deepEqual(run.native.upload, [expectedPath], `${scenario} 回查后的实际上传路径`)
  assert.equal(page.data.activated, true)
  assert.equal(page.data.submitting, true)
  assert.equal(page.data.activationChecking, !retry)
  assert.equal(submitButton().attr.disabled, true)
  assert.equal(submitButton().attr.loading, true)
  assert.deepEqual(run.native.tab, [])
  assert.deepEqual(run.native.timer, [])
  assert.deepEqual(run.native.toast, [])
  assert.deepEqual(actions(), retry
    ? [...initialActions, 'bootstrap', 'redeemAccessCode', 'updateProfile']
    : [...initialActions, 'updateProfile'])
  assert.ok(run.requests.filter(({ action }) => action === 'bootstrap' || action === 'redeemAccessCode')
    .every(({ payload }) => !payload.avatarUrl))
  releaseProfile()
  await finishing
  assert.equal(page.data.activationChecking, false)
  assert.equal(page.data.submitting, false)
  assert.equal(page.data.homeNavigationPending, true)
  assert.equal(page.data.avatarRetry, false)
  assert.equal(page.data.submissionError, null)
  assert.equal(run.server().memberA.avatarUrl, 'cloud://new-avatar')
  assert.equal(run.session().getSession().couple.memberA.avatarUrl, 'cloud://new-avatar')
  assert.deepEqual(run.native.toast, ['已激活空间'])
  assert.equal(run.native.timer.length, 1)
  run.native.timer.shift()()
  assert.deepEqual(run.native.tab.map(({ url }) => url), ['/pages/home/home'])
}

async function verifyInviteReceiptOnReturn(receiptWhileHidden, status = 'superseded', newPage = false) {
  const run = runtime()
  const page = run.page('bind')
  const generateButton = (target = page) => renderedButton(bindTemplate, target, 'bindtap', 'onGenerateInvite')
  const receiptNotice = status === 'expired' ? '已超过邀请恢复期限，请生成新的链接。' : '这张邀请卡已被另一次换发替换。'
  const writes = () => run.requests.filter(({ action }) => action === 'createPartnerInviteOnce').length
  await page.onShow()
  const button = generateButton()
  assert.equal(button?.children.join(''), '生成邀请链接')
  page.dispatch(button.attr.bindtap)
  assert.equal(writes(), 0, '确认前没有写入')

  let deliver
  run.state.createInvite = () => new Promise(resolve => { deliver = resolve })
  const modal = run.native.modal[0]
  const confirmed = modal.success({ confirm: true })
  modal.complete()
  await turn()
  assert.equal(writes(), 1)
  assert.equal(generateButton(), undefined, '已确认且回执在途时没有第二个生成入口')

  page.onHide()
  const showing = receiptWhileHidden ? undefined : page.onShow()
  if (showing) await turn()
  deliver({ status })
  await confirmed
  if (receiptWhileHidden) assert.equal(page.data.inviteNotice, '', '隐藏期间不更新结果提示')
  await (showing ?? page.onShow())

  const currentButton = generateButton()
  const rendered = nodes(getCompiledViews().$gwx(bindTemplate)(page.data))
  if (currentButton) {
    page.dispatch(currentButton.attr.bindtap)
    await run.native.modal.at(-1).success({ confirm: false })
  }
  assert.deepEqual({
    notice: rendered.find(node => node.tag === 'wx-text' && node.children.join('') === receiptNotice)?.children.join(''),
    loading: page.data.inviteLoading, pending: page.data.invitePending, shareable: page.data.inviteReady,
    modals: run.native.modal.length, writes: writes(),
  }, {
    notice: receiptNotice, loading: false, pending: false, shareable: false, modals: 2, writes: 1,
  })

  const firstRequest = run.requests.find(({ action }) => action === 'createPartnerInviteOnce')
  run.state.now = Number(firstRequest.payload.requestId.slice(0, 13)) + 1000
  run.state.createInvite = undefined
  if (newPage) page.onHide()
  const active = newPage ? run.page('bind') : page
  if (newPage) await active.onShow()
  active.dispatch(generateButton(active).attr.bindtap)
  const next = run.native.modal.at(-1)
  await next.success({ confirm: true })
  next.complete()
  if (newPage) active.onUnload()
  await page.onShow()
  assert.equal(run.native.modal.length, 3)
  assert.equal(writes(), 2, '新确认只追加一次换发')
  assert.equal(page.data.inviteNotice, '', '新换发完成后不会恢复旧提示')
  assert.equal(page.data.inviteReady, true)
}

async function verifyInviteReceiptScope(scope) {
  const run = runtime()
  const page = run.page('bind')
  const generate = () => {
    const button = renderedButton(bindTemplate, page, 'bindtap', 'onGenerateInvite')
    assert.equal(button?.children.join(''), '生成邀请链接')
    page.dispatch(button.attr.bindtap)
    return run.native.modal.at(-1)
  }
  const writes = () => run.requests.filter(({ action }) => action === 'createPartnerInviteOnce')
  await page.onShow()
  const first = generate()
  let deliver
  run.state.createInvite = () => new Promise(resolve => { deliver = resolve })
  const confirmed = first.success({ confirm: true })
  first.complete()
  await turn()
  assert.equal(writes().length, 1)

  if (scope === 'unload') {
    page.onUnload()
    page.setData = () => assert.fail('已卸载的邀请页不能接收终态')
  } else {
    page.onHide()
    const openid = scope === 'account' ? 'b' : 'a'
    const couple = { ...original, id: scope === 'space' ? 'other-space' : original.id, memberA: { openid } }
    run.state.bootstrap = () => ({ status: 'ready', openid, role: 'A', couple })
    await run.session().syncSession(true)
    assert.equal(run.session().getSession().coupleId, couple.id)
    assert.equal(run.session().getSession().openid, openid)
    run.state.bootstrap = undefined
    await run.session().syncSession(true)
  }

  deliver({ status: 'superseded' })
  await confirmed
  assert.equal(writes().length, 1)
  if (scope === 'unload') {
    const reopened = run.page('bind')
    await reopened.onShow()
    assert.equal(reopened.data.inviteNotice, '')
    return
  }
  await page.onShow()
  assert.equal(page.data.inviteNotice, '')
  run.state.now = Number(writes()[0].payload.requestId.slice(0, 13)) + 1000
  run.state.createInvite = undefined
  const next = generate()
  await first.success({ confirm: true })
  first.fail(offline)
  first.complete()
  assert.equal(writes().length, 1, '旧确认在新弹窗期间不能追加写入')
  await next.success({ confirm: true })
  next.complete()
  await page.onShow()
  assert.equal(writes().length, 2)
  assert.notEqual(writes()[0].payload.requestId, writes()[1].payload.requestId)
  assert.equal(page.data.inviteNotice, '')
  assert.equal(page.data.inviteReady, true)
}

async function verifyActivationReceiptOnReturn(receiptWhileHidden, scope) {
  const run = runtime(null)
  const app = run.launch({})
  await app.waitBoot()
  const page = run.page('setup')
  await page.onLoad()
  page.onShow()
  const avatarPath = '/confirmed-activation-avatar.jpg'
  chooseSetupAvatar(page, avatarPath)
  page.dispatch('onCodeInput', { detail: { value: 'OURS-VALID' } })

  let deliver
  run.state.afterRedeem = () => { throw offline }
  run.state.bootstrap = () => new Promise(resolve => { deliver = resolve })
  const button = setupButton(page, 'bindtap', 'onSubmit')
  assert.equal(button.attr.disabled, false)
  const checking = page.dispatch(button.attr.bindtap)
  await turn()
  assert.equal(setupButton(page, 'bindtap', 'onSubmit').attr.disabled, true)
  assert.equal(page.data.activationChecking, true)

  if (receiptWhileHidden) page.onHide()
  const couple = run.server()
  assert.ok(couple?.id, '兑换已生效，客户端丢失兑换回执')
  run.state.bootstrap = () => { throw offline }
  deliver({ status: 'ready', openid: 'a', role: 'A', couple })
  await checking
  assert.equal(run.session().getVerifiedReadySession()?.coupleId, couple.id, '回查已确认当前账号的空间')
  if (scope) {
    if (scope === 'unload') {
      page.onUnload()
      page.setData = () => assert.fail('已卸载的激活页不能恢复')
    } else {
      const openid = scope === 'account' ? 'b' : 'a'
      const otherSpace = { ...original, id: 'other-space', memberA: { openid } }
      run.state.bootstrap = () => ({ status: 'ready', openid, role: 'A', couple: otherSpace })
      await run.session().syncSession(true)
      if (scope === 'space') {
        run.state.bootstrap = undefined
        await run.session().syncSession(true)
      }
      page.onShow()
    }
    await turn()
    assert.equal(page.data.activated, false, scope)
    assert.equal(page.data.avatarUrl, scope === 'unload' ? avatarPath : '', scope)
    assert.deepEqual(run.native.upload, [], scope)
    assert.deepEqual(run.native.tab, [], scope)
    assert.equal(run.requests.filter(({ action }) => action === 'updateProfile').length, 0, scope)
    assert.equal(run.requests.filter(({ action }) => action === 'redeemAccessCode').length, 1, scope)
    if (scope !== 'unload') {
      const before = run.requests.length
      const reopened = run.page('setup')
      const activeSpace = run.session().getVerifiedReadySession().coupleId
      await reopened.onLoad()
      assert.equal(setupButton(reopened, 'bindtap', 'onSubmit').children.join(''), '进入首页')
      assert.deepEqual(run.native.tab.map(({ url }) => url), ['/pages/home/home'], scope)
      assert.deepEqual(run.native.upload, [], scope)
      assert.equal(run.requests.length, before, scope)
      assert.equal(run.session().getVerifiedReadySession().coupleId, activeSpace, scope)
    }
    return
  }
  if (receiptWhileHidden) {
    assert.deepEqual(run.native.upload, [])
    assert.deepEqual(run.native.tab, [])
    page.onShow()
    await turn()
  }
  run.native.timer.shift()?.()

  const submit = setupButton(page, 'bindtap', 'onSubmit')
  assert.deepEqual({
    actions: run.requests.map(({ action }) => action),
    label: submit.children.join(''),
    fieldError: page.data.submissionError?.message ?? null,
    uploads: run.native.upload,
    savedAvatar: run.server().memberA.avatarUrl,
    destinations: run.native.tab.map(({ url }) => url),
  }, {
    actions: ['bootstrap', 'redeemAccessCode', 'bootstrap', 'updateProfile'],
    label: '进入首页', fieldError: null, uploads: [avatarPath], savedAvatar: 'cloud://new-avatar',
    destinations: ['/pages/home/home'],
  })
}

async function verifyCompletedSetupNavigation(target, terminalCallback) {
  const run = runtime(null)
  const path = 'pages/moment-detail/moment-detail'
  const query = { id: 'shared?&', tag: 'travel', filters: '{"year":2026}' }
  const originalUrl = `/${path}?${new URLSearchParams(query)}`
  const homeUrl = '/pages/home/home'
  const app = run.launch(target === 'home' ? {} : { path, query })
  await app.waitBoot()
  const page = run.page('setup')
  await page.onLoad()
  page.onShow()

  const attempts = []
  run.state.reLaunch = run.state.switchTab = options => { attempts.push(options) }
  page.dispatch('onCodeInput', { detail: { value: 'OURS-VALID' } })
  const submit = () => setupButton(page, 'bindtap', 'onSubmit')
  await page.dispatch(submit().attr.bindtap)
  run.native.timer.shift()()
  assert.deepEqual(attempts.map(({ url }) => url), [target === 'home' ? homeUrl : originalUrl])
  let retryButton = submit
  if (target === 'fallback') {
    attempts[0].fail(offline)
    retryButton = () => setupButton(page, 'bindtap', 'onFallbackHome')
    assert.equal(retryButton().attr.disabled, false)
    await page.dispatch(retryButton().attr.bindtap)
  }
  assert.equal(retryButton().attr.disabled, true)
  const attempt = attempts.at(-1)
  await page.dispatch(retryButton().attr.bindtap)
  assert.equal(attempts.at(-1), attempt, '等待当前导航回调时防止重复导航')

  const before = attempts.map(({ url }) => url)
  const toastCount = run.native.toast.length
  if (terminalCallback === 'complete-ok') {
    const method = target === 'detail' ? 'reLaunch' : 'switchTab'
    attempt.complete?.({ errMsg: `${method}:ok` })
    attempt.fail(offline)
    console.log(`${target}: successful completion produced ${run.native.toast.length - toastCount} navigation error toast(s)`)
    assert.equal(run.native.toast.length, toastCount)
    assert.equal(retryButton().attr.disabled, true)
    assert.equal(page.data.detailNavigationFailed, target === 'fallback')
    await page.dispatch(retryButton().attr.bindtap)
    assert.deepEqual(attempts.map(({ url }) => url), before)
    assert.equal(run.requests.filter(({ action }) => action === 'redeemAccessCode').length, 1)
    return
  }
  if (terminalCallback === 'complete') attempt.complete?.({ errMsg: 'fixture navigation ended' })
  else attempt.fail(offline)
  const retry = retryButton()
  if (!retry.attr.disabled) await page.dispatch(retry.attr.bindtap)
  const url = target === 'detail' ? originalUrl : homeUrl
  assert.deepEqual({
    disabledAfterCallback: retry.attr.disabled,
    toasts: run.native.toast.slice(toastCount),
    destinations: attempts.map(({ url }) => url),
    redemptions: run.requests.filter(({ action }) => action === 'redeemAccessCode').length,
  }, {
    disabledAfterCallback: false,
    toasts: [target === 'detail' ? '未能打开原回忆，请重试' : '未能进入首页，请重试'],
    destinations: [...before, url], redemptions: 1,
  })

  const retryAttempt = attempts.at(-1)
  const toasts = [...run.native.toast]
  attempt.success?.()
  attempt.fail(offline)
  attempt.complete?.()
  assert.equal(retryButton().attr.disabled, true, '旧回调不能解除新导航的等待')
  retryAttempt.success?.()
  retryAttempt.complete?.()
  assert.equal(retryButton().attr.disabled, true, '成功转场前仍防止重复导航')
  assert.deepEqual(run.native.toast, toasts)
}

async function verifySetupNavigationScope(scope) {
  const run = runtime(null)
  const query = { id: 'shared-moment' }
  const originalUrl = '/pages/moment-detail/moment-detail?id=shared-moment'
  const app = run.launch({ path: 'pages/moment-detail/moment-detail', query })
  await app.waitBoot()
  const page = run.page('setup')
  await page.onLoad()
  const attempts = []
  run.state.reLaunch = run.state.switchTab = options => { attempts.push(options) }
  page.dispatch('onCodeInput', { detail: { value: 'OURS-VALID' } })
  const button = setupButton(page, 'bindtap', 'onSubmit')
  await page.dispatch(button.attr.bindtap)
  run.native.timer.shift()()
  const old = attempts[0]
  assert.equal(old.url, originalUrl)

  page.onHide()
  const openid = scope === 'account' ? 'b' : 'a'
  const otherSpace = { ...original, id: 'other-space', memberA: { openid } }
  run.state.bootstrap = () => ({ status: 'ready', openid, role: 'A', couple: otherSpace })
  await run.session().syncSession(true)
  if (scope === 'space') {
    run.state.bootstrap = undefined
    await run.session().syncSession(true)
  }
  page.onShow()
  assert.equal(page.data.activated, false)
  assert.equal(page.data.homeNavigationPending, false)

  const reopened = run.page('setup')
  await reopened.onLoad()
  const submit = () => setupButton(reopened, 'bindtap', 'onSubmit')
  const toasts = [...run.native.toast]
  old.complete()
  old.fail(offline)
  old.success()
  assert.equal(submit().attr.disabled, true)
  assert.deepEqual(run.native.toast, toasts)
  assert.deepEqual(attempts.map(({ url }) => url), [originalUrl, '/pages/home/home'])
  attempts[1].success()
  attempts[1].complete()
  assert.equal(submit().attr.disabled, true)
  assert.equal(run.requests.filter(({ action }) => action === 'redeemAccessCode').length, 1)
}

const avatarTap = { currentTarget: { dataset: { slot: 'A' } } }
const confirmName = { confirm: true, content: '新昵称' }

function selectAvatar(run) {
  run.native.sheet.at(-1).success({ tapIndex: 0 })
  run.native.media.at(-1).success({ tempFiles: [{ tempFilePath: '/selected.jpg' }] })
}

const cases = {
  async 'notes-and-rants-recover-latest-without-index'() {
    const rows = Array.from({ length: 123 }, (_, i) => ({ _id: String(1000 + i), createdAt: i, toRole: 'A' }))
    const db = {
      command: { gt: id => id },
      collection(name) {
        if (name === 'couples') return { doc: () => ({ get: async () => ({ data: original }) }) }
        assert.ok(['notes', 'rants'].includes(name))
        return { where({ coupleId, _id = '' }) {
          assert.equal(coupleId, original.id)
          return { orderBy(field, direction) {
            if (field === 'createdAt') throw new Error('missing index')
            assert.deepEqual([field, direction], ['_id', 'asc'])
            return { limit: n => ({ get: async () => ({ data: rows.filter(row => row._id > _id).slice(0, n) }) }) }
          } }
        } }
      },
    }
    const cloud = { init() {}, database: () => db, getWXContext: () => ({ OPENID: 'a' }) }
    const api = {}
    vm.runInNewContext(fs.readFileSync(path.join(root, '../cloudfunctions/ours/index.js'), 'utf8'), {
      exports: api, require: id => id === 'wx-server-sdk' ? cloud : require(id), console, setTimeout, clearTimeout,
    })
    for (const [action, count] of [['listNotes', 100], ['listRants', 7]]) {
      const result = await api.main({ action, payload: { coupleId: original.id, limit: 7 } })
      assert.equal(result.ok, true, result.error)
      assert.deepEqual(Array.from(result.data, row => row.id), rows.slice(-count).reverse().map(row => row._id))
      if (action === 'listNotes') assert.equal(result.data[0].isUnread, true)
    }
  },
  async 'cold-boot-reuses-offline-failure-until-forced-or-expired'() {
    for (const force of [true, false]) {
      let online = false
      const run = runtime(null, async action => {
        assert.equal(action, 'bootstrap')
        if (!online) throw { errMsg: 'cloud.callFunction:fail network unavailable' }
        return { ok: true, data: { status: 'ready', openid: 'a', role: 'A', couple: original } }
      })
      run.state.now = Date.now()
      run.launch()
      assert.equal(await run.ensureCloudReadyState(), 'offline')
      assert.deepEqual(run.requests.map(({ action }) => action), ['bootstrap', 'bootstrap'])
      assert.deepEqual(run.native.relaunch, [])
      online = true
      if (force) {
        assert.equal((await run.session().syncSession(true)).status, 'ready')
      } else {
        run.state.now += 2500
        assert.equal(await run.ensureCloudReadyState(), 'ready')
      }
      assert.equal(run.requests.length, 3)
    }
  },
  async 'profile-offline'() {
    const run = runtime()
    const page = run.page('profile')
    run.state.offline = run.state.avatarOffline = true
    await page.onShow()
    assert.equal(page.data.youName, '原昵称')
    assert.ok(page.data.profileError)
    run.state.offline = false
    await page.dispatch('onRetryProfile')
    assert.match(page.data.profileError, /头像/)
    run.state.avatarOffline = false
    await page.dispatch('onRetryProfile')
    assert.equal(page.data.profileError, '')
    assert.equal(page.data.youAvatarSrc, '/display/old-avatar')
  },

  async 'round426-profile-map-complete-success'() {
    const run = runtime()
    const page = run.page('profile')
    await page.onShow()
    const tap = handler => {
      const button = renderedButton(profileTemplate, page, 'bindtap', handler)
      assert.ok(button)
      page.dispatch(button.attr.bindtap)
    }
    tap('onTapMap')
    const first = run.native.navigate[0]
    first.complete({ errMsg: 'navigateTo:ok' })
    tap('onTapAnniversaries')
    const navigationsBeforeHide = run.native.navigate.map(({ url }) => url)
    console.log(`  足迹完成后、页面隐藏前原生导航 ${navigationsBeforeHide.length} 次`)
    assert.deepEqual(navigationsBeforeHide, ['/subpages/map/map'])
    first.fail({ errMsg: 'navigateTo:fail late fixture' })
    assert.deepEqual(run.native.toast, [])
    page.onHide()
    await page.onShow()
    tap('onTapAnniversaries')
    run.native.navigate[1].complete({ errMsg: 'navigateTo:fail fixture' })
    assert.deepEqual(run.native.toast, ['未能打开纪念日，请重试'])
    tap('onTapAnniversaries')
    assert.equal(run.native.navigate.length, 3)
    assert.equal(run.native.navigate[2].url, '/subpages/anniversaries/anniversaries')
    page.onUnload()
  },

  async 'profile-navigation-serialization'() {
    const run = runtime()
    const page = run.page('profile')
    await page.onShow()
    page.dispatch('onTapAnniversaries')
    page.dispatch('onTapBackup')
    assert.equal(run.native.navigate.length, 1)
    const first = run.native.navigate[0]
    first.fail()
    first.complete()
    assert.deepEqual(run.native.toast, ['未能打开纪念日，请重试'])
    page.dispatch('onTapMap')
    const second = run.native.navigate[1]
    page.onHide()
    await page.onShow()
    page.dispatch('onTapInvite')
    const third = run.native.navigate[2]
    second.fail()
    second.complete()
    page.dispatch('onTapBackup')
    assert.equal(run.native.navigate.length, 3, '旧回调不能释放新导航的锁')
    third.complete()
    page.dispatch('onTapBackup')
    assert.equal(run.native.navigate.at(-1).url, '/subpages/backup/backup')
    assert.deepEqual(run.native.toast, ['未能打开纪念日，请重试', '未能打开邀请页，请重试'])
    page.onUnload()
  },

  async 'profile-nav-backup-fail-only'() {
    const run = runtime()
    const page = run.page('profile')
    await page.onShow()
    page.dispatch('onTapBackup')
    run.native.navigate[0].fail()
    assert.deepEqual(run.native.toast, ['未能打开备份，请重试'])
    page.dispatch('onTapBackup')
    assert.deepEqual(run.native.navigate.map(({ url }) => url), Array(2).fill('/subpages/backup/backup'))
  },

  async 'profile-nav-sync-throw'() {
    const run = runtime()
    const page = run.page('profile')
    await page.onShow()
    run.state.navigateTo = () => { throw new Error('navigateTo:fail fixture') }
    assert.doesNotThrow(() => page.dispatch('onTapBackup'))
    assert.deepEqual(run.native.toast, ['未能打开备份，请重试'])
    run.state.navigateTo = undefined
    page.dispatch('onTapBackup')
    assert.equal(run.native.navigate.length, 2)
  },

  async 'profile-nav-late-cross-entry'() {
    const run = runtime()
    const page = run.page('profile')
    await page.onShow()
    page.dispatch('onTapBackup')
    const backup = run.native.navigate[0]
    backup.fail()
    backup.fail()
    page.dispatch('onTapInvite')
    backup.complete()
    backup.fail()
    page.dispatch('onTapMap')
    assert.deepEqual(run.native.navigate.map(({ url }) => url), ['/subpages/backup/backup', '/pages/bind/bind'])
    const invite = run.native.navigate[1]
    invite.fail()
    page.dispatch('onTapAnniversaries')
    invite.complete()
    invite.fail()
    page.dispatch('onTapMap')
    assert.equal(run.native.navigate.length, 3)
    const anniversary = run.native.navigate[2]
    assert.equal(anniversary.url, '/subpages/anniversaries/anniversaries')
    anniversary.complete()
    page.dispatch('onTapMap')
    anniversary.fail()
    assert.equal(run.native.navigate.at(-1).url, '/subpages/map/map')
    assert.deepEqual(run.native.toast, ['未能打开备份，请重试', '未能打开邀请页，请重试', '未能打开纪念日，请重试'])
    page.dispatch('onTapAnniversaries')
    assert.equal(run.native.navigate.length, 4, '纪念日迟到失败不能释放当前足迹导航')
  },

  async 'profile-nav-success-lock'() {
    const run = runtime()
    const page = run.page('profile')
    await page.onShow()
    page.dispatch('onTapBackup')
    page.dispatch('onTapBackup')
    assert.equal(run.native.navigate.length, 1)
    const backup = run.native.navigate[0]
    backup.success()
    backup.complete()
    page.dispatch('onTapMap')
    assert.equal(run.native.navigate.length, 1)
    page.onHide()
    await page.onShow()
    page.dispatch('onTapMap')
    assert.equal(run.native.navigate[1].url, '/subpages/map/map')
    assert.deepEqual(run.native.toast, [])
  },

  async 'profile-nav-fail-after-success'() {
    const run = runtime()
    const page = run.page('profile')
    await page.onShow()
    page.dispatch('onTapBackup')
    const backup = run.native.navigate[0]
    backup.success()
    backup.fail()
    backup.complete()
    backup.fail()
    page.dispatch('onTapMap')
    assert.equal(run.native.navigate.length, 1)
    assert.deepEqual(run.native.toast, [])
  },

  async 'profile-nav-hidden-unloaded'() {
    const run = runtime()
    const page = run.page('profile')
    await page.onShow()
    page.dispatch('onTapBackup')
    const backup = run.native.navigate[0]
    page.onHide()
    page.dispatch('onTapMap')
    backup.fail()
    assert.equal(run.native.navigate.length, 1)
    await page.onShow()
    page.dispatch('onTapMap')
    const map = run.native.navigate[1]
    backup.fail()
    backup.complete()
    page.dispatch('onTapBackup')
    assert.equal(run.native.navigate.length, 2)
    page.onUnload()
    page.setData = () => assert.fail('卸载后不能写入页面')
    map.fail()
    map.complete()
    page.dispatch('onTapBackup')
    assert.equal(run.native.navigate.length, 2)
    assert.deepEqual(run.native.toast, [])
  },

  async 'profile-nav-session-switch'() {
    const run = runtime()
    const page = run.page('profile')
    await page.onShow()
    page.dispatch('onTapBackup')
    const backup = run.native.navigate[0]
    run.state.bootstrap = () => ({
      status: 'ready', openid: 'b', role: 'A',
      couple: { ...original, id: 'other-space', memberA: { ...original.memberA, openid: 'b' } },
    })
    await run.session().syncSession(true)
    assert.equal(run.session().getSession().coupleId, 'other-space')
    page.dispatch('onTapMap')
    backup.fail()
    backup.complete()
    page.dispatch('onTapAnniversaries')
    assert.deepEqual(run.native.navigate.map(({ url }) => url), ['/subpages/backup/backup', '/subpages/map/map'])
    assert.deepEqual(run.native.toast, [])
  },

  async 'profile-nav-session-roundtrip'() {
    const run = runtime()
    const page = run.page('profile')
    await page.onShow()
    page.dispatch('onTapBackup')
    const backup = run.native.navigate[0]
    run.setServer({ ...original, id: 'other-space' })
    await run.session().syncSession(true)
    assert.equal(run.session().getSession().coupleId, 'other-space')
    run.setServer(original)
    await run.session().syncSession(true)
    assert.equal(run.session().getSession().coupleId, original.id)
    backup.fail()
    page.dispatch('onTapMap')
    assert.deepEqual(run.native.toast, [])
    assert.equal(run.native.navigate[1]?.url, '/subpages/map/map')
    backup.complete()
    page.dispatch('onTapAnniversaries')
    assert.equal(run.native.navigate.length, 2)
  },

  async 'profile-nav-account-roundtrip'() {
    const run = runtime()
    const page = run.page('profile')
    await page.onShow()
    page.dispatch('onTapBackup')
    const backup = run.native.navigate[0]
    run.state.bootstrap = () => ({
      status: 'ready', openid: 'b', role: 'A',
      couple: { ...original, memberA: { ...original.memberA, openid: 'b' } },
    })
    await run.session().syncSession(true)
    assert.equal(run.session().getSession().openid, 'b')
    run.state.bootstrap = undefined
    await run.session().syncSession(true)
    assert.equal(run.session().getSession().openid, 'a')
    page.dispatch('onTapMap')
    assert.equal(run.native.navigate[1]?.url, '/subpages/map/map')
    backup.fail()
    backup.complete()
    page.dispatch('onTapAnniversaries')
    assert.equal(run.native.navigate.length, 2)
    assert.deepEqual(run.native.toast, [])
  },

  async 'profile-nav-same-session-refresh'() {
    const run = runtime()
    const page = run.page('profile')
    await page.onShow()
    page.dispatch('onTapBackup')
    await run.session().syncSession(true)
    page.dispatch('onTapMap')
    assert.equal(run.native.navigate.length, 1)
    run.native.navigate[0].fail()
    assert.deepEqual(run.native.toast, ['未能打开备份，请重试'])
  },

  async 'profile-nav-setup-sync-throw'() {
    const run = runtime()
    const page = run.page('profile')
    run.setServer(null)
    run.state.reLaunch = () => { throw new Error('reLaunch:fail fixture') }
    await page.onShow()
    assert.equal(page.data.profileError, '未能打开连接页，点击重试')
    assert.equal(page.data.profileLoading, false)
    run.state.reLaunch = undefined
    await page.dispatch('onRetryProfile')
    assert.deepEqual(run.native.relaunch, Array(2).fill('/pages/setup/setup'))
  },

  async 'round411-profile-nav-setup-failed-complete'() {
    const run = runtime()
    const page = run.page('profile')
    const render = getCompiledViews().$gwx(profileTemplate)
    const text = () => nodes(render(page.data)).filter(node => node.tag === 'wx-view' || node.tag === 'wx-button')
      .flatMap(node => node.children.filter(child => typeof child === 'string')).join(' ')
    const retryButton = () => renderedButton(profileTemplate, page, 'bindtap', 'onRetryProfile')
    await page.onShow()
    assert.equal(page.data.profileConfirmation, 'confirmed')
    run.setServer(null)
    const attempts = []
    run.state.reLaunch = options => { attempts.push(options) }
    const beforeReturn = run.requests.length
    // 资料页返页会显式强制刷新。这里独立验证非强制会话读取的缓存行为。
    assert.equal((await run.session().syncSession(false)).status, 'ready')
    assert.equal(run.requests.length, beforeReturn, '非强制读取复用近期会话')
    run.state.now = Date.now() + 15_001
    await page.onShow()
    assert.match(text(), /正在加载资料/)
    assert.equal(retryButton(), undefined)
    assert.deepEqual(run.native.relaunch, ['/pages/setup/setup'])

    const error = { errMsg: 'reLaunch:fail fixture unavailable' }
    const patches = []
    const setData = page.setData
    page.setData = patch => { patches.push(patch); setData(patch) }
    attempts[0].complete?.(error)
    const retry = retryButton()
    assert.deepEqual({ loading: /正在加载资料/.test(text()), retry: retry?.children.join('') }, {
      loading: false, retry: '未能打开连接页，点击重试',
    })
    assert.equal(retry.attr.disabled, false)
    attempts[0].fail(error)
    assert.equal(patches.filter(patch => patch.profileError === '未能打开连接页，点击重试').length, 1)

    await page.dispatch(retry.attr.bindtap)
    assert.deepEqual(run.native.relaunch, Array(2).fill('/pages/setup/setup'))
    assert.match(text(), /正在加载资料/)
    attempts[0].complete?.(error)
    assert.equal(retryButton(), undefined)
    attempts[1].complete?.({ errMsg: 'reLaunch:ok' })
    attempts[1].fail(error)
    assert.equal(retryButton(), undefined)
    assert.deepEqual(run.native.toast, [])
    assert.deepEqual(run.requests.map(({ action }) => action), Array(3).fill('bootstrap'))
    page.onUnload()
  },

  async 'profile-nav-setup-stale-fail'() {
    const run = runtime()
    const page = run.page('profile')
    run.setServer(null)
    let setup
    run.state.reLaunch = options => { setup = options }
    await page.onShow()
    run.setServer(original)
    await run.session().syncSession(true)
    assert.equal(run.session().getSession().status, 'ready')
    setup.fail()
    assert.equal(page.data.profileError, '')
  },

  async 'avatar-retry'() {
    const run = runtime()
    const page = run.page('profile')
    await page.onShow()
    run.state.uploadOffline = true
    page.dispatch('onTapAvatar', avatarTap)
    selectAvatar(run)
    await turn()
    assert.equal(page.data.avatarRetry, true)
    run.state.uploadOffline = false
    run.state.offline = true
    await page.dispatch('onRetryAvatar')
    assert.equal(page.data.avatarRetry, true)
    run.state.offline = false
    await page.dispatch('onRetryAvatar')
    assert.equal(page.data.avatarRetry, false)
    assert.equal(page.data.youAvatarSrc, '/display/new-avatar')
    assert.deepEqual(run.native.upload, ['/selected.jpg', '/selected.jpg'])
    assert.equal(run.native.media.length, 1)
  },

  async 'profile-native'() {
    const run = runtime()
    const page = run.page('profile')
    await page.onShow()
    page.dispatch('onEditNickname')
    page.dispatch('onPickStartDate', { detail: { value: '2026-02-10' } })
    page.dispatch('onTapAvatar', avatarTap)
    run.native.sheet[0].success({ tapIndex: 0 })
    page.onHide?.()
    await page.onShow()
    await run.native.modal[0].success(confirmName)
    await run.native.modal[1].success({ confirm: true })
    run.native.media[0].success({ tempFiles: [{ tempFilePath: '/stale.jpg' }] })
    await turn()
    assert.equal(run.requests.filter(({ action }) => action.startsWith('update')).length, 0)
    assert.deepEqual(run.native.upload, [])
    page.dispatch('onEditNickname')
    await run.native.modal.at(-1).success(confirmName)
    assert.equal(run.server().memberA.nickname, '新昵称')
  },

  async 'profile-avatar-draft'() {
    const run = runtime()
    const page = run.page('profile')
    await page.onShow()
    const selecting = page.dispatch('onTapAvatar', avatarTap)
    run.native.sheet[0].success({ tapIndex: 0 })
    page.onHide()
    run.native.media[0].success({ tempFiles: [{ tempFilePath: '/draft.jpg' }] })
    await selecting
    assert.deepEqual(run.native.upload, [])
    await page.onShow()
    assert.equal(page.data.avatarRetry, true)
    assert.equal(page.data.avatarFailed, false)

    let completeUpload
    run.state.profileUpload = options => { completeUpload = options.success }
    const saving = page.dispatch('onRetryAvatar')
    assert.equal(page.data.avatarSaving, true)
    page.onHide()
    await page.onShow()
    assert.equal(page.data.avatarSaving, true)
    completeUpload({ fileID: 'cloud://draft' })
    await saving
    assert.equal(run.requests.filter(({ action }) => action === 'updateProfile').length, 0)
    assert.equal(page.data.avatarRetry, true)
    await page.dispatch('onRetryAvatar')
    assert.equal(run.server().memberA.avatarUrl, 'cloud://draft')
    assert.deepEqual(run.native.upload, ['/draft.jpg'], '继续保存复用已上传文件')
    assert.equal(run.native.media.length, 1)
    assert.equal(page.data.avatarRetry, false)

    const obsoletePicker = page.dispatch('onTapAvatar', avatarTap)
    run.native.sheet.at(-1).success({ tapIndex: 0 })
    page.onHide()
    run.setServer({ ...original, id: 'other-space' })
    await page.onShow()
    run.setServer(original)
    await page.onShow()
    run.native.media.at(-1).success({ tempFiles: [{ tempFilePath: '/other.jpg' }] })
    await obsoletePicker
    assert.equal(page.data.avatarRetry, false, '切换空间再切回也不能恢复旧草稿')
    assert.deepEqual(run.native.upload, ['/draft.jpg'])
  },

  async 'profile-avatar-cancel'() {
    const run = runtime()
    const page = run.page('profile')
    await page.onShow()
    const cancelledSheet = page.dispatch('onTapAvatar', avatarTap)
    run.native.sheet[0].fail({ errMsg: 'showActionSheet:fail cancel' })
    await cancelledSheet
    assert.equal(run.native.image.length, 0)
    const cancelledMedia = page.dispatch('onTapAvatar', avatarTap)
    run.native.sheet[1].success({ tapIndex: 0 })
    run.native.media[0].fail({ errMsg: 'chooseMedia:fail cancel' })
    await cancelledMedia
    assert.equal(run.native.image.length, 0)
    assert.deepEqual(run.native.toast, [])

    const cancelledFallback = page.dispatch('onTapAvatar', avatarTap)
    run.native.sheet[2].success({ tapIndex: 1 })
    run.native.media[1].fail({ errMsg: 'chooseMedia:fail unsupported' })
    await turn()
    assert.equal(run.native.image.length, 1)
    assert.equal(run.native.image[0].sourceType.join(','), 'camera')
    run.native.image[0].fail({ errMsg: 'chooseImage:fail cancel' })
    await cancelledFallback
    assert.deepEqual(run.native.toast, [])
    assert.deepEqual(run.native.upload, [])
  },

  async 'profile-date-lock'() {
    const run = runtime()
    const page = run.page('profile')
    await page.onShow()
    const newDate = '2026-02-10'
    const chooseDate = value => page.dispatch('onPickStartDate', { detail: { value } })
    const writes = () => run.requests.filter(({ action }) => action === 'updateStartDate')
    let finishDate
    run.state.profileDateWrite = () => new Promise(resolve => { finishDate = resolve })
    chooseDate(newDate)
    assert.equal(page.data.dateLocked, true)
    const saving = run.native.modal[0].success({ confirm: true })
    chooseDate(original.startDate)
    chooseDate('2026-02-11')
    assert.equal(run.native.modal.length, 1)
    assert.equal(writes().length, 1)
    page.onHide()
    await page.onShow()
    assert.equal(page.data.dateLocked, true)
    finishDate()
    await saving
    assert.equal(page.data.dateLocked, false)
    assert.equal(page.data.startDate, newDate)

    run.state.profileDateWrite = null
    chooseDate(original.startDate)
    await run.native.modal[1].success({ confirm: true })
    assert.equal(run.server().startDate, original.startDate)
    assert.deepEqual(writes().map(({ payload }) => payload.startDate), [newDate, original.startDate])
    chooseDate(newDate)
    await run.native.modal[2].success({ confirm: false })
    assert.equal(page.data.dateLocked, false)
    chooseDate(newDate)
    run.state.profileDateWrite = () => { throw offline }
    await run.native.modal[3].success({ confirm: true })
    assert.equal(page.data.dateLocked, false)
    assert.equal(page.data.startDate, original.startDate)
  },

  async 'profile-fields'() {
    const run = runtime()
    const page = run.page('profile')
    await page.onShow()
    let unblockNickname
    let unblockAvatar
    const nicknameDelay = new Promise(resolve => { unblockNickname = resolve })
    const avatarDelay = new Promise(resolve => { unblockAvatar = resolve })
    run.state.write = payload => payload.avatarUrl ? avatarDelay : nicknameDelay
    page.dispatch('onEditNickname')
    const nickname = run.native.modal[0].success(confirmName)
    page.dispatch('onTapAvatar', avatarTap)
    selectAvatar(run)
    await turn()
    assert.equal(run.requests.filter(({ action }) => action === 'updateProfile').length, 2)
    unblockNickname()
    await nickname
    assert.equal(page.data.avatarSaving, true)
    assert.equal(page.data.youName, '新昵称')
    assert.equal(run.server().memberA.avatarUrl, original.memberA.avatarUrl)
    unblockAvatar()
    await turn()
    assert.equal(run.server().memberA.nickname, '新昵称')
    assert.equal(run.server().memberA.avatarUrl, 'cloud://new-avatar')
    assert.equal(page.data.youName, '新昵称')
    assert.equal(page.data.youAvatarSrc, '/display/new-avatar')
  },

  async 'bind-preview-same-names-and-account-switch'() {
    const run = runtime({ ...original, memberB: { openid: 'b', nickname: original.memberA.nickname } })
    const page = run.page('bind')
    page.onLoad()
    assert.equal(page.data.membersReady, true)
    assert.deepEqual([page.data.youName, page.data.themName], ['原昵称', '原昵称'])
    assert.equal(page.data.inviteAvailable, false)
    page.onHide()
    const session = run.session().getSession()
    Object.assign(session, { openid: 'b', role: 'B' })
    const showing = page.onShow()
    assert.equal(page.data.membersReady, false)
    assert.equal(page.data.startDate, '')
    assert.equal(page.data.inviteAvailable, false)
    await showing
    page.onUnload()
  },

  async 'bind-first-frame-trust-and-expiry'() {
    for (const patch of [{}, { role: 'B' }, { openid: 'other' }, { coupleId: 'other' }]) {
      const run = runtime()
      Object.assign(run.session().getSession(), patch)
      const page = run.page('bind')
      page.onLoad()
      const shown = page.onShow()
      assert.deepEqual([page.data.youName, page.data.startDate], Object.keys(patch).length ? ['你', ''] : ['原昵称', original.startDate])
      assert.equal(page.data.inviteAvailable, false)
      assert.equal(page.data.shareRevision, 0)
      await shown
      page.onUnload()
    }
    const run = runtime()
    run.state.now = Date.now()
    const week = 7 * 86400000
    run.state.createInvite = () => ({ status: 'created', expiresAt: run.state.now + week })
    const page = run.page('bind')
    await page.onShow()
    page.dispatch('onGenerateInvite')
    await run.native.modal.at(-1).success({ confirm: true })
    await page.dispatch('onPrepareInvite')
    assert.ok(page.data.shareRevision)
    const render = getCompiledViews().$gwx(bindTemplate)
    const notes = () => nodes(render(page.data)).flatMap(node => node.children.filter(child => typeof child === 'string')).join('')
    run.state.now += 30000
    run.runPageTimer(30000)
    assert.equal(page.data.shareRevision, 0)
    assert.equal(page.data.inviteReady, true)
    assert.match(notes(), /发送前需要重新校验，原邀请仍有效/)
    assert.doesNotMatch(notes(), /已过期|已失效/)
    run.state.now += week - 30000
    run.runPageTimer(week - 30000)
    assert.equal(page.data.inviteReady, false)
    assert.match(notes(), /邀请链接已失效，请重新生成/)
    assert.doesNotMatch(notes(), /原邀请仍有效/)
    assert.equal(run.requests.filter(row => row.action === 'createPartnerInviteOnce').length, 1)
    page.onUnload()
  },

  async 'setup-local-and-global-error-placement'() {
    const page = runtime(null).page('setup')
    await page.onLoad()
    const render = getCompiledViews().$gwx(setupTemplate)
    for (const field of ['code', 'nickname', 'date', 'submit']) {
      const tree = nodes(render({ ...page.data, submissionError: { field, message: '测试错误' } }))
      const errors = tree.filter(node => node.attr?.class === 'field__error')
      const alerts = tree.filter(node => node.attr?.class?.includes('setup-tip--alert'))
      assert.equal(errors.length, Number(field !== 'submit'))
      const globalErrors = tree.filter(node => node.attr?.class === 'setup-submit-error')
      assert.equal(alerts.length, 0)
      assert.equal(globalErrors.length, Number(field === 'submit'))
      assert.equal((errors[0] || globalErrors[0]).children.join(''), '测试错误')
    }
    const status = nodes(render({ ...page.data, activated: true, statusMessage: '头像保存失败' }))
    assert.equal(status.filter(node => node.attr?.class?.includes('setup-tip--alert')).length, 1)
    page.onUnload()
  },

  async 'bind-first-share'() {
    const run = runtime()
    const page = run.page('bind')
    await page.onShow()
    assert.equal(page.data.inviteAvailable, true)
    assert.equal(page.data.inviteReady, false)
    const wxml = fs.readFileSync(path.join(root, 'pages/bind/bind.wxml'), 'utf8')
    assert.match(wxml, /wx:if="{{shareRevision}}" open-type="share"/)
    assert.equal(page.data.shareRevision, 0)

    page.dispatch('onGenerateInvite')
    const cancelled = run.native.modal.at(-1)
    await cancelled.success({ confirm: false })
    cancelled.complete()
    assert.equal(run.requests.filter(({ action }) => action === 'createPartnerInviteOnce').length, 0)
    assert.equal(page.data.inviteLoading, false)
    assert.equal(page.data.inviteAvailable, true)
    assert.equal(page.data.inviteReady, false)

    page.dispatch('onGenerateInvite')
    const confirmed = run.native.modal.at(-1)
    assert.notEqual(confirmed, cancelled)
    await confirmed.success({ confirm: true })
    confirmed.complete()
    assert.equal(page.data.inviteReady, true)
    assert.equal(page.data.shareRevision, 0)
    const share = () => page.onShareAppMessage({ from: 'button', target: { dataset: { shareRevision: page.data.shareRevision } } })
    assert.equal(share().path, '/pages/home/home')
    await page.dispatch('onPrepareInvite')
    const card = share()
    assert.equal(card.path, `/pages/home/home?inviteToken=${inviteToken}`)

    let resolveValidation
    run.state.validateInvite = () => new Promise(resolve => { resolveValidation = resolve })
    const oldCheck = page.dispatch('onPrepareInvite')
    page.onHide()
    await page.onShow()
    resolveValidation({ status: 'invalid' })
    assert.equal(await oldCheck, false)
    assert.equal(share().path, '/pages/home/home')
    assert.equal(page.data.inviteNotice, '')
    assert.equal(page.data.inviteReady, true)
    run.state.validateInvite = undefined
    await page.dispatch('onPrepareInvite')
    assert.equal(share().path, card.path)
    assert.equal(run.requests.filter(({ action }) => action === 'createPartnerInviteOnce').length, 1)
  },

  'bind-modal-fail-only': () => verifyInviteModalRecovery('fail'),
  'bind-modal-complete-only': () => verifyInviteModalRecovery('complete'),
  'bind-modal-sync-throw': () => verifyInviteModalRecovery('throw'),

  'round161-bind-receipt-after-return': () => verifyInviteReceiptOnReturn(false),
  'round161-bind-receipt-while-hidden': () => verifyInviteReceiptOnReturn(true),
  'round161-bind-expired-receipt': () => verifyInviteReceiptOnReturn(true, 'expired'),
  'round161-bind-new-invite-from-another-page': () => verifyInviteReceiptOnReturn(true, 'superseded', true),
  'round161-bind-account-roundtrip': () => verifyInviteReceiptScope('account'),
  'round161-bind-space-roundtrip': () => verifyInviteReceiptScope('space'),
  'round161-bind-receipt-unloaded': () => verifyInviteReceiptScope('unload'),

  async 'bind-native'() {
    const run = runtime()
    const page = run.page('bind')
    await page.onShow()
    page.dispatch('onGenerateInvite')
    const old = run.native.modal[0]
    page.onHide()
    await page.onShow()
    page.dispatch('onGenerateInvite')
    assert.equal(run.native.modal.length, 2)
    await old.success({ confirm: true })
    old.complete()
    assert.equal(run.requests.filter(({ action }) => action === 'createPartnerInviteOnce').length, 0)
    page.dispatch('onGenerateInvite')
    assert.equal(run.native.modal.length, 2)
    await run.native.modal[1].success({ confirm: true })
    run.native.modal[1].complete()
    const card = page.onShareAppMessage()
    assert.equal(card.path, '/pages/home/home')
    await page.dispatch('onPrepareInvite')
    assert.equal(page.onShareAppMessage({ from: 'button', target: { dataset: { shareRevision: page.data.shareRevision } } }).path,
      `/pages/home/home?inviteToken=${inviteToken}`)
  },

  async 'home-retries-original-invite-without-network-event'() {
    for (const responseLost of [false, true]) {
      const run = runtime(null)
      const options = { inviteToken: 'fixture-original-invite' }
      const joined = {
        status: 'ready', openid: 'guest', role: 'B',
        couple: { ...original, memberB: { openid: 'guest', nickname: '乙' } },
      }
      let fail = true
      let joins = 0
      run.state.bootstrap = ({ inviteToken }) => {
        if (fail) {
          if (inviteToken && responseLost && !joins) joins++
          throw offline
        }
        if (inviteToken && !joins) joins++
        return joins ? joined : { status: 'needsInviteCode', openid: 'guest' }
      }
      run.launch({ path: 'pages/home/home', query: options })
      const home = run.page('home', options)
      await Promise.all([home.onLoad(options), home.onShow()])
      assert.equal(home.data.sessionError, true)
      assert.equal(home.data.sessionLoading, false)
      fail = false
      await Promise.all([home.dispatch('onRetrySession'), home.dispatch('onRetrySession')])
      assert.deepEqual({
        bootstraps: run.requests.filter(({ action }) => action === 'bootstrap').map(({ payload }) => payload.inviteToken),
        redirects: run.native.relaunch,
        joins,
        ready: home.data.ready,
        bound: home.data.bound,
      }, {
        bootstraps: [options.inviteToken, options.inviteToken], redirects: [], joins: 1, ready: true, bound: true,
      })
      assert.equal(home.data.sessionError, false)
    }
  },

  async 'setup-subpackage-and-home-preload'() {
    const { pages, subpackages, preloadRule } = JSON.parse(fs.readFileSync(path.join(root, 'app.json'), 'utf8'))
    assert.deepEqual(pages, ['pages/home/home', 'pages/moments/moments', 'pages/profile/profile'])
    assert.deepEqual(subpackages.filter(pkg => pkg.root === 'pages/setup'), [{ root: 'pages/setup', name: 'setup', pages: ['setup'] }])
    assert.deepEqual(preloadRule, {
      'pages/home/home': { network: 'wifi', packages: ['moment-detail', 'compose'] },
      'pages/moments/moments': { network: 'wifi', packages: ['moment-detail', 'compose', 'map'] },
      'pages/profile/profile': { network: 'wifi', packages: ['anniversaries', 'curated'] },
    })
    assert.equal(subpackages.find(pkg => pkg.root === 'cos-trial')?.independent, true)
  },

  async 'moments-and-detail-retry-setup-subpackage'() {
    for (const name of ['moments', 'moment-detail']) {
      for (const failure of ['fail', 'complete', 'throw']) {
        const run = runtime(null)
        const attempts = []
        const query = { id: 'old~?&', tag: 'travel', filters: JSON.stringify({ keyword: '风 & 海' }) }
        run.state.reLaunch = options => {
          attempts.push(options)
          if (failure === 'throw' && attempts.length === 1) throw Error('offline')
        }
        const detail = name === 'moment-detail'
        const app = run.launch({ path: `pages/${name}/${name}`, query: detail ? query : {} })
        const page = run.page(name, detail ? query : {})
        const showing = detail ? page.onLoad(query) : page.loadPage()
        await turn()
        assert.equal(attempts.length, 1, name + failure)
        if (failure !== 'throw') {
          const shared = app.redirectToSetup()
          assert.equal(attempts.length, 1)
          attempts[0][failure]({ errMsg: 'reLaunch:fail load subpackage' })
          assert.equal(await shared, 'failed')
        }
        await showing
        assert.equal(detail ? page.bootState : page.data.bootState, detail ? 'pending' : 'offline')
        assert.equal(page.data.loading, false)
        assert.ok(page.data.loadError)
        if (detail) page.options = { id: query.id }
        const dataset = detail ? { loadErrorRevision: page.data.loadErrorRevision } : { retryRevision: page.data.feedRetryRevision }
        const retry = () => page.dispatch('onRetry', { currentTarget: { dataset } })
        const retried = Promise.all([retry(), retry()])
        await turn()
        assert.equal(attempts.length, 2)
        attempts[0].fail()
        attempts[0].complete({ errMsg: 'reLaunch:fail stale' })
        const active = app.redirectToSetup()
        attempts[1].success()
        assert.equal(await active, 'success')
        await retried
        assert.deepEqual(run.native.relaunch, Array(2).fill('/pages/setup/setup'))
        assert.equal(detail ? page.bootState : page.data.bootState, 'redirecting')
        page.onUnload()
        if (!detail) continue
        const setup = run.page('setup')
        await setup.onLoad()
        setup.dispatch('onCodeInput', { detail: { value: 'OURS-VALID' } })
        await setup.dispatch('onSubmit')
        run.native.timer.shift()()
        const destination = new URL(run.native.relaunch.at(-1), 'https://fixture.invalid')
        assert.equal(destination.pathname, '/pages/moment-detail/moment-detail')
        assert.deepEqual(Object.fromEntries(destination.searchParams), query)
        assert.equal(run.requests.filter(row => row.action === 'redeemAccessCode').length, 1)
        setup.onUnload()
      }
    }
  },

  async 'cold-boot-and-page-share-synchronous-setup-result'() {
    for (const name of ['home', 'moments']) {
      for (const success of [false, true]) {
        const run = runtime(null)
        run.state.reLaunch = options => success ? options.success() : options.fail()
        const app = run.launch({ path: `pages/${name}/${name}` })
        const page = run.page(name)
        if (name === 'home') await Promise.all([page.onLoad({}), page.onShow()])
        else await page.loadPage()
        await app.waitEntryNavigation()
        assert.deepEqual(run.native.relaunch, ['/pages/setup/setup'], name + ' success=' + success)
        if (name === 'home') assert.equal(page.data.sessionError, !success)
        else assert.equal(page.data.bootState, success ? 'redirecting' : 'offline')
        page.onUnload()
      }
    }
  },

  async 'concurrent-pages-share-one-setup-attempt'() {
    const run = runtime(null)
    const attempts = []
    run.state.reLaunch = options => { attempts.push(options) }
    const app = run.launch({})
    const list = run.page('moments')
    const checking = list.loadPage()
    const query = { id: 'shared' }
    const detail = run.page('moment-detail', query)
    const opening = detail.onLoad(query)
    await turn()
    assert.equal(attempts.length, 1)
    assert.equal(app.redirectToSetup(), app.redirectToSetup())
    attempts[0].fail()
    await Promise.all([checking, opening])
    assert.equal(list.data.bootState, 'offline')
    assert.equal(detail.bootState, 'pending')
    assert.equal(list.checkingSession || list.data.loading || detail.data.loading, false)
    assert.ok(list.data.loadError && detail.data.loadError)
    assert.equal(attempts.length, 1)
    detail.onUnload()
    list.onUnload()
  },

  async 'stale-setup-failure-does-not-touch-new-page'() {
    const run = runtime(null)
    let attempt
    run.state.reLaunch = options => { attempt = options }
    const app = run.launch({})
    const page = run.page('moments')
    const showing = page.loadPage()
    await turn()
    const pending = app.redirectToSetup()
    page.onUnload()
    const home = run.page('home')
    attempt.fail()
    assert.equal(await pending, 'stale')
    await showing
    assert.equal(home.data.sessionError, false)
    home.onUnload()
  },

  async 'home-retries-failed-setup-relaunch'() {
    for (const coldStart of [true, false]) {
      const run = runtime(null)
      const homeUrl = 'pages/home/home'
      let failedNavigation
      run.state.reLaunch = options => { failedNavigation = options }
      let app
      let home
      if (coldStart) {
        app = run.launch({ path: homeUrl })
        home = run.page('home')
      } else {
        run.setServer(original)
        app = run.launch({ path: homeUrl })
        home = run.page('home')
        await Promise.all([home.onLoad({}), home.onShow()])
        assert.equal(home.data.ready, true)
        home.onHide()
        run.setServer(null)
        await app.onShow({ path: homeUrl })
      }
      const showing = coldStart ? Promise.all([home.onLoad({}), home.onShow()]) : home.onShow()
      await turn()
      assert.equal(failedNavigation?.url, '/pages/setup/setup')
      failedNavigation.fail()
      await showing
      assert.equal(home.data.sessionError, true)
      assert.equal(home.data.sessionLoading, false)
      assert.equal(home.data.ready, false)
      run.state.reLaunch = options => options.success()
      await Promise.all([home.dispatch('onRetrySession'), home.dispatch('onRetrySession')])
      assert.deepEqual(run.native.relaunch, ['/pages/setup/setup', '/pages/setup/setup'])
      assert.equal(home.data.sessionLoading, false)
      assert.equal(home.data.sessionError, false)
      await app.waitEntryNavigation()
      home.onUnload()
    }
  },

  async 'home-return'() {
    const run = runtime()
    const page = run.page('home')
    await page.onLoad({})
    await page.onShow()
    page.onHide()
    run.server().memberB = { openid: 'b', nickname: '乙', avatarUrl: '' }
    run.server().startDate = '2026-02-01'
    await page.onShow()
    assert.equal(page.data.bound, true)
    assert.equal(page.data.startDate, '2026-02-01')
    run.server().startDate = '2026-03-01'
    await page.onPullDownRefresh()
    assert.equal(page.data.startDate, '2026-03-01')
    run.server().startDate = '2026-04-01'
    await page.dispatch('onRetryRecent')
    assert.equal(page.data.startDate, '2026-04-01')
  },

  async 'setup-first-connection-recovery'() {
    const view = getCompiledViews()
    const render = view.$gwx(setupTemplate)
    const text = node => typeof node === 'string' ? node : node.children.map(text).join('')
    const controls = (page, handler) => nodes(render(page.data)).filter(node =>
      node.attr?.bindtap === handler || node.attr?.bindinput === handler)

    for (const scenario of ['ready', 'ready-with-invite', 'network', 'needsInviteCode', 'expired', 'rejected-invite']) {
      const run = runtime(null)
      const bound = scenario === 'ready' || scenario === 'ready-with-invite' || scenario === 'network'
      if (bound) run.setServer(original)
      let rejectFirst
      run.state.bootstrap = () => new Promise((_, reject) => { rejectFirst = reject })
      const withInvite = scenario === 'ready-with-invite' || scenario === 'rejected-invite'
      const app = run.launch(withInvite ? { query: { inviteToken: 'fixture-invite' } } : {})
      const page = run.page('setup')
      const loading = page.onLoad()
      page.onShow()
      assert.equal(controls(page, 'onSubmit').length, 0, '启动等待时隐藏激活入口')
      assert.equal(controls(page, 'onCodeInput').length, 0)
      assert.equal(controls(page, 'onRetryConnection').length, 0)
      assert.match(text(render(page.data)), /正在连接，请稍候/)
      page.dispatch('onCodeInput', { detail: { value: 'OURS-VALID' } })
      await page.dispatch('onSubmit')
      assert.equal(run.requests.length, 1)
      let resolveRetry
      const deferRetry = () => new Promise(resolve => { resolveRetry = resolve })
      if (scenario === 'rejected-invite') {
        run.state.bootstrap = deferRetry
        rejectFirst(new Error('邀请链接已过期'))
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(app.getSetupConnection(), 'connecting')
        assert.equal(controls(page, 'onRetryConnection').length, 0)
        assert.equal(controls(page, 'onCodeInput').length, 0)
        void app.onShow({ query: { inviteToken: 'fixture-invite' } })
      } else {
        rejectFirst(offline)
        await loading
        assert.equal(controls(page, 'onSubmit').length, 0, '首次查询失败时隐藏激活入口')
        const [retry] = controls(page, 'onRetryConnection')
        assert.equal(retry?.children[0], '重试连接')
        run.state.bootstrap = deferRetry
        if (scenario === 'network') {
          page.onHide()
          run.reconnect()
        } else {
          void page.dispatch(retry.attr.bindtap)
          assert.equal(controls(page, 'onRetryConnection').length, 0)
          void page.dispatch(retry.attr.bindtap)
        }
      }
      assert.deepEqual(run.requests.map(({ payload }) => payload.inviteToken), [
        withInvite ? 'fixture-invite' : '', scenario === 'ready-with-invite' ? 'fixture-invite' : '',
      ])
      resolveRetry(bound
        ? { status: 'ready', openid: 'a', couple: run.server() }
        : { status: scenario === 'expired' ? 'expired' : 'needsInviteCode', openid: 'a' })
      await app.waitBoot()
      await loading
      if (scenario === 'rejected-invite') {
        await app.onShow({ query: { inviteToken: 'fixture-invite' } })
        assert.equal(run.requests.length, 2)
        assert.equal(controls(page, 'onSubmit').length, 1)
      }
      if (scenario === 'network') {
        assert.equal(run.native.tab.length, 0)
        page.onShow()
      }
      const canActivate = scenario === 'needsInviteCode' || scenario === 'rejected-invite'
      assert.equal(controls(page, 'onCodeInput').length, Number(canActivate))
      const authorizationCheck = controls(page, 'onRetryConnection')
      assert.equal(authorizationCheck.length, Number(scenario === 'expired'))
      assert.deepEqual(run.native.tab.map(({ url }) => url), bound ? ['/pages/home/home'] : [])
      if (scenario === 'expired') {
        assert.match(text(render(page.data)), /空间暂未开启，稍后再试/)
        assert.equal(text(authorizationCheck[0]), '重新试试')
        run.state.bootstrap = () => ({ status: 'ready', openid: 'a', couple: original })
        await page.dispatch(authorizationCheck[0].attr.bindtap)
        assert.equal(page.data.activated, true)
        assert.equal(controls(page, 'onRetryConnection').length, 0)
        assert.deepEqual(run.native.tab.map(({ url }) => url), ['/pages/home/home'])
        assert.equal(run.requests.length, 3)
      }
      assert.equal(run.native.modal.filter(({ title }) => title === '无法加入空间').length, Number(scenario === 'rejected-invite'))
      assert.ok(run.requests.every(({ action }) => action === 'bootstrap'))
    }

    const cold = runtime(null)
    let finishSetupNavigation
    cold.state.reLaunch = ({ success }) => { finishSetupNavigation = success }
    cold.state.bootstrap = ({ inviteToken }) => {
      if (inviteToken) throw new Error('邀请链接已失效')
      return { status: 'needsInviteCode', openid: 'a' }
    }
    const coldApp = cold.launch({ path: 'pages/home/home', query: { inviteToken: 'cold-rejected' } })
    await coldApp.waitBoot()
    assert.deepEqual(cold.native.relaunch, ['/pages/setup/setup'])
    assert.deepEqual(cold.requests.map(({ payload }) => payload.inviteToken), ['cold-rejected', ''])
    assert.deepEqual(cold.native.modal, [], '页面导航结束前不展示拒邀提示')
    const coldSetup = cold.page('setup')
    finishSetupNavigation()
    await coldApp.waitEntryNavigation()
    await coldSetup.onLoad()
    assert.equal(controls(coldSetup, 'onCodeInput').length, 1)
    assert.deepEqual(cold.native.modal.map(({ title }) => title), ['无法加入空间'])

    const beforeMidnight = Date.parse('2026-11-20T15:59:59Z')
    const afterMidnight = beforeMidnight + 1000
    const renderProfile = view.$gwx(profileTemplate)
    const missingProfile = runtime(null)
    let rejectProfile
    missingProfile.state.bootstrap = () => new Promise((_, reject) => { rejectProfile = reject })
    const offlineProfile = missingProfile.page('profile')
    const checking = offlineProfile.onShow()
    await turn()
    assert.match(text(renderProfile(offlineProfile.data)), /正在加载资料/)
    assert.doesNotMatch(text(renderProfile(offlineProfile.data)), /待连接|0\s*天|邀请 TA/)
    rejectProfile(offline)
    await checking
    assert.match(text(renderProfile(offlineProfile.data)), /资料暂时离线/)
    assert.doesNotMatch(text(renderProfile(offlineProfile.data)), /待连接|0\s*天|邀请 TA/)
    assert.deepEqual(missingProfile.native.relaunch, [])
    offlineProfile.onUnload()

    const profileRun = runtime()
    profileRun.state.now = beforeMidnight
    const profile = profileRun.page('profile')
    const picker = (renderView, page) => nodes(renderView(page.data)).find(node => node.tag === 'wx-picker')
    await profile.onShow()
    assert.equal(picker(renderProfile, profile)?.attr.end, '2026-11-20')
    profileRun.state.offline = true
    await profile.dispatch('onRetryProfile')
    assert.match(text(renderProfile(profile.data)), /原昵称.*资料暂时离线/)
    const beforeDays = profile.data.days
    profileRun.state.now = afterMidnight
    profileRun.runPageTimer(1000)
    assert.equal(picker(renderProfile, profile)?.attr.end, '2026-11-21')
    assert.equal(profile.data.days, beforeDays + 1)
    profile.onHide()
    assert.equal(profileRun.pageTimers.size, 0)
    assert.equal(picker(renderProfile, profile)?.attr.value, original.startDate)

    const setupRun = runtime(null)
    setupRun.state.now = beforeMidnight
    let finishBoot
    setupRun.state.bootstrap = () => new Promise(resolve => { finishBoot = resolve })
    setupRun.launch({})
    const setup = setupRun.page('setup')
    const loading = setup.onLoad()
    setupRun.state.now = afterMidnight
    finishBoot({ status: 'needsInviteCode', openid: 'a' })
    await loading
    assert.equal(picker(render, setup)?.attr.end, '2026-11-21')
    assert.equal(picker(render, setup)?.attr.value, '2026-11-21')
    setup.dispatch('onPickDate', { detail: { value: '2026-11-20' } })
    setup.onShow()
    setupRun.state.now += 86400000
    setupRun.runPageTimer(86400000)
    assert.equal(picker(render, setup)?.attr.end, '2026-11-22')
    assert.equal(picker(render, setup)?.attr.value, '2026-11-20')
    setup.onUnload()
    assert.equal(setupRun.pageTimers.size, 0)
  },

  async 'setup-returns-to-shared-detail'() {
    const detailPath = 'pages/moment-detail/moment-detail'
    const query = { id: 'old~?&', tag: 'travel' }
    const nextId = 'next-moment'
    const moment = id => ({ id, authorRole: 'A', content: `正文 ${id}`, images: [], createdAt: 1767225600000 })
    const fixture = (action, { momentId, tag, filters, includeNeighbors }) => {
      switch (action) {
        case 'getMomentDetail': {
          const item = fixture('getMoment', { momentId })
          if (!item) return { moment: null }
          return { moment: item, comments: fixture('listCommentsPage', {}), likes: fixture('getMomentLikes', {}),
            ...(includeNeighbors && { neighbors: fixture('getMomentNeighbors', { momentId, tag: filters?.tag }) }) }
        }
        case 'getMoment': return [query.id, nextId].includes(momentId) ? moment(momentId) : null
        case 'listCommentsPage': return { items: [], nextCursor: null }
        case 'getMomentLikes': return { count: 0, likedByA: false }
        case 'getMomentNeighbors':
          assert.equal(tag, query.tag)
          return momentId === query.id
            ? { prevId: null, nextId, index: 1, total: 2 }
            : { prevId: query.id, nextId: null, index: 2, total: 2 }
        default: throw new Error(`Unexpected local detail action: ${action}`)
      }
    }
    for (const pageAlreadyOpened of [false, true]) {
      const run = runtime(null)
      run.state.detail = fixture
      const app = run.launch(pageAlreadyOpened ? {} : { path: detailPath, query })
      const entry = pageAlreadyOpened ? run.page('moment-detail', query) : null
      await Promise.all([app.waitBoot(), entry?.onLoad(query)])
      entry?.onUnload()
      assert.deepEqual(run.native.relaunch, ['/pages/setup/setup'])
      assert.deepEqual(run.native.modal, [])
      assert.deepEqual(run.requests.map(({ action }) => action), ['bootstrap'])

      const setup = run.page('setup')
      await setup.onLoad()
      assert.equal(setup.data.returnToDetail, true)
      setup.dispatch('onCodeInput', { detail: { value: 'OURS-VALID' } })
      await setup.dispatch('onSubmit')
      run.native.timer.shift()()
      const url = new URL(run.native.relaunch.at(-1), 'https://fixture.invalid')
      assert.equal(url.pathname, `/${detailPath}`)
      const resumedQuery = Object.fromEntries(url.searchParams)
      assert.deepEqual(resumedQuery, query)
      assert.deepEqual(run.native.tab, [])
      assert.deepEqual(run.native.toast, ['已激活空间'])

      // 模拟 reLaunch 创建新的详情页实例，使用原有会话与合成条目。
      const detail = run.page('moment-detail', resumedQuery)
      await detail.onLoad(resumedQuery)
      assert.equal(detail.data.item?.id, query.id)
      assert.equal(detail.data.loadError, '')
      assert.equal(detail.data.interactionError, '')
      const share = detail.onShareAppMessage({ from: 'menu' })
      assert.equal(share.path, `/${detailPath}?id=${encodeURIComponent(query.id)}`)
      await detail.goNeighbor('next')
      assert.equal(detail.data.item?.id, nextId)
      await detail.goNeighbor('prev')
      assert.equal(detail.data.item?.id, query.id)
      assert.equal(detail.data.interactionError, '')
      assert.deepEqual(run.native.modal, [])
    }

    const run = runtime(original)
    run.state.detail = fixture
    const missing = { id: 'deleted-moment' }
    run.launch({ path: detailPath, query: missing })
    const detail = run.page('moment-detail', missing)
    await detail.onLoad(missing)
    assert.equal(detail.data.found, false)
    assert.equal(detail.data.loadError, '')
    assert.deepEqual(run.native.relaunch, [])
    assert.deepEqual(run.native.modal, [])
  },

  async 'setup-recovers-from-detail-navigation-failure'() {
    const path = 'pages/moment-detail/moment-detail'
    const query = { id: 'shared?&', tag: 'travel', filters: '{"year":2026}' }
    const originalUrl = `/${path}?${new URLSearchParams(query).toString()}`
    for (const action of ['retry', 'home', 'switch-account']) {
      const run = runtime(null)
      const app = run.launch({ path, query })
      await app.waitBoot()
      const setup = run.page('setup')
      await setup.onLoad()
      run.state.reLaunch = options => options.fail({ errMsg: 'reLaunch:fail fixture' })
      setup.dispatch('onCodeInput', { detail: { value: 'OURS-VALID' } })
      await setup.dispatch('onSubmit')
      run.native.timer.shift()()
      assert.deepEqual(run.native.relaunch, ['/pages/setup/setup', originalUrl])
      assert.equal(setup.data.activated, true)
      assert.equal(setup.data.returnToDetail, true)
      assert.equal(run.native.toast.at(-1), '未能打开原回忆，请重试')
      assert.deepEqual(run.native.tab, [])

      if (action === 'switch-account') {
        run.state.bootstrap = () => ({
          status: 'ready', openid: 'b', role: 'A',
          couple: { ...original, id: 'other-space', memberA: { openid: 'b' } },
        })
        await app.runBoot()
        setup.dispatch('onFallbackHome')
        setup.onShow()
        assert.equal(setup.data.returnToDetail, false)
        assert.equal(setup.data.detailNavigationFailed, false)
        await setup.dispatch('onSubmit')
        assert.deepEqual(run.native.relaunch, ['/pages/setup/setup', originalUrl])
        assert.deepEqual(run.native.tab, [])
      } else if (action === 'home') {
        assert.equal(setup.data.detailNavigationFailed, true)
        setup.dispatch('onFallbackHome')
        const home = run.native.tab.at(-1)
        assert.equal(home.url, '/pages/home/home')
        home.fail({ errMsg: 'switchTab:fail fixture' })
        assert.equal(run.native.toast.at(-1), '未能进入首页，请重试')
        assert.equal(setup.data.returnToDetail, true)
        assert.deepEqual(run.native.relaunch, ['/pages/setup/setup', originalUrl])
      }

      if (action !== 'switch-account') {
        run.state.reLaunch = options => options.success?.()
        await setup.dispatch('onSubmit')
        assert.deepEqual(run.native.relaunch, ['/pages/setup/setup', originalUrl, originalUrl])
      }
      assert.equal(run.requests.filter(({ action }) => action === 'redeemAccessCode').length, 1)
    }
  },

  'setup-home-navigation-sync-throw': () => verifySetupNavigationRecovery('home'),
  'setup-detail-navigation-sync-throw': () => verifySetupNavigationRecovery('detail'),
  'setup-fallback-navigation-after-sync-throw': () => verifySetupNavigationRecovery('fallback'),

  'round161-setup-activation-receipt-visible': () => verifyActivationReceiptOnReturn(false),
  'round161-setup-activation-receipt-while-hidden': () => verifyActivationReceiptOnReturn(true),
  'round161-setup-activation-receipt-account': () => verifyActivationReceiptOnReturn(true, 'account'),
  'round161-setup-activation-receipt-space-roundtrip': () => verifyActivationReceiptOnReturn(true, 'space'),
  'round161-setup-activation-receipt-unloaded': () => verifyActivationReceiptOnReturn(true, 'unload'),
  'round161-setup-navigation-account': () => verifySetupNavigationScope('account'),
  'round161-setup-navigation-space-roundtrip': () => verifySetupNavigationScope('space'),
  'round161-setup-navigation-fail': () => verifyCompletedSetupNavigation('detail', 'fail'),
  'round161-setup-navigation-home-complete': () => verifyCompletedSetupNavigation('home', 'complete'),
  'round161-setup-navigation-detail-complete': () => verifyCompletedSetupNavigation('detail', 'complete'),
  'round161-setup-navigation-fallback-complete': () => verifyCompletedSetupNavigation('fallback', 'complete'),
  'round425-setup-home-complete-ok': () => verifyCompletedSetupNavigation('home', 'complete-ok'),
  'round425-setup-detail-complete-ok': () => verifyCompletedSetupNavigation('detail', 'complete-ok'),
  'round425-setup-fallback-complete-ok': () => verifyCompletedSetupNavigation('fallback', 'complete-ok'),

  async 'setup-discards-shared-detail-on-account-switch'() {
    const run = runtime(null)
    const app = run.launch({ path: 'pages/moment-detail/moment-detail', query: { id: 'old-moment' } })
    await app.waitBoot()
    const setup = run.page('setup')
    await setup.onLoad()
    assert.equal(setup.data.returnToDetail, true)

    run.state.bootstrap = () => ({
      status: 'ready', openid: 'b', role: 'A',
      couple: { ...original, id: 'other-space', memberA: { openid: 'b' } },
    })
    await app.runBoot()
    assert.deepEqual(run.native.relaunch, ['/pages/setup/setup'])
    assert.equal(run.native.tab.at(-1)?.url, '/pages/home/home')
    assert.equal(setup.data.returnToDetail, false)
    assert.deepEqual(run.native.modal, [])
  },

  async 'setup-activation-during-startup'() {
    const run = runtime(null)
    const app = run.launch({})
    const setup = run.page('setup')
    await setup.onLoad()
    setup.dispatch('onCodeInput', { detail: { value: 'OURS-VALID' } })
    const activation = setup.dispatch('onSubmit')
    let rejectStartup
    run.state.bootstrap = () => new Promise((_, reject) => { rejectStartup = reject })
    const startup = app.runBoot()
    run.reconnect()
    await activation
    assert.equal(setup.data.activated, true)
    run.native.timer.shift()()
    assert.equal(run.native.tab.at(-1).url, '/pages/home/home')
    setup.onUnload()

    const home = run.page('home')
    const loadingHome = home.onLoad({})
    const showingHome = home.onShow()
    await turn()
    assert.equal(home.data.ready, true)
    assert.equal(home.data.sessionLoading, false, '激活成功后，首页应在旧启动请求仍挂起时完成会话加载')
    assert.equal(home.data.recentLoaded, true)
    assert.deepEqual(run.requests.map(({ action }) => action), [
      'bootstrap', 'redeemAccessCode', 'bootstrap', 'listMoments', 'getNextAnniversary',
    ])

    rejectStartup(offline)
    await Promise.all([startup, loadingHome, showingHome])
    assert.equal(run.native.modal.length, 0)
    assert.equal(run.native.relaunch.length, 0)
    assert.equal(run.requests.filter(({ action }) => action === 'bootstrap').length, 2)
  },

  async 'setup-repeat'() {
    const run = runtime(null)
    const page = run.page('setup')
    await page.onLoad()
    page.dispatch('onCodeInput', { detail: { value: 'OURS-TEST-CODE' } })
    await page.dispatch('onSubmit')
    await page.dispatch('onSubmit')
    assert.equal(run.requests.filter(({ action }) => action === 'redeemAccessCode').length, 1)
    assert.equal(run.native.timer.length, 1)
    run.native.timer.shift()()
    await page.dispatch('onSubmit')
    assert.equal(run.native.tab.length, 1)
    run.native.tab[0].fail(new Error('fixture navigation failure'))
    await page.dispatch('onSubmit')
    assert.equal(run.requests.filter(({ action }) => action === 'redeemAccessCode').length, 1)
    assert.equal(run.native.tab.length, 2)
    assert.ok(run.native.tab.every(({ url }) => url === '/pages/home/home'))
  },

  async 'bind-offline-recovery'() {
    const run = runtime(null)
    const page = run.page('bind')
    run.state.offline = true
    await page.onShow()
    assert.equal(page.data.inviteLoading, false)
    assert.match(page.data.inviteError, /重试/)
    run.setServer(original)
    run.state.offline = false
    await page.dispatch('refreshInvite')
    assert.equal(page.data.inviteError, '')
    assert.equal(page.data.inviteAvailable, true)
  },

  async 'setup-avatar-retry'() {
    const run = runtime(null)
    const page = run.page('setup')
    await page.onLoad()
    let release
    const hold = new Promise(resolve => { release = resolve })
    run.state.beforeRedeem = () => hold
    run.state.uploadOffline = true
    page.dispatch('onCodeInput', { detail: { value: 'OURS-VALID' } })
    page.dispatch('onChooseAvatar', { detail: { avatarUrl: '/submitted.jpg' } })
    const submitting = page.dispatch('onSubmit')
    page.dispatch('onChooseAvatar', { detail: { avatarUrl: '/late.jpg' } })
    release()
    await submitting
    assert.equal(page.data.activated, true)
    assert.equal(page.data.avatarRetry, true)
    assert.match(page.data.statusMessage, /空间已激活.*头像保存失败/)
    assert.deepEqual(run.native.upload, ['/submitted.jpg'])
    assert.equal(run.native.timer.length, 0)
    run.state.uploadOffline = false
    await page.dispatch('onRetryAvatar')
    assert.equal(page.data.avatarRetry, false)
    assert.deepEqual(run.native.upload, ['/submitted.jpg', '/submitted.jpg'])
    assert.equal(run.requests.filter(({ action }) => action === 'redeemAccessCode').length, 1)
    await page.dispatch('onSubmit')
    assert.equal(run.native.tab.length, 1)
  },

  async 'setup-reuses-uploaded-avatar'() {
    const run = runtime(null)
    const page = run.page('setup')
    await page.onLoad()
    const path = '/selected.jpg'
    page.dispatch('onCodeInput', { detail: { value: 'OURS-VALID' } })
    page.dispatch('onChooseAvatar', { detail: { avatarUrl: path } })
    run.state.write = async () => { throw offline }
    await page.dispatch('onSubmit')
    assert.equal(page.data.activated, true)
    assert.equal(page.data.avatarRetry, true)
    assert.equal(page.data.avatarNeedsReselect, false)
    assert.deepEqual(run.native.upload, [path])

    page.onHide()
    run.missingFiles.add(path)
    page.onShow()
    assert.equal(page.data.avatarNeedsReselect, false)
    run.state.write = async () => {}
    await page.dispatch('onRetryAvatar')
    assert.equal(page.data.avatarRetry, false)
    assert.deepEqual(run.native.upload, [path])
    assert.deepEqual(run.requests.filter(({ action }) => action === 'updateProfile')
      .map(({ payload }) => payload.avatarUrl), ['cloud://new-avatar', 'cloud://new-avatar'])
    assert.equal(run.server().memberA.avatarUrl, 'cloud://new-avatar')
    assert.equal(run.requests.filter(({ action }) => action === 'redeemAccessCode').length, 1)
    page.onUnload()
  },

  async 'setup-defaults-empty-nickname'() {
    const run = runtime(null)
    const page = run.page('setup')
    await page.onLoad()
    page.dispatch('onCodeInput', { detail: { value: 'OURS-VALID' } })
    page.dispatch('onNicknameInput', { detail: { value: '  ' } })
    await page.dispatch('onSubmit')
    assert.equal(page.data.activated, true)
    assert.deepEqual(run.requests.map(({ action, payload }) => [action, payload.nickname]), [['redeemAccessCode', '你']])
    page.onUnload()
  },

  async 'setup-validates-nickname-and-receives-blur-only-autofill'() {
    const run = runtime(null)
    const page = run.page('setup')
    await page.onLoad()
    const render = () => nodes(getCompiledViews().$gwx(setupTemplate)(page.data))
    const input = () => render().find(node => node.tag === 'wx-input' && node.attr?.type === 'nickname')
    const submit = () => page.dispatch(setupButton(page, 'bindtap', 'onSubmit').attr.bindtap)
    const enterNickname = (binding, value) => page.dispatch(input().attr[binding], { detail: { value } })
    const validNickname = '🌱'.repeat(32)
    const longNickname = `${validNickname}我`
    assert.equal(Number(input().attr.maxlength), 128)
    page.dispatch('onCodeInput', { detail: { value: 'OURS-VALID' } })
    enterNickname('bindinput', longNickname)
    await submit()
    const error = page.data.submissionError
    assert.equal(error?.field, 'nickname')
    assert.equal(error?.message, '昵称无效，最多32个字')
    assert.deepEqual(run.requests, [])
    const errorRows = render().filter(node => node.children.some(child => child?.attr?.class === 'field__error'))
    assert.equal(errorRows.length, 1)
    assert.ok(errorRows[0].children.some(node => node.attr?.type === 'nickname'))
    enterNickname('bindblur', longNickname)
    assert.equal(page.data.submissionError, error)
    enterNickname('bindblur', ` ${validNickname} `)
    assert.equal(page.data.submissionError, null)
    await submit()
    assert.deepEqual(run.requests.map(({ action, payload }) => [action, payload.nickname]), [['redeemAccessCode', validNickname]])
    assert.equal(page.data.activated, true)
    page.onUnload()
  },

  async 'setup-server-nickname-error-does-not-recheck-activation'() {
    const message = '昵称无效，最多32个字'
    const run = runtime(null, async action => {
      assert.equal(action, 'redeemAccessCode')
      return { ok: false, error: message }
    })
    const page = run.page('setup')
    await page.onLoad()
    page.dispatch('onCodeInput', { detail: { value: 'OURS-VALID' } })
    await page.dispatch('onSubmit')
    assert.equal(page.data.submissionError?.field, 'nickname')
    assert.equal(page.data.submissionError?.message, message)
    assert.equal(page.uncertainError, null)
    assert.equal(page.data.submitting, false)
    assert.deepEqual(run.requests.map(({ action }) => action), ['redeemAccessCode'])
    page.onUnload()
  },

  async 'setup-reselect-reclaimed-avatar'() {
    for (const fileMissingBeforeUpload of [true, false]) {
      const run = runtime(null)
      const page = run.page('setup')
      await page.onLoad()
      page.dispatch('onCodeInput', { detail: { value: 'OURS-VALID' } })
      const originalPath = '/reclaimed.jpg'
      page.dispatch('onChooseAvatar', { detail: { avatarUrl: originalPath } })
      if (fileMissingBeforeUpload) run.missingFiles.add(originalPath)
      else run.state.uploadOffline = true
      await page.dispatch('onSubmit')
      assert.equal(page.data.activated, true)
      assert.equal(page.data.avatarRetry, true)
      assert.equal(page.data.avatarNeedsReselect, fileMissingBeforeUpload)
      page.onHide()
      run.missingFiles.add(originalPath)
      page.onShow()
      assert.equal(page.data.avatarNeedsReselect, true)
      assert.match(page.data.statusMessage, /已失效，请重新选择/)
      await page.dispatch('onRetryAvatar')
      const uploads = fileMissingBeforeUpload ? [] : [originalPath]
      assert.deepEqual(run.native.upload, uploads)

      let completeUpload
      run.state.profileUpload = request => { completeUpload = () => request.success({ fileID: 'cloud://replacement' }) }
      const save = page.dispatch('onChooseReplacementAvatar', { detail: { avatarUrl: '/replacement.jpg' } })
      await page.dispatch('onChooseReplacementAvatar', { detail: { avatarUrl: '/duplicate.jpg' } })
      page.onHide()
      completeUpload()
      await save
      assert.equal(page.data.submitting, true, '后台完成后等待回前台再更新 UI')
      page.onShow()
      assert.equal(page.data.submitting, false)
      assert.equal(page.data.avatarRetry, false)
      assert.equal(run.server().memberA.avatarUrl, 'cloud://replacement')
      assert.deepEqual(run.native.upload, [...uploads, '/replacement.jpg'])
      assert.equal(run.requests.filter(({ action }) => action === 'redeemAccessCode').length, 1)
      page.onUnload()
    }
  },

  async 'setup-form-lock'() {
    const run = runtime(null)
    const page = run.page('setup')
    await page.onLoad()
    const edit = (handler, value) => page.dispatch(handler, { detail: { value } })
    edit('onCodeInput', 'OURS-EXPIRED')
    edit('onNicknameInput', '初始昵称')
    edit('onPickDate', '2026-02-03')

    let release
    run.state.beforeRedeem = () => new Promise(resolve => { release = resolve })
    const pending = page.dispatch('onSubmit')
    assert.equal(page.data.submitting, true)
    edit('onCodeInput', 'OURS-VALID')
    edit('onNicknameInput', '修改昵称')
    edit('onPickDate', '2026-03-04')
    assert.equal(page.data.accessCode, 'OURS-EXPIRED', '提交期间保留正在兑换的邀请码')
    assert.equal(page.data.nickname, '初始昵称')
    assert.equal(page.data.startDate, '2026-02-03')
    await page.dispatch('onSubmit')
    assert.equal(run.requests.filter(({ action }) => action === 'redeemAccessCode').length, 1)
    release()
    await pending
    assert.equal(page.data.submissionError?.message, '邀请码已过期')
    assert.deepEqual(run.native.toast, [])
    assert.equal(page.data.submitting, false)

    run.state.beforeRedeem = undefined
    edit('onCodeInput', 'OURS-VALID')
    edit('onNicknameInput', '修改昵称')
    edit('onPickDate', '2026-03-04')
    await page.dispatch('onSubmit')
    assert.equal(page.data.activated, true)
    assert.equal(page.data.submitting, false)
    edit('onCodeInput', 'OURS-OTHER')
    edit('onNicknameInput', '迟到昵称')
    edit('onPickDate', '2026-04-05')
    assert.equal(page.data.accessCode, 'OURS-VALID')
    assert.equal(page.data.nickname, '修改昵称')
    assert.equal(page.data.startDate, '2026-03-04')
    const redemptions = run.requests.filter(({ action }) => action === 'redeemAccessCode')
    assert.equal(redemptions.length, 2)
    assert.equal(redemptions[1].payload.code, 'OURS-VALID')
    assert.equal(redemptions[1].payload.nickname, '修改昵称')
    assert.equal(redemptions[1].payload.startDate, '2026-03-04')

    const wxml = fs.readFileSync(path.join(root, 'pages/setup/setup.wxml'), 'utf8')
    assert.match(wxml.match(/<input[^>]*bindinput="onCodeInput"[^>]*>/)?.[0] ?? '',
      /disabled="\{\{submitting \|\| activated \|\| activationChecking\}\}"/)
    const controls = [
      /<button[^>]*bind:chooseavatar="onChooseAvatar"[^>]*>/,
      /<input[^>]*bindinput="onNicknameInput"[^>]*>/,
      /<picker[^>]*bindchange="onPickDate"[^>]*>/,
    ]
    for (const control of controls) {
      assert.match(wxml.match(control)?.[0] ?? '', /disabled="\{\{submitting \|\| activated\}\}"/)
    }
  },

  async 'setup-expired-recovery'() {
    const run = runtime(null)
    const page = run.page('setup')
    await page.onLoad()
    const edit = (handler, value) => page.dispatch(handler, { detail: { value } })
    const submit = () => page.dispatch('onSubmit')
    const message = () => page.data.submissionError?.message
    await submit()
    assert.equal(message(), '请输入邀请码')
    const render = getCompiledViews().$gwx(setupTemplate)
    const codeRow = nodes(render(page.data)).find(node => node.children.some(child => child?.attr?.bindinput === 'onCodeInput'))
    assert.equal(codeRow.children.find(child => child?.attr?.class === 'field__error')?.children.join(''), message())
    assert.equal(run.requests.length, 0)
    edit('onCodeInput', 'OURS-MISSING')
    assert.equal(page.data.submissionError, null)
    await submit()
    await turn()
    assert.equal(message(), '邀请码不存在')
    edit('onNicknameInput', '新昵称')
    edit('onPickDate', '2026-01-02')
    assert.equal(message(), '邀请码不存在')

    edit('onCodeInput', 'OURS-EXPIRED')
    await submit()
    assert.equal(message(), '邀请码已过期')
    assert.equal(page.data.submitting, false)
    assert.equal(run.native.timer.length, 0)
    assert.deepEqual(run.native.toast, [])
    page.onHide()
    page.onShow()
    await turn()
    assert.equal(message(), '邀请码已过期')
    assert.ok(run.requests.every(({ action }) => action === 'redeemAccessCode'))

    edit('onCodeInput', 'OURS-VALID')
    edit('onPickDate', '2099-01-01')
    await submit()
    assert.equal(message(), '开始日期不能晚于今天')
    edit('onCodeInput', 'OURS-OTHER')
    assert.equal(message(), '开始日期不能晚于今天')
    edit('onPickDate', '2026-01-03')
    assert.equal(page.data.submissionError, null)

    run.state.offline = true
    await submit()
    assert.equal(message(), '暂时无法连接，请稍后重试')
    edit('onCodeInput', 'OURS-VALID')
    assert.equal(message(), '暂时无法连接，请稍后重试')
    edit('onCodeInput', 'OURS-OTHER')
    assert.equal(page.data.submitting, false)
    run.state.offline = false
    await submit()
    assert.equal(page.data.submissionError, null)
    assert.equal(page.data.activated, true)
    assert.deepEqual(run.native.toast, ['已激活空间'])
    assert.equal(run.native.timer.length, 1)
  },

  async 'setup-lost-activation-recovery'() {
    for (const trigger of ['immediate', 'network', 'page', 'app', 'submit']) {
      const run = runtime(null)
      const app = run.launch({})
      const page = run.page('setup')
      await page.onLoad()
      run.state.afterRedeem = () => {
        run.state.offline = trigger !== 'immediate'
        throw offline
      }
      page.dispatch('onCodeInput', { detail: { value: 'OURS-VALID' } })
      await page.dispatch('onSubmit')
      assert.ok(run.server(), '兑换回包丢失前已建空间')
      if (trigger !== 'immediate') {
        assert.equal(page.data.submissionError?.message, '暂时无法连接，请稍后重试')
        await page.dispatch('onSubmit')
        assert.equal(run.requests.filter(({ action }) => action === 'redeemAccessCode').length, 1)
        run.state.offline = false
        if (trigger === 'network') run.reconnect()
        if (trigger === 'page') { page.onHide(); page.onShow() }
        if (trigger === 'app') app.onShow({})
        if (trigger === 'submit') await page.dispatch('onSubmit')
      }
      await turn()
      assert.equal(page.data.activated, true, trigger)
      assert.equal(page.data.submissionError, null, trigger)
      assert.equal(run.session().getSession().coupleId, run.server().id, trigger)
      assert.equal(run.native.tab.length, 1, trigger)
      assert.equal(run.requests.filter(({ action }) => action === 'redeemAccessCode').length, 1, trigger)
      assert.deepEqual(run.native.modal, [], trigger)
    }
  },

  'setup-recovery-changed-avatar': () => verifyRecoveredAvatar('changed'),
  'setup-recovery-first-avatar': () => verifyRecoveredAvatar('first'),
  'setup-recovery-unchanged-avatar': () => verifyRecoveredAvatar('unchanged'),
  'setup-recovery-avatar-safe-retry': () => verifyRecoveredAvatar('retry'),

  async 'setup-recovery-with-old-startup'() {
    const run = runtime(null)
    const app = run.launch({})
    const page = run.page('setup')
    await page.onLoad()
    run.state.afterRedeem = () => { throw offline }
    page.dispatch('onCodeInput', { detail: { value: 'OURS-VALID' } })
    const activation = page.dispatch('onSubmit')
    let releaseStartup
    run.state.bootstrap = () => new Promise(resolve => { releaseStartup = resolve })
    const oldBoot = app.runBoot()
    run.state.bootstrap = undefined
    await activation
    assert.equal(page.data.activated, true)
    assert.equal(run.native.tab.length, 1)
    const home = run.page('home')
    const openingHome = home.onLoad({})
    const showingHome = home.onShow()
    await turn()
    assert.equal(home.data.ready, true)
    assert.equal(home.data.sessionLoading, false)
    releaseStartup({ status: 'needsInviteCode', openid: 'a' })
    await Promise.all([oldBoot, openingHome, showingHome])
    assert.equal(run.session().getSession().status, 'ready')
    assert.deepEqual(run.native.relaunch, [])
    assert.deepEqual(run.native.modal, [])
  },

  async 'setup-account-switch'() {
    for (const phase of ['redemption', 'recovery', 'recovery-current-account', 'navigation']) {
      const run = runtime(null)
      run.launch({})
      const page = run.page('setup')
      await page.onLoad()
      const nextAccount = { status: 'ready', openid: 'b', couple: { ...original, id: 'other-space' } }
      let release
      if (phase === 'redemption') run.state.afterRedeem = () => new Promise(resolve => { release = resolve })
      if (phase === 'recovery' || phase === 'recovery-current-account') {
        run.state.afterRedeem = () => { throw offline }
        run.state.bootstrap = phase === 'recovery-current-account'
          ? () => nextAccount : () => new Promise(resolve => { release = resolve })
      }
      page.dispatch('onCodeInput', { detail: { value: 'OURS-VALID' } })
      if (phase !== 'navigation') chooseSetupAvatar(page, '/old-account.jpg')
      const submitting = page.dispatch('onSubmit')
      await turn()
      if (phase === 'recovery') {
        assert.equal(page.data.activationChecking, true)
        chooseSetupAvatar(page, '/old-account-recovery.jpg')
      }
      if (phase !== 'recovery-current-account') {
        run.state.bootstrap = () => nextAccount
        await run.session().syncSession(true)
      }
      release?.({ status: 'ready', openid: 'a', couple: run.server() })
      await submitting
      run.native.timer.shift()?.()
      page.onShow()
      assert.equal(page.data.activated, false, phase)
      assert.equal(page.data.submissionError, null, phase)
      assert.equal(run.session().getSession().openid, 'b', phase)
      assert.equal(run.session().getSession().coupleId, 'other-space', phase)
      assert.equal(page.data.avatarUrl, '', phase)
      assert.deepEqual(run.native.upload, [], phase)
      assert.equal(run.requests.filter(({ action }) => action === 'updateProfile').length, 0, phase)
      assert.equal(run.requests.filter(({ action }) => action === 'redeemAccessCode').length, 1, phase)
      assert.deepEqual(run.native.tab, [], phase)
    }
  },

  async 'setup-stale-response'() {
    const run = runtime(null)
    const page = run.page('setup')
    await page.onLoad()
    let release
    run.state.beforeRedeem = () => new Promise(resolve => { release = resolve })
    page.dispatch('onCodeInput', { detail: { value: 'OURS-EXPIRED' } })
    const rejection = page.dispatch('onSubmit')
    page.onHide()
    release()
    await rejection
    assert.equal(page.data.submissionError, null)
    assert.equal(page.data.submitting, true)
    assert.deepEqual(run.native.toast, [])
    page.onShow()
    assert.equal(page.data.submitting, false)
    assert.doesNotMatch(page.data.submissionError.message, /无法连接/)
    assert.match(page.data.submissionError.message, /邀请码已过期/)
    page.onHide()
    page.onShow()
    assert.equal(page.data.submissionError.message, '邀请码已过期')

    page.dispatch('onCodeInput', { detail: { value: 'OURS-VALID' } })
    assert.equal(page.data.submissionError, null)
    const success = page.dispatch('onSubmit')
    page.onHide()
    page.onShow()
    await page.dispatch('onSubmit')
    assert.equal(run.requests.length, 2)
    page.onHide()
    release()
    await success
    assert.equal(page.data.activated, false)
    assert.equal(run.native.timer.length, 0)
    page.onShow()
    assert.equal(page.data.activated, true)
    assert.equal(page.data.submitting, false)
    page.onHide()
    run.native.timer.shift()()
    assert.equal(run.native.tab.length, 0)
    page.onShow()
    assert.equal(run.native.tab.length, 1)

    const returning = runtime(null)
    const foreground = returning.page('setup')
    await foreground.onLoad()
    returning.state.beforeRedeem = () => new Promise(resolve => { release = resolve })
    foreground.dispatch('onCodeInput', { detail: { value: 'OURS-EXPIRED' } })
    const inFlight = foreground.dispatch('onSubmit')
    foreground.onHide()
    foreground.onShow()
    await foreground.dispatch('onSubmit')
    release()
    await inFlight
    assert.equal(foreground.data.submissionError.message, '邀请码已过期')
    assert.equal(returning.requests.filter(({ action }) => action === 'redeemAccessCode').length, 1)
    foreground.onUnload()

    const leaving = runtime(null)
    const unloaded = leaving.page('setup')
    await unloaded.onLoad()
    leaving.state.beforeRedeem = () => new Promise(resolve => { release = resolve })
    unloaded.dispatch('onCodeInput', { detail: { value: 'OURS-EXPIRED' } })
    const late = unloaded.dispatch('onSubmit')
    unloaded.onUnload()
    unloaded.setData = () => assert.fail('卸载后不能写入页面')
    release()
    await late
    assert.deepEqual(leaving.native.toast, [])
    assert.equal(leaving.native.tab.length, 0)
  },
}

async function main() {
  const selected = process.argv.slice(2)
  let passed = 0
  let failed = 0
  let skipped = 0
  for (const [name, verify] of Object.entries(cases)) {
    if (selected.length && !selected.includes(name)) {
      skipped++
      continue
    }
    try {
      await verify()
      passed++
      console.log(`PASS ${name}`)
    } catch (error) {
      failed++
      console.error(`FAIL ${name}`, error)
      process.exitCode = 1
    }
  }
  console.log(`SUMMARY ${passed} passed, ${failed} failed, ${skipped} skipped`)
}

module.exports = { runtime }
if (require.main === module) void main()
