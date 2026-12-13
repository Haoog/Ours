const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')
const { chooseComposeExit, discardDraft, exitBinding, mockComposeExitSheets, saveAndExit } = require('./compose-exit-fixture.cjs')

const root = path.join(__dirname, '../miniprogram')
const scripts = new Map()
const ready = { status: 'ready', coupleId: 'space', openid: 'member', role: 'A' }
const draft = { requestId: 'restored-request', content: '原草稿', tagSelected: 'daily', momentDate: '2026-02-01',
  location: '', locationFull: null, images: [], video: '', videoCover: '', livePhotos: [], voice: null }
const defer = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const flush = () => new Promise(resolve => setImmediate(resolve))

function scenario({ offline = false, saved, edit = false, cloud, disk, measure = false } = {}) {
  let session = offline ? null : ready
  let definition
  const { storage, files } = disk || { storage: new Map(), files: new Set() }
  const toasts = [], navigations = [], picks = [], modals = [], timers = [], writes = [], submissions = [], draftWrites = []
  const metrics = measure ? {
    draftReads: 0, draftWriteBytes: 0, accessChecks: 0, directoryReads: 0, mediaCopies: 0,
    setDataBytes: 0, contentPatches: 0, contentPatchBytes: 0, unchangedPatches: 0, unchangedPatchBytes: 0,
  } : null
  const controls = { syncs: 0, stale: 0, mediaLimit: 12, recorderCalls: 0, recordStarts: 0, momentContent: '原回忆' }
  const recorder = {
    onStart(callback) { controls.recordStarted = callback },
    onStop(callback) { controls.recordStopped = callback },
    onInterruptionBegin(callback) { controls.recordInterrupted = callback },
    onInterruptionEnd(callback) { controls.recordInterruptionEnded = callback },
    onError(callback) { controls.recordFailed = callback },
    start() { controls.recordStarts++ }, stop() { controls.recordStops = (controls.recordStops || 0) + 1 },
  }
  const api = {
    getSession: () => session,
    getVerifiedReadySession: () => controls.verifyDraftOwner ? session : null,
    requireSession() { assert.ok(session); return session },
    coupleId: () => api.requireSession().coupleId,
    captureCoupleWriteSession: () => ({ getCurrent: () => session }),
    async syncSession() {
      controls.syncs++
      if (controls.sessionResponse) session = await controls.sessionResponse
      if (!session) throw new Error('offline')
    },
  }
  const submit = (...args) => {
    submissions.push(args[0])
    return controls.submit?.(...args)
  }
  function navigate(destination, options, fails) {
    navigations.push(destination)
    if (controls.navigationCallbacks) return controls.navigationCallbacks(destination, options)
    const result = (async () => {
      if (controls.nativeNavigation) return controls.nativeNavigation(destination)
      if (fails) throw new Error(`${destination}: synthetic navigation failure`)
    })()
    if (!options?.success) return result
    void result.then(options.success, options.fail)
  }
  const wx = {
    get cloud() { return controls.mediaCloud || cloud },
    navigateTo: ({ url }) => navigations.push(url),
    getStorageInfoSync: () => ({ keys: [...storage.keys()] }),
    getStorageSync(key) {
      if (metrics && key.startsWith('OURS_DRAFT_V2_')) metrics.draftReads++
      if (controls.failDraftRead && key.startsWith('OURS_DRAFT_V2_')) throw new Error('synthetic draft read failure')
      return structuredClone(storage.get(key))
    },
    setStorageSync(key, value) {
      if (controls.failStorage) throw new Error('local storage full')
      storage.set(key, structuredClone(value))
      if (key.startsWith('OURS_DRAFT_V2_')) {
        draftWrites.push(key)
        if (metrics) metrics.draftWriteBytes += Buffer.byteLength(JSON.stringify(value), 'utf8')
      }
    },
    removeStorageSync(key) {
      if (controls.failDraftRemoval && key.startsWith('OURS_DRAFT_V2_')) throw new Error('synthetic draft removal failure')
      storage.delete(key)
    },
    env: { USER_DATA_PATH: '/data' },
    getFileSystemManager: () => ({
      accessSync(file) {
        if (metrics) metrics.accessChecks++
        if (!files.has(file)) throw new Error('missing file')
      },
      mkdirSync() {},
      copyFile(options) {
        if (metrics) metrics.mediaCopies++
        if (controls.copy) return controls.copy(options)
        if (!files.has(options.srcPath)) return options.fail(new Error('missing file'))
        files.add(options.destPath)
        options.success()
      },
      readdirSync() {
        if (metrics) metrics.directoryReads++
        return []
      },
      rmdirSync() {}, unlinkSync: file => files.delete(file),
    }),
    getRecorderManager() { controls.recorderCalls++; return recorder },
    get createInnerAudioContext() { return controls.createAudio },
    authorize(options) {
      if (controls.authorize) return controls.authorize(options)
      options.success()
    },
    getSystemInfoSync: () => ({ platform: 'ios' }),
    showToast: ({ title }) => toasts.push(title),
    showModal(modal) {
      modals.push(modal)
      controls.showModal?.(modal)
    },
    openSetting: options => controls.openSetting?.(options),
    chooseMedia: pick => picks.push(pick),
    previewImage(options) {
      const { current, urls } = options
      const previews = controls.previews ||= []
      previews.push(structuredClone({ current, urls }))
      if (controls.previewImage) controls.previewImage(options)
      else options.success?.({ errMsg: 'previewImage:ok' })
    },
    chooseLocation(pick) {
      controls.locationPicker = pick
      controls.chooseLocation?.(pick)
    },
    pageScrollTo(options) { (controls.scrolls ??= []).push(options) },
    setNavigationBarTitle() {},
    switchTab(options) { return navigate(options.url, options, controls.failNavigation) },
    navigateBack(options) { return navigate('back', options, controls.failBack) },
  }
  const mocks = {
    'app.ts': { getAppInstance: () => ({ waitBoot: async () => {}, globalData: {}, resolvePendingInvite: async () => undefined, redirectToSetup: () => navigations.push('setup') }) },
    'services/theme.ts': {
      getThemeStyle: () => '', syncTheme() {}, getThemeId: () => 'default', applyThemeChrome() {},
      THEME_OPTIONS: [{ id: 'default', label: '主题' }],
    },
    'services/moments-list-state.ts': { markMomentsListStale() { controls.stale++ } },
    'services/moments-feed-cache.ts': { feedCacheKey() {}, prefetchMomentsFeed() {} },
  }
  if (!cloud) {
    mocks['services/session.ts'] = api
    mocks['services/store.ts'] = {
      getIdentity: () => api.requireSession(),
      getCouple: () => ({ startDate: controls.startDate || '2020-01-01', quota: { maxMediaPerMoment: controls.mediaLimit } }),
      async getMoment() {
        if (controls.readMoment) return controls.readMoment()
        return { authorRole: 'A', content: controls.momentContent, momentDate: '2026-02-01', images: controls.momentImages }
      },
    }
    mocks['pages/compose/compose-store.ts'] = {
      addMoment: submit, updateMoment: submit, clearMomentVideoEdit() {},
      cancelMomentUpload() { controls.uploadCancels = (controls.uploadCancels || 0) + 1 },
    }
  }
  const context = vm.createContext({ wx, Error, console, Page: page => { definition = page },
    getCurrentPages: () => controls.pages || [],
    setTimeout(callback, delay) { timers.push({ callback, delay }); return timers.length },
    clearTimeout(id) { if (timers[id - 1]) timers[id - 1].callback = null },
    setInterval: () => 1, clearInterval() {},
  })
  const modules = new Map()
  function load(file) {
    if (mocks[file]) return mocks[file]
    if (modules.has(file)) return modules.get(file)
    if (!scripts.has(file)) {
      const { outputText } = ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
      })
      scripts.set(file, new vm.Script(`(function(exports, require) {\n${outputText}\n})`, { filename: file }))
    }
    const exports = {}
    modules.set(file, exports)
    scripts.get(file).runInContext(context)(exports, id => load(path.join(path.dirname(file), `${id}.ts`)))
    return exports
  }
  if (saved) storage.set('OURS_DRAFT_V2_space_A_new', structuredClone(saved))
  load('pages/compose/compose.ts')
  const compose = definition
  const nativePromise = vm.runInContext('Promise', context)
  const createPage = (source = compose) => {
    const page = {
      ...source,
      data: structuredClone(source.data),
      setData(values, done) {
        writes.push({ unloaded: this.unloaded })
        if (metrics) {
          const bytes = Buffer.byteLength(JSON.stringify(values), 'utf8')
          metrics.setDataBytes += bytes
          if (Object.hasOwn(values, 'content')) {
            metrics.contentPatches++
            metrics.contentPatchBytes += bytes
          }
          if (Object.entries(values).every(([key, value]) => Object.is(value, this.data[key]))) {
            metrics.unchangedPatches++
            metrics.unchangedPatchBytes += bytes
          }
        }
        Object.assign(this.data, values)
        done?.()
      },
    }
    mockComposeExitSheets(page, wx, nativePromise)
    return page
  }
  const page = createPage()
  return { page, createPage, wx, storage, files, toasts, navigations, picks, modals, timers, writes, submissions, draftWrites, controls, metrics,
    load,
    loadPage(name) {
      load(`pages/${name}/${name}.ts`)
      return createPage(definition)
    },
    get online() { return !!session }, set online(value) { session = value ? ready : null },
    readDraft: load('services/compose-draft.ts').readComposeDraft,
    async open(options = edit ? { id: 'edit-id' } : {}) {
      const opening = page.onLoad(options)
      page.onShow()
      await opening
    },
  }
}

const input = (page, value) => page.onContentInput({ detail: { value } })
const pickImage = { tempFiles: [{ fileType: 'image', tempFilePath: '/picked.jpg' }] }

function renderDateScenario() {
  const devTools = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
  const platform = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }[process.platform]
  const compiler = process.env.WXML_COMPILER || (fs.existsSync(devTools) ? devTools :
    require.resolve(`miniprogram-compiler/bin/${platform}`))
  const templates = ['home', 'compose', 'profile'].map(name => `pages/${name}/${name}.wxml`)
  const context = vm.createContext({ window: {}, console })
  vm.runInContext(execFileSync(compiler, ['-d', '-cc', '0', ...templates], { cwd: root, encoding: 'utf8' }), context)
  return templates.map(template => context.$gwx(template))
}

const nodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : []
const text = node => typeof node === 'string' ? node : node.children.map(text).join('')
const byBinding = (render, page, binding) => {
  const rendered = nodes(render(page.data))
  return rendered.find(node => node.attr?.bindtap === binding) ??
    rendered.find(({ attr }) => attr && Object.values(attr).includes(binding))
}
test('发布页懒加载失败和超时保留草稿预览降级，重试拒绝旧回调', async () => {
  const h = scenario()
  const { page, wx, timers } = h
  const [, render] = renderDateScenario()
  const listeners = new Set()
  wx.onLazyLoadError = callback => listeners.add(callback)
  wx.offLazyLoadError = callback => listeners.delete(callback)
  const evt = (revision, kind) => ({ currentTarget: { dataset: { revision, kind } } })
  const retry = () => byBinding(render, page, 'onRetryMediaMount')
  await h.open()
  assert.equal(listeners.size, 0)
  page.setData({ voice: { path: '/voice.mp3', duration: 4 }, livePhotos: [{ id: 'photo', cover: '/still.jpg', video: '/live.mp4' }] })
  page.syncMediaMount()
  const firstError = [...listeners][0]
  const attempted = page.data.mediaMountRevision
  firstError({ type: 'subpackage', subpackage: { name: 'map' } })
  assert.equal(page.data.voiceMountState, 'loading')
  firstError({ type: 'subpackage', subpackage: { root: 'pages/moment-detail' } })
  assert.equal(page.data.voiceMountState, 'failed')
  assert.equal(page.data.liveMountState, 'failed')
  assert.equal(listeners.size, 0)
  assert.equal(byBinding(render, page, 'onToggleVoicePreview').attr['data-source'], 'original')
  assert.match(text(render(page.data)), /部分媒体预览暂时不可用，可以继续编辑/)
  assert.ok(retry())
  page.onRetryMediaMount(evt(attempted))
  firstError({ type: 'subpackage', subpackage: 'moment-detail' })
  page.onMediaMountReady(evt(attempted, 'live'))
  assert.equal(page.data.liveMountState, 'loading')
  const revision = page.data.mediaMountRevision
  const voiceTimer = timers[page.mediaMountTimers.voice - 1]
  assert.equal(voiceTimer.delay, 8000)
  voiceTimer.callback()
  assert.equal(page.data.voiceMountState, 'failed')
  page.onRetryMediaMount(evt(revision))
  const resumed = page.data.mediaMountRevision
  page.onMediaMountReady(evt(resumed, 'voice'))
  const hiddenTimer = timers[page.mediaMountTimers.live - 1].callback
  page.onHide()
  assert.equal(listeners.size, 0)
  hiddenTimer()
  assert.equal(page.data.liveMountState, 'loading')
  await page.onShow()
  hiddenTimer()
  assert.equal(page.data.liveMountState, 'loading')
  page.onMediaMountReady(evt(revision, 'live'))
  assert.equal(page.data.liveMountState, 'ready')
  assert.equal(retry(), undefined)
  assert.equal(listeners.size, 0)
  page.onUnload()
})

test('M1-B 封存中的胶囊隐藏预览并拒绝旧事件修改回忆日期', async () => {
  const h = scenario({ edit: true })
  h.controls.readMoment = async () => ({ id: 'edit-id', authorRole: 'A', content: '', images: [],
    capsuleLocked: true, capsuleDaysLeft: 5, unlockDate: '2099-01-06', momentDate: '2026-02-01' })
  const [, renderCompose] = renderDateScenario()
  await h.open()
  const { page } = h
  assert.equal(page.data.editingLockedCapsule, true)
  assert.equal(page.data.canPost, true)
  assert.equal(byBinding(renderCompose, page, 'onOpenDraftPreview'), undefined)
  const originalDate = page.data.momentDate
  const event = { detail: { value: '2026-02-02' }, currentTarget: { dataset: {
    area: 'editor', revision: page.data.datePickerRevision, recovery: page.data.draftRecoveryVersion,
  } } }
  page.onOpenDraftPreview(event)
  page.onPickMomentDate(event)
  page.onPickQuickDate(event)
  page.onUseAllowedMomentDate()
  assert.equal(page.data.draftPreviewOpen, false)
  assert.equal(page.canChangeMomentDate(), false)
  assert.equal(page.data.momentDate, originalDate)
  assert.equal(page.data.unlockDate, '2099-01-06')
  page.onHide()
  page.onShow()
  assert.equal(byBinding(renderCompose, page, 'onOpenDraftPreview'), undefined)
  page.onUnload()
})

const videoEntry = page => page.data.editing || page.data.video ? 'onPickVideo' : 'onPickAlbum'

for (const entry of ['publish', 'edit']) {
  for (const cancelBeforeHide of [false, true]) {
    test(`round 101 ${entry} upload ${cancelBeforeHide ? 'cancel receipt' : 'late cancel tap'}`, async () => {
      const [, render] = renderDateScenario()
      const h = scenario({ edit: entry === 'edit' })
      const { page, controls } = h
      const upload = defer()
      controls.submit = () => upload.promise
      await h.open()
      input(page, '保留上传草稿')
      const saving = page[byBinding(render, page, 'onSubmit').attr.bindtap]()
      try {
        await flush()
        assert.equal(h.submissions.length, 1)
        const cancel = byBinding(render, page, 'onCancelUpload')
        if (cancelBeforeHide) dispatchCompose(page, cancel, 'bindtap')
        page.onHide()
        if (!cancelBeforeHide) {
          dispatchCompose(page, cancel, 'bindtap')
          assert.equal(controls.uploadCancels || 0, 0)
          assert.equal(page.data.canCancelUpload, true)
          await page.onShow()
          dispatchCompose(page, byBinding(render, page, 'onCancelUpload'), 'bindtap')
          page.onHide()
        }
        assert.equal(controls.uploadCancels, 1)
      } finally {
        upload.reject(new Error('synthetic upload cancelled'))
        await saving
      }
      assert.equal(h.toasts.filter(title => title === '已取消上传').length, 0)
      assert.deepEqual(h.navigations, [])
      await page.onShow()
      assert.equal(page.data.posting, false)
      assert.equal(page.data.content, '保留上传草稿')
      assert.equal(byBinding(render, page, 'onSubmit').attr.disabled, false)
    })
  }
}

for (const entry of ['publish', 'edit']) {
  test(`round 102 ${entry} discards the first upload's delayed cancel tap during a retry`, async () => {
    const [, render] = renderDateScenario()
    const h = scenario({ edit: entry === 'edit' })
    const { page, controls } = h
    const uploads = []
    controls.submit = (...args) => {
      const progress = entry === 'edit' ? args[3].onProgress : args[1]
      const receipt = defer()
      uploads.push({ receipt, progress })
      return receipt.promise
    }
    const node = binding => byBinding(render, page, binding)
    const visible = () => text(render(page.data))
    const tap = control => dispatchCompose(page, control, 'bindtap')
    await h.open()
    input(page, '重试时保留这份草稿')
    const first = tap(node('onSubmit'))
    await flush()
    uploads[0].progress(30, '上传附件')
    assert.match(visible(), /30%/)
    const oldCancel = node('onCancelUpload')
    tap(oldCancel)
    assert.equal(controls.uploadCancels, 1)
    page.onHide()
    uploads[0].receipt.reject(new Error('synthetic abort receipt'))
    await first
    await page.onShow()
    assert.equal(h.toasts.filter(title => title === '已取消上传').length, 0)
    assert.doesNotMatch(visible(), /30%/)

    const retry = tap(node('onSubmit'))
    try {
      await flush()
      assert.equal(uploads.length, 2)
      uploads[1].progress(45, '重新上传附件')
      page.onHide()
      uploads[1].progress(65, '重新上传附件')
      await page.onShow()
      assert.match(visible(), /65%/)
      tap(oldCancel)
      assert.equal(controls.uploadCancels, 1, 'the old button must not cancel the second upload')
      assert.match(visible(), /65%/)
      tap(node('onCancelUpload'))
      assert.equal(controls.uploadCancels, 2)
      uploads[1].progress(90, '正在上传')
      assert.match(visible(), /正在取消/)
      assert.doesNotMatch(visible(), /90%/)
    } finally {
      uploads[1]?.receipt.reject(new Error('synthetic retry abort receipt'))
      await retry
    }
    assert.equal(h.toasts.filter(title => title === '已取消上传').length, 1)
    assert.deepEqual(h.navigations, [])
    assert.equal(page.data.content, '重试时保留这份草稿')
    assert.equal(node('onSubmit').attr.disabled, false)
  })
}

for (const entry of ['publish', 'edit']) {
  test(`round 103 ${entry} renders the write phase after returning from the background`, async () => {
    const [, render] = renderDateScenario()
    const editing = entry === 'edit'
    const h = scenario({ edit: editing })
    const { page, controls } = h
    const attempts = []
    controls.submit = (...args) => {
      const result = defer()
      const progress = editing ? args[3].onProgress : args[1]
      const sending = editing ? args[3].onSending : () => args[2]('sending', 'synthetic-media-receipt')
      attempts.push({ result, progress, sending })
      return result.promise
    }
    const node = binding => byBinding(render, page, binding)
    const tap = control => dispatchCompose(page, control, 'bindtap')
    const visible = () => text(render(page.data))
    const expectWriting = () => {
      assert.match(visible(), editing ? /正在保存修改/ : /正在保存记录/)
      assert.doesNotMatch(visible(), /\d+%/)
      assert.equal(node('onCancelUpload'), undefined)
    }

    await h.open()
    input(page, '写入失败后保留的草稿')
    const saving = tap(node('onSubmit'))
    await flush()
    const [first] = attempts
    try {
      first.progress(45, '上传附件')
      assert.match(visible(), /上传附件45%/)
      const cancel = node('onCancelUpload')
      page.onHide()
      first.progress(65, '上传附件')
      assert.match(visible(), /上传附件65%/)
      if (!editing) first.progress(98, '保存记录…')
      first.sending()
      if (!editing) {
        assert.equal(h.readDraft().pendingResult, true)
        assert.deepEqual([...h.readDraft().pendingMediaReceipts], ['synthetic-media-receipt'])
      }
      await page.onShow()
      tap(cancel)
      assert.equal(controls.uploadCancels || 0, 0)
      expectWriting()
      first.progress(100, '完成')
      expectWriting()
    } finally {
      first.result.reject(new Error('合成写入回执失败'))
      await saving
    }
    assert.match(visible(), /合成写入回执失败/)
    assert.equal(h.readDraft(editing ? 'edit-id' : undefined).content, '写入失败后保留的草稿')
    assert.equal(text(node('onSubmit')).trim(), editing ? '保存' : '查询保存结果')
    const retry = tap(node('onSubmit'))
    await flush()
    const second = attempts[1]
    try {
      second.progress(25, '重试上传附件')
      assert.match(visible(), /重试上传附件25%/)
      first.progress(90, '迟到的旧上传进度')
      assert.match(visible(), /重试上传附件25%/)
      tap(node('onCancelUpload'))
      assert.equal(controls.uploadCancels, 1)
      second.progress(95, '迟到的取消前进度')
      assert.match(visible(), /正在取消/)
      assert.doesNotMatch(visible(), /\d+%/)
    } finally {
      second.result.reject(new Error('合成取消回执'))
      await retry
    }
    assert.equal(h.toasts.at(-1), editing ? '已取消上传' : '已取消确认')
    assert.equal(h.readDraft(editing ? 'edit-id' : undefined).content, '写入失败后保留的草稿')
    assert.deepEqual(h.navigations, [])
  })
}

test('round 103 publish keeps receipt lookup and validation distinct from upload progress', async () => {
  const [, render] = renderDateScenario()
  const lookups = []
  let validations = 0
  const validation = defer()
  const unexpected = []
  const ok = data => ({ result: { ok: true, data } })
  const fail = error => ({ result: { ok: false, error } })
  const h = scenario({ saved: { ...draft, pendingResult: true }, cloud: { async callFunction({ data: { action, payload } }) {
    if (action === 'bootstrap') return ok({ ...ready, couple: { id: ready.coupleId, startDate: '2020-01-01',
      memberA: { openid: ready.openid, nickname: '我' } } })
    if (action === 'getPublishedMoment') {
      const lookup = defer()
      lookups.push({ requestId: payload.requestId, ...lookup })
      return lookup.promise
    }
    if (action === 'validateMoment') { validations++; return validation.promise }
    if (action === 'runMediaCleanup') return ok(null)
    unexpected.push(action)
    return fail('unexpected synthetic request')
  } } })
  const { page } = h
  const node = binding => byBinding(render, page, binding)
  const tap = binding => dispatchCompose(page, node(binding), 'bindtap')
  const visible = () => text(render(page.data))
  await h.load('services/session.ts').bootstrapSession()
  await h.open()
  assert.equal(text(node('onSubmit')).trim(), '查询保存结果')

  const failing = tap('onSubmit')
  await flush()
  assert.match(visible(), /正在确认发布结果/)
  assert.doesNotMatch(visible(), /\d+%/)
  lookups[0].resolve(fail('合成回执查询失败'))
  await failing
  assert.match(visible(), /合成回执查询失败/)
  assert.equal(h.readDraft().pendingResult, true)
  assert.equal(text(node('onSubmit')).trim(), '查询保存结果')

  const cancelling = tap('onSubmit')
  await flush()
  tap('onCancelUpload')
  assert.match(visible(), /正在取消/)
  lookups[1].resolve(ok(null))
  await cancelling
  assert.equal(h.toasts.at(-1), '已取消确认')
  assert.equal(h.readDraft().pendingResult, true)

  const absent = tap('onSubmit')
  await flush()
  lookups[2].resolve(ok(null))
  await absent
  assert.equal(validations, 0)
  assert.deepEqual(unexpected, [])
  assert.equal(h.readDraft().pendingResult, true)
  assert.equal(text(node('onRetryOriginalPublish')).trim(), '重新提交这份回忆')
  const retry = tap('onRetryOriginalPublish')
  await flush()
  lookups[3].resolve(ok(null))
  await flush()
  try {
    assert.equal(validations, 1)
    assert.match(visible(), /正在检查保存条件/)
    assert.doesNotMatch(visible(), /\d+%/)
    assert.ok(node('onCancelUpload'))
  } finally {
    validation.resolve(fail('合成保存条件检查失败'))
    await retry
  }
  assert.equal(text(node('onSubmit')).trim(), '查询保存结果')
  const found = tap('onSubmit')
  await flush()
  lookups[4].resolve(ok({ id: 'synthetic-published', content: draft.content, tag: draft.tagSelected,
    momentDate: draft.momentDate, location: null, images: [] }))
  await found
  assert.match(visible(), /已保存/)
  assert.equal(h.readDraft(), null)
  assert.deepEqual(lookups.map(({ requestId }) => requestId), Array(5).fill(draft.requestId))
  assert.equal(validations, 1)
  assert.deepEqual(unexpected, [])
})

for (const beforeCopy of [true, false]) {
  test(`round 102 publish cancellation ${beforeCopy ? 'during draft copy' : 'after draft copy'} does not wait for a slow foreground refresh`, async () => {
    const [, render] = renderDateScenario()
    const h = scenario()
    const { page, controls } = h
    const refresh = defer()
    const node = binding => byBinding(render, page, binding)
    const tap = control => dispatchCompose(page, control, 'bindtap')
    const visible = () => text(render(page.data))
    await h.open()
    page.onHide()
    controls.sessionResponse = refresh.promise
    const returning = page.onShow()
    input(page, '取消后仍保留这份草稿')
    page.setData({ images: ['/picked.jpg'] })
    h.files.add('/picked.jpg')
    const copies = []
    controls.copy = copy => copies.push(copy)
    const saving = tap(node('onSubmit'))
    try {
      await flush()
      assert.equal(copies.length, 1)
      if (beforeCopy) {
        tap(node('onCancelUpload'))
        assert.match(visible(), /正在取消/)
      }
      h.files.add(copies[0].destPath)
      copies[0].success()
      await flush()
      if (!beforeCopy) {
        assert.match(visible(), /正在检查保存条件/)
        tap(node('onCancelUpload'))
        await flush()
      }
      assert.doesNotMatch(visible(), /正在检查保存条件/)
      assert.equal(node('onSubmit').attr.disabled, false, 'cancel completes while foreground refresh is still pending')
      assert.equal(h.submissions.length, 0)
      assert.equal(h.readDraft().content, '取消后仍保留这份草稿')
      assert.equal(h.toasts.filter(title => title === '已取消上传').length, 1)
    } finally {
      refresh.resolve(ready)
      await Promise.all([returning, saving])
    }
    assert.equal(h.submissions.length, 0, 'the late refresh cannot resume the cancelled upload')
    assert.equal(node('onCancelUpload'), undefined)
  })
}

function syntheticDateSpace(startDate) {
  const couple = { _id: 'space-258', startDate, usageVersion: 4, usage: { momentCount: 0, mediaItems: 0, storageBytes: 0 },
    memberA: { openid: 'synthetic-a', nickname: '甲' }, memberB: { openid: 'synthetic-b', nickname: '乙' } }
  const records = new Map()
  const couples = new Map([[couple._id, couple]])
  const collections = { couples, moments: records }
  const db = {
    command: { or: conditions => conditions, set: value => value },
    collection(name) {
      const docs = collections[name]
      assert.ok(docs, name)
      return {
        where(conditions) {
          const matching = [...docs.values()].filter(doc => conditions.some(condition =>
            Object.entries(condition).every(([key, value]) => key.split('.').reduce((obj, part) => obj?.[part], doc) === value)))
          return { limit: count => ({ get: async () => ({ data: structuredClone(matching.slice(0, count)) }) }) }
        },
        doc(id) {
          return {
            get: async () => ({ data: structuredClone(docs.get(id)) }),
            async set({ data }) { docs.set(id, { _id: id, ...structuredClone(data) }) },
            async update({ data }) {
              for (const [key, value] of Object.entries(data)) {
                const [field, nested] = key.split('.')
                const doc = docs.get(id)
                if (nested) doc[field][nested] = structuredClone(value)
                else doc[field] = structuredClone(value)
              }
            },
          }
        },
      }
    },
  }
  let transaction = Promise.resolve()
  db.runTransaction = run => {
    const result = transaction.then(() => run(db))
    transaction = result.catch(() => {})
    return result
  }
  const source = fs.readFileSync(path.join(root, '../cloudfunctions/ours/index.js'), 'utf8')
  const server = vm.runInThisContext(`(function (exports, require) {\n${source}\n})`, { filename: 'cloudfunctions/ours/index.js' })
  const requests = []
  function client(role) {
    const openid = couple[`member${role}`].openid
    const exports = {}
    server(exports, id => id === 'wx-server-sdk' ? {
      init() {}, database: () => db, getWXContext: () => ({ OPENID: openid }),
      openapi: { security: { msgSecCheck: async () => ({ result: { suggest: 'pass' } }) } },
    } : require(id))
    const network = { bootstrap: async () => {} }
    const runtime = scenario({ cloud: { async callFunction({ data }) {
      const request = { role, action: data.action, payload: structuredClone(data.payload) }
      requests.push(request)
      const bootstrap = data.action === 'bootstrap'
      if (bootstrap) await network.bootstrap()
      const result = await exports.main(data)
      if (bootstrap && result.ok && network.sessionOpenid) result.data.openid = network.sessionOpenid
      request.result = result
      return { result: network.afterCall ? await network.afterCall(data.action, result) : result }
    } } })
    return { ...runtime, network, session: runtime.load('services/session.ts') }
  }
  return { couple, records, requests, client, moveToSpace(id) {
    couples.delete(couple._id)
    couples.set(id, { ...couple, _id: id })
  } }
}

test('首页便签簿固定输入框保留受控文字和键盘间距', () => {
  const [renderHome] = renderDateScenario()
  const home = scenario().loadPage('home')
  home.setData({ ready: true, bound: true, deskOpen: true, deskInput: '试写便签' })
  const field = byBinding(renderHome, home, 'onDeskInput')
  assert.equal(field.tag, 'wx-textarea')
  assert.equal(field.attr.fixed, true)
  assert.equal(field.attr.value, '试写便签')
  assert.equal(field.attr.cursorSpacing, '36')
})

for (const failedForeground of [false, true]) {
  test(`#258 partner saves a later start date while home composer is hidden (${failedForeground ? 'failed refresh' : 'slow refresh'})`, async () => {
    const [renderHome, renderCompose, renderProfile] = renderDateScenario()
    const initial = '2024-01-01', selected = '2024-02-02', later = '2024-03-03', body = '甲的合成草稿'
    const server = syntheticDateSpace(initial)
    const a = server.client('A'), b = server.client('B')
    await a.session.bootstrapSession()
    const home = a.loadPage('home')
    home.setData({ ready: true, recentLoaded: true, hasRecent: false })
    const record = byBinding(renderHome, home, 'onTapCompose')
    assert.equal(record.attr.actionText, '记第一条回忆')
    dispatchCompose(home, record, 'bind:action')
    assert.deepEqual(a.navigations, ['/pages/compose/compose'])
    await a.open()
    const page = a.page
    const rendered = binding => byBinding(renderCompose, page, binding)
    const picker = () => rendered('onPickMomentDate').attr
    const content = () => rendered('onContentInput').attr
    const submit = () => rendered('onSubmit').attr
    const calls = () => server.requests.filter(request => request.role === 'A').slice(1)
    page[picker().bindchange]({ detail: { value: selected } })
    page[content().bindinput]({ detail: { value: body } })
    assert.equal(picker().start, initial)
    assert.equal(picker().value, selected)
    const requestId = page.requestId
    page.onHide()
    await page.draftSaveQueue
    const profile = b.loadPage('profile')
    await profile.onShow()
    const date = byBinding(renderProfile, profile, 'onPickStartDate').attr
    profile[date.bindchange]({ detail: { value: later } })
    assert.equal(b.modals.at(-1).title, '修改开始日期？')
    await b.modals.at(-1).success({ confirm: true })
    assert.equal(profile.data.startDate, later)
    assert.equal(server.couple.startDate, later)
    assert.equal(a.session.getSession().couple.startDate, initial)

    const slow = defer()
    let attempts = 0
    a.network.bootstrap = () => {
      attempts++
      if (!failedForeground) return slow.promise
      if (attempts <= 2) return Promise.reject(new Error('synthetic offline'))
    }
    const returning = page.onShow()
    assert.equal(picker().start, initial)
    assert.equal(content().value, body)
    assert.equal(rendered('onUseAllowedMomentDate'), undefined)
    if (failedForeground) {
      await flush()
      const retry = a.timers.find(timer => timer.delay === 400 && timer.callback)
      assert.ok(retry)
      retry.callback()
      await returning
      assert.equal(picker().start, initial)
      assert.equal(rendered('onUseAllowedMomentDate'), undefined)
      await page[submit().bindtap]()
      assert.deepEqual(calls().map(request => request.action), [
        'bootstrap', 'bootstrap', 'getPublishedMoment', 'validateMoment', 'bootstrap',
      ])
      const rejected = calls().find(request => request.action === 'validateMoment')
      assert.equal(rejected.payload.momentDate, selected)
      assert.match(rejected.result.error, /不能早于/)
      assert.ok(a.toasts.includes(rejected.result.error))
    } else {
      const saving = page[submit().bindtap]()
      await flush()
      const pendingActions = calls().map(request => request.action)
      const pendingSaveLabel = text(rendered('onSubmit'))
      slow.resolve()
      await Promise.all([saving, returning])
      assert.deepEqual(pendingActions, ['bootstrap'], 'save must await the in-flight foreground refresh before sending the old date')
      assert.match(pendingSaveLabel, /保存中…/)
      assert.deepEqual(calls().map(request => request.action), ['bootstrap'])
      assert.match(a.toasts.at(-1), /早于「在一起」开始日/)
    }
    assert.equal(server.records.size, 0)
    assert.equal(a.session.getSession().couple.startDate, later)
    assert.equal(picker().start, later)
    assert.equal(picker().value, later)
    assert.equal(page.data.momentDate, selected)
    assert.equal(submit().disabled, true)
    const correction = rendered('onUseAllowedMomentDate')
    assert.match(text(correction), /早于「在一起」开始日/)
    assert.ok(text(correction).includes(`使用 ${later}`))
    assert.equal(content().value, body)
    assert.ok(!content().disabled)
    assert.equal(a.readDraft().content, body)
    assert.equal(a.readDraft().momentDate, selected)
    page[correction.attr.bindtap]()
    assert.equal(picker().value, later)
    assert.equal(rendered('onUseAllowedMomentDate'), undefined)
    assert.equal(submit().disabled, false)
    await page[submit().bindtap]()
    assert.deepEqual(calls().slice(-4).map(request => request.action),
      ['getPublishedMoment', 'validateMoment', 'addMoment', 'runMediaCleanup'])
    const publishes = calls().filter(request => request.action === 'addMoment')
    assert.equal(publishes.length, 1)
    assert.equal(publishes[0].payload.requestId, requestId)
    assert.equal(publishes[0].result.ok, true, publishes[0].result.error)
    assert.deepEqual([...server.records.values()].map(({ authorRole, momentDate, content }) => [authorRole, momentDate, content]),
      [['A', later, body]])
    assert.equal(attempts, failedForeground ? 3 : 1)
    assert.equal(a.readDraft(), null)
  })
}

for (const outcome of ['success', 'failure', 'space change']) {
  for (const action of ['stay', 'cancel', 'back', 'hide', 'hide and show']) {
    test(`#260 foreground refresh ${outcome} after ordinary save and ${action}`, async () => {
      const [, render] = renderDateScenario()
      const initial = '2024-01-01', selected = '2024-02-02', body = '等待刷新期间已落盘的草稿'
      const server = syntheticDateSpace(initial)
      const a = server.client('A'), { page } = a
      const rendered = binding => byBinding(render, page, binding)
      const tap = binding => dispatchCompose(page, rendered(binding), 'bindtap')
      const requests = () => server.requests.slice(1).map(({ action }) => action)
      await a.session.bootstrapSession()
      await a.open()
      page[rendered('onPickMomentDate').attr.bindchange]({ detail: { value: selected } })
      // Enter text after the first hide so only the save in this test can persist it.
      page.onHide()
      await page.draftSaveQueue
      const refresh = defer()
      a.network.bootstrap = () => refresh.promise
      const returning = page.onShow()
      page[rendered('onContentInput').attr.bindinput]({ detail: { value: body } })
      const requestId = page.requestId
      const saving = tap('onSubmit')
      // Dispatch a second tap from the still-visible Save markup before any network response.
      await tap('onSubmit')
      await flush()
      assert.match(text(rendered('onSubmit')), /保存中…/)
      assert.equal(text(rendered('onCancelUpload')), '取消')
      assert.deepEqual(requests(), ['bootstrap'])
      const draftKey = 'OURS_DRAFT_V2_space-258_A_new'
      const before = structuredClone(a.storage.get(draftKey))
      assert.equal(before.content, body)
      assert.equal(before.momentDate, selected)
      assert.equal(before.requestId, requestId)
      if (action === 'cancel') {
        tap('onCancelUpload')
        assert.equal(rendered('onCancelUpload'), undefined)
      } else if (action !== 'stay') {
        page.onHide()
        if (action === 'back') page.onUnload()
      }
      const showingAgain = action === 'hide and show' ? page.onShow() : undefined

      if (outcome === 'space change') server.moveToSpace('space-260')
      if (outcome === 'failure') {
        refresh.reject(new Error('synthetic offline'))
        await flush()
        const retry = a.timers.find(timer => timer.delay === 400 && timer.callback)
        assert.ok(retry)
        retry.callback()
      } else refresh.resolve()
      await Promise.all([returning, showingAgain, saving])
      const refreshes = outcome === 'failure' ? ['bootstrap', 'bootstrap'] : ['bootstrap']
      // Hiding the page leaves the user's explicit save active. Cancel, unload and space changes stop it.
      const shouldSend = action !== 'cancel' && action !== 'back' && outcome !== 'space change'
      assert.deepEqual(requests(), shouldSend ? [...refreshes, 'getPublishedMoment', 'validateMoment', 'addMoment', 'runMediaCleanup'] : refreshes)
      assert.ok(a.writes.every(write => !write.unloaded))
      assert.deepEqual(a.navigations, [])
      if (shouldSend) {
        const [published] = server.records.values()
        assert.equal(server.records.size, 1)
        assert.deepEqual([published.content, published.momentDate], [body, selected])
        assert.equal(server.requests.find(request => request.action === 'addMoment').payload.requestId, requestId)
        assert.equal(a.readDraft(), null)
        return
      }

      assert.equal(server.records.size, 0)
      if (outcome === 'space change') {
        assert.equal(a.session.getSession().coupleId, 'space-260')
        assert.equal(a.readDraft(), null)
      }
      assert.deepEqual(a.storage.get(draftKey), before)
      if (action !== 'back') assert.equal(page.data.posting, false)
    })
  }
}

function editTemplateActions() {
  const template = fs.readFileSync(path.join(root, 'pages/compose/compose.wxml'), 'utf8')
  const editor = template.match(/<view wx:elif="{{draftLoading \|\| editLoading}}"[\s\S]*?<block wx:else>([\s\S]*?)\r?\n  <\/block>\s+<view class="upload-mask"/)
  assert.ok(editor, 'the editor must follow loading, retry and saved branches')
  const [, renderCompose] = renderDateScenario()
  return {
    visible: page => !!byBinding(renderCompose, page, 'onContentInput'),
    retry: page => byBinding(renderCompose, page, 'onRetryEdit'),
    content: editor[1].match(/<textarea\b[^>]*bindinput="(\w+)"/)[1],
    date: editor[1].match(/<picker\b[^>]*mode="date"[^>]*bindchange="(\w+)"/)[1],
    location: editor[1].match(/<view\b[^>]*\bclass="meta__row compose-location__pick"[^>]*\bbindtap="(\w+)"/)[1],
    submit: editor[1].match(/bindtap="(\w+)">\s*{{posting \? '保存中…'/)[1],
  }
}

test('a failed restore prompt keeps the older edit draft behind the visible retry', async () => {
  const actions = editTemplateActions()
  const h = scenario({ edit: true })
  h.storage.set('OURS_DRAFT_V2_space_A_edit-id', {
    ...draft, editBase: { content: '最初的正文', tagSelected: 'daily', momentDate: draft.momentDate, locationFull: null },
  })
  const opening = h.open()
  await flush()
  assert.equal(actions.visible(h.page), false)
  assert.equal(h.modals.length, 1)
  h.modals[0].fail()
  await opening
  // Follow the actual visible textarea. Before retry gating, this replaces the older draft.
  if (actions.visible(h.page)) {
    h.page[actions.content]({ detail: { value: '重新打开后写的正文' } })
    h.page.onHide()
    await h.page.draftSaveQueue
  }
  assert.equal(h.readDraft('edit-id').content, draft.content)
  assert.equal(actions.visible(h.page), false)
  assert.equal(h.page.data.saved, false)
  assert.ok(h.page.data.editError)
  const retry = actions.retry(h.page)
  assert.equal(retry?.tag, 'wx-button', '读屏可定位独立的重试按钮')
  assert.equal(text(retry), '重试打开记录页')
  const retrying = dispatchCompose(h.page, retry, 'bindtap')
  await flush()
  assert.equal(actions.retry(h.page), undefined)
  h.modals[1].success({ confirm: true })
  await retrying
  assert.equal(actions.visible(h.page), true)
  assert.equal(h.page.data.content, draft.content)
  assert.equal(h.submissions.length, 0)
})

for (const first of ['draft', 'detail']) {
  test(`editing waits for ${first} and the other source, then preserves visible input through an offline reopen`, async () => {
    const actions = editTemplateActions()
    const h = scenario({ edit: true })
    const original = { authorRole: 'A', content: '原正文', momentDate: '2026-02-01', tag: 'daily', images: ['/existing.jpg'] }
    const latest = { ...original, images: ['cloud://photo'], tag: 'travel', editVersions: { tag: 'partner-edit' } }
    const detail = defer()
    h.controls.readMoment = () => original
    await h.open()
    assert.equal(actions.visible(h.page), true)
    h.page[actions.content]({ detail: { value: '上次未保存的正文' } })
    h.page[actions.date]({ detail: { value: '2026-02-02' } })
    const persist = defer()
    h.controls.copy = ({ destPath, success }) => {
      void persist.promise.then(() => { h.files.add(destPath); success() })
    }
    // A temporary file in existing media lets us hold the actual local save queue.
    h.files.add('/existing.jpg')
    h.page.onUnload()
    h.controls.readMoment = () => detail.promise
    const reopened = h.createPage()
    const opening = reopened.onLoad({ id: 'edit-id' })
    await flush()
    if (first === 'draft') persist.resolve()
    else detail.resolve(latest)
    await flush()
    assert.equal(actions.visible(reopened), false)
    assert.equal(reopened.data.saved, false)
    if (first === 'draft') {
      assert.equal(h.readDraft('edit-id').content, '上次未保存的正文')
      detail.resolve(latest)
    } else {
      assert.equal(reopened.data.content, original.content)
      assert.equal(h.readDraft('edit-id'), null)
      persist.resolve()
    }
    await opening
    assert.equal(actions.visible(reopened), true)
    assert.equal(reopened.data.content, '上次未保存的正文')
    assert.equal(reopened.data.momentDate, '2026-02-02')
    assert.equal(reopened.data.tagSelected, 'travel')
    assert.equal(reopened.data.saved, false)

    const location = { name: '合成地点', address: '测试路口', latitude: 1, longitude: 2 }
    reopened[actions.content]({ detail: { value: '本次输入的正文' } })
    reopened[actions.date]({ detail: { value: '2026-02-03' } })
    reopened[actions.location]()
    h.controls.locationPicker.success(location)
    h.controls.startDate = '2026-01-01'
    reopened.onHide()
    await reopened.onShow()
    assert.equal(reopened.data.minMomentDate, '2026-01-01')
    assert.equal(reopened.data.content, '本次输入的正文')
    assert.equal(reopened.data.momentDate, '2026-02-03')
    assert.equal(reopened.data.location, location.name)
    reopened.onUnload()
    await reopened.draftSaveQueue

    const offline = h.createPage()
    h.controls.readMoment = () => { throw new Error('暂时断网') }
    await offline.onLoad({ id: 'edit-id' })
    assert.equal(actions.visible(offline), false)
    assert.equal(offline.data.saved, false)
    assert.equal(h.readDraft('edit-id').content, '本次输入的正文')
    h.controls.readMoment = () => latest
    await dispatchCompose(offline, actions.retry(offline), 'bindtap')
    assert.equal(actions.visible(offline), true)
    assert.equal(offline.data.saved, false)
    assert.equal(offline.data.content, '本次输入的正文')
    assert.equal(offline.data.momentDate, '2026-02-03')
    assert.deepEqual(structuredClone(offline.data.locationFull), location)
    assert.equal(offline.data.tagSelected, 'travel')
    assert.equal(h.submissions.length, 0)
    h.controls.submit = (id, patch) => {
      assert.equal(id, 'edit-id')
      assert.deepEqual(structuredClone(patch), { content: '本次输入的正文', momentDate: '2026-02-03', location })
    }
    await offline[actions.submit]()
    assert.deepEqual(h.submissions, ['edit-id'])
    assert.equal(offline.data.saved, true)
    assert.equal(h.readDraft('edit-id'), null)
  })
}

test('空白首屏模板按日期、地点、正文、照片、标签、保存排列', async () => {
  const [, render] = renderDateScenario()
  const h = scenario()
  await h.open()
  const { page } = h
  const controls = () => nodes(render(page.data))
  const get = binding => byBinding(render, page, binding)
  const order = ['onPickMomentDate', 'onPickLocation', 'onContentInput', 'onPickAlbum', 'onPickTag', 'onSubmit']
  const initial = controls()
  const positions = order.map(binding => initial.findIndex(node => node.attr && Object.values(node.attr).includes(binding)))
  assert.ok(positions.every((value, i) => value >= 0 && (i === 0 || value > positions[i - 1])))
  assert.equal(get('onSubmit').attr.disabled, true)
  assert.equal(get('onOpenDraftPreview'), undefined)
  assert.equal(get('onPickComposeCamera'), undefined)
  assert.equal(get('onPickVideo'), undefined)
  assert.match(text(get('onPickMomentDate')), /回忆日期 · 今天/)
  h.files.add('/picked.jpg')
  await dispatchCompose(page, get('onPickAlbum'), 'bindtap')
  assert.deepEqual(Array.from(h.picks[0].sourceType), ['album', 'camera'])
  assert.deepEqual(Array.from(h.picks[0].mediaType), ['image', 'video'])
  h.picks[0].success(pickImage)
  await page.draftSaveQueue
  assert.equal(controls().filter(node => node.attr?.bindtap === 'onPickAlbum').length, 1)
  assert.equal(controls().find(node => node.tag === 'wx-image').attr.src, '/picked.jpg')
  assert.doesNotMatch(text(render(page.data)), /动图/)
  assert.match(text(render({ ...page.data, images: ['/picked.GIF'] })), /动图/)
  assert.equal(get('onViewDraftAttachments'), undefined)
  assert.equal(get('onSubmit').attr.disabled, false)
})

test('第281轮 缓存满额时可见媒体控件都能在检查后继续对应操作', async t => {
  const [, render] = renderDateScenario()
  const image = `/data/ours-draft-${draft.requestId}/photo.jpg`
  for (const binding of ['onPickAlbum', 'onPickLivePhoto', 'onToggleRecord']) {
    const h = scenario({ saved: { ...draft, images: [image] } })
    const { page, controls } = h
    const quota = defer()
    const button = () => byBinding(render, page, binding)
    h.files.add(image)
    controls.mediaLimit = 1
    await h.open()
    controls.sessionResponse = quota.promise
    const syncs = controls.syncs
    assert.match(text(render(page.data)), /媒体数量已达上限/)
    assert.equal(button()?.attr.disabled, false)
    const tapping = dispatchCompose(page, button(), 'bindtap')
    let checking
    let label
    let disabled
    try {
      checking = text(render(page.data))
      const current = button()
      label = text(current)
      disabled = current?.attr.disabled
      assert.equal(controls.syncs, syncs + 1)
      assert.equal(h.picks.length + h.modals.length + controls.recordStarts, 0)
    } finally {
      controls.mediaLimit = 3
      quota.resolve(ready)
      await tapping
    }
    assert.match(checking, /正在检查媒体名额…/)
    assert.doesNotMatch(checking, /媒体数量已达上限/)
    assert.equal(disabled, false)
    assert.match(text(render(page.data)), /还可添加 2 个媒体文件/)
    assert.deepEqual(h.toasts, ['已恢复上次草稿'])
    const action = binding === 'onToggleRecord' ? controls.recordStarts
      : binding === 'onPickLivePhoto' ? h.modals.filter(modal => modal.title === '添加实况').length
      : h.picks.filter(pick => binding === 'onPickAlbum' ? pick.count === 2 : pick.mediaType.join() === 'video').length
    assert.equal(action, 1, binding)
    t.diagnostic(`${binding}：满额点击触发 ${controls.syncs - syncs} 次刷新，继续操作 ${action} 次；检查中显示 ${JSON.stringify(label)}`)
  }
})

test('选择媒体与录音时禁用保存，且录音原位可停止', async () => {
  const [, render] = renderDateScenario()
  const h = scenario()
  const { page } = h
  await h.open()
  const get = binding => byBinding(render, page, binding)
  const tap = binding => dispatchCompose(page, get(binding), 'bindtap')
  input(page, '合成正文')
  await tap('onPickAlbum')
  for (const binding of ['onPickAlbum', 'onPickLivePhoto', 'onToggleRecord', 'onSubmit']) {
    assert.equal(get(binding).attr.disabled, true, binding)
  }
  assert.equal(text(get('onSubmit')).trim(), '等待相册或相机返回…')
  h.picks[0].fail(pickerCancelled)
  await tap('onToggleRecord')
  assert.equal(text(get('onToggleRecord')), '正在准备录音')
  h.controls.recordStarted()
  assert.match(text(get('onToggleRecord')), /结束录音/)
  assert.equal(get('onToggleRecord').attr.disabled, false)
  assert.equal(get('onSubmit').attr.disabled, true)
  await tap('onToggleRecord')
  assert.equal(text(get('onToggleRecord')), '正在结束录音')
  h.controls.recordStopped({ duration: 0, tempFilePath: '' })
  assert.equal(get('onSubmit').attr.disabled, false)
})

test('save explains an empty form and the three recording phases, with a stop action beside it', async () => {
  const template = fs.readFileSync(path.join(root, 'pages/compose/compose.wxml'), 'utf8')
  const footer = template.slice(template.indexOf('class="compose-footer '))
  const h = scenario()
  await h.open()
  assert.equal(h.page.data.canPost, false)
  await h.page.onSubmit()
  input(h.page, '回忆正文')
  assert.equal(h.page.data.canPost, true)
  await h.page.onToggleRecord()
  await h.page.onSubmit()
  h.controls.recordStarted()
  await h.page.onSubmit()
  await h.page.onToggleRecord()
  await h.page.onSubmit()
  assert.deepEqual(h.toasts, ['写点内容或加点媒体吧', '正在准备录音', '结束录音后可保存', '正在结束录音'])
  assert.equal(h.submissions.length, 0)
  const [, render] = renderDateScenario()
  assert.equal(byBinding(render, h.page, 'onSubmit').attr.disabled, true)
})

for (const edit of [false, true]) {
  test(`clearing an old ${edit ? 'edit' : 'publish'} draft does not cancel autosave for newer input`, async () => {
    const h = scenario({ edit })
    if (edit) h.controls.momentImages = ['/picked.jpg']
    await h.open()
    h.files.add('/picked.jpg')
    if (!edit) h.page.setData({ images: ['/picked.jpg'] })
    const copies = []
    h.controls.copy = options => copies.push(options)
    input(h.page, '首次输入')
    h.timers.at(-1).callback()
    assert.equal(copies.length, 1)
    if (!edit) h.page.setData({ images: [] })
    input(h.page, edit ? h.controls.momentContent : '')
    h.timers.at(-1).callback()
    input(h.page, '最新输入')
    const autosave = h.timers.at(-1)
    for (const copy of copies) { h.files.add(copy.destPath); copy.success() }
    await flush()
    assert.equal(typeof autosave.callback, 'function')
    autosave.callback()
    await h.page.draftSaveQueue
    assert.equal(h.readDraft(edit ? 'edit-id' : '').content, '最新输入')
  })
}

test('an expired session returns to setup only while its compose page is active', async () => {
  for (const departing of [false, true]) {
    const h = scenario()
    const response = defer()
    h.controls.sessionResponse = response.promise
    const opening = h.open()
    await flush()
    assert.equal(h.controls.syncs, 1, 'the readiness query must be in flight')
    if (departing) h.page.onUnload()
    response.resolve({ status: 'needsInviteCode', coupleId: null })
    await opening
    assert.deepEqual(h.navigations, departing ? [] : ['setup'])
    assert.ok(h.writes.every(write => !write.unloaded))
  }
  const h = scenario()
  const response = defer()
  h.controls.sessionResponse = response.promise
  const opening = h.open()
  await flush()
  assert.equal(h.controls.syncs, 1)
  h.page.onUnload()
  h.online = false
  response.reject(new Error('offline'))
  await opening
  assert.deepEqual(h.navigations, [])
  assert.deepEqual(h.toasts, [])
  assert.ok(h.writes.every(write => !write.unloaded))
})

test('#30 cold start retries on foreground and restores the draft before requesting a recorder', async () => {
  const h = scenario({ offline: true, saved: draft })
  await h.open({ recapMonth: '2026-01' })
  h.online = true
  await h.page.onShow()
  await h.page.onShow()
  assert.equal(h.page.data.recapDraftMonth, '2026-02')
  await h.page.onContinueDraft()
  assert.equal(h.page.requestId, draft.requestId)
  assert.equal(h.page.data.content, draft.content)
  assert.equal(h.controls.recorderCalls, 0)
  assert.equal(h.controls.syncs, 2)
  await h.page.onToggleRecord()
  assert.equal(h.controls.recorderCalls, 1)
})

test('returning before an offline draft request fails retries the load once', async () => {
  for (const recovered of [true, false]) {
    const h = scenario({ offline: true, saved: draft })
    const response = defer()
    h.controls.sessionResponse = response.promise
    const opening = h.open()
    await flush()
    assert.equal(h.controls.syncs, 1)
    h.page.onHide()
    h.page.onShow()
    assert.equal(h.controls.syncs, 1, 'foreground must not start a concurrent request')
    if (recovered) h.controls.sessionResponse = Promise.resolve(ready)
    else delete h.controls.sessionResponse
    response.reject(new Error('initial request timed out'))
    await opening
    assert.equal(h.controls.syncs, 2)
    assert.equal(h.page.data.draftLoading, false)
    assert.equal(h.page.data.content, recovered ? draft.content : '')
    assert.equal(h.page.data.editError, recovered ? '' : '暂时连不上，点此重试')
    assert.deepEqual(h.toasts, [recovered ? '已恢复上次草稿' : '暂时连不上，请稍后重试'])
    assert.equal(h.submissions.length, 0)
  }
})

test('compiled compose protects unreadable storage across input, submission and exit, then can reread', async () => {
  const [, renderCompose] = renderDateScenario()
  const h = scenario({ saved: draft })
  const key = 'OURS_DRAFT_V2_space_A_new'
  h.controls.failDraftRead = true
  await h.open()
  const { page } = h
  const recovery = binding => byBinding(renderCompose, page, binding)
  assert.match(text(renderCompose(page.data)), /草稿读取失败/)
  assert.equal(recovery('onContentInput'), undefined)
  assert.equal(recovery('onSubmit'), undefined)
  assert.match(text(recovery('onRetryDraft')), /重新读取/)
  assert.match(text(recovery('onStartNewDraft')), /开始新稿/)

  input(page, '不能覆盖旧稿')
  page.saveDraft()
  await page.onSubmit()
  page.onHide()
  await page.draftSaveQueue
  assert.deepEqual(h.storage.get(key), draft)
  assert.deepEqual(h.submissions, [])
  await page.onShow()
  await page[recovery('onRetryDraft').attr.bindtap]()
  assert.deepEqual(h.storage.get(key), draft)
  assert.ok(recovery('onRetryDraft'), 'a second read failure keeps the recovery options')
  h.controls.failDraftRead = false
  await page[recovery('onRetryDraft').attr.bindtap]()
  assert.equal(page.requestId, draft.requestId)
  assert.equal(page.data.content, draft.content)
  assert.ok(recovery('onContentInput'))
  assert.deepEqual(h.storage.get(key), draft)
})

for (const interrupt of ['foreground', 'retry while switching', 'another failed read']) {
  test(`第183轮 忽略上一轮草稿恢复操作（${interrupt}）`, async t => {
    const [, render] = renderDateScenario()
    const h = scenario({ saved: draft, measure: true })
    const { page, controls } = h
    const node = binding => byBinding(render, page, binding)
    const tap = target => dispatchCompose(page, target, 'bindtap')
    controls.failDraftRead = true
    await h.open()
    const oldRetry = node('onRetryDraft')
    const oldStart = node('onStartNewDraft')
    if (interrupt === 'foreground') {
      for (let i = 0; i < 2; i++) {
        page.onHide()
        await page.onShow()
      }
    } else if (interrupt === 'retry while switching') {
      const response = defer()
      controls.sessionResponse = response.promise
      const retry = tap(oldRetry)
      await flush()
      assert.equal(page.data.draftLoading, true)
      page.onHide()
      const showing = page.onShow()
      await tap(oldStart)
      assert.equal(h.modals.length, 0)
      response.resolve(ready)
      await Promise.all([retry, showing])
      delete controls.sessionResponse
    } else {
      await tap(oldRetry)
    }
    const freshRetry = node('onRetryDraft')
    assert.ok(freshRetry)
    const reads = h.metrics.draftReads
    controls.showModal = modal => modal.success({ confirm: false })
    await tap(oldStart)
    await tap(oldRetry)
    const extraReads = h.metrics.draftReads - reads
    t.diagnostic(`迟到点击额外读取=${extraReads}，额外弹窗=${h.modals.length}`)
    assert.deepEqual([extraReads, h.modals.length], [0, 0])
    controls.failDraftRead = false
    await tap(freshRetry)
    t.diagnostic(`当前点击=1，存储读取=${h.metrics.draftReads - reads}`)
    assert.equal(h.metrics.draftReads - reads, 2, 'read the account key, then the legacy slot')
    assert.equal(page.data.content, draft.content)
    assert.equal(page.requestId, draft.requestId)
    assert.deepEqual(h.draftWrites, [])
    assert.deepEqual(h.submissions, [])
  })
}

test('第183轮 草稿读失败可原地保留旧稿并返回', async t => {
  const [, render] = renderDateScenario()
  const h = scenario({ saved: draft, measure: true })
  const { page, controls } = h
  const node = binding => byBinding(render, page, binding)
  const tap = target => dispatchCompose(page, target, 'bindtap')
  controls.failDraftRead = true
  await h.open()
  const exit = node('onReturnFromDraftReadFailure')
  t.diagnostic(`面板内安全返回入口=${Number(!!exit)}`)
  assert.match(exit ? text(exit) : '', /保留草稿并返回/)
  const reads = h.metrics.draftReads
  const native = []
  controls.navigationCallbacks = (destination, options) => native.push({ destination, ...options })
  const exiting = tap(exit)
  await flush()
  assert.deepEqual(h.navigations, ['back'])
  await tap(exit)
  await tap(node('onRetryDraft'))
  await tap(node('onStartNewDraft'))
  assert.deepEqual(h.navigations, ['back'])
  assert.equal(h.modals.length, 0)
  native[0].complete({ errMsg: 'navigateBack:fail synthetic' })
  await flush()
  native[1].complete({ errMsg: 'switchTab:fail synthetic' })
  await exiting
  assert.equal(page.data.draftExitNavigating, false)
  assert.deepEqual(h.toasts, ['退出失败，请重试'])
  const returning = tap(node('onReturnFromDraftReadFailure'))
  await flush()
  native[2].success()
  await returning
  page.onHide()
  page.onUnload()
  await page.draftSaveQueue
  assert.deepEqual(h.navigations, ['back', '/pages/moments/moments', 'back'])
  assert.equal(h.metrics.draftReads - reads, 0)
  assert.deepEqual(h.draftWrites, [])
  assert.deepEqual(h.submissions, [])
  assert.deepEqual(h.storage.get('OURS_DRAFT_V2_space_A_new'), draft)
  t.diagnostic('成功返回点击=1，额外读取=0，草稿写入=0，发布请求=0')
})

test('compiled compose requires confirmation to start a new draft after a storage read failure', async () => {
  const [, renderCompose] = renderDateScenario()
  const key = 'OURS_DRAFT_V2_space_A_new'
  const h = scenario({ saved: draft })
  const { page } = h
  h.controls.failDraftRead = true
  await h.open()
  const start = () => page[byBinding(renderCompose, page, 'onStartNewDraft').attr.bindtap]()
  const cancelled = start()
  assert.match(h.modals.at(-1).content, /覆盖/)
  h.modals.at(-1).success({ confirm: false })
  await cancelled
  page.onHide()
  await page.draftSaveQueue
  assert.deepEqual(h.storage.get(key), draft)
  await page.onShow()
  const confirmed = start()
  h.modals.at(-1).success({ confirm: true })
  await confirmed
  assert.equal(page.data.content, '')
  assert.notEqual(page.requestId, draft.requestId)
  assert.deepEqual(h.storage.get(key), draft)
  const field = byBinding(renderCompose, page, 'onContentInput')
  page[field.attr.bindinput]({ detail: { value: '明确开始的新稿' } })
  await chooseComposeExit(page, byBinding(renderCompose, page, exitBinding))
  assert.equal(page.data.draftSaveStatus, 'failed')
  assert.deepEqual(h.navigations, [])
  assert.deepEqual(h.storage.get(key), draft)
  h.controls.failDraftRead = false
  page.onUnload()
  await page.draftSaveQueue
  assert.equal(h.readDraft().content, '明确开始的新稿')
  assert.equal(h.storage.get(key).requestId, page.requestId)

  const abandoned = scenario({ saved: draft })
  abandoned.controls.failDraftRead = true
  await abandoned.open()
  abandoned.page.onUnload()
  await abandoned.page.draftSaveQueue
  assert.deepEqual(abandoned.storage.get(key), draft)
})

test('compiled recap compose rechecks the actual stored draft before starting in the selected month', async () => {
  const [, renderCompose] = renderDateScenario()
  const key = 'OURS_DRAFT_V2_space_A_new'
  const h = scenario({ saved: draft })
  h.controls.verifyDraftOwner = true
  const { page } = h
  await h.open({ recapMonth: '2026-01' })
  const start = () => page[byBinding(renderCompose, page, 'onStartNewDraft').attr.bindtap]()
  assert.match(text(renderCompose(page.data)), /旧稿的回忆日期是 2026-02-01/)
  page.onHide()
  await page.draftSaveQueue
  await page.onShow()
  assert.deepEqual(h.storage.get(key), draft)

  const staleChoice = start()
  const latest = { ...draft, content: '确认期间保存的新版旧稿' }
  h.storage.set(key, latest)
  h.modals.at(-1).success({ confirm: true })
  await staleChoice
  assert.deepEqual(h.storage.get(key), latest)
  assert.ok(byBinding(renderCompose, page, 'onContinueDraft'))

  const confirmed = start()
  h.modals.at(-1).success({ confirm: true })
  await confirmed
  assert.deepEqual(h.storage.get(key), latest)
  assert.equal(page.data.momentDate, '2026-01-01')
  assert.equal(page.data.content, '')
  assert.notEqual(page.requestId, draft.requestId)
  const field = byBinding(renderCompose, page, 'onContentInput')
  page[field.attr.bindinput]({ detail: { value: '一月的合成草稿' } })
  page.onUnload()
  await page.draftSaveQueue
  assert.equal(h.readDraft('', undefined, page.draftId).content, '一月的合成草稿')
  assert.equal(h.readDraft('', undefined, page.draftId).momentDate, '2026-01-01')
})

for (const [name, state] of Object.entries({
  pendingResult: { pendingResult: true },
  publishCorrection: { publishCorrection: true },
  existingMomentId: { existingMomentId: 'published-record' },
})) {
  test(`compiled cross-month compose can preserve a ${name} draft while starting a new one`, async () => {
    const [, renderCompose] = renderDateScenario()
    const key = 'OURS_DRAFT_V2_space_A_new'
    const oldDraft = { ...draft, ...state }
    const h = scenario({ saved: oldDraft })
    h.controls.verifyDraftOwner = true
    const { page } = h
    await h.open({ recapMonth: '2026-01' })
    const start = () => page[byBinding(renderCompose, page, 'onStartNewDraft').attr.bindtap]()
    assert.match(text(renderCompose(page.data)), /旧稿的回忆日期是 2026-02-01/)
    assert.ok(byBinding(renderCompose, page, 'onContinueDraft'))

    const cancelled = start()
    assert.match(h.modals.at(-1).content, /原草稿会保留/)
    h.modals.at(-1).success({ confirm: false })
    await cancelled
    assert.deepEqual(h.storage.get(key), oldDraft)
    assert.deepEqual(h.submissions, [])

    const confirmed = start()
    h.modals.at(-1).success({ confirm: true })
    await confirmed
    assert.deepEqual(h.storage.get(key), oldDraft)
    assert.equal(page.data.momentDate, '2026-01-01')
    assert.equal(page.data.content, '')
    assert.equal(page.data.pendingResult, false)
    assert.equal(page.data.publishCorrection, false)
    assert.equal(page.data.existingMomentId, '')
    assert.notEqual(page.requestId, oldDraft.requestId)

    const field = byBinding(renderCompose, page, 'onContentInput')
    page[field.attr.bindinput]({ detail: { value: '一月重新补记' } })
    const submit = byBinding(renderCompose, page, 'onSubmit')
    await page[submit.attr.bindtap]()
    assert.deepEqual(h.submissions.map(({ requestId, momentDate, content }) => [requestId, momentDate, content]),
      [[page.requestId, '2026-01-01', '一月重新补记']])
  })
}

test('offline retry is reachable in the new-page markup and preserves the recap month', async () => {
  const h = scenario({ offline: true })
  await h.open({ recapMonth: '2026-01' })
  const retry = editTemplateActions().retry(h.page)
  assert.equal(retry?.tag, 'wx-button')
  h.online = true
  await dispatchCompose(h.page, retry, 'bindtap')
  assert.equal(h.page.data.momentDate, '2026-01-01')
  assert.ok(h.page.requestId)
})

for (const edit of [false, true]) {
  test(`${edit ? 'edit' : 'publish'} does not start after unloading during the initial draft save`, async () => {
    const h = scenario({ edit })
    if (edit) h.controls.momentImages = ['/picked.jpg']
    await h.open()
    if (!edit) h.page.setData({ images: ['/picked.jpg'] })
    input(h.page, '等待保存的内容')
    const copies = []
    h.controls.copy = options => copies.push(options)
    const submission = h.page.onSubmit()
    assert.equal(copies.length, 1)
    h.page.onUnload()
    for (const copy of copies) { h.files.add(copy.destPath); copy.success() }
    await submission
    await h.page.draftSaveQueue
    assert.equal(h.submissions.length, 0)
    assert.ok(h.writes.every(write => !write.unloaded))
    assert.equal(h.readDraft(edit ? 'edit-id' : '').content, '等待保存的内容')
  })
}

test('completed publish after unload clears its draft without touching the departed page or navigating', async () => {
  const h = scenario()
  await h.open()
  input(h.page, '已提交的内容')
  const result = defer()
  let progress
  h.controls.submit = (_input, callback) => { progress = callback; return result.promise }
  const submission = h.page.onSubmit()
  await flush()
  assert.equal(h.submissions.length, 1)
  h.page.onUnload()
  progress(50, '上传中')
  result.resolve()
  await submission
  for (const timer of h.timers.filter(timer => timer.delay === 500)) timer.callback?.()
  assert.ok(h.writes.every(write => !write.unloaded))
  assert.deepEqual(h.navigations, [])
  assert.deepEqual(h.toasts, [])
  assert.equal(h.readDraft(), null)
  assert.equal(h.controls.stale, 1)
})

test('reopening while a sent publish is unresolved waits and restores its confirmation state', async () => {
  const h = scenario()
  await h.open()
  input(h.page, '已发送的草稿')
  const result = defer()
  h.controls.submit = (_input, _progress, state) => {
    state('sending', 'receipt')
    return result.promise.catch(error => { state('uncertain'); throw error })
  }
  const submission = h.page.onSubmit()
  await flush()
  h.page.onUnload()
  const reopened = h.createPage()
  const opening = reopened.onLoad({})
  reopened.onShow()
  await flush()
  assert.equal(reopened.data.draftLoading, true)
  result.reject(new Error('保存结果待确认'))
  await Promise.all([submission, opening])
  assert.equal(reopened.data.draftLoading, false)
  assert.equal(reopened.data.pendingResult, true)
  assert.equal(reopened.requestId, h.page.requestId)
  assert.deepEqual([...h.readDraft().pendingMediaReceipts], ['receipt'])
  assert.ok(h.writes.every(write => !write.unloaded))
  assert.deepEqual(h.toasts, ['已恢复上次草稿'])
})

test('#60 opening from a monthly recap during a draft save restores the same request and its latest media', async () => {
  const h = scenario({ saved: draft })
  await h.open()
  h.files.add('/picked.jpg')
  h.page.setData({ images: ['/picked.jpg'] })
  input(h.page, '快速重开前的修改')
  const copies = []
  h.controls.copy = options => copies.push(options)
  h.page.onUnload()
  assert.equal(copies.length, 1)

  const reopened = h.createPage()
  const opening = reopened.onLoad({ recapMonth: '2026-01' })
  reopened.onShow()
  await flush()
  assert.equal(reopened.data.draftLoading, true)
  assert.equal(h.readDraft().content, draft.content)
  h.files.add(copies[0].destPath)
  copies[0].success()
  h.files.delete('/picked.jpg')
  await opening

  assert.equal(reopened.data.draftLoading, false)
  assert.equal(reopened.data.recapDraftMonth, '2026-02')
  await reopened.onContinueDraft()
  assert.equal(reopened.requestId, draft.requestId)
  assert.equal(reopened.data.momentDate, draft.momentDate)
  assert.equal(reopened.data.content, '快速重开前的修改')
  assert.deepEqual([...reopened.data.images], [copies[0].destPath])
})

test('reopening an edit while its save is in flight loads the updated server fields', async () => {
  const h = scenario({ edit: true })
  await h.open()
  input(h.page, '已修改的回忆')
  const result = defer()
  h.controls.submit = (_id, changes) => result.promise.then(() => { h.controls.momentContent = changes.content })
  const submission = h.page.onSubmit()
  await flush()
  h.page.onUnload()
  const reopened = h.createPage()
  const opening = reopened.onLoad({ id: 'edit-id' })
  reopened.onShow()
  await flush()
  result.resolve()
  await Promise.all([submission, opening])
  assert.equal(reopened.data.content, '已修改的回忆')
  assert.equal(reopened.editBase.content, '已修改的回忆')
  assert.equal(h.readDraft('edit-id'), null)
})

test('recording blocks media selection and late results from taking its last slot', async () => {
  const h = scenario()
  h.controls.mediaLimit = 1
  h.files.add('/picked.jpg')
  await h.open()
  h.page.onPickAlbum()
  h.page.onToggleRecord()
  h.controls.recordStarted()
  h.page.onPickAlbum()
  h.picks[0].success(pickImage)
  h.page.onToggleRecord()
  h.controls.recordStopped({ tempFilePath: '/voice.mp3', duration: 2000 })
  assert.equal(h.picks.length, 1)
  assert.equal(h.page.data.images.length, 0)
  assert.equal(h.page.data.voice.duration, 2)
  assert.equal(h.page.data.mediaRemaining, 0)
})

test('footer exit waits for a decision when the latest media copy fails', async () => {
  const [, render] = renderDateScenario()
  const h = scenario({ saved: { ...draft, images: ['/temporary.jpg'] } })
  h.files.add('/temporary.jpg')
  h.controls.copy = ({ fail }) => fail(new Error('synthetic copy unavailable'))
  await h.open()
  const exit = byBinding(render, h.page, exitBinding)
  assert.equal(text(exit), '离开')
  assert.equal(exit.tag, 'wx-button')
  assert.ok(!exit.attr.disabled)
  const first = chooseComposeExit(h.page, exit)
  await flush()
  assert.deepEqual(h.navigations, [])
  assert.equal(h.modals.length, 1)
  assert.equal(h.modals[0].confirmText, '继续退出')
  assert.equal(h.modals[0].cancelText, '返回重试')
  await h.page.onCancel()
  await chooseComposeExit(h.page, byBinding(render, h.page, exitBinding), discardDraft)
  await h.page.onSubmit()
  assert.equal(h.modals.length, 1)
  assert.deepEqual(h.submissions, [])
  h.modals[0].success({ confirm: false })
  await first
  assert.equal(h.readDraft().images[0], '/temporary.jpg')

  delete h.controls.copy
  await h.page.onCancel()
  h.page.onUnload()
  h.files.delete('/temporary.jpg')
  assert.deepEqual(h.navigations, ['back'])
  assert.equal(h.modals.length, 1)
  assert.match(h.readDraft().images[0], /^\/data\/ours-draft-/)
  assert.equal(h.readDraft().missingMedia, false)
})

test('第357轮 附件退出警告仅收到结束回调后仍可重开并明确确认退出', async t => {
  const [, render] = renderDateScenario()
  const h = scenario({ saved: { ...draft, images: ['/expired.jpg'] } })
  await h.open()
  const exit = () => chooseComposeExit(h.page, byBinding(render, h.page, exitBinding))

  const first = exit()
  await flush()
  assert.equal(h.modals.length, 1)
  const warning = h.modals[0]
  assert.match(warning.content, /已失效/)
  warning.complete?.({ errMsg: 'showModal:fail native dialog unavailable' })
  await flush()
  assert.deepEqual(h.navigations, [])
  assert.equal(h.readDraft().content, draft.content)
  assert.equal(h.readDraft().missingMedia, true)

  const retry = exit()
  await flush()
  t.diagnostic(`重按新增警告框=${h.modals.length - 1}，确认前离页=${h.navigations.length}`)
  assert.equal(h.modals.length, 2)
  await first
  warning.success({ confirm: true })
  await flush()
  assert.deepEqual(h.navigations, [])

  const current = h.modals[1]
  current.success({ confirm: true })
  current.complete?.({ errMsg: 'showModal:ok' })
  await retry
  assert.deepEqual(h.navigations, ['back'])
  assert.equal(h.readDraft().content, draft.content)
  assert.equal(h.readDraft().missingMedia, true)
  assert.deepEqual(h.submissions, [])
})

test('footer exit requires explicit consent for expired media and ignores stale consent', async () => {
  for (const change of ['none', 'hide and show', 'switch identity', 'unload']) {
    const h = scenario({ saved: { ...draft, images: ['/expired.jpg'] } })
    await h.open()
    const exiting = h.page.onCancel()
    await flush()
    assert.deepEqual(h.navigations, [])
    assert.match(h.modals[0].content, /已失效/)
    if (change === 'hide and show') {
      h.page.onHide()
      await h.page.onShow()
    }
    if (change === 'switch identity') h.online = false
    if (change === 'unload') h.page.onUnload()
    h.modals[0].success({ confirm: true })
    await exiting
    assert.deepEqual(h.navigations, change === 'none' ? ['back'] : [], change)
    h.online = true
    assert.equal(h.readDraft().content, draft.content)
    assert.equal(h.readDraft().missingMedia, true)
  }
})

test('footer exit rechecks the final save if the draft changes during the warning', async () => {
  const h = scenario({ saved: { ...draft, images: ['/temporary.jpg'] } })
  h.files.add('/temporary.jpg')
  h.controls.copy = ({ fail }) => fail(new Error('synthetic copy unavailable'))
  await h.open()
  const exiting = h.page.onCancel()
  await flush()
  assert.equal(h.modals.length, 1)
  input(h.page, '弹窗打开时更新的正文')
  h.files.delete('/temporary.jpg')
  h.modals[0].success({ confirm: true })
  await flush()
  assert.deepEqual(h.navigations, [])
  assert.equal(h.modals.length, 2)
  assert.match(h.modals[1].content, /已失效/)
  h.modals[1].success({ confirm: true })
  await exiting
  assert.deepEqual(h.navigations, ['back'])
  assert.equal(h.readDraft().content, '弹窗打开时更新的正文')
})

for (const edit of [false, true]) {
  test(`compiled footer discards only the local ${edit ? 'edit' : 'new'} draft after confirmation`, async () => {
    const [, render] = renderDateScenario()
    const disk = { storage: new Map(), files: new Set() }
    const h = scenario({ disk, edit })
    const publishedImages = ['cloud://published.jpg']
    h.controls.momentImages = publishedImages
    await h.open()
    input(h.page, '合成草稿')
    await h.page.saveDraft()
    const editId = edit ? 'edit-id' : ''
    const action = byBinding(render, h.page, exitBinding)
    assert.equal(text(action), '离开')
    const discard = () => chooseComposeExit(h.page, action, discardDraft)
    const cancelled = discard()
    await discard()
    await h.page.onCancel()
    assert.equal(h.modals.length, 1)
    assert.match(h.modals[0].content, edit ? /已发布的回忆/ : /从空白开始/)
    h.modals[0].success({ confirm: false })
    await cancelled
    assert.deepEqual(h.navigations, [])
    assert.equal(h.readDraft(editId).content, '合成草稿')

    // Hold a later autosave in the service queue while confirming discard.
    let finishCopy
    h.files.add('/queued.jpg')
    h.controls.copy = copy => { finishCopy = () => { h.files.add(copy.destPath); copy.success() } }
    h.page.setData({ images: ['/queued.jpg'] })
    h.page.saveDraft()
    await flush()
    const confirmed = discard()
    await flush()
    h.modals[1].success({ confirm: true })
    await flush()
    assert.deepEqual(h.navigations, [])
    assert.equal(h.readDraft(editId).content, '合成草稿')
    assert.equal(typeof finishCopy, 'function')
    if (edit) {
      h.controls.failBack = true
      h.controls.failNavigation = true
    }
    finishCopy()
    await confirmed
    assert.equal(h.readDraft(editId), null)
    if (edit) {
      assert.match(text(render(h.page.data)), /草稿已舍弃/)
      assert.deepEqual(h.navigations, ['back', '/pages/moments/moments'])
      h.controls.failBack = false
      await h.page.onCancel()
    }
    h.page.onHide()
    h.page.onUnload()
    await h.page.draftSaveQueue
    assert.equal(h.navigations.at(-1), 'back')
    assert.deepEqual(h.submissions, [])
    const reopened = scenario({ disk, edit })
    reopened.controls.momentImages = publishedImages
    await reopened.open()
    assert.equal(reopened.page.data.content, edit ? '原回忆' : '')
    assert.deepEqual([...reopened.page.data.images], edit ? publishedImages : [])
    assert.equal(reopened.readDraft(editId), null)
  })
}

test('continuing past an expired attachment keeps the pending publish request and receipts', async () => {
  const stored = { ...draft, pendingResult: true, images: ['/expired.jpg', '/temporary.jpg'],
    pendingMediaReceipts: ['synthetic-pending-receipt'], trustedUploadReceipts: ['synthetic-upload-receipt'] }
  const h = scenario({ saved: stored })
  h.files.add('/temporary.jpg')
  h.controls.copy = ({ fail }) => fail(new Error('synthetic copy unavailable'))
  await h.open()
  const exiting = h.page.onCancel()
  await flush()
  assert.deepEqual(h.navigations, [])
  assert.equal(h.modals[0].confirmText, '继续退出')
  assert.match(h.modals[0].content, /已失效.*临时文件，退出后可能失效/)
  h.modals[0].success({ confirm: true })
  await exiting
  h.page.onHide()
  h.page.onUnload()
  await h.page.draftSaveQueue
  assert.deepEqual(h.navigations, ['back'])
  assert.deepEqual(h.submissions, [])
  const remaining = h.readDraft()
  assert.equal(remaining.requestId, stored.requestId)
  assert.equal(remaining.pendingResult, true)
  assert.deepEqual(remaining.pendingMediaReceipts, stored.pendingMediaReceipts)
  assert.deepEqual(remaining.trustedUploadReceipts, stored.trustedUploadReceipts)
  assert.equal(remaining.missingMedia, true)
})

test('ordinary discard stays unavailable for protected publish drafts and rechecks storage after confirmation', async () => {
  const [, render] = renderDateScenario()
  for (const state of [{ pendingResult: true }, { publishCorrection: true }, { existingMomentId: 'published' }]) {
    const h = scenario({ saved: { ...draft, ...state } })
    await h.open()
    assert.equal(byBinding(render, h.page, 'onDiscardDraft'), undefined)
    await chooseComposeExit(h.page, byBinding(render, h.page, exitBinding), saveAndExit, { items: [saveAndExit], cancel: true })
    await h.page.onDiscardDraft({ currentTarget: { dataset: { recovery: h.page.data.draftRecoveryVersion } } })
    assert.deepEqual(h.navigations, [])
    assert.deepEqual(h.modals, [])
    assert.equal(h.readDraft().requestId, draft.requestId)
  }
  for (const change of [{ pendingResult: true }, { existingMomentId: 'published' }, { requestId: 'another-draft' }]) {
    const h = scenario({ saved: draft })
    await h.open()
    const discarding = chooseComposeExit(h.page, byBinding(render, h.page, exitBinding), discardDraft)
    await flush()
    const protectedDraft = { ...draft, ...change }
    h.storage.set('OURS_DRAFT_V2_space_A_new', protectedDraft)
    h.modals[0].success({ confirm: true })
    await discarding
    assert.deepEqual(h.navigations, [])
    assert.deepEqual(h.storage.get('OURS_DRAFT_V2_space_A_new'), protectedDraft)
    assert.equal(h.toasts.at(-1), '草稿未能舍弃，请稍后重试')
  }
})

test('discard confirmation is ignored after a different page visibility or account', async () => {
  const [, render] = renderDateScenario()
  for (const change of ['hide and show', 'switch identity', 'unload']) {
    const h = scenario({ saved: draft })
    await h.open()
    const discarding = chooseComposeExit(h.page, byBinding(render, h.page, exitBinding), discardDraft)
    await flush()
    if (change === 'hide and show') {
      h.page.onHide()
      await h.page.onShow()
    }
    if (change === 'switch identity') h.online = false
    if (change === 'unload') h.page.onUnload()
    h.modals[0].success({ confirm: true })
    await discarding
    await h.page.draftSaveQueue
    h.online = true
    assert.equal(h.readDraft().requestId, draft.requestId)
    assert.deepEqual(h.navigations, [])
  }
})

test('the footer exit leaves an unchanged edit without saving', async () => {
  const h = scenario({ edit: true })
  await h.open()
  const [, render] = renderDateScenario()
  await chooseComposeExit(h.page, byBinding(render, h.page, exitBinding))
  h.page.onHide()
  h.page.onUnload()
  await flush()
  assert.deepEqual(h.navigations, ['back'])
  assert.deepEqual(h.toasts, [])
  assert.deepEqual(h.submissions, [])
  assert.equal(h.readDraft('edit-id'), null)
})

test('a failed manual exit can be retried without losing edit changes', async () => {
  const h = scenario({ edit: true })
  await h.open()
  input(h.page, '手动退出前的修改')
  h.controls.failBack = true
  h.controls.failNavigation = true
  await h.page.onCancel()
  await flush()
  assert.deepEqual(h.navigations, ['back', '/pages/moments/moments'])
  assert.deepEqual(h.toasts, ['退出失败，请重试'])
  assert.equal(h.page.data.content, '手动退出前的修改')

  h.controls.failBack = false
  await h.page.onCancel()
  h.page.onHide()
  h.page.onUnload()
  await h.page.draftSaveQueue
  assert.deepEqual(h.navigations, ['back', '/pages/moments/moments', 'back'])
  assert.deepEqual(h.submissions, [])
  assert.equal(h.readDraft('edit-id').content, '手动退出前的修改')
})

test('abandoning conflict review preserves the edit until an explicit save or exit', async () => {
  const markup = fs.readFileSync(path.join(root, 'pages/compose/compose.wxml'), 'utf8')
  const [, render] = renderDateScenario()
  const [, submitAction] = markup.match(/bindtap="(\w+)">\s*{{posting \? '保存中…' : editConflict \? '核对草稿'/)
  const initial = { authorRole: 'A', content: '原回忆', momentDate: '2026-02-01', tag: 'daily', editVersions: { content: 'v1' } }
  const latest = { ...initial, content: '另一端改的正文', editVersions: { content: 'v2' } }
  for (const action of ['save', 'exit after storage failure', 'exit']) {
    const h = scenario({ edit: true })
    h.controls.readMoment = () => initial
    await h.open()
    input(h.page, '我的正文')
    h.page.onPickTag({ currentTarget: { dataset: { key: 'travel' } } })
    const writes = []
    h.controls.submit = (_id, changes, baseline) => {
      writes.push(structuredClone({ changes, baseline }))
      if (writes.length === 1) throw Object.assign(new Error('回忆的同一字段已在别处修改，请重新打开后核对草稿'), { business: true })
    }
    await h.page[submitAction]()
    assert.equal(h.page.data.editConflict, true)
    h.controls.readMoment = () => { throw new Error('timeout') }
    await h.page[submitAction]()
    assert.equal(h.toasts.at(-1), '暂时无法核对，请重试')
    h.controls.readMoment = () => latest
    const checking = h.page[submitAction]()
    await flush()
    assert.equal(h.modals.at(-1).cancelText, '用当前回忆')
    h.modals.at(-1).fail(new Error('review dismissed'))
    await checking
    assert.equal(h.page.data.editConflict, true)
    assert.equal(h.page.data.content, '我的正文')
    assert.equal(h.readDraft('edit-id').editVersions.content, 'v1')
    assert.equal(writes.length, 1)

    if (action === 'save') {
      const reviewing = h.page[submitAction]()
      await flush()
      h.modals.at(-1).success({ confirm: false })
      await reviewing
      assert.equal(h.page.data.editConflict, false)
      assert.equal(h.page.data.content, latest.content)
      assert.equal(h.readDraft('edit-id').tagSelected, 'travel')
      assert.equal(writes.length, 1)
      await h.page[submitAction]()
      assert.deepEqual(writes[1].changes, { tag: 'travel' })
      assert.equal(writes[1].baseline.versions.content, 'v2')
      assert.equal(h.page.data.saved, true)
      assert.match(text(render(h.page.data)), /回忆已保存/)
      assert.equal(h.toasts.includes('已保存'), false)
      assert.equal(h.readDraft('edit-id'), null)
      h.controls.failBack = true
      await h.timers.find(timer => timer.delay === 500).callback()
      assert.equal(h.page.data.returnFailed, true)
      assert.match(markup, /returnFailed \? '回忆已保存，返回失败'/)
      h.controls.failBack = false
      await h.page.onReturnAfterSave()
      assert.deepEqual(h.navigations, ['back', 'back'])
      assert.equal(writes.length, 2)
      continue
    }

    input(h.page, '退出前更新的正文')
    const exit = () => {
      const button = byBinding(render, h.page, exitBinding)
      assert.equal(text(button), '离开')
      return chooseComposeExit(h.page, button)
    }
    if (action === 'exit after storage failure') {
      h.controls.failStorage = true
      await exit()
      assert.deepEqual(h.navigations, [], 'must stay on the page if the latest draft could not be saved')
      assert.equal(h.toasts.at(-1), '草稿保存失败，请重试')
      assert.equal(h.page.data.content, '退出前更新的正文')
      assert.equal(h.readDraft('edit-id').content, '我的正文')
      h.controls.failStorage = false
    }
    const exiting = exit()
    await Promise.resolve() // The native choice has been delivered before the queued edit and submit.
    input(h.page, '退出前的最终正文')
    await Promise.all([exiting, exit(), h.page[submitAction]()])
    assert.deepEqual(h.navigations, ['back'])
    assert.equal(h.readDraft('edit-id').content, '退出前的最终正文')
    h.page.onHide()
    h.page.onUnload()
    await h.page.draftSaveQueue
    const reopened = h.createPage()
    const opening = reopened.onLoad({ id: 'edit-id' })
    reopened.onShow()
    await flush()
    assert.equal(h.modals.at(-1).title, '核对正文')
    h.modals.at(-1).success({ confirm: true })
    await opening
    assert.equal(reopened.data.content, '退出前的最终正文')
    assert.equal(reopened.data.tagSelected, 'travel')
    assert.equal(writes.length, 1)
  }
})

test('unloading during the success toast cancels the scheduled navigation', async () => {
  const h = scenario()
  await h.open()
  input(h.page, '成功后退出')
  await h.page.onSubmit()
  h.page.onUnload()
  for (const timer of h.timers.filter(timer => timer.delay === 500)) timer.callback?.()
  assert.deepEqual(h.navigations, [])
})

test('a failed return after save can be retried without a second write', async () => {
  const h = scenario()
  await h.open()
  input(h.page, '只保存一次')
  await h.page.onSubmit()
  assert.equal(h.page.data.saved, true)
  assert.equal(h.readDraft(), null)
  h.controls.failNavigation = true
  const timer = h.timers.find(item => item.delay === 500)
  await timer.callback()
  assert.equal(h.page.data.returnFailed, true)
  const [, renderCompose] = renderDateScenario()
  const retry = byBinding(renderCompose, h.page, 'onReturnAfterSave')
  assert.equal(text(retry).trim(), '重试返回')
  h.controls.failNavigation = false
  await h.page[retry.attr.bindtap]({ currentTarget: { dataset: { recovery: retry.attr['data-recovery'] } } })
  assert.deepEqual(h.navigations, ['/pages/moments/moments', '/pages/moments/moments'])
  assert.equal(h.submissions.length, 1)
  assert.equal(h.page.data.returnFailed, false)
})

test('hiding a saved form cancels automatic return but preserves its manual entry point', async () => {
  const h = scenario()
  await h.open()
  input(h.page, '隐藏时保留保存状态')
  await h.page.onSubmit()
  const timer = h.timers.find(item => item.delay === 500)
  h.page.onHide()
  assert.equal(timer.callback, null)
  assert.deepEqual(h.navigations, [])
  h.page.onShow()
  await h.page.onReturnAfterSave()
  assert.equal(h.navigations.length, 1)
})

let renderSavedCompose
const savedReturn = 'onReturnAfterSave'
const momentsTab = '/pages/moments/moments'
const nativeReturnFailure = { errMsg: 'route:fail synthetic native failure' }

async function savedReturnScenario(mode, runtime = scenario()) {
  renderSavedCompose ??= renderDateScenario()[1]
  const { page, controls } = runtime
  const options = mode === 'edit' ? { id: 'edit-id' } : mode.startsWith('recap') ? { recapMonth: '2024-02' } : {}
  await runtime.open(options)
  if (mode === 'recap') controls.pages = [{ route: 'pages/moments/moments', data: { viewMode: 'recap' } }, page]
  const action = binding => byBinding(renderSavedCompose, page, binding)
  const tap = binding => {
    const node = action(binding)
    assert.equal(node?.attr.bindtap, binding, 'compiled WXML tap binding')
    return page[node.attr.bindtap]()
  }
  input(page, '保存后从模板返回')
  await tap('onSubmit')
  assert.equal(page.data.saved, true)
  const native = []
  controls.nativeNavigation = destination => {
    const result = defer()
    native.push({ destination, success: result.resolve, fail: () => result.reject(nativeReturnFailure) })
    return result.promise
  }
  const returnLabel = mode.startsWith('recap') ? '返回月回顾' : '返回'
  return { page, native, returnLabel, label: () => text(action(savedReturn)).trim(), tap: () => tap(savedReturn) }
}

for (const [mode, destination] of [['edit', 'back'], ['publish', momentsTab], ['recap', 'back'], ['recap without source', momentsTab]]) {
  test(`saved return ${mode}: native pending and success keep a single navigation until hide`, async () => {
    const s = await savedReturnScenario(mode)
    assert.equal(s.label(), s.returnLabel)
    const pending = s.tap()
    await s.tap()
    assert.equal(s.label(), '正在返回…')
    assert.deepEqual(s.native.map(call => call.destination), [destination])
    s.native[0].success()
    await pending
    const labelAfterSuccess = s.label()
    const repeated = s.tap()
    s.native[1]?.success()
    await repeated
    assert.equal(s.native.length, 1, 'native success can precede the page hiding')
    assert.equal(labelAfterSuccess, '正在返回…')
    s.page.onHide()
    await s.page.onShow()
    assert.equal(s.label(), s.returnLabel)
    const retry = s.tap()
    assert.equal(s.native[1].destination, destination)
    s.native[1].success()
    await retry
  })

  test(`saved return ${mode}: active native failure permits retry without a second write`, async () => {
    const h = scenario()
    const s = await savedReturnScenario(mode, h)
    const pending = s.tap()
    s.native[0].fail()
    if (mode === 'recap') {
      await flush()
      assert.equal(s.label(), '正在返回…')
      assert.deepEqual(s.native.map(call => call.destination), ['back', momentsTab])
      await s.tap()
      assert.equal(s.native.length, 2)
      s.native[1].fail()
    }
    await pending
    assert.equal(s.label(), '重试返回')
    assert.equal(s.native.length, mode === 'recap' ? 2 : 1)
    const retry = s.tap()
    assert.equal(s.native.at(-1).destination, destination)
    s.native.at(-1).success()
    await retry
    assert.equal(h.submissions.length, 1)
  })
}

for (const mode of ['edit', 'publish', 'recap']) {
  for (const outcome of ['success', 'fail']) {
    test(`saved return ${mode}: old native ${outcome} after hide and show leaves the new attempt pending`, async () => {
      const s = await savedReturnScenario(mode)
      const old = s.tap()
      s.page.onHide()
      await s.page.onShow()
      // Settle the old attempt even when the return path failed to unlock the button.
      const labelAfterShow = s.label()
      const current = s.tap()
      s.native[0][outcome]()
      await flush()
      const destinations = s.native.map(call => call.destination)
      const labelWhilePending = s.label()
      for (const call of s.native.slice(1)) call.success()
      await Promise.all([old, current])
      const destination = mode === 'publish' ? momentsTab : 'back'
      assert.deepEqual(destinations, [destination, destination], 'only the new tap may start a navigation')
      assert.equal(labelAfterShow, s.returnLabel)
      assert.equal(labelWhilePending, '正在返回…')
    })
  }

  for (const exit of ['hide', 'unload']) {
    test(`saved return ${mode}: native failure after ${exit} cannot navigate or write feedback`, async () => {
      const h = scenario()
      const s = await savedReturnScenario(mode, h)
      const old = s.tap()
      if (exit === 'hide') s.page.onHide()
      else s.page.onUnload()
      const writes = h.writes.length
      s.native[0].fail()
      await flush()
      for (const call of s.native.slice(1)) call.success()
      await old
      assert.equal(s.native.length, 1, 'no late fallback')
      assert.equal(h.writes.length, writes, 'no late setData')
      if (exit === 'hide') {
        await s.page.onShow()
        assert.equal(s.label(), s.returnLabel)
        const retry = s.tap()
        s.native[1].success()
        await retry
      }
    })
  }
}

test('saved return recap: failure from an already started fallback cannot clear a new back attempt', async () => {
  const s = await savedReturnScenario('recap')
  const old = s.tap()
  s.native[0].fail()
  await flush()
  assert.deepEqual(s.native.map(call => call.destination), ['back', momentsTab])
  s.page.onHide()
  await s.page.onShow()
  const current = s.tap()
  s.native[1].fail()
  await old
  const labelWhilePending = s.label()
  s.native[2]?.success()
  await current
  assert.deepEqual(s.native.map(call => call.destination), ['back', momentsTab, 'back'])
  assert.equal(labelWhilePending, '正在返回…')
})

for (const mode of ['publish', 'recap']) {
  for (const switchBack of [false, true]) {
    test(`saved return ${mode}: same-space account change${switchBack ? ' and switch back' : ''} invalidates native failure`, async () => {
      const server = syntheticDateSpace('2020-01-01')
      const h = server.client('A')
      const s = await savedReturnScenario(mode, h)
      const original = h.session.getSession()
      const old = s.tap()
      h.network.sessionOpenid = 'another-synthetic-account'
      const switched = await h.session.bootstrapSession()
      assert.equal(switched.coupleId, original.coupleId)
      assert.equal(switched.role, original.role)
      assert.notEqual(switched.openid, original.openid)
      if (switchBack) {
        h.network.sessionOpenid = original.openid
        assert.equal((await h.session.bootstrapSession()).openid, original.openid)
        await s.page.onShow()
      }
      const labelAfterShow = switchBack ? s.label() : undefined
      const writes = h.writes.length
      s.native[0].fail()
      await flush()
      for (const call of s.native.slice(1)) call.success()
      await old
      assert.equal(s.native.length, 1, 'no fallback from the previous account generation')
      assert.equal(h.writes.length, writes, 'no feedback from the previous account generation')
      if (!switchBack) {
        await s.tap()
        assert.equal(s.native.length, 1, 'the saved form belongs to the original account')
        h.network.sessionOpenid = original.openid
        await h.session.bootstrapSession()
      } else {
        assert.equal(labelAfterShow, s.returnLabel)
      }
      const retry = s.tap()
      assert.equal(s.native[1]?.destination, mode === 'recap' ? 'back' : momentsTab)
      assert.equal(s.label(), '正在返回…')
      s.native[1].success()
      await retry
      assert.equal(server.requests.filter(request => request.action === 'addMoment').length, 1)
    })
  }
}

for (const mode of ['publish', 'edit', 'recap']) {
  test(`第178轮 ${mode} 保存后处理仅有 complete 的原生返回失败`, async t => {
    const h = scenario()
    const s = await savedReturnScenario(mode, h)
    const callbacks = []
    h.controls.navigationCallbacks = (destination, options) => {
      callbacks.push({ destination, options })
      if (!options?.success) return defer().promise
    }
    const pending = s.tap()
    const fail = ({ destination, options }) => options?.complete?.({
      errMsg: `${destination === 'back' ? 'navigateBack' : 'switchTab'}:fail synthetic route failure`,
    })
    fail(callbacks[0])
    await flush()
    if (mode === 'recap' && callbacks[1]) {
      callbacks[0].options.fail(nativeReturnFailure)
      fail(callbacks[1])
      await flush()
    }
    t.diagnostic(`导航=${callbacks.map(call => call.destination).join(',')}，按钮=${s.label()}，保存请求=${h.submissions.length}`)
    assert.deepEqual(callbacks.map(call => call.destination), mode === 'recap' ? ['back', momentsTab]
      : [mode === 'edit' ? 'back' : momentsTab])
    assert.equal(s.label(), '重试返回')
    await pending
    const retry = s.tap()
    callbacks.at(-1).options.success()
    await retry
    assert.equal(h.submissions.length, 1)
  })
}

test('第178轮 编辑保存后原路持续失败时一键回到回忆列表', async t => {
  const h = scenario()
  const s = await savedReturnScenario('edit', h)
  const failed = s.tap()
  s.native[0].fail()
  await failed
  const fallback = byBinding(renderSavedCompose, s.page, 'onOpenMomentsAfterSave')
  const going = fallback && dispatchCompose(s.page, fallback, 'bindtap')
  const directActions = s.native.filter(call => call.destination === momentsTab).length
  t.diagnostic(`控件=${Number(!!fallback)}，前往列表所需的可达操作=${directActions ? 1 : '无入口'}，列表导航=${directActions}，保存请求=${h.submissions.length}`)
  assert.equal(text(fallback ?? '').trim(), '前往回忆列表')
  assert.ok(byBinding(renderSavedCompose, s.page, savedReturn), '保留原路重试入口')
  assert.deepEqual(s.native.map(call => call.destination), ['back', momentsTab])
  await s.tap()
  await dispatchCompose(s.page, fallback, 'bindtap')
  assert.equal(s.native.length, 2, '两个入口共享导航锁')
  s.native[1].success()
  await going
  assert.equal(h.submissions.length, 1)
})

async function draftExitScenario(h = scenario(), options = {}) {
  renderSavedCompose ??= renderDateScenario()[1]
  await h.open(options)
  const node = binding => byBinding(renderSavedCompose, h.page, binding)
  const tap = (label = '离开', binding = exitBinding) => {
    const control = node(binding)
    assert.equal(text(control).trim(), binding === exitBinding ? '离开' : label)
    return binding === exitBinding
      ? chooseComposeExit(h.page, control, label === discardDraft ? discardDraft : saveAndExit)
      : dispatchCompose(h.page, control, 'bindtap')
  }
  const native = []
  h.controls.nativeNavigation = destination => {
    const result = defer()
    native.push({ destination, success: result.resolve, fail: () => result.reject(nativeReturnFailure) })
    return result.promise
  }
  return { ...h, node, tap, native }
}

function dispatchCompose(page, node, event, detail) {
  const handler = node?.attr[event]
  assert.equal(typeof page[handler], 'function', event)
  const dataset = Object.fromEntries(Object.entries(node.attr)
    .filter(([key]) => key.startsWith('data-')).map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
  return page[handler]({ currentTarget: { dataset }, detail })
}

function openPhotoTools(page, render = renderSavedCompose ??= renderDateScenario()[1]) {
  const toggle = byBinding(render, page, 'onTogglePhotoTools')
  assert.equal(toggle.attr.ariaExpanded, false)
  dispatchCompose(page, toggle, 'bindtap')
  assert.equal(byBinding(render, page, 'onTogglePhotoTools').attr.ariaExpanded, true)
}

function composeTagButtons(page) {
  renderSavedCompose ??= renderDateScenario()[1]
  return nodes(renderSavedCompose(page.data)).filter(({ attr }) => attr?.bindtap === 'onPickTag')
}

test('第215轮 compose 标签可辨认、切换和恢复，历史无标签稿仍可选择', async () => {
  const h = scenario()
  const { page } = h
  await h.open()
  const buttons = () => Array.from(composeTagButtons(page), button =>
    [button.tag, button.attr['data-key'], text(button).trim(), button.attr.ariaLabel, button.attr.disabled])
  assert.deepEqual(buttons(), [
    ['wx-button', 'daily', '日常', '日常', false],
    ['wx-button', 'travel', '旅行', '旅行', false],
    ['wx-button', 'rant', '吐槽', '吐槽', false],
    ['wx-button', 'food', '美食', '美食', false],
    ['wx-button', 'date', '约会', '约会', false],
    ['wx-button', 'walk', '散步', '散步', false],
    ['wx-button', 'festival', '节日', '节日', false],
  ])
  dispatchCompose(page, composeTagButtons(page)[0], 'bindtap')
  assert.equal(page.data.tagSelected, 'daily')
  dispatchCompose(page, composeTagButtons(page)[0], 'bindtap')
  assert.equal(page.data.tagSelected, '')
  input(page, '第215轮合成标签草稿')
  dispatchCompose(page, composeTagButtons(page)[6], 'bindtap')
  assert.equal(buttons()[6][2], '节日')
  assert.ok(nodes(composeTagButtons(page)[6]).some(node => node.tag === 'wx-ui-icon' && node.attr?.name === 'check'))
  page.onHide()
  page.onUnload()
  await page.draftSaveQueue
  assert.equal(h.readDraft().tagSelected, 'festival')

  const reopened = h.createPage()
  const opening = reopened.onLoad({})
  reopened.onShow()
  await opening
  assert.equal(text(composeTagButtons(reopened)[6]).trim(), '节日')
  assert.ok(nodes(composeTagButtons(reopened)[6]).some(node => node.tag === 'wx-ui-icon' && node.attr?.name === 'check'))

  const untagged = scenario({ saved: { ...draft, tagSelected: '' } })
  await untagged.open()
  const untaggedButtons = composeTagButtons(untagged.page)
  assert.equal(untagged.page.data.tagSelected, '')
  assert.deepEqual(Array.from(untaggedButtons, button => text(button).trim()), ['日常', '旅行', '吐槽', '美食', '约会', '散步', '节日'])
  dispatchCompose(untagged.page, untaggedButtons[2], 'bindtap')
  assert.equal(untagged.page.data.tagSelected, 'rant')
  assert.equal(text(composeTagButtons(untagged.page)[2]).trim(), '吐槽')
  assert.ok(nodes(composeTagButtons(untagged.page)[2]).some(node => node.tag === 'wx-ui-icon' && node.attr?.name === 'check'))
})

test('第215轮 compose 标签在发布及待确认时锁定，允许修正后恢复选择', async () => {
  const h = scenario({ saved: { ...draft, tagSelected: 'travel' } })
  const { page } = h
  await h.open()
  const queuedTap = composeTagButtons(page)[2]
  const result = defer()
  let reportState
  h.controls.submit = (_payload, _progress, state) => {
    reportState = state
    return result.promise
  }
  const assertLocked = () => {
    const buttons = composeTagButtons(page)
    assert.deepEqual(Array.from(buttons, button => button.attr.disabled), Array(7).fill(true))
    assert.equal(text(buttons[1]).trim(), '旅行')
    assert.ok(nodes(buttons[1]).some(node => node.tag === 'wx-ui-icon' && node.attr?.name === 'check'))
    dispatchCompose(page, queuedTap, 'bindtap')
    assert.equal(page.data.tagSelected, 'travel')
    assert.equal(h.readDraft().tagSelected, 'travel')
  }

  const submission = page.onSubmit()
  await flush()
  assert.equal(page.data.posting, true)
  assert.equal(page.data.pendingResult, false)
  assert.equal(h.submissions[0].tag, 'travel')
  assertLocked()
  reportState('sending', 'receipt')
  assert.equal(page.data.posting, true)
  assert.equal(h.readDraft().pendingResult, true)
  assertLocked()
  result.reject(new Error('合成发布回执丢失'))
  await submission
  assert.equal(page.data.posting, false)
  assert.equal(page.data.pendingResult, true)
  assert.match(text(renderSavedCompose(page.data)), /保存结果待确认/)
  assertLocked()

  h.controls.submit = async (_payload, _progress, state) => {
    state('correctable')
    throw new Error('合成发布需要修正')
  }
  await page.onSubmit()
  assert.equal(page.data.pendingResult, false)
  assert.equal(page.data.publishCorrection, true)
  assert.equal(h.readDraft().requestId, draft.requestId)
  assert.deepEqual(Array.from(composeTagButtons(page), button => button.attr.disabled), Array(7).fill(false))
  dispatchCompose(page, composeTagButtons(page)[2], 'bindtap')
  assert.equal(page.data.tagSelected, 'rant')
  assert.equal(text(composeTagButtons(page)[2]).trim(), '吐槽')
  assert.ok(nodes(composeTagButtons(page)[2]).some(node => node.tag === 'wx-ui-icon' && node.attr?.name === 'check'))
})

function accountDraftScenario(disk, openid = ready.openid) {
  const network = { openid, offline: false }
  const client = scenario({ disk, cloud: { async callFunction({ data: { action } }) {
    let data
    if (action === 'bootstrap') {
      if (network.offline) throw new Error('synthetic offline')
      data = { status: 'ready', role: 'A', openid: network.openid,
        couple: { id: 'space', startDate: '2020-01-01', memberA: { openid: network.openid } } }
    } else {
      assert.equal(action, 'getMoment')
      data = { id: 'edit-id', authorRole: 'A', content: '云端合成正文', tag: 'daily', momentDate: '2026-02-01' }
    }
    return { result: { ok: true, data } }
  } } })
  return { ...client, network, session: client.load('services/session.ts') }
}

for (const id of ['', 'edit-id']) {
  const slot = `OURS_DRAFT_V2_space_A_${id || 'new'}`
  const origin = id ? '云端合成正文' : ''
  const saved = { ...draft, ...(id ? { editBase: { content: origin, tagSelected: 'daily',
    momentDate: draft.momentDate, locationFull: null } } : {}) }

  test(`第169轮 ${id || 'new'} cold restart isolates a recorded owner`, async t => {
    const stored = { ...saved, ownerOpenid: ready.openid }
    const disk = { storage: new Map([[slot, stored]]), files: new Set() }
    const other = accountDraftScenario(disk, 'other-member')
    await other.open({ id })
    renderSavedCompose ??= renderDateScenario()[1]
    const field = byBinding(renderSavedCompose, other.page, 'onContentInput')
    t.diagnostic(`其他账号恢复原文=${Number(field?.attr.value === saved.content)}`)
    assert.equal(field?.attr.value, origin)
    assert.deepEqual(disk.storage.get(slot), stored)
    const owner = accountDraftScenario(disk)
    await owner.open({ id })
    assert.equal(byBinding(renderSavedCompose, owner.page, 'onContentInput')?.attr.value, saved.content)
  })

  test(`第169轮 ${id || 'new'} a saved form survives a same-role account handover`, async t => {
    const disk = { storage: new Map(), files: new Set() }
    const writeAs = async (openid, content) => {
      const client = accountDraftScenario(disk, openid)
      await client.open({ id })
      renderSavedCompose ??= renderDateScenario()[1]
      const field = byBinding(renderSavedCompose, client.page, 'onContentInput')
      dispatchCompose(client.page, field, 'bindinput', { value: content })
      client.page.onUnload()
      await client.page.draftSaveQueue
    }
    await writeAs(ready.openid, '原账号写入')
    await writeAs('other-member', '接手账号写入')
    const restored = []
    for (const openid of [ready.openid, 'other-member']) {
      const client = accountDraftScenario(disk, openid)
      await client.open({ id })
      restored.push(byBinding(renderSavedCompose, client.page, 'onContentInput')?.attr.value)
    }
    t.diagnostic(`冷启动分别恢复 ${JSON.stringify(restored)}`)
    assert.deepEqual(restored, ['原账号写入', '接手账号写入'])
  })

  test(`第169轮 ${id || 'new'} reading and saving a legacy draft leaves ownership unknown`, async t => {
    const stored = { ...saved, openid: ready.openid }
    const disk = { storage: new Map([[slot, stored]]), files: new Set() }
    const first = accountDraftScenario(disk, 'other-member')
    await first.open({ id })
    assert.equal(first.page.data.content, saved.content)
    first.page.onHide()
    await first.page.draftSaveQueue
    assert.equal(disk.storage.get(slot).ownerOpenid, undefined)
    disk.storage.delete('OURS_SESSION_V1')
    const restarted = accountDraftScenario(disk)
    await restarted.open({ id })
    t.diagnostic(`无账号历史的冷启动仍可恢复=${Number(restarted.page.data.content === saved.content)}`)
    assert.equal(restarted.page.data.content, saved.content)
  })
}

test('第169轮 returning to an open composer under a different account hides the old form', async () => {
  const h = accountDraftScenario({ storage: new Map(), files: new Set() })
  renderSavedCompose ??= renderDateScenario()[1]
  await h.open()
  const field = byBinding(renderSavedCompose, h.page, 'onContentInput')
  dispatchCompose(h.page, field, 'bindinput', { value: '原账号的合成正文' })
  h.page.onHide()
  await h.page.draftSaveQueue
  h.network.openid = 'other-member'
  await h.page.onShow()
  assert.equal(byBinding(renderSavedCompose, h.page, 'onContentInput'), undefined)
  const back = byBinding(renderSavedCompose, h.page, 'onReturnFromDraftAccountChange')
  assert.match(text(renderSavedCompose(h.page.data)), /账号已切换/)
  await dispatchCompose(h.page, back, 'bindtap')
  assert.deepEqual(h.navigations, ['back'])
  assert.equal(h.readDraft(), null)
  h.network.openid = ready.openid
  await h.session.bootstrapSession()
  assert.equal(h.readDraft()?.content, '原账号的合成正文')
})

test('第169轮 media copy finishing after A → B → A cannot update either draft', async t => {
  const disk = { storage: new Map(), files: new Set(['/synthetic-handover.jpg']) }
  const h = accountDraftScenario(disk)
  await h.open()
  input(h.page, 'A 先前已保存')
  await h.page.saveDraft()
  const original = structuredClone(h.readDraft())
  let copy
  h.controls.copy = receipt => { copy = receipt }
  await h.page.onPickAlbum()
  h.picks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: '/synthetic-handover.jpg' }] })
  const saving = h.page.draftSaveQueue.catch(error => error)
  assert.ok(copy)
  h.network.openid = 'other-member'
  await h.session.bootstrapSession()
  assert.equal(h.readDraft(), null)
  const other = accountDraftScenario(disk, 'other-member')
  await other.open()
  input(other.page, 'B 独立草稿')
  await other.page.saveDraft()
  h.network.openid = ready.openid
  await h.session.bootstrapSession()
  disk.files.add(copy.destPath)
  copy.success()
  const result = await saving
  t.diagnostic(`迟到副本保留=${Number(disk.files.has(copy.destPath))}，A 新写入=${h.draftWrites.length - 1}`)
  assert.match(result?.message || '', /账号已切换/)
  assert.equal(h.draftWrites.length, 1)
  assert.equal(disk.files.has(copy.destPath), false)
  assert.deepEqual(structuredClone(h.readDraft()), original)
  const otherRequest = other.readDraft().requestId
  const otherImage = `/data/ours-draft-${otherRequest}/retained.jpg`
  disk.files.add(otherImage)
  const otherDrafts = other.load('pages/compose/compose-draft-writer.ts')
  await otherDrafts.saveComposeDraft({ ...other.readDraft(), images: [otherImage] })
  const drafts = h.load('pages/compose/compose-draft-writer.ts')
  assert.equal(drafts.clearComposeDraft(original.requestId), true)
  const restarted = accountDraftScenario(disk, 'other-member')
  await restarted.open()
  assert.equal(restarted.page.data.content, 'B 独立草稿')
  assert.deepEqual(Array.from(restarted.page.data.images), [otherImage])
})

test('第169轮 a new account can save after the original account clears the shared slot', async () => {
  const disk = { storage: new Map(), files: new Set() }
  const h = accountDraftScenario(disk)
  await h.open()
  input(h.page, 'A 的旧稿')
  await h.page.saveDraft()
  renderSavedCompose ??= renderDateScenario()[1]
  const discard = chooseComposeExit(h.page, byBinding(renderSavedCompose, h.page, exitBinding), discardDraft)
  await flush()
  h.modals.at(-1).success({ confirm: true })
  await discard
  assert.equal(h.readDraft(), null)
  h.network.openid = 'other-member'
  await h.session.bootstrapSession()
  const second = h.createPage()
  const opening = second.onLoad({})
  second.onShow()
  await opening
  assert.equal(second.data.content, '')
  dispatchCompose(second, byBinding(renderSavedCompose, second, 'onContentInput'), 'bindinput', { value: 'B 第一次保存' })
  second.onUnload()
  await second.draftSaveQueue
  assert.equal(h.readDraft()?.content, 'B 第一次保存')
  h.network.openid = ready.openid
  await h.session.bootstrapSession()
  assert.equal(h.readDraft(), null)
  const restarted = accountDraftScenario(disk, 'other-member')
  await restarted.open()
  assert.equal(restarted.page.data.content, 'B 第一次保存')
})

test('第169轮 a saved publish receipt cannot be applied after A → B → A', async () => {
  const h = accountDraftScenario({ storage: new Map(), files: new Set() })
  await h.open()
  input(h.page, '待发布的合成正文')
  const saved = await h.page.saveDraft()
  const drafts = h.load('pages/compose/compose-draft-writer.ts')
  drafts.protectComposePublishRequest(saved, { pendingResult: true })
  h.network.openid = 'other-member'
  await h.session.bootstrapSession()
  assert.equal(h.readDraft(), null)
  assert.equal(drafts.clearComposeDraft(saved.draft.requestId), false)
  h.network.openid = ready.openid
  await h.session.bootstrapSession()
  assert.throws(() => drafts.protectComposePublishRequest(saved, { pendingResult: false }), /发布草稿已变化/)
  assert.equal(h.readDraft()?.pendingResult, true)
})

test('第169轮 an offline cached account must be verified before its recorded draft is shown', async () => {
  renderSavedCompose ??= renderDateScenario()[1]
  const couple = { id: 'space', startDate: '2020-01-01', memberA: { openid: ready.openid } }
  for (const openid of [ready.openid, 'other-member']) {
    const saved = { ...draft, ownerOpenid: ready.openid }
    const disk = { storage: new Map([['OURS_SESSION_V1', { ...ready, couple }], ['OURS_DRAFT_V2_space_A_new', saved]]),
      files: new Set() }
    const h = accountDraftScenario(disk, openid)
    h.network.offline = true
    const opening = h.open()
    await flush()
    h.timers.find(timer => timer.delay === 400 && timer.callback)?.callback()
    await opening
    const field = () => byBinding(renderSavedCompose, h.page, 'onContentInput')
    assert.equal(field(), undefined)
    assert.match(text(renderSavedCompose(h.page.data)), /请联网确认账号后再恢复草稿/)
    h.network.offline = false
    await dispatchCompose(h.page, byBinding(renderSavedCompose, h.page, 'onRetryEdit'), 'bindtap')
    assert.equal(field()?.attr.value, openid === ready.openid ? saved.content : '')
    assert.deepEqual(disk.storage.get('OURS_DRAFT_V2_space_A_new'), saved)
  }
})

test('第169轮 an unverified cached identity does not become the owner of a new offline draft', async () => {
  const couple = { id: 'space', startDate: '2020-01-01', memberA: { openid: ready.openid } }
  const disk = { storage: new Map([['OURS_SESSION_V1', { ...ready, couple }]]), files: new Set() }
  const h = accountDraftScenario(disk)
  h.network.offline = true
  const opening = h.open()
  await flush()
  h.timers.find(timer => timer.delay === 400 && timer.callback)?.callback()
  await opening
  input(h.page, '离线合成草稿')
  await h.page.saveDraft()
  const key = 'OURS_DRAFT_V2_space_A_new'
  assert.equal(disk.storage.get(key)?.content, '离线合成草稿')
  assert.equal(disk.storage.get(key)?.ownerOpenid, undefined)
  h.network.offline = false
  await h.session.bootstrapSession()
  await h.page.saveDraft()
  assert.equal(disk.storage.get(key)?.ownerOpenid, undefined)
})

test('第161轮 long publish draft baseline', async t => {
  renderSavedCompose ??= renderDateScenario()[1]
  const folder = `/data/ours-draft-${draft.requestId}`
  const saved = {
    ...draft,
    content: `${'这是用于本地性能量测的合成草稿。'.repeat(10)}\n`.repeat(25),
    momentDate: '2020-01-02',
    images: Array.from({ length: 7 }, (_, index) => `${folder}/photo-${index + 1}.jpg`),
    video: `${folder}/video.mp4`,
    videoCover: `${folder}/video.jpg`,
    livePhotos: [{ id: 'synthetic-live', cover: `${folder}/live.jpg`, video: `${folder}/live.mp4`, duration: 3 }],
    voice: { path: `${folder}/voice.mp3`, duration: 8 },
  }
  const files = new Set([...saved.images, saved.video, saved.videoCover, saved.livePhotos[0].cover,
    saved.livePhotos[0].video, saved.voice.path])
  const disk = { storage: new Map(), files }
  const h = scenario({ disk, saved, measure: true })
  const { page } = h
  const key = 'OURS_DRAFT_V2_space_A_new'
  const node = binding => byBinding(renderSavedCompose, page, binding)
  const renderedImages = () => nodes(renderSavedCompose(page.data)).filter(({ tag, attr }) => tag === 'wx-image' && attr.class !== 'compose-live-fallback')
    .map(({ attr }) => attr.src)
  const counters = () => ({ setDataCalls: h.writes.length, draftWrites: h.draftWrites.length, ...h.metrics })
  const measurePhase = async (label, run) => {
    const before = counters()
    await run()
    const delta = Object.fromEntries(Object.entries(counters()).map(([name, value]) => [name, value - before[name]]))
    t.diagnostic(`${label} ${JSON.stringify(delta)}`)
  }
  const hide = async () => {
    page.onHide()
    await page.draftSaveQueue
  }
  const show = async () => {
    await page.onShow()
    await page.draftSaveQueue
  }
  const edits = [...'仍然保留每一次连续输入。']
  t.diagnostic(`fixture ${JSON.stringify({ contentLength: saved.content.length,
    contentBytes: Buffer.byteLength(saved.content, 'utf8'), localFiles: files.size, inputEvents: edits.length })}`)

  await measurePhase('first open', () => h.open())
  assert.equal(node('onContentInput').attr.value, saved.content)
  assert.equal(page.requestId, saved.requestId)
  assert.deepEqual(renderedImages(), saved.images)
  assert.equal(page.data.video, saved.video)
  assert.equal(page.data.videoCover, saved.videoCover)
  assert.deepEqual(structuredClone(page.data.livePhotos), saved.livePhotos)
  assert.deepEqual(structuredClone(page.data.voice), saved.voice)
  assert.equal(page.data.mediaRemaining, 0)
  assert.equal(page.data.draftSaveStatus, 'saved')

  for (const lap of [1, 2]) {
    const writesBefore = h.draftWrites.length
    const before = disk.storage.get(key)
    await measurePhase(`hide without edits ${lap}`, hide)
    assert.equal(h.draftWrites.length - writesBefore, lap === 1 ? 1 : 0)
    assert.deepEqual(disk.storage.get(key), { ...saved, pendingResult: false })
    if (lap === 2) assert.equal(disk.storage.get(key), before, 'reuse the stored snapshot')
    await measurePhase(`show without edits ${lap}`, show)
    assert.equal(node('onContentInput').attr.value, saved.content)
    assert.deepEqual(renderedImages(), saved.images)
    assert.equal(node('onSkipMissingDraftMedia'), undefined)
    assert.equal(page.data.draftSaveStatus, 'saved')
  }

  const field = node('onContentInput')
  page[field.attr.bindfocus]({ type: 'focus' })
  let content = saved.content
  await measurePhase('consecutive input', () => {
    for (const character of edits) {
      content += character
      dispatchCompose(page, field, 'bindinput', { value: content })
    }
  })
  assert.equal(node('onContentInput').attr.value, content)
  assert.equal(disk.storage.get(key).content, saved.content)
  const otherTimers = [page.businessDayTimer, ...Object.values(page.mediaMountTimers ?? {})]
  const activeTimers = h.timers.filter((timer, index) => timer.callback && !otherTimers.includes(index + 1))
  assert.deepEqual(activeTimers.map(timer => timer.delay), [600])
  let writesBefore = h.draftWrites.length
  await measurePhase('debounced save', async () => {
    activeTimers[0].callback()
    await page.draftSaveQueue
  })
  assert.equal(h.draftWrites.length - writesBefore, 1)
  assert.equal(disk.storage.get(key).content, content)
  assert.equal(page.data.draftSaveStatus, 'saved')

  // Hide before the next debounce fires, so the lifecycle must save this input.
  content += '再'
  dispatchCompose(page, field, 'bindinput', { value: content })
  writesBefore = h.draftWrites.length
  await measurePhase('hide with pending input', hide)
  assert.equal(h.draftWrites.length - writesBefore, 1)
  assert.equal(disk.storage.get(key).content, content)
  const [expired, ...remaining] = saved.images
  assert.equal(files.delete(expired), true)
  writesBefore = h.draftWrites.length
  await measurePhase('show after one local image expires', show)
  assert.equal(h.draftWrites.length - writesBefore, 1)
  assert.equal(node('onContentInput').attr.value, content)
  assert.deepEqual(renderedImages(), remaining)
  assert.ok(node('onSkipMissingDraftMedia'))
  assert.equal(page.data.mediaRemaining, 1)

  const reopened = scenario({ disk })
  await reopened.open()
  assert.equal(reopened.page.data.content, content)
  assert.equal(reopened.page.requestId, saved.requestId)
  assert.deepEqual(Array.from(reopened.page.data.images), remaining)
  assert.ok(byBinding(renderSavedCompose, reopened.page, 'onSkipMissingDraftMedia'))
  assert.deepEqual(h.submissions, [])
  assert.deepEqual(h.navigations, [])
})

for (const edit of [false, true]) {
  const mode = edit ? 'edit' : 'publish'
  const editId = edit ? 'edit-id' : ''

  test(`第161轮 ${mode} lifecycle reuses a verified draft and retries when storage cannot be read`, async () => {
    const h = scenario({ edit })
    const { page } = h
    await h.open()
    const content = '自动保存后的合成正文'
    input(page, content)
    h.timers.findLast(timer => timer.delay === 600 && timer.callback).callback()
    await page.draftSaveQueue
    const stored = h.readDraft(editId)
    assert.equal(stored.content, content)
    assert.equal(h.draftWrites.length, 1)

    const loaded = h.createPage()
    const opening = loaded.onLoad(edit ? { id: editId } : {})
    loaded.onShow()
    await opening
    assert.equal(loaded.data.content, content)
    loaded.onHide()
    await loaded.draftSaveQueue
    assert.equal(h.draftWrites.length, 1, 'the first hide can reuse a draft written by the app')
    await loaded.onShow()
    loaded.onUnload()
    await loaded.draftSaveQueue
    assert.equal(h.draftWrites.length, 1, 'unload can reuse the same stored snapshot')

    h.controls.failDraftRead = true
    page.onHide()
    await assert.rejects(page.draftSaveQueue, /synthetic draft read failure/)
    assert.equal(page.data.draftSaveStatus, 'failed')
    h.controls.failDraftRead = false
    assert.deepEqual(h.readDraft(editId), stored)
    assert.equal(h.draftWrites.length, 1)

    h.controls.failStorage = false
    await page.onShow()
    page.onHide()
    await page.draftSaveQueue
    assert.equal(h.draftWrites.length, 2, 'retry after a failed write')
    assert.equal(page.data.draftSaveStatus, 'saved')

    await page.onShow()
    const newest = '防抖结束前退出的最新正文'
    input(page, newest)
    const timer = h.timers.findLast(item => item.delay === 600 && item.callback)
    page.onUnload()
    await page.draftSaveQueue
    assert.equal(timer.callback, null)
    assert.equal(h.draftWrites.length, 3)
    assert.equal(h.readDraft(editId).content, newest)
  })

  test(`第161轮 ${mode} lifecycle compares against the preceding queued save`, async () => {
    const h = scenario({ edit })
    const { page } = h
    await h.open()
    const content = '原页面已保存的合成正文'
    input(page, content)
    h.timers.findLast(timer => timer.delay === 600 && timer.callback).callback()
    await page.draftSaveQueue
    const stored = h.readDraft(editId)
    assert.equal(stored.content, content)

    // Queue a second page's save without letting its video copy finish yet.
    const otherPage = h.createPage()
    const opening = otherPage.onLoad(edit ? { id: editId } : {})
    otherPage.onShow()
    await opening
    const video = '/synthetic-queued-video.mp4'
    h.files.add(video)
    let copy
    h.controls.copy = options => { copy = options }
    const otherContent = '并发保存的合成正文'
    input(otherPage, otherContent)
    await otherPage.onPickVideo()
    h.picks.at(-1).success({ tempFiles: [{ fileType: 'video', tempFilePath: video }] })
    assert.equal(copy?.srcPath, video)
    const queued = otherPage.draftSaveQueue
    page.onHide()
    assert.equal(h.readDraft(editId).content, content)
    assert.equal(h.draftWrites.length, 1)
    h.files.add(copy.destPath)
    copy.success()
    assert.equal((await queued).draft.content, otherContent)
    await page.draftSaveQueue
    assert.equal(h.draftWrites.length, 3, 'a different queued snapshot must not suppress the later save')
    assert.deepEqual(h.readDraft(editId), stored)
  })
}

for (const edit of [false, true]) {
  test(`compiled ${edit ? 'edit' : 'publish'} draft exit retries a failed removal after reverting input`, async t => {
    const id = edit ? 'edit-id' : ''
    const baseline = edit ? '原回忆' : ''
    const disk = { storage: new Map(), files: new Set() }
    const s = await draftExitScenario(scenario({ disk }), edit ? { id } : {})
    const change = value => dispatchCompose(s.page, s.node('onContentInput'), 'bindinput', { value })
    change('不应再次恢复的合成正文')
    s.timers.at(-1).callback()
    await s.page.draftSaveQueue
    assert.equal(s.readDraft(id).content, '不应再次恢复的合成正文')

    change(baseline)
    s.controls.failDraftRemoval = true
    const exit = s.tap()
    await flush()
    for (const call of s.native) call.success()
    await exit
    if (s.navigations.length) {
      const reopened = scenario({ disk, edit })
      await reopened.open()
      t.diagnostic(`removal failure: reopened content=${JSON.stringify(reopened.page.data.content)}`)
    }
    assert.deepEqual(s.navigations, [], 'cannot leave while the previous draft would be restored')
    assert.equal(s.readDraft(id).content, '不应再次恢复的合成正文')
    assert.equal(s.page.data.content, baseline)
    assert.match(text(renderSavedCompose(s.page.data)), /草稿未能保存/)
    assert.equal(s.toasts.at(-1), '草稿保存失败，请重试')

    s.controls.failDraftRemoval = false
    const retry = s.tap()
    await flush()
    assert.equal(s.readDraft(id), null, 'clear stale draft before native navigation')
    assert.deepEqual(s.navigations, ['back'])
    s.native[0].success()
    await retry
    s.page.onHide()
    s.page.onUnload()
    const afterRetry = scenario({ disk, edit })
    await afterRetry.open()
    assert.equal(afterRetry.page.data.content, baseline)
    assert.equal(afterRetry.readDraft(id), null)
    assert.deepEqual(s.submissions, [])
  })
}

for (const edit of [false, true]) {
  test(`compiled ${edit ? 'edit' : 'publish'} draft reopen waits for removal after system back`, async t => {
    const options = edit ? { id: 'edit-id' } : {}
    const s = await draftExitScenario(scenario(), options)
    const { page } = s
    const clip = '/synthetic-reverted.mp4'
    s.files.add(clip)
    let finishCopy
    s.controls.copy = copy => { finishCopy = () => { s.files.add(copy.destPath); copy.success() } }
    await dispatchCompose(page, s.node(videoEntry(page)), 'bindtap')
    s.picks[0].success({ tempFiles: [{ fileType: 'video', tempFilePath: clip }] })
    assert.equal(typeof finishCopy, 'function')
    dispatchCompose(page, s.node('onRemoveVideo'), 'bindtap')
    page.onUnload()

    const reopened = s.createPage()
    const opening = reopened.onLoad(options)
    reopened.onShow()
    await flush()
    assert.equal(reopened.data.editLoading || reopened.data.draftLoading, true)
    finishCopy()
    await opening
    t.diagnostic(`after reopen: video=${JSON.stringify(reopened.data.video)}, restore notices=${s.toasts.length}`)
    assert.equal(reopened.data.video, '', 'the removed video must not reappear in the new page')
    assert.equal(s.readDraft(options.id), null)
    assert.ok(!s.toasts.includes('已恢复上次草稿'))
  })
}

for (const options of [{}, { id: 'edit-id' }, { recapMonth: '2024-02' }]) {
  const mode = options.id ? 'edit' : options.recapMonth ? 'recap' : 'new'
  test(`draft exit ${mode}: pending and successful back taps share one navigation and one draft write`, async () => {
    const s = await draftExitScenario(scenario(), options)
    input(s.page, '退出前只写一次的正文')
    const first = s.tap()
    const whilePending = s.tap()
    await flush()
    assert.equal(s.readDraft(options.id).content, '退出前只写一次的正文')
    s.native[0].success()
    await Promise.all([first, whilePending])
    const repeated = s.tap()
    await flush()
    s.native[1]?.success()
    await repeated
    s.page.onHide()
    s.page.onUnload()
    await s.page.draftSaveQueue
    assert.deepEqual(s.navigations, ['back'], 'a native success can arrive before hide')
    assert.equal(s.draftWrites.length, 1)
  })
}

for (const phase of ['native back pending', 'native back succeeded before hide']) {
  test(`compiled draft exit: freezes all draft changes with ${phase}`, async t => {
    const place = { name: '已保存地点', address: '', latitude: 31, longitude: 121 }
    const images = ['/data/ours-draft-restored-request/first.jpg', '/data/ours-draft-restored-request/second.jpg']
    const video = '/data/ours-draft-restored-request/video.mp4'
    const h = scenario({ saved: { ...draft, images, video, location: place.name, locationFull: place } })
    for (const file of [...images, video, '/picked.jpg']) h.files.add(file)
    const s = await draftExitScenario(h)
    const { page, node } = s
    const write = node('onContentInput'), date = node('onPickMomentDate')
    const tag = composeTagButtons(page).find(({ attr }) => attr['data-key'] !== page.data.tagSelected)
    const pickLocation = node('onPickLocation'), clearLocation = node('onClearLocation')
    const removeImage = node('onRemoveImage'), setImageCover = node('onSetImageCover'), removeVideo = node('onRemoveVideo')
    const pickAlbum = node('onPickAlbum')
    dispatchCompose(page, write, 'bindinput', { value: '退出前的最终正文' })
    assert.notEqual(tag.attr['data-key'], page.data.tagSelected)
    dispatchCompose(page, pickLocation, 'bindtap')
    const staleLocation = s.controls.locationPicker
    dispatchCompose(page, pickLocation, 'bindtap')
    const locationPicker = s.controls.locationPicker
    await dispatchCompose(page, pickAlbum, 'bindtap')
    const exit = s.tap()
    await flush()
    assert.deepEqual(s.navigations, ['back'])
    assert.equal(s.draftWrites.length, 1)
    const saved = s.readDraft()
    assert.equal(saved.content, '退出前的最终正文')
    const form = () => structuredClone({ content: page.data.content, momentDate: page.data.momentDate,
      tagSelected: page.data.tagSelected, images: page.data.images, video: page.data.video, locationFull: page.data.locationFull })
    const before = form()
    if (phase === 'native back succeeded before hide') {
      s.native[0].success()
      await exit
    }
    const disabled = ['onContentInput', 'onPickMomentDate', 'onPickAlbum', 'onPickTag']
      .map(binding => node(binding).attr.disabled)

    // Dispatch bindings captured before the transition, as with native events already queued.
    dispatchCompose(page, write, 'bindinput', { value: '已过最终快照的输入' })
    dispatchCompose(page, date, 'bindchange', { value: '2026-02-02' })
    dispatchCompose(page, tag, 'bindtap')
    dispatchCompose(page, clearLocation, 'bindtap')
    dispatchCompose(page, pickLocation, 'bindtap')
    dispatchCompose(page, setImageCover, 'catchtap')
    dispatchCompose(page, removeImage, 'catchtap')
    dispatchCompose(page, removeVideo, 'bindtap')
    s.picks[0].success(pickImage)
    // The newest request was valid at exit. Its predecessor was already invalidated.
    staleLocation.success({ ...place, name: '过期的地点结果' })
    locationPicker.success({ ...place, name: '退出前的地点请求' })
    s.controls.locationPicker.success({ ...place, name: '转场中派发的地点请求' })
    const during = form()
    s.native[0].success()
    await exit
    page.onHide()
    page.onUnload()
    await page.draftSaveQueue
    t.diagnostic(`draft writes before navigation = 1, after hide/unload = ${s.draftWrites.length}`)
    assert.deepEqual(during, before, 'queued WXML events and native callbacks must keep the final in-memory snapshot')
    assert.equal(s.controls.locationPicker, locationPicker)
    assert.deepEqual(disabled, [true, true, true, true])
    assert.equal(s.draftWrites.length, 1)
    assert.deepEqual(s.readDraft(), saved)
  })
}

for (const resume of ['fallback failure', 'same-session return']) {
  test(`compiled draft exit: ${resume} unlocks edits but retires pending picker callbacks`, async t => {
    const s = await draftExitScenario()
    const { page, node } = s
    s.files.add('/picked.jpg')
    dispatchCompose(page, node('onContentInput'), 'bindinput', { value: '已保存正文' })
    dispatchCompose(page, node('onPickLocation'), 'bindtap')
    const stalePlace = s.controls.locationPicker
    await dispatchCompose(page, node('onPickAlbum'), 'bindtap')
    const exit = s.tap()
    await flush()
    assert.equal(s.draftWrites.length, 1)
    if (resume === 'fallback failure') {
      s.native[0].fail()
      await flush()
      assert.equal(s.native[1].destination, momentsTab)
      s.native[1].fail()
      await exit
    } else {
      s.native[0].success()
      await exit
      page.onHide()
      await page.onShow()
    }
    const write = node('onContentInput'), date = node('onPickMomentDate')
    dispatchCompose(page, write, 'bindinput', { value: '重新编辑的正文' })
    dispatchCompose(page, date, 'bindchange', { value: '2024-04-05' })
    stalePlace.success({ name: '退出前的地图回调', latitude: 31, longitude: 121 })
    s.picks[0].success(pickImage)
    const retry = s.tap()
    await flush()
    assert.equal(s.native.at(-1).destination, 'back')
    s.native.at(-1).success()
    await retry
    page.onHide()
    page.onUnload()
    await page.draftSaveQueue
    const saved = s.readDraft()
    t.diagnostic(`draft writes after first exit = 1, after edited retry = ${s.draftWrites.length}`)
    assert.equal(saved.content, '重新编辑的正文')
    assert.equal(saved.momentDate, '2024-04-05')
    assert.equal(saved.locationFull, null, 'an abandoned location picker must stay invalid after unlocking')
    assert.deepEqual(saved.images, [])
    assert.deepEqual([write.attr.disabled, date.attr.disabled], [false, false])
    assert.equal(s.draftWrites.length, 2)
  })
}

test('compiled draft exit: retry saves edits whose debounce write failed', async t => {
  const s = await draftExitScenario()
  const { page, node } = s
  dispatchCompose(page, node('onContentInput'), 'bindinput', { value: '第一次退出的正文' })
  const first = s.tap()
  await flush()
  s.native[0].fail()
  await flush()
  s.native[1].fail()
  await first
  const previous = s.readDraft()
  assert.equal(s.draftWrites.length, 1)

  dispatchCompose(page, node('onContentInput'), 'bindinput', { value: '尚未落盘的新正文' })
  s.controls.failStorage = true
  s.timers.at(-1).callback()
  await page.draftSaveQueue.catch(() => {})
  assert.equal(page.data.draftSaveStatus, 'failed')
  assert.deepEqual(s.readDraft(), previous)
  assert.equal(s.draftWrites.length, 1)

  s.controls.failStorage = false
  const retry = s.tap()
  await flush()
  s.native.at(-1).success()
  await retry
  page.onHide()
  page.onUnload()
  await page.draftSaveQueue
  t.diagnostic(`draft writes before failed debounce = 1, after retry = ${s.draftWrites.length}`)
  assert.equal(s.readDraft().content, '尚未落盘的新正文')
  assert.equal(s.draftWrites.length, 2)
})

test('compiled draft exit: a pending skip-media confirmation cannot change the draft after a failed exit', async t => {
  const s = await draftExitScenario(scenario({ saved: { ...draft, images: ['/expired.jpg'] } }))
  const { page, node } = s
  dispatchCompose(page, node('onSkipMissingDraftMedia'), 'bindtap')
  const skip = s.modals[0]
  assert.equal(skip.title, '跳过已失效的媒体？')
  const exit = s.tap()
  await flush()
  assert.equal(s.modals[1].title, '部分附件未保存')
  s.modals[1].success({ confirm: true })
  await flush()
  assert.equal(s.draftWrites.length, 1)
  s.native[0].fail()
  await flush()
  s.native[1].fail()
  await exit
  skip.success({ confirm: true })
  await page.draftSaveQueue
  t.diagnostic(`draft writes after failed navigation and stale media confirmation = ${s.draftWrites.length}`)
  assert.equal(s.draftWrites.length, 1)
  assert.equal(page.data.missingDraftMedia, true)
  assert.equal(s.readDraft().missingMedia, true)
  dispatchCompose(page, node('onSkipMissingDraftMedia'), 'bindtap')
  s.modals[2].success({ confirm: true })
  await page.draftSaveQueue
  assert.equal(s.draftWrites.length, 2)
  assert.equal(s.readDraft().missingMedia, false)
})

test('compiled draft exit: a pending receipt-to-new confirmation owns the exit entry', async t => {
  const s = await draftExitScenario(scenario({ saved: { ...draft, existingMomentId: 'published',
    publishCorrection: true, correctionMediaPending: true } }))
  const before = s.readDraft()
  const start = s.tap('用草稿开始新稿', 'onStartFromPublishDraft')
  assert.equal(s.modals[0].title, '用草稿开始新稿？')
  const competing = s.tap()
  await flush()
  const during = { native: s.native.length, writes: s.draftWrites.length, draft: s.readDraft() }
  s.native[0]?.success()
  await competing
  s.modals[0].success({ confirm: false })
  await start
  const retry = s.tap()
  await flush()
  s.native.at(-1)?.success()
  await retry
  s.page.onHide()
  s.page.onUnload()
  await s.page.draftSaveQueue
  t.diagnostic(`during confirmation: ${during.native} navigations, ${during.writes} draft writes; after exit: ${s.draftWrites.length} draft writes`)
  assert.deepEqual(during, { native: 0, writes: 0, draft: before })
  assert.deepEqual(s.navigations, ['back'])
  assert.equal(s.readDraft().requestId, before.requestId)
  assert.equal(s.draftWrites.length, 1)
})

for (const [oldDestination, outcome] of [['back', 'success'], ['back', 'fail'], [momentsTab, 'fail']]) {
  test(`draft exit: old ${oldDestination} ${outcome} cannot block or release a retry after show`, async () => {
    const s = await draftExitScenario()
    input(s.page, '隐藏前的正文')
    const old = s.tap()
    await flush()
    if (oldDestination === momentsTab) {
      s.native[0].fail()
      await flush()
    }
    const stale = s.native.at(-1)
    assert.equal(stale.destination, oldDestination)
    s.page.onHide()
    await s.page.onShow()
    const current = s.tap()
    await flush()
    const reachedNativeBeforeOldCallback = s.native.at(-1) !== stale
    stale[outcome]()
    await old
    const repeated = s.tap()
    await flush()
    for (const call of s.native) if (call !== stale) call.success()
    await Promise.all([current, repeated])
    s.page.onHide()
    s.page.onUnload()
    await s.page.draftSaveQueue
    assert.equal(reachedNativeBeforeOldCallback, true, 'first tap after show must reach native before the old callback')
    assert.deepEqual(s.navigations, oldDestination === 'back' ? ['back', 'back'] : ['back', momentsTab, 'back'])
    assert.deepEqual(s.toasts, [])
    assert.equal(s.draftWrites.length, 1, 'retrying the unchanged draft must not write it again')
  })
}

test('draft exit: active fallback failure permits retry without rewriting an unchanged draft', async () => {
  const s = await draftExitScenario()
  input(s.page, '原生退出失败后保留的正文')
  const first = s.tap()
  await flush()
  s.native[0].fail()
  await flush()
  s.native[1].fail()
  await first
  assert.deepEqual(s.toasts, ['退出失败，请重试'])
  const retry = s.tap()
  await flush()
  s.native[2].success()
  await retry
  s.page.onHide()
  s.page.onUnload()
  await s.page.draftSaveQueue
  assert.deepEqual(s.navigations, ['back', momentsTab, 'back'])
  assert.equal(s.draftWrites.length, 1)
})

for (const fallbackFails of [false, true]) {
  test(`第368轮 首页进入 compose 保存草稿后处理原生退出回执（兜底${fallbackFails ? '失败后重试' : '成功'}）`, async t => {
    const [renderHome, renderCompose] = renderDateScenario()
    const h = scenario()
    const home = h.loadPage('home')
    home.setData({ ready: true, recentLoaded: true, hasRecent: false })
    dispatchCompose(home, byBinding(renderHome, home, 'onTapCompose'), 'bind:action')
    assert.deepEqual(h.navigations, ['/pages/compose/compose'])
    await h.open()
    const node = binding => byBinding(renderCompose, h.page, binding)
    const body = '退出前保存的合成正文'
    dispatchCompose(h.page, node('onContentInput'), 'bindinput', { value: body })
    const callbacks = []
    h.controls.navigationCallbacks = (destination, options) => { callbacks.push({ destination, options }) }
    const tapExit = () => {
      const button = node(exitBinding)
      assert.equal(text(button).trim(), '离开')
      assert.equal(button.attr.disabled, false)
      return chooseComposeExit(h.page, button)
    }
    const exiting = tapExit()
    await flush()
    assert.equal(node(exitBinding).attr.disabled, true)
    assert.equal(h.readDraft().content, body)
    assert.deepEqual(callbacks.map(call => call.destination), ['back'])
    callbacks[0].options.fail({ errMsg: 'navigateBack:fail synthetic' })
    await flush()
    assert.deepEqual(callbacks.map(call => call.destination), ['back', momentsTab])
    assert.equal(node(exitBinding).attr.disabled, true)
    assert.deepEqual(h.toasts, [])
    if (fallbackFails) {
      callbacks[1].options.complete({ errMsg: 'switchTab:fail synthetic' })
      await exiting
      assert.deepEqual(h.toasts, ['退出失败，请重试'])
      assert.equal(node('onContentInput').attr.value, body)
      const retry = tapExit()
      await flush()
      assert.deepEqual(callbacks.map(call => call.destination), ['back', momentsTab, 'back'])
      callbacks[2].options.success()
      await retry
    } else {
      callbacks[1].options.success()
      await exiting
      assert.deepEqual(h.toasts, [])
    }
    h.page.onHide()
    h.page.onUnload()
    await h.page.draftSaveQueue
    assert.equal(h.readDraft().content, body)
    assert.equal(h.draftWrites.length, 1)
    assert.deepEqual(h.submissions, [])
    t.diagnostic(`导航=${callbacks.map(call => call.destination).join(' → ')}，失败提示=${h.toasts.length}，草稿写入=${h.draftWrites.length}，发布请求=${h.submissions.length}`)
  })
}

test('draft exit: a new edit after hide and show is saved before retrying', async () => {
  const s = await draftExitScenario()
  input(s.page, '第一次退出的正文')
  const old = s.tap()
  await flush()
  s.native[0].success()
  await old
  s.page.onHide()
  await s.page.onShow()
  input(s.page, '回到原页后更新的正文')
  const retry = s.tap()
  await flush()
  const latest = s.readDraft().content
  s.native[1]?.success()
  await retry
  s.page.onHide()
  s.page.onUnload()
  await s.page.draftSaveQueue
  assert.equal(latest, '回到原页后更新的正文')
  assert.deepEqual(s.navigations, ['back', 'back'])
  assert.equal(s.draftWrites.length, 2, 'each revision is saved once')
})

for (const boundary of ['hide', 'unload', 'account change', 'account switch back']) {
  test(`draft exit: native failure after ${boundary} has no stale effects`, async () => {
    const h = boundary.startsWith('account') ? syntheticDateSpace('2020-01-01').client('A') : scenario()
    const s = await draftExitScenario(h)
    input(s.page, '只属于原会话的草稿')
    const first = s.tap()
    await flush()
    let retry
    if (boundary === 'hide') s.page.onHide()
    else if (boundary === 'unload') s.page.onUnload()
    else {
      const original = s.session.getSession()
      s.network.sessionOpenid = 'another-synthetic-account'
      assert.notEqual((await s.session.bootstrapSession()).openid, original.openid)
      await s.tap()
      assert.deepEqual(s.navigations, ['back'])
      if (boundary === 'account switch back') {
        s.network.sessionOpenid = original.openid
        assert.equal((await s.session.bootstrapSession()).openid, original.openid)
        await s.page.onShow()
        retry = s.tap()
        await flush()
      }
    }
    const writesBeforeCallback = s.writes.length
    s.native[0].fail()
    await first
    const writesAfterCallback = s.writes.length
    s.native[1]?.success()
    await retry
    await s.page.draftSaveQueue
    assert.deepEqual(s.navigations, retry ? ['back', 'back'] : ['back'])
    assert.deepEqual(s.toasts, [])
    assert.equal(writesAfterCallback, writesBeforeCallback)
    assert.equal(s.draftWrites.length, retry ? 2 : 1, 'a new account generation must validate and save independently')
  })
}

for (const correction of [false, true]) {
  test(`draft exit: compiled ${correction ? 'correction' : 'ordinary'} discard retries without restoring the deleted draft`, async () => {
    const saved = correction ? { ...draft, existingMomentId: 'published', publishCorrection: true, correctionMediaPending: true } : draft
    const s = await draftExitScenario(scenario({ saved }))
    const old = s.tap(discardDraft, correction ? 'onDiscardPublishCorrection' : exitBinding)
    await flush()
    s.modals[0].success({ confirm: true })
    await flush()
    assert.equal(s.readDraft(), null)
    s.page.onHide()
    await s.page.onShow()
    const retry = s.tap('退出', 'onCancel')
    await flush()
    const reachedNativeBeforeOldCallback = s.native.length === 2
    s.native[0].fail()
    await old
    s.native[1]?.success()
    await retry
    s.page.onHide()
    s.page.onUnload()
    await s.page.draftSaveQueue
    assert.equal(reachedNativeBeforeOldCallback, true)
    assert.deepEqual(s.navigations, ['back', 'back'])
    assert.equal(s.draftWrites.length, 0)
    assert.equal(s.readDraft(), null)
  })
}

test('draft exit: a failed local write stays on the page and saves once when retried', async () => {
  const s = await draftExitScenario()
  input(s.page, '本地写入重试的正文')
  s.controls.failStorage = true
  await s.tap()
  assert.deepEqual(s.toasts, ['草稿保存失败，请重试'])
  assert.deepEqual(s.navigations, [])
  assert.equal(s.draftWrites.length, 0)
  s.controls.failStorage = false
  const retry = s.tap()
  await flush()
  s.native[0].success()
  await retry
  s.page.onHide()
  s.page.onUnload()
  await s.page.draftSaveQueue
  assert.equal(s.readDraft().content, '本地写入重试的正文')
  assert.equal(s.draftWrites.length, 1)
})

test('leaving a pristine historical recap form does not change the next new draft date', async () => {
  const h = scenario()
  await h.open({ recapMonth: '2024-06' })
  assert.equal(h.page.data.momentDate, '2024-06-01')
  h.page.onHide()
  h.page.onUnload()
  await h.page.draftSaveQueue
  assert.equal(h.readDraft(), null)
  const regular = h.createPage()
  await regular.onLoad({})
  assert.equal(regular.data.momentDate, regular.data.maxMomentDate)
})

test('editing rechecks the date after saving the draft and keeps it until the user corrects it', async () => {
  const markup = fs.readFileSync(path.join(root, 'pages/compose/compose.wxml'), 'utf8')
  const [, pickDate] = markup.match(/<picker\b[^>]*mode="date"[^>]*bindchange="(\w+)"/)
  const [, write] = markup.match(/<textarea\b[^>]*bindinput="(\w+)"/)
  const [, render] = renderDateScenario()
  const [, save] = markup.match(/bindtap="(\w+)"[^>]*>\s*{{posting \? '保存中/)
  const [, correctDate] = markup.match(/wx:if="{{momentDateError && !pendingResult}}"[^>]*bindtap="(\w+)"/)
  const h = scenario({ edit: true })
  h.controls.readMoment = async () => ({ authorRole: 'A', content: '旧回忆', momentDate: '2024-06-01' })
  await h.open()
  const selected = '2024-06-15'
  const content = '写到一半的旧回忆'
  h.page[pickDate]({ detail: { value: selected } })
  h.page[write]({ detail: { value: content } })
  await chooseComposeExit(h.page, byBinding(render, h.page, exitBinding))
  assert.deepEqual(h.navigations, ['back'])
  h.page.onUnload()

  const reopened = h.createPage()
  const opening = reopened.onLoad({ id: 'edit-id' })
  reopened.onShow()
  await opening
  assert.equal(reopened.data.momentDate, selected)
  assert.equal(reopened.data.content, content)
  assert.equal(reopened.data.momentDateError, '')

  const syncsBeforeSave = h.controls.syncs
  const saving = reopened[save]()
  assert.equal(reopened.data.posting, true)
  h.controls.startDate = '2024-07-01'
  await saving
  assert.equal(h.submissions.length, 0, 'the edit must not be sent after its date becomes invalid')
  assert.equal(reopened.data.posting, false)
  assert.equal(reopened.data.minMomentDate, '2024-07-01')
  assert.match(reopened.data.momentDateError, /早于.*开始日/)
  assert.equal(h.toasts.at(-1), reopened.data.momentDateError)
  const saved = h.readDraft('edit-id')
  assert.equal(saved.momentDate, selected)
  assert.equal(saved.content, content)
  assert.equal(reopened.data.momentDate, selected)
  assert.equal(reopened.data.content, content)
  assert.equal(h.controls.syncs, syncsBeforeSave, 'rechecking cached bounds must not fetch')

  reopened[correctDate]()
  assert.equal(reopened.data.momentDate, '2024-07-01')
  assert.equal(reopened.data.content, content)
  h.controls.submit = (_id, patch) => {
    assert.deepEqual(structuredClone(patch), { content, momentDate: '2024-07-01' })
  }
  await reopened[save]()
  assert.deepEqual(h.submissions, ['edit-id'])
  assert.equal(reopened.data.saved, true)
})

for (const exit of ['footer cancel', 'system back']) {
  for (const media of ['copied', 'cover expired', 'temporary files expired']) {
    test(`round 265: ordinary video draft via WXML (${exit}, ${media})`, async () => {
      const [, render] = renderDateScenario()
      const clip = '/synthetic-round265.mp4', cover = '/synthetic-round265.jpg'
      const body = '第 265 轮合成正文', date = '2024-06-15'
      const place = { name: '合成地点', address: '合成地址', latitude: 0, longitude: 0 }
      const disk = { storage: new Map(), files: new Set([clip, cover]) }
      const first = scenario({ disk })
      if (media === 'temporary files expired') {
        first.controls.copy = ({ fail }) => fail(new Error('synthetic copy unavailable'))
      }
      const dispatch = (page, event, binding, detail) => {
        const node = byBinding(render, page, binding)
        assert.equal(node?.attr[event], binding)
        return dispatchCompose(page, node, event, detail)
      }
      const player = page => nodes(render(page.data)).find(node => node.tag === 'wx-video')?.attr
      const renderedText = page => text(render(page.data))
      await first.open()
      const { page } = first
      const requestId = page.requestId
      assert.ok(requestId)
      await dispatch(page, 'bindtap', videoEntry(page))
      assert.ok(first.picks[0].count > 0)
      assert.deepEqual([...first.picks[0].mediaType], ['image', 'video'])
      page.onHide()
      first.picks[0].success({ tempFiles: [{ fileType: 'video', duration: 4, tempFilePath: clip, thumbTempFilePath: cover }] })
      await page.onShow()
      assert.equal(player(page)?.src, clip)
      assert.equal(player(page)?.poster, cover)
      assert.ok(player(page)?.controls)
      await dispatch(page, 'bindtap', videoEntry(page))
      page.onHide()
      first.picks[1].fail({ errMsg: 'chooseMedia:fail cancel' })
      await page.onShow()
      assert.equal(player(page)?.src, clip)
      assert.equal(player(page)?.poster, cover)
      assert.deepEqual(first.toasts, [])
      dispatch(page, 'bindtap', 'onPickLocation')
      first.controls.locationPicker.success(place)
      dispatch(page, 'bindchange', 'onPickMomentDate', { value: date })
      dispatch(page, 'bindinput', 'onContentInput', { value: body })

      if (exit === 'footer cancel') {
        const exiting = chooseComposeExit(page, byBinding(render, page, exitBinding))
        if (media === 'temporary files expired') {
          await flush()
          assert.deepEqual(first.navigations, [])
          assert.equal(first.modals.at(-1)?.confirmText, '继续退出')
          first.modals.at(-1).success({ confirm: true })
        }
        await exiting
        assert.deepEqual(first.navigations, ['back'])
        assert.equal(first.readDraft()?.content, body, 'the latest changes must reach storage before navigating')
        page.onHide()
      }
      // A system back can unload the page without first hiding it.
      page.onUnload()
      await page.draftSaveQueue
      const saved = first.readDraft()
      assert.equal(saved.requestId, requestId)
      assert.equal(saved.content, body)
      assert.equal(saved.momentDate, date)
      assert.deepEqual(saved.locationFull, place)
      assert.deepEqual(first.submissions, [])
      if (media === 'temporary files expired') {
        assert.equal(saved.video, clip)
        assert.equal(saved.videoCover, cover)
      } else {
        assert.match(saved.video, /^\/data\/ours-draft-.*\.mp4$/)
        assert.match(saved.videoCover, /^\/data\/ours-draft-.*\.jpg$/)
        assert.ok(disk.files.has(saved.video))
        assert.ok(disk.files.has(saved.videoCover))
      }
      disk.files.delete(clip)
      disk.files.delete(cover)
      if (media === 'cover expired') disk.files.delete(saved.videoCover)

      const cold = scenario({ disk })
      await cold.open()
      const reopened = cold.page
      assert.equal(reopened.requestId, requestId)
      assert.equal(byBinding(render, reopened, 'onContentInput').attr.value, body)
      assert.equal(byBinding(render, reopened, 'onPickMomentDate').attr.value, date)
      assert.match(text(byBinding(render, reopened, 'onPickLocation')), /合成地点/)
      assert.deepEqual(reopened.data.locationFull, place)
      const missing = byBinding(render, reopened, 'onSkipMissingDraftMedia')
      if (media === 'temporary files expired') {
        assert.equal(player(reopened), undefined)
        assert.match(renderedText(reopened), /草稿媒体已失效/)
        assert.equal(text(missing), '跳过失效媒体')
      } else {
        assert.equal(player(reopened)?.src, saved.video)
        assert.equal(player(reopened)?.poster, media === 'copied' ? saved.videoCover : '')
        assert.equal(missing, undefined, 'a missing optional poster must not block the restored video')
        assert.doesNotMatch(renderedText(reopened), /草稿媒体已失效/)
      }
      assert.deepEqual(cold.submissions, [])
    })
  }
}

test('one tap replaces a video at full quota, while cancel and invalid choices preserve the draft', async () => {
  const h = scenario()
  h.controls.mediaLimit = 2
  for (const file of ['/old.mp4', '/new.mp4', '/poster.jpg']) h.files.add(file)
  await h.open()
  await h.page.onPickVideo()
  h.picks.at(-1).success({ tempFiles: [{ tempFilePath: '/old.mp4' }] })
  await h.page.draftSaveQueue
  const original = h.readDraft()
  h.controls.mediaLimit = 1
  h.page.updateMediaRemaining()
  assert.equal(h.page.data.mediaRemaining, 0)

  await h.page.onPickVideo()
  assert.equal(h.picks.length, 2)
  h.picks.at(-1).fail({ errMsg: 'chooseMedia:fail cancel' })
  assert.equal(h.page.data.video, '/old.mp4')
  assert.deepEqual(h.readDraft(), original)
  assert.deepEqual(h.toasts, [])

  await h.page.onPickVideo()
  h.picks.at(-1).success({ tempFiles: [{ tempFilePath: '/new.mp4', thumbTempFilePath: '/poster.jpg' }] })
  assert.equal(h.page.data.video, '/old.mp4')
  assert.deepEqual(h.readDraft(), original)
  assert.deepEqual(h.toasts, ['视频和封面需要两个媒体名额'])

  await h.page.onPickVideo()
  h.picks.at(-1).success({ tempFiles: [{ tempFilePath: '/new.mp4' }] })
  await h.page.draftSaveQueue
  assert.equal(h.page.data.video, '/new.mp4')
  assert.equal(h.page.data.mediaRemaining, 0)
  assert.notEqual(h.readDraft().video, original.video)
  assert.equal(h.readDraft().requestId, original.requestId)
  assert.equal(h.files.has(h.readDraft().video), true)

  await h.page.onPickVideo()
  h.page.onRemoveVideo({ currentTarget: { dataset: { src: h.page.data.video } } })
  h.picks.at(-1).success({ tempFiles: [{ tempFilePath: '/old.mp4' }] })
  assert.equal(h.page.data.video, '')
})

test('a pending native picker accepts the first choice and ignores repeated media taps', async () => {
  const h = scenario()
  h.files.add('/picked.jpg')
  await h.open()
  h.page.onPickAlbum()
  h.page.onPickAlbum()
  h.page.onPickVideo()
  h.page.onPickLivePhoto()
  assert.equal(h.picks.length, 1)
  assert.equal(h.modals.length, 0)
  h.page.onHide()
  h.picks[0].success(pickImage)
  assert.equal(h.page.data.images.length, 1)
  await h.page.draftSaveQueue
  assert.equal(h.readDraft().images.length, 1)

  h.page.onShow()
  h.page.onPickVideo()
  h.picks[1].fail({ errMsg: 'chooseMedia:fail cancel' })
  h.page.onPickVideo()
  assert.equal(h.picks.length, 3)
  h.picks[1].fail({ errMsg: 'chooseMedia:fail unavailable' })
  h.page.onPickAlbum()
  assert.equal(h.picks.length, 3, 'an old callback cannot release the current picker')
  h.page.onUnload()
  h.picks[2].fail({ errMsg: 'chooseMedia:fail unavailable' })
  assert.deepEqual(h.toasts, [])
  assert.ok(h.writes.every(write => !write.unloaded))
})

test('old-month album return keeps the whole selection and draft while the user resumes writing', async () => {
  const markup = fs.readFileSync(path.join(root, 'pages/compose/compose.wxml'), 'utf8')
  const [, pickAlbum] = markup.match(/<button[^>]*class="media-bar__btn"[^>]*bindtap="(onPickAlbum)"/)
  const [, write] = markup.match(/<textarea\b[^>]*\bbindinput="(\w+)"/)
  const [, render] = renderDateScenario()
  const location = { name: '旧公园', address: '公园路', latitude: 31, longitude: 121 }
  const original = { ...draft, momentDate: '2026-02-15', location: location.name, locationFull: location, images: ['/previous.jpg'] }
  const h = scenario({ saved: original })
  const selected = ['/first.jpg', '/slow.jpg']
  for (const file of [...original.images, ...selected]) h.files.add(file)
  await h.open({ recapMonth: '2026-02' })
  assert.equal(h.page.data.fromRecap, true)
  assert.equal(h.page.data.momentDate, original.momentDate)

  await h.page[pickAlbum]()
  assert.ok(h.picks[0].sourceType.includes('album'))
  assert.ok(h.picks[0].count >= selected.length)
  h.page.onHide()
  await h.page.onShow()
  h.picks[0].fail({ errMsg: 'chooseMedia:fail cancel' })
  assert.equal(h.page.data.mediaPickerPending, false)
  await h.page.draftSaveQueue
  const beforeSelection = h.readDraft()
  assert.equal(beforeSelection.requestId, original.requestId)
  assert.equal(beforeSelection.momentDate, original.momentDate)
  assert.deepEqual(beforeSelection.locationFull, location)
  assert.equal(beforeSelection.images.length, 1)
  assert.deepEqual(h.toasts, ['已恢复上次草稿'])

  const pendingCopies = []
  h.controls.copy = options => {
    if (options.srcPath === '/slow.jpg') pendingCopies.push(options)
    else {
      h.files.add(options.destPath)
      options.success()
    }
  }
  await h.page[pickAlbum]()
  h.page.onHide()
  await h.page.onShow()
  h.page[write]({ detail: { value: '返回相册后继续补记' } })
  const waitingSave = byBinding(render, h.page, 'onSubmit')
  assert.equal(waitingSave.attr.disabled, true)
  assert.equal(text(waitingSave).trim(), '等待相册或相机返回…')
  await h.page[waitingSave.attr.bindtap]()
  assert.equal(h.submissions.length, 0, 'save must wait for the native album result')
  assert.equal(h.page.data.mediaPickerPending, true)
  assert.equal(h.readDraft().requestId, original.requestId)
  assert.equal(h.readDraft().momentDate, original.momentDate)

  h.picks[1].success({ tempFiles: selected.map(tempFilePath => ({ fileType: 'image', tempFilePath })) })
  assert.equal(h.page.data.mediaPickerPending, false)
  await flush()
  assert.equal(pendingCopies.length, 1)
  assert.deepEqual(Array.from(h.page.data.images).slice(1), selected)
  h.page[write]({ detail: { value: '慢照片复制时继续补记' } })
  const closing = chooseComposeExit(h.page, byBinding(render, h.page, exitBinding))
  assert.deepEqual(h.navigations, [])
  h.files.add(pendingCopies[0].destPath)
  pendingCopies[0].success()
  await closing
  assert.deepEqual(h.navigations, ['back'])

  const saved = h.readDraft()
  assert.equal(saved.requestId, original.requestId)
  assert.equal(saved.content, '慢照片复制时继续补记')
  assert.equal(saved.momentDate, original.momentDate)
  assert.deepEqual(saved.locationFull, location)
  assert.equal(saved.images[0], beforeSelection.images[0])
  assert.equal(saved.images.length, 3)
  assert.equal(saved.images[2], pendingCopies[0].destPath)
  assert.ok(saved.images.every(file => h.files.has(file)))

  const reopened = h.createPage()
  await reopened.onLoad({ recapMonth: '2026-02' })
  assert.deepEqual(Array.from(reopened.data.images), saved.images)
  const reopenedSave = byBinding(render, reopened, 'onSubmit')
  assert.equal(reopenedSave.attr.disabled, false)
  await reopened[reopenedSave.attr.bindtap]()
  assert.equal(h.submissions.length, 1)
  const payload = h.submissions[0]
  assert.equal(payload.requestId, original.requestId)
  assert.equal(payload.content, saved.content)
  assert.equal(payload.momentDate, original.momentDate)
  assert.deepEqual(payload.location, location)
  assert.deepEqual(Array.from(payload.images), saved.images)
})

for (const exitFails of [false, true]) {
  test(`old-month exit abandons the pending picker and ${exitFails ? 'can be retried' : 'keeps the draft on reopen'}`, async () => {
    const markup = fs.readFileSync(path.join(root, 'pages/compose/compose.wxml'), 'utf8')
    const [, pick] = markup.match(/<button[^>]*class="media-bar__btn"[^>]*bindtap="(onPickAlbum)"/)
    const [, write] = markup.match(/<textarea\b[^>]*\bbindinput="(\w+)"/)
    const [, render] = renderDateScenario()
    const recap = { recapMonth: '2026-02' }
    const original = { ...draft, momentDate: '2026-02-15', images: ['/previous.jpg'] }
    const h = scenario({ saved: original })
    for (const file of [...original.images, '/picked.jpg', '/camera.jpg']) h.files.add(file)
    await h.open(recap)
    await h.page[pick]()
    assert.ok(h.picks[0].sourceType.includes('album'))
    h.page.onHide()
    await h.page.onShow()
    assert.equal(h.page.data.mediaPickerPending, true)
    h.page[write]({ detail: { value: '退出前的最新补记' } })

    h.controls.failBack = exitFails
    h.controls.failNavigation = exitFails
    await chooseComposeExit(h.page, byBinding(render, h.page, exitBinding))
    const saved = h.readDraft()
    assert.equal(saved.content, '退出前的最新补记')
    assert.equal(saved.requestId, original.requestId)
    assert.equal(saved.momentDate, original.momentDate)
    assert.equal(saved.images.length, 1)
    assert.ok(h.files.has(saved.images[0]))
    assert.deepEqual(h.navigations, exitFails ? ['back', '/pages/moments/moments'] : ['back'])

    if (exitFails) {
      assert.equal(h.page.data.mediaPickerPending, false, 'failed navigation must leave the media entry usable without the old callback')
      assert.deepEqual(Array.from(h.page.data.images), original.images)
      await h.page[pick]()
      assert.ok(h.picks[1].sourceType.includes('camera'))
      h.picks[1].fail({ errMsg: 'chooseMedia:fail cancel' })
      assert.equal(h.page.data.mediaPickerPending, false)
      await h.page[pick]()
      assert.ok(h.picks[2].sourceType.includes('camera'))
      h.picks[0].success(pickImage)
      h.picks[1].fail({ errMsg: 'chooseMedia:fail unavailable' })
      assert.equal(h.page.data.mediaPickerPending, true, 'old callbacks must leave the new camera choice pending')
      assert.deepEqual(Array.from(h.page.data.images), original.images)
      assert.deepEqual(h.readDraft(), saved)
      h.picks[2].success({ tempFiles: [{ fileType: 'image', tempFilePath: '/camera.jpg' }] })
      assert.equal(h.page.data.mediaPickerPending, false)
      assert.deepEqual(Array.from(h.page.data.images), [...original.images, '/camera.jpg'])
      h.controls.failBack = false
      await chooseComposeExit(h.page, byBinding(render, h.page, exitBinding))
      assert.deepEqual(h.navigations, ['back', '/pages/moments/moments', 'back'])
    }

    h.page.onHide()
    h.page.onUnload()
    const reopened = h.createPage()
    await reopened.onLoad(recap)
    h.picks[0].success(pickImage)
    await h.page.draftSaveQueue
    const finalDraft = h.readDraft()
    assert.equal(finalDraft.requestId, original.requestId)
    assert.equal(reopened.data.content, saved.content)
    assert.equal(reopened.data.momentDate, saved.momentDate)
    assert.deepEqual(Array.from(reopened.data.images), finalDraft.images)
    assert.equal(finalDraft.images.length, exitFails ? 2 : 1)
    assert.equal(finalDraft.images[0], saved.images[0])
    assert.ok(finalDraft.images.every(file => h.files.has(file)))
    assert.equal(h.submissions.length, 0)
    assert.deepEqual(h.toasts, exitFails ? ['已恢复上次草稿', '退出失败，请重试', '已恢复上次草稿'] : ['已恢复上次草稿', '已恢复上次草稿'])
    assert.ok(h.writes.every(write => !write.unloaded))
  })
}

test('an unloaded page cannot open the native picker from the live-photo modal', async () => {
  const h = scenario()
  await h.open()
  h.page.onPickLivePhoto()
  h.page.onUnload()
  h.modals[0].success({ confirm: true })
  assert.equal(h.picks.length, 0)
  assert.deepEqual(h.toasts, [])
})

test('restoring missing video removes its orphaned cover, preserves surviving media and discloses the loss', async () => {
  const saved = { ...draft, images: ['/kept.jpg', '/gone.jpg'], video: '/gone.mp4', videoCover: '/poster.jpg',
    livePhotos: [{ id: 'broken', cover: '/poster.jpg', video: '' }], voice: { path: '', duration: 2 } }
  const h = scenario({ saved })
  h.controls.mediaLimit = 2
  h.files.add('/kept.jpg')
  h.files.add('/poster.jpg')
  await h.open()
  assert.equal(h.page.data.video, '')
  assert.equal(h.page.data.videoCover, '')
  assert.equal(h.page.data.livePhotos.length, 0)
  assert.equal(h.page.data.voice, null)
  assert.deepEqual([...h.page.data.images], ['/kept.jpg'])
  assert.equal(h.page.data.mediaRemaining, 1)
  assert.deepEqual(h.toasts, ['部分草稿媒体已失效'])
})

test('missing optional poster does not discard the draft video', async () => {
  const [, render] = renderDateScenario()
  const video = `/data/ours-draft-${draft.requestId}/kept.mp4`
  const h = scenario({ saved: { ...draft, video, videoCover: '/gone.jpg' } })
  h.files.add(video)
  await h.open()
  assert.equal(h.page.data.video, video)
  assert.equal(h.page.data.videoCover, '')
  assert.equal(h.page.data.canPost, true)
  assert.doesNotMatch(text(render(h.page.data)), /草稿已保存到本机|部分草稿媒体已失效/)
  assert.match(text(render(h.page.data)), /视频封面未保存，可重新选择视频/)
})

test('compiled compose clears only an expired optional poster, preserving edits and newer selections', async () => {
  const [, render] = renderDateScenario()
  const disk = { storage: new Map(), files: new Set(['/video.mp4', '/poster.jpg', '/new-poster.jpg']) }
  const h = scenario({ disk })
  await h.open()
  const { page } = h
  let posterCopy
  h.controls.copy = options => {
    if (options.srcPath === '/poster.jpg') posterCopy = options
    else {
      assert.ok(disk.files.has(options.srcPath))
      disk.files.add(options.destPath)
      options.success()
    }
  }
  const selectVideo = async (thumbTempFilePath, tempFilePath = '/video.mp4') => {
    await page.onPickVideo()
    h.picks.at(-1).success({ tempFiles: [{ fileType: 'video', tempFilePath, thumbTempFilePath }] })
  }
  const visible = () => text(render(page.data))
  await selectVideo('/poster.jpg')
  posterCopy.fail(new Error('copy failed but the original is readable'))
  await page.draftSaveQueue
  assert.equal(page.data.videoCover, '/poster.jpg')
  assert.match(visible(), /部分媒体未保存到本机/)

  await selectVideo('/poster.jpg')
  const oldSave = page.draftSaveQueue
  await selectVideo('/new-poster.jpg')
  disk.files.delete('/poster.jpg')
  posterCopy.fail(new Error('old thumbnail expired after replacement'))
  await oldSave
  await page.draftSaveQueue
  assert.equal(page.data.videoCover, '/new-poster.jpg')
  assert.match(visible(), /草稿已保存到本机/)

  disk.files.add('/poster.jpg')
  disk.files.add('/fresh-video.mp4')
  await selectVideo('/poster.jpg', '/fresh-video.mp4')
  input(page, '复制期间继续编辑')
  disk.files.delete('/poster.jpg')
  posterCopy.fail(new Error('thumbnail expired during copy'))
  const saved = await page.draftSaveQueue
  assert.equal(saved.missingMedia, false)
  assert.match(saved.draft.video, /^\/data\/ours-draft-.*\.mp4$/)
  assert.ok(disk.files.has(saved.draft.video))
  assert.equal(saved.draft.videoCover, '')
  assert.equal(page.data.video, '/fresh-video.mp4')
  assert.equal(page.data.videoCover, '')
  assert.equal(page.data.content, '复制期间继续编辑')
  assert.equal(page.data.canPost, true)
  assert.equal(page.data.mediaRemaining, 11)
  assert.match(visible(), /视频封面未保存，可重新选择视频/)
  assert.doesNotMatch(visible(), /草稿已保存到本机|部分草稿媒体已失效/)

  h.timers.findLast(timer => timer.delay === 600 && timer.callback).callback()
  await page.draftSaveQueue
  disk.files.delete('/fresh-video.mp4')
  const reopened = scenario({ disk })
  await reopened.open()
  assert.equal(reopened.page.data.video, saved.draft.video)
  assert.equal(reopened.page.data.content, '复制期间继续编辑')
  assert.match(text(render(reopened.page.data)), /视频封面未保存，可重新选择视频/)
})


test('compiled compose shows only the latest successful local save and keeps the older draft after write failure', async () => {
  const [, render] = renderDateScenario()
  const h = scenario({ saved: draft })
  await h.open()
  const { page } = h
  const visible = () => text(render(page.data))
  const type = value => {
    const field = byBinding(render, page, 'onContentInput')
    page[field.attr.bindinput]({ detail: { value } })
  }
  const autosave = async () => {
    h.timers.findLast(timer => timer.delay === 600 && timer.callback).callback()
    await page.draftSaveQueue.catch(() => {})
  }
  assert.match(visible(), /草稿已保存到本机/)
  type('第一次新输入')
  assert.doesNotMatch(visible(), /草稿已保存到本机/)
  h.files.add('/slow.jpg')
  await page.onPickAlbum()
  const copy = defer()
  h.controls.copy = options => copy.promise.then(() => {
    h.files.add(options.destPath)
    options.success()
  })
  h.picks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: '/slow.jpg' }] })
  const olderSave = page.draftSaveQueue
  type('最后一次新输入')
  copy.resolve()
  await olderSave
  assert.equal(h.readDraft().content, '第一次新输入')
  assert.doesNotMatch(visible(), /草稿已保存到本机/)
  h.controls.failStorage = true
  await autosave()
  assert.match(visible(), /草稿未能保存/)
  assert.doesNotMatch(visible(), /草稿已保存到本机/)
  assert.equal(h.readDraft().content, '第一次新输入')
  h.controls.failStorage = false
  type('重新保存的正文')
  await autosave()
  assert.match(visible(), /草稿已保存到本机/)
  assert.doesNotMatch(visible(), /草稿未能保存/)
  assert.equal(h.readDraft().content, '重新保存的正文')
  assert.equal(h.readDraft().requestId, draft.requestId)
})

const expiredAttachmentDraft = { ...draft, images: ['/expired.jpg', 'cloud://space/keep.jpg'] }

for (const returnBeforeConfirmation of [false, true]) {
  test(`第153轮 skips expired media only for the current confirmation (${returnBeforeConfirmation ? 'returned' : 'hidden'})`, async t => {
    const [, render] = renderDateScenario()
    const h = scenario({ saved: expiredAttachmentDraft })
    const { page } = h
    const skip = () => dispatchCompose(page, byBinding(render, page, 'onSkipMissingDraftMedia'), 'bindtap')
    await h.open()
    skip()
    const stale = h.modals.at(-1)
    assert.equal(stale.title, '跳过已失效的媒体？')
    page.onHide()
    await page.draftSaveQueue
    if (returnBeforeConfirmation) await page.onShow()
    const before = h.draftWrites.length
    stale.success({ confirm: true })
    await page.draftSaveQueue
    t.diagnostic(`stale confirmation added ${h.draftWrites.length - before} write(s); disk missingMedia=${h.readDraft().missingMedia}`)
    assert.equal(h.draftWrites.length - before, 0)
    assert.equal(h.readDraft().missingMedia, true)
    if (!returnBeforeConfirmation) await page.onShow()
    skip()
    h.modals.at(-1).success({ confirm: true })
    await page.draftSaveQueue
    assert.equal(h.draftWrites.length - before, 1)
    assert.equal(h.readDraft().missingMedia, false)
    assert.equal(h.readDraft().requestId, draft.requestId)
    assert.deepEqual(h.readDraft().images, ['cloud://space/keep.jpg'])
    assert.equal(byBinding(render, page, 'onSkipMissingDraftMedia'), undefined)
  })
}

async function skipExpiredAttachmentScenario(saved = expiredAttachmentDraft) {
  const [, render] = renderDateScenario()
  const h = scenario({ saved })
  await h.open()
  const { page } = h
  const button = () => byBinding(render, page, 'onSkipMissingDraftMedia')
  return { ...h, button, skip: () => dispatchCompose(page, button(), 'bindtap') }
}

function assertSkippedExpiredAttachments(h, expected) {
  const saved = h.readDraft()
  assert.equal(saved.missingMedia, false)
  assert.equal(saved.content, expected.content)
  assert.equal(saved.requestId, expected.requestId)
  assert.deepEqual(saved.images, expected.images.filter(path => path.startsWith('cloud://')))
  assert.equal(h.button(), undefined)
  assert.deepEqual(h.submissions, [])
}

test('第408轮 连点跳过失效媒体只打开一个弹窗且确认只保存一次', async t => {
  const h = await skipExpiredAttachmentScenario()
  const before = h.draftWrites.length
  h.skip()
  h.skip()
  const count = h.modals.length
  assert.equal(h.modals[0].title, '跳过已失效的媒体？')
  assert.equal(h.draftWrites.length, before)
  for (const modal of h.modals) modal.success({ confirm: true })
  h.modals[0].success({ confirm: true })
  await h.page.draftSaveQueue
  t.diagnostic(`连点弹窗=${count}，确认保存=${h.draftWrites.length - before}，发布=${h.submissions.length}`)
  assert.equal(count, 1)
  assert.equal(h.draftWrites.length - before, 1)
  assertSkippedExpiredAttachments(h, expiredAttachmentDraft)
})

const skipModalFailure = { errMsg: 'showModal:fail native dialog unavailable' }
for (const [outcome, settle] of [
  ['取消', modal => modal.success({ confirm: false, cancel: true })],
  ['原生失败', modal => modal.fail?.(skipModalFailure)],
  ['仅 complete 报原生失败', modal => modal.complete?.(skipModalFailure)],
]) {
  test(`第408轮 ${outcome}后可重开且已结算的旧确认不能保存`, async t => {
    const h = await skipExpiredAttachmentScenario()
    const before = h.draftWrites.length
    h.skip()
    const first = h.modals[0]
    settle(first)
    assert.equal(h.draftWrites.length, before)
    assert.equal(h.readDraft().missingMedia, true)
    h.skip()
    const reopened = h.modals[1]
    assert.ok(reopened, '取消或失败后应重新打开弹窗')
    first.success({ confirm: true })
    first.fail?.(skipModalFailure)
    first.complete?.(skipModalFailure)
    await h.page.draftSaveQueue
    const staleWrites = h.draftWrites.length - before
    const stillMissing = h.readDraft().missingMedia
    if (h.button()) h.skip()
    t.diagnostic(`已重开=${!!reopened}，旧确认保存=${staleWrites}，仍有失效附件=${stillMissing}，弹窗总数=${h.modals.length}`)
    assert.equal(staleWrites, 0)
    assert.equal(stillMissing, true)
    assert.equal(h.modals.length, 2)
    reopened.success({ confirm: true })
    await h.page.draftSaveQueue
    assert.equal(h.draftWrites.length - before, 1)
    assertSkippedExpiredAttachments(h, expiredAttachmentDraft)
  })
}

test('第408轮 原生弹窗同步抛错后可重开', async t => {
  const h = await skipExpiredAttachmentScenario()
  h.controls.showModal = () => { throw new Error(skipModalFailure.errMsg) }
  let thrown = false
  try { h.skip() } catch { thrown = true }
  delete h.controls.showModal
  h.skip()
  t.diagnostic(`同步异常传播=${thrown}，弹窗尝试=${h.modals.length}`)
  assert.equal(thrown, false)
  assert.equal(h.modals.length, 2)
  h.modals[1].success({ confirm: true })
  await h.page.draftSaveQueue
  assert.equal(h.draftWrites.length, 1)
  assertSkippedExpiredAttachments(h, expiredAttachmentDraft)
})

test('第408轮 同一页面换稿后旧确认不能修改新稿', async t => {
  const h = await skipExpiredAttachmentScenario()
  h.skip()
  const stale = h.modals[0]
  const next = { ...expiredAttachmentDraft, requestId: 'next-request', content: '新稿原正文',
    images: ['/next-expired.jpg', 'cloud://space/next-keep.jpg'] }
  h.storage.set('OURS_DRAFT_V2_space_A_new', structuredClone(next))
  await h.open()
  const beforeDraft = h.readDraft()
  const beforeWrites = h.draftWrites.length
  assert.equal(h.page.requestId, next.requestId)
  h.skip()
  const current = h.modals[1]
  assert.ok(current, '旧稿的弹窗不能阻止新稿打开确认')
  stale.success({ confirm: true })
  stale.complete?.(skipModalFailure)
  await h.page.draftSaveQueue
  h.skip()
  t.diagnostic(`旧确认保存=${h.draftWrites.length - beforeWrites}，新稿仍有失效附件=${h.readDraft().missingMedia}，弹窗总数=${h.modals.length}`)
  assert.equal(h.draftWrites.length, beforeWrites)
  assert.deepEqual(h.readDraft(), beforeDraft)
  assert.equal(h.page.data.content, next.content)
  assert.equal(h.page.data.missingDraftMedia, true)
  assert.equal(h.modals.length, 2)
  current.success({ confirm: true })
  await h.page.draftSaveQueue
  assert.equal(h.draftWrites.length - beforeWrites, 1)
  assertSkippedExpiredAttachments(h, next)
})

for (const alreadyMissing of [false, true]) {
  test(`第153轮 autosave removes the expired replacement voice from the form (${alreadyMissing ? 'other media already missing' : 'first expiration'})`, async t => {
    const [, render] = renderDateScenario()
    const voice = { path: 'cloud://space/original.mp3', duration: 3 }
    const voiceCandidate = { path: '/temporary-replacement.mp3', duration: 4 }
    const h = scenario({ saved: { ...draft, voice, voiceCandidate, missingMedia: alreadyMissing } })
    const { page } = h
    const node = binding => byBinding(render, page, binding)
    h.files.add(voiceCandidate.path)
    await h.open()
    assert.equal(text(node('onConfirmVoiceCandidate')), '替换原录音')
    assert.equal(node('onSubmit').attr.disabled, true)

    h.files.delete(voiceCandidate.path)
    dispatchCompose(page, node('onContentInput'), 'bindinput', { value: '保留原录音的正文' })
    h.timers.at(-1).callback()
    await page.draftSaveQueue
    assert.equal(h.readDraft().voiceCandidate, null)
    const actions = ['onConfirmVoiceCandidate', 'onDiscardVoiceCandidate'].filter(binding => node(binding)).length
    t.diagnostic(`expired voice actions=${actions}; save disabled=${node('onSubmit').attr.disabled}; draft writes=${h.draftWrites.length}`)
    assert.equal(actions, 0)
    assert.equal(h.draftWrites.length, 1)
    assert.equal(node('onSubmit').attr.disabled, false)
    assert.equal(text(node('onSkipMissingDraftMedia')), '跳过失效媒体')
    dispatchCompose(page, node('onSkipMissingDraftMedia'), 'bindtap')
    h.modals.at(-1).success({ confirm: true })
    await page.draftSaveQueue
    assert.equal(h.draftWrites.length, 2)
    assert.equal(h.readDraft().missingMedia, false)
    assert.equal(h.readDraft().voiceCandidate, null)
    assert.deepEqual(h.readDraft().voice, voice)
    assert.equal(h.readDraft().content, '保留原录音的正文')
    assert.deepEqual(h.submissions, [])
  })
}

for (const callbackBeforeShow of [true, false]) {
  test(`第154轮 album return removes newly expired photos from an already flagged draft (callback ${callbackBeforeShow ? 'before' : 'after'} show)`, async t => {
    const [, render] = renderDateScenario()
    const kept = 'cloud://space/kept.jpg'
    const selected = '/selected.jpg'
    const expired = '/expired-selection.jpg'
    const h = scenario({ saved: { ...draft, images: [kept], missingMedia: true } })
    const { page } = h
    const tap = binding => dispatchCompose(page, byBinding(render, page, binding), 'bindtap')
    const visible = () => text(render(page.data))
    h.files.add(selected)
    h.files.add(expired)
    await h.open()
    await tap('onPickAlbum')
    page.onHide()
    if (!callbackBeforeShow) await page.onShow()
    let pendingCopy
    h.controls.copy = options => {
      if (options.srcPath === expired) pendingCopy = options
      else {
        h.files.add(options.destPath)
        options.success()
      }
    }
    h.picks[0].success({ tempFiles: [expired, selected].map(tempFilePath => ({ fileType: 'image', tempFilePath })) })
    if (callbackBeforeShow) await page.onShow()
    await flush()
    assert.ok(pendingCopy, 'the selected file must expire during its pending copy')
    h.files.delete(expired)
    pendingCopy.fail(new Error('selected photo expired during copy'))
    await page.draftSaveQueue

    const saved = h.readDraft()
    const removals = nodes(render(page.data)).filter(node => node.attr?.catchtap === 'onRemoveImage')
    t.diagnostic(`rendered photos=${removals.length}; readable draft photos=${saved.images.length}`)
    assert.equal(removals.length, 2)
    assert.ok(removals.every(node => node.attr['data-src'] !== expired))
    assert.equal(saved.images[0], kept)
    assert.equal(saved.images.length, 2)
    assert.ok(h.files.has(saved.images[1]))
    assert.equal(saved.requestId, draft.requestId)
    assert.match(visible(), /部分草稿媒体已失效，可重选或跳过/)
    assert.equal(page.data.mediaRemaining, 10)
    assert.doesNotMatch(visible(), /还可添加 .* 个媒体文件/)
    tap('onSkipMissingDraftMedia')
    h.modals.at(-1).success({ confirm: true })
    await page.draftSaveQueue
    assert.equal(h.readDraft().missingMedia, false)
    assert.deepEqual(h.readDraft().images, saved.images)
    assert.deepEqual(h.submissions, [])
  })
}

test('第154轮 album return and draft reopen disclose both expired and uncopied photos', async t => {
  const [, render] = renderDateScenario()
  const disk = { storage: new Map(), files: new Set(['/temporary-selection.jpg']) }
  const h = scenario({ disk, saved: draft })
  const { page } = h
  const tap = binding => dispatchCompose(page, byBinding(render, page, binding), 'bindtap')
  const visible = target => text(render(target.data))
  await h.open()
  await tap('onPickAlbum')
  page.onHide()
  await page.onShow()
  h.controls.copy = ({ fail }) => fail(new Error('synthetic copy unavailable'))
  h.picks[0].success({ tempFiles: ['/missing-selection.jpg', '/temporary-selection.jpg']
    .map(tempFilePath => ({ fileType: 'image', tempFilePath })) })
  await page.draftSaveQueue

  const saved = h.readDraft()
  assert.equal(saved.requestId, draft.requestId)
  assert.deepEqual(saved.images, ['/temporary-selection.jpg'])
  assert.equal(saved.missingMedia, true)
  assert.equal(saved.temporaryMedia, true)
  const reopened = scenario({ disk })
  await reopened.open()
  for (const [entry, target] of [['album return', page], ['draft reopen', reopened.page]]) {
    const output = visible(target)
    t.diagnostic(`${entry}: expiration=${output.includes('部分草稿媒体已失效')}; temporary=${output.includes('部分媒体未保存到本机')}`)
  }
  for (const target of [page, reopened.page]) {
    assert.match(visible(target), /部分草稿媒体已失效，可重选或跳过/)
    assert.match(visible(target), /部分媒体未保存到本机/)
    assert.doesNotMatch(visible(target), /草稿已保存到本机/)
  }
})

test('第154轮 album cancellation preserves the saved draft and a subsequent readable selection persists', async () => {
  const [, render] = renderDateScenario()
  const kept = 'cloud://space/kept.jpg'
  const h = scenario({ saved: { ...draft, images: [kept] } })
  const { page } = h
  const tapAlbum = () => dispatchCompose(page, byBinding(render, page, 'onPickAlbum'), 'bindtap')
  const visible = () => text(render(page.data))
  h.files.add('/picked.jpg')
  await h.open()
  await tapAlbum()
  page.onHide()
  await page.onShow()
  const before = h.readDraft()
  h.picks[0].fail({ errMsg: 'chooseMedia:fail cancel' })
  await page.draftSaveQueue
  assert.deepEqual(h.readDraft(), before)
  assert.deepEqual(h.toasts, ['已恢复上次草稿'])
  await tapAlbum()
  page.onHide()
  await page.onShow()
  h.picks[1].success(pickImage)
  await page.draftSaveQueue
  const saved = h.readDraft()
  assert.equal(saved.requestId, draft.requestId)
  assert.equal(saved.images[0], kept)
  assert.equal(saved.images.length, 2)
  assert.ok(h.files.has(saved.images[1]))
  assert.match(visible(), /草稿已保存到本机/)
  assert.doesNotMatch(visible(), /部分草稿媒体已失效|部分媒体未保存到本机/)
})

function expireMediaRemoval({ page, timers }) {
  const timer = timers[page.removalTimer - 1]
  assert.equal(timer?.delay, 6000)
  assert.ok(page.data.undoLabel)
  timer.callback()
  assert.equal(page.data.undoLabel, '')
}

for (const [attachment, copied] of [['photo', false], ['replacement voice', false], ['photo', true]]) {
  test(`第155轮 reconciles ${attachment} expiring after the hide save (durable copy=${copied})`, async t => {
    const [, render] = renderDateScenario()
    const path = attachment === 'photo' ? '/temporary.jpg' : '/replacement.mp3'
    const voice = { path: 'cloud://space/original.mp3', duration: 3 }
    const h = scenario({ saved: { ...draft, images: attachment === 'photo' ? [path] : [], voice,
      voiceCandidate: attachment === 'photo' ? null : { path, duration: 4 } } })
    const { page } = h
    const binding = name => byBinding(render, page, name)
    const affectedBinding = attachment === 'photo' ? 'onRemoveImage' : 'onConfirmVoiceCandidate'
    h.files.add(path)
    if (!copied) h.controls.copy = ({ fail }) => fail(new Error('synthetic local copy failure'))
    await h.open()
    page.onHide()
    await page.draftSaveQueue
    const persisted = h.readDraft()
    assert.match(text(render(page.data)), copied ? /草稿已保存到本机/ : /部分媒体未保存到本机/)
    assert.ok(binding(affectedBinding))
    assert.equal(h.draftWrites.length, 1)
    h.files.delete(path)
    await page.onShow()
    await page.draftSaveQueue

    const skip = binding('onSkipMissingDraftMedia')
    const control = binding(affectedBinding)
    t.diagnostic(`return: expired control=${!!control && (!copied || control.attr['data-src'] === path)}; skip=${!!skip}; writes=${h.draftWrites.length}`)
    if (copied) {
      assert.equal(control.attr['data-src'], persisted.images[0])
      assert.equal(skip, undefined)
      assert.match(text(render(page.data)), /草稿已保存到本机/)
      dispatchCompose(page, control, 'catchtap')
      h.timers.findLast(timer => timer.delay === 600 && timer.callback).callback()
      await page.draftSaveQueue
      assert.deepEqual(h.readDraft().images, persisted.images)
      expireMediaRemoval(h)
      await page.draftSaveQueue
      assert.deepEqual(h.readDraft().images, [])
      return
    }
    assert.equal(control, undefined)
    assert.ok(skip)
    assert.equal(h.draftWrites.length, 2)
    assert.doesNotMatch(text(render(page.data)), /部分媒体未保存到本机|草稿已保存到本机/)
    dispatchCompose(page, skip, 'bindtap')
    h.modals.at(-1).success({ confirm: true })
    await page.draftSaveQueue
    assert.equal(h.readDraft().requestId, draft.requestId)
    assert.deepEqual(h.readDraft().voice, voice)
    assert.equal(h.readDraft().missingMedia, false)
    assert.deepEqual(h.submissions, [])
  })
}

for (const copied of [false, true]) {
  test(`第155轮 confirms a replacement only when its recording is readable (durable copy=${copied})`, async t => {
    const [, render] = renderDateScenario()
    const voice = { path: 'cloud://space/original.mp3', duration: 3 }
    const voiceCandidate = { path: '/replacement.mp3', duration: 4 }
    const h = scenario({ saved: { ...draft, voice, voiceCandidate } })
    const { page } = h
    const binding = name => byBinding(render, page, name)
    h.files.add(voiceCandidate.path)
    if (!copied) h.controls.copy = ({ fail }) => fail(new Error('synthetic local copy failure'))
    await h.open()
    dispatchCompose(page, binding('onContentInput'), 'bindinput', { value: '录音替换期间的新正文' })
    h.timers.at(-1).callback()
    await page.draftSaveQueue
    const storedCandidate = h.readDraft().voiceCandidate
    h.files.delete(voiceCandidate.path)
    dispatchCompose(page, binding('onConfirmVoiceCandidate'), 'bindtap')
    await page.draftSaveQueue

    const saved = h.readDraft()
    t.diagnostic(`confirmation: original preserved=${saved.voice?.path === voice.path}; replacement actions=${!!binding('onConfirmVoiceCandidate')}; skip=${!!binding('onSkipMissingDraftMedia')}`)
    assert.deepEqual(saved.voice, copied ? storedCandidate : voice)
    assert.deepEqual({ ...page.data.voice }, copied ? storedCandidate : voice)
    assert.equal(saved.voiceCandidate, null)
    assert.equal(binding('onConfirmVoiceCandidate'), undefined)
    assert.equal(!!binding('onSkipMissingDraftMedia'), !copied)
    assert.equal(saved.content, '录音替换期间的新正文')
    assert.equal(saved.requestId, draft.requestId)
    assert.deepEqual(h.submissions, [])
  })
}

test('第155轮 preserves the original when a replacement expires during its confirmation copy', async t => {
  const [, render] = renderDateScenario()
  const voice = { path: 'cloud://space/original.mp3', duration: 3 }
  const voiceCandidate = { path: '/replacement.mp3', duration: 4 }
  const h = scenario({ saved: { ...draft, voice, voiceCandidate } })
  const { page } = h
  h.files.add(voiceCandidate.path)
  await h.open()
  let copy
  h.controls.copy = options => { copy = options }
  dispatchCompose(page, byBinding(render, page, 'onConfirmVoiceCandidate'), 'bindtap')
  assert.equal(copy.srcPath, voiceCandidate.path)
  h.files.delete(voiceCandidate.path)
  copy.fail(new Error('temporary recording expired during copy'))
  await page.draftSaveQueue

  const saved = h.readDraft()
  t.diagnostic(`copy failure: original preserved=${saved.voice?.path === voice.path}; skip=${!!byBinding(render, page, 'onSkipMissingDraftMedia')}`)
  assert.deepEqual(saved.voice, voice)
  assert.deepEqual(page.data.voice, voice)
  assert.equal(saved.voiceCandidate, null)
  assert.equal(byBinding(render, page, 'onConfirmVoiceCandidate'), undefined)
  assert.ok(byBinding(render, page, 'onSkipMissingDraftMedia'))
  assert.deepEqual(h.submissions, [])
})

test('第155轮 keeps a readable temporary photo on return without another draft write', async () => {
  const [, render] = renderDateScenario()
  const image = '/readable.jpg'
  const h = scenario({ saved: { ...draft, images: [image] } })
  const { page } = h
  h.files.add(image)
  h.controls.copy = ({ fail }) => fail(new Error('synthetic local copy failure'))
  await h.open()
  page.onHide()
  await page.draftSaveQueue
  await page.onShow()
  await page.draftSaveQueue

  assert.equal(byBinding(render, page, 'onRemoveImage').attr['data-src'], image)
  assert.equal(byBinding(render, page, 'onSkipMissingDraftMedia'), undefined)
  assert.match(text(render(page.data)), /部分媒体未保存到本机/)
  assert.deepEqual(h.readDraft().images, [image])
  assert.equal(h.draftWrites.length, 1)
})

test('第155轮 keeps the recording choice editable when local storage fails and retries with the latest text', async () => {
  const [, render] = renderDateScenario()
  const voice = { path: 'cloud://space/original.mp3', duration: 3 }
  const voiceCandidate = { path: '/replacement.mp3', duration: 4 }
  const h = scenario({ saved: { ...draft, voice, voiceCandidate } })
  const { page } = h
  const binding = name => byBinding(render, page, name)
  const confirm = () => dispatchCompose(page, binding('onConfirmVoiceCandidate'), 'bindtap')
  h.files.add(voiceCandidate.path)
  await h.open()
  h.controls.failStorage = true
  confirm()
  await assert.rejects(page.draftSaveQueue, /local storage full/)
  assert.deepEqual(h.readDraft().voice, voice)
  assert.deepEqual(page.data.voice, voice)
  assert.ok(binding('onDiscardVoiceCandidate'))
  assert.match(text(render(page.data)), /草稿未能保存/)

  h.controls.failStorage = false
  let copy
  h.controls.copy = options => { copy = options }
  confirm()
  dispatchCompose(page, binding('onContentInput'), 'bindinput', { value: '重试中的最新正文' })
  h.timers.at(-1).callback()
  h.files.add(copy.destPath)
  copy.success()
  await page.draftSaveQueue
  assert.equal(h.readDraft().voice.path, copy.destPath)
  assert.equal(page.data.voice.path, copy.destPath)
  assert.equal(binding('onConfirmVoiceCandidate'), undefined)
  assert.equal(binding('onSkipMissingDraftMedia'), undefined)
  assert.equal(h.readDraft().content, '重试中的最新正文')
  assert.deepEqual(h.submissions, [])
})

test('compiled compose distinguishes temporary media from expired media and keeps replacements when skipping', async () => {
  const [, render] = renderDateScenario()
  const disk = { storage: new Map(), files: new Set(['/temporary.jpg', '/replacement.jpg']) }
  const first = scenario({ disk, saved: { ...draft, images: ['/temporary.jpg'] } })
  const visible = page => text(render(page.data))
  await first.open()
  assert.match(visible(first.page), /部分媒体未保存到本机/)
  first.controls.copy = ({ fail }) => fail(new Error('synthetic copy unavailable'))
  await first.page.saveDraft()
  assert.match(visible(first.page), /部分媒体未保存到本机/)
  assert.doesNotMatch(visible(first.page), /草稿已保存到本机/)

  disk.files.delete('/temporary.jpg')
  await first.page.saveDraft()
  assert.match(visible(first.page), /部分草稿媒体已失效，可重选或跳过/)
  assert.equal(first.page.data.images.length, 0)
  const second = scenario({ disk })
  await second.open()
  const { page } = second
  assert.match(visible(page), /部分草稿媒体已失效，可重选或跳过/)
  assert.doesNotMatch(visible(page), /草稿已保存到本机/)
  const album = byBinding(render, page, 'onPickAlbum')
  await page[album.attr.bindtap]()
  second.picks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: '/replacement.jpg' }] })
  await page.draftSaveQueue
  const skip = byBinding(render, page, 'onSkipMissingDraftMedia')
  second.controls.failStorage = true
  page[skip.attr.bindtap]()
  second.modals.at(-1).success({ confirm: true })
  await assert.rejects(page.draftSaveQueue, /local storage full/)
  assert.match(visible(page), /草稿未能保存/)
  assert.doesNotMatch(visible(page), /草稿已保存到本机/)
  assert.equal(second.readDraft().missingMedia, true)
  second.controls.failStorage = false
  await page.saveDraft()
  assert.equal(byBinding(render, page, 'onSkipMissingDraftMedia'), undefined)
  assert.match(visible(page), /草稿已保存到本机/)
  assert.equal(second.readDraft().missingMedia, false)
  assert.equal(second.readDraft().requestId, draft.requestId)
  assert.equal(second.readDraft().images.length, 1)
  assert.ok(disk.files.has(second.readDraft().images[0]))
})

for (const [returns, expires, types] of [[true, true, false], [true, true, true], [true, false, true], [false, false, true]]) {
  test(`第158轮 manual photo save (returns=${returns}, expires=${expires}, types=${types})`, async t => {
    const source = '/synthetic-manual-save.jpg'
    const disk = { storage: new Map(), files: new Set([source]) }
    const s = await draftExitScenario(scenario({ disk, saved: { ...draft, images: [source] } }))
    const { page } = s
    const renderedImage = target => nodes(renderSavedCompose(target.data)).find(({ tag }) => tag === 'wx-image')?.attr.src
    let copy
    s.controls.copy = options => { copy = options }
    const exiting = s.tap()
    await flush()
    assert.equal(copy.srcPath, source)
    if (returns) {
      page.onHide()
      await page.onShow()
      assert.equal(renderedImage(page), source)
      assert.ok(disk.files.has(source))
      assert.equal(s.draftWrites.length, 0)
    }
    const body = types ? '第 158 轮最新合成正文' : draft.content
    if (types) dispatchCompose(page, s.node('onContentInput'), 'bindinput', { value: body })
    disk.files.add(copy.destPath)
    copy.success()
    if (expires) disk.files.delete(source)
    await flush()
    assert.deepEqual(s.navigations, returns ? [] : ['back'])
    s.native[0]?.success()
    await exiting
    if (returns && types) s.timers.findLast(timer => timer.delay === 600 && timer.callback).callback()
    await page.draftSaveQueue
    const saved = s.readDraft()
    const reopened = scenario({ disk })
    await reopened.open()
    const readable = disk.files.has(renderedImage(page))
    t.diagnostic(`writes=${s.draftWrites.length}, navigations=${s.navigations.length}, current readable=${Number(readable)}, reopened readable=${Number(disk.files.has(renderedImage(reopened.page)))}`)
    assert.equal(page.data.content, body)
    assert.equal(saved.requestId, draft.requestId)
    assert.equal(saved.content, body)
    assert.equal(saved.images[0], copy.destPath)
    assert.equal(reopened.page.data.content, body)
    assert.equal(renderedImage(reopened.page), copy.destPath)
    assert.match(text(renderSavedCompose(page.data)), /草稿已保存到本机/)
    assert.deepEqual(s.submissions, [])
    assert.ok(readable, 'the current page must use a readable image')
    if (expires) assert.equal(renderedImage(page), copy.destPath)
  })
}

test('第158轮 manual photo receipt keeps new images, deletions, order and unsaved text', async () => {
  const retained = '/synthetic-retained.jpg', removed = '/synthetic-removed.jpg', newer = '/synthetic-added.jpg'
  const first = 'cloud://synthetic/first.jpg'
  const h = scenario({ saved: { ...draft, images: [retained, removed, first] } })
  for (const file of [retained, removed, newer]) h.files.add(file)
  const s = await draftExitScenario(h)
  const { page } = s
  const copies = new Map()
  s.controls.copy = options => copies.set(options.srcPath, options)
  const exiting = s.tap()
  await flush()
  page.onHide()
  await page.onShow()
  openPhotoTools(page)
  const remove = nodes(renderSavedCompose(page.data)).find(({ attr }) =>
    attr?.catchtap === 'onRemoveImage' && attr['data-src'] === removed)
  dispatchCompose(page, remove, 'catchtap')
  dispatchCompose(page, s.node('onSetImageCover'), 'catchtap')
  await dispatchCompose(page, s.node('onPickAlbum'), 'bindtap')
  s.picks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: newer }] })
  const body = '附件更新后的最新正文'
  dispatchCompose(page, s.node('onContentInput'), 'bindinput', { value: body })
  for (const source of [retained, removed]) {
    const copy = copies.get(source)
    s.files.add(copy.destPath)
    copy.success()
    s.files.delete(source)
  }
  const retainedCopy = copies.get(retained).destPath
  await exiting
  await flush()
  assert.deepEqual(s.navigations, [])
  assert.equal(page.data.content, body)
  assert.doesNotMatch(text(renderSavedCompose(page.data)), /草稿已保存到本机/)
  const rendered = nodes(renderSavedCompose(page.data)).filter(({ tag }) => tag === 'wx-image').map(({ attr }) => attr.src)
  expireMediaRemoval(s)
  await flush()
  const addedCopy = copies.get(newer)
  assert.ok(addedCopy, 'the newer attachment is still being copied')
  s.files.add(addedCopy.destPath)
  addedCopy.success()
  s.timers.findLast(timer => timer.delay === 600 && timer.callback).callback()
  await page.draftSaveQueue
  const saved = s.readDraft()
  assert.equal(saved.requestId, draft.requestId)
  assert.equal(saved.content, body)
  assert.deepEqual(saved.images, [first, retainedCopy, addedCopy.destPath])
  assert.deepEqual(s.submissions, [])
  assert.deepEqual(rendered, [first, retainedCopy, newer])
})

test('第158轮 manual photo save reuses the verified draft after native navigation fails', async () => {
  const source = '/synthetic-navigation-retry.jpg'
  const h = scenario({ saved: { ...draft, images: [source] } })
  h.files.add(source)
  const s = await draftExitScenario(h)
  let copy
  s.controls.copy = options => { copy = options }
  const exiting = s.tap()
  await flush()
  h.files.add(copy.destPath)
  copy.success()
  h.files.delete(source)
  await flush()
  assert.deepEqual(s.navigations, ['back'])
  s.native[0].fail()
  await flush()
  s.native[1].fail()
  await exiting
  assert.equal(s.draftWrites.length, 1)
  const retry = s.tap()
  await flush()
  s.native[2].success()
  await retry
  assert.deepEqual(s.navigations, ['back', momentsTab, 'back'])
  assert.equal(s.draftWrites.length, 1)
  assert.equal(s.readDraft().images[0], copy.destPath)
})

for (const copied of [false, true]) {
  test(`第158轮 edit reopen reports the state of a manually saved replacement video (copied=${copied})`, async t => {
    const server = syntheticDateSpace('2020-01-01')
    const h = server.client('A')
    const id = 'synthetic-edit'
    const original = 'cloud://synthetic/original.mp4', replacement = '/synthetic-replacement.mp4'
    server.records.set(id, { _id: id, coupleId: server.couple._id, authorRole: 'A', kind: 'memory',
      content: '合成已发布正文', tag: 'daily', momentDate: '2024-06-15', videos: [original], videoCover: '' })
    h.files.add(replacement)
    h.controls.copy = ({ fail }) => fail(new Error('synthetic local copy failure'))
    const s = await draftExitScenario(h, { id })
    const { page } = s
    const renderedVideo = target => nodes(renderSavedCompose(target.data)).find(({ tag }) => tag === 'wx-video')?.attr.src
    assert.equal(renderedVideo(page), original)
    await dispatchCompose(page, s.node(videoEntry(page)), 'bindtap')
    page.onHide()
    h.picks[0].success({ tempFiles: [{ fileType: 'video', duration: 4, tempFilePath: replacement }] })
    await page.onShow()
    await page.draftSaveQueue
    assert.equal(h.readDraft(id).temporaryMedia, true)
    const body = '替换视频的最新合成正文'
    dispatchCompose(page, s.node('onContentInput'), 'bindinput', { value: body })
    if (copied) delete h.controls.copy
    const before = s.draftWrites.length
    const exiting = s.tap()
    await flush()
    if (!copied) {
      assert.deepEqual(s.navigations, [])
      assert.match(s.modals[0].content, /仍是临时文件/)
      s.modals[0].success({ confirm: true })
      await flush()
    }
    assert.deepEqual(s.navigations, ['back'])
    s.native[0].success()
    await exiting
    page.onHide()
    page.onUnload()
    await page.draftSaveQueue
    const saved = h.readDraft(id)
    assert.equal(saved.content, body)
    assert.equal(saved.temporaryMedia, !copied)
    const reopened = s.createPage()
    const opening = reopened.onLoad({ id })
    reopened.onShow()
    await opening
    const output = text(renderSavedCompose(reopened.data))
    const temporaryWarnings = output.split('部分媒体未保存到本机').length - 1
    const savedNotices = output.split('草稿已保存到本机').length - 1
    const writes = s.draftWrites.length - before
    t.diagnostic(`manual writes=${writes}, exit warnings=${s.modals.length}, temporary warnings=${temporaryWarnings}, saved notices=${savedNotices}`)
    assert.equal(writes, 1)
    assert.equal(s.modals.length, copied ? 0 : 1)
    assert.equal(reopened.requestId, page.requestId)
    assert.equal(reopened.data.content, body)
    assert.equal(renderedVideo(reopened), saved.video)
    assert.ok(h.files.has(saved.video))
    assert.equal(server.requests.filter(({ action }) => ['updateMoment', 'addMoment'].includes(action)).length, 0)
    assert.deepEqual({ temporaryWarnings, savedNotices }, { temporaryWarnings: copied ? 0 : 1, savedNotices: copied ? 1 : 0 })
  })
}

for (const state of ['copied video and poster', 'expired video and poster', 'expired poster only', 'readable temporary media']) {
  test(`第159轮 edit video draft on foreground return (${state})`, async t => {
    renderSavedCompose ??= renderDateScenario()[1]
    const h = scenario({ edit: true })
    const { page } = h
    const original = 'cloud://synthetic/original.mp4', originalPoster = 'cloud://synthetic/original.jpg'
    const clip = '/synthetic-edit-return.mp4', poster = '/synthetic-edit-return.jpg'
    const body = '返回后保留的合成编辑正文'
    h.controls.readMoment = async () => ({ authorRole: 'A', content: '已发布正文', momentDate: '2026-02-01',
      videos: [original], videoCover: originalPoster })
    h.files.add(clip)
    h.files.add(poster)
    const copiedBoth = state === 'copied video and poster'
    const lostBoth = state === 'expired video and poster'
    const lostPoster = state === 'expired poster only'
    const staysReadable = state === 'readable temporary media'
    if (!copiedBoth) {
      h.controls.copy = ({ srcPath, destPath, success, fail }) => {
        if (lostPoster && srcPath === clip) {
          h.files.add(destPath)
          success()
        } else {
          fail(new Error('synthetic local copy failure'))
        }
      }
    }
    const node = binding => byBinding(renderSavedCompose, page, binding)
    const player = () => nodes(renderSavedCompose(page.data)).find(({ tag }) => tag === 'wx-video')?.attr
    const visible = () => text(renderSavedCompose(page.data))
    await h.open()
    const requestId = page.requestId
    assert.equal(player().src, original)
    dispatchCompose(page, node('onContentInput'), 'bindinput', { value: body })
    assert.ok(node(videoEntry(page)).children.some(child => text(child).trim() === '更换视频'))
    await dispatchCompose(page, node(videoEntry(page)), 'bindtap')
    h.picks[0].success({ tempFiles: [{ fileType: 'video', tempFilePath: clip, thumbTempFilePath: poster }] })
    await page.draftSaveQueue
    assert.equal(player().src, clip)
    assert.equal(player().poster, poster)
    page.onHide()
    await page.draftSaveQueue
    const before = h.draftWrites.length
    const saved = h.readDraft('edit-id')
    if (copiedBoth || lostBoth) h.files.delete(clip)
    if (!staysReadable) h.files.delete(poster)
    await page.onShow()
    await page.draftSaveQueue

    const skip = node('onSkipMissingDraftMedia')
    const { src, poster: renderedPoster } = player()
    const readable = src === original || h.files.has(src)
    t.diagnostic(`return writes=${h.draftWrites.length - before}, readable player=${Number(readable)}, lost media entry=${Number(!!skip)}, poster warning=${Number(visible().includes('视频封面未保存'))}`)
    assert.equal(node('onContentInput').attr.value, body)
    assert.equal(h.readDraft('edit-id').requestId, requestId)
    assert.equal(h.readDraft('edit-id').editVideoIntent, saved.editVideoIntent)
    assert.equal(src, lostBoth ? original : staysReadable ? clip : saved.video)
    assert.equal(renderedPoster, lostBoth ? originalPoster : lostPoster ? '' : saved.videoCover)
    assert.equal(readable, true)
    assert.equal(h.draftWrites.length - before, staysReadable ? 0 : 1)
    if (lostBoth) {
      assert.ok(skip)
      assert.doesNotMatch(visible(), /部分媒体未保存到本机|草稿已保存到本机/)
      dispatchCompose(page, skip, 'bindtap')
      assert.equal(h.modals[0].confirmText, '确认跳过')
      h.modals[0].success({ confirm: true })
      await page.draftSaveQueue
      assert.equal(node('onSkipMissingDraftMedia'), undefined)
      const kept = h.readDraft('edit-id')
      assert.equal(kept.requestId, requestId)
      assert.equal(kept.content, body)
      assert.equal(kept.video, original)
      assert.equal(kept.videoCover, originalPoster)
      assert.equal(kept.missingMedia, false)
    } else {
      assert.equal(skip, undefined)
      assert.match(visible(), lostPoster ? /视频封面未保存/ : staysReadable ? /部分媒体未保存到本机/ : /草稿已保存到本机/)
    }
    assert.deepEqual(h.submissions, [])
    assert.deepEqual(h.navigations, [])
  })
}

test('第347轮 替换草稿视频后旧删除按钮保留新视频', async () => {
  renderSavedCompose ??= renderDateScenario()[1]
  const h = scenario({ saved: draft })
  const { page } = h
  const first = '/synthetic-old-clip.mp4'
  const replacement = '/synthetic-replacement-clip.mp4'
  const poster = '/synthetic-replacement-poster.jpg'
  for (const file of [first, replacement, poster]) h.files.add(file)
  const node = binding => byBinding(renderSavedCompose, page, binding)
  await h.open()
  await dispatchCompose(page, node(videoEntry(page)), 'bindtap')
  h.picks[0].success({ tempFiles: [{ fileType: 'video', tempFilePath: first }] })
  await page.draftSaveQueue
  const oldRemove = node('onRemoveVideo')
  await dispatchCompose(page, node(videoEntry(page)), 'bindtap')
  h.picks[1].success({ tempFiles: [{ fileType: 'video', tempFilePath: replacement, thumbTempFilePath: poster }] })
  await page.draftSaveQueue
  const kept = h.readDraft()
  const timerCount = h.timers.length
  const writes = h.draftWrites.length
  dispatchCompose(page, oldRemove, 'bindtap')
  assert.deepEqual([page.data.video, page.data.videoCover], [replacement, poster], '旧删除不能移除新视频和封面')
  assert.equal(h.timers.length, timerCount)
  assert.equal(h.draftWrites.length, writes)
  assert.deepEqual(h.readDraft(), kept)

  dispatchCompose(page, node('onRemoveVideo'), 'bindtap')
  assert.deepEqual([page.data.video, page.data.videoCover], ['', ''])
  h.timers.findLast(timer => timer.delay === 600 && timer.callback).callback()
  await page.draftSaveQueue
  assert.equal(h.readDraft().video, '')
  assert.equal(h.readDraft().content, kept.content)
  page.onUnload()
})

for (const timing of ['before show', 'after show', 'after explicit removal']) {
  test(`第159轮 replacement picker receipt while restoring a draft video (${timing})`, async t => {
    renderSavedCompose ??= renderDateScenario()[1]
    const h = scenario({ saved: draft })
    const { page } = h
    const first = '/synthetic-first-video.mp4', next = '/synthetic-next-video.mp4'
    const poster = '/synthetic-next-poster.jpg'
    for (const file of [first, next, poster]) h.files.add(file)
    const node = binding => byBinding(renderSavedCompose, page, binding)
    const player = () => nodes(renderSavedCompose(page.data)).find(({ tag }) => tag === 'wx-video')?.attr
    const select = async label => {
      const button = node(videoEntry(page))
      assert.equal(text(button).trim(), label)
      assert.equal(button.attr.disabled, false)
      await dispatchCompose(page, button, 'bindtap')
    }
    await h.open()
    await select('照片/视频')
    h.picks[0].success({ tempFiles: [{ fileType: 'video', tempFilePath: first }] })
    await page.draftSaveQueue
    const previous = h.readDraft()
    assert.equal(player().src, first)
    assert.notEqual(previous.video, first)
    assert.ok(h.files.has(previous.video))
    await select('更换视频')
    assert.equal(h.picks.length, 2)
    page.onHide()
    await page.draftSaveQueue
    h.files.delete(first)
    if (timing !== 'before show') {
      await page.onShow()
      await page.draftSaveQueue
      assert.equal(player().src, previous.video, 'the original video was restored to its local copy')
    }
    const removed = timing === 'after explicit removal'
    if (removed) dispatchCompose(page, node('onRemoveVideo'), 'bindtap')
    const before = h.draftWrites.length
    h.picks[1].success({ tempFiles: [{ fileType: 'video', tempFilePath: next, thumbTempFilePath: poster }] })
    await page.draftSaveQueue
    if (timing === 'before show') await page.onShow()
    const rendered = player()
    t.diagnostic(`selection writes=${h.draftWrites.length - before}, new video displayed=${Number(rendered?.src === next)}`)
    assert.equal(node(videoEntry(page)).attr.disabled, false)
    assert.equal(rendered?.src, removed ? undefined : next)
    assert.equal(rendered?.poster, removed ? undefined : poster)
    assert.equal(h.draftWrites.length - before, removed ? 0 : 1)
    if (removed) {
      h.timers.findLast(timer => timer.delay === 600 && timer.callback).callback()
      await page.draftSaveQueue
    }
    const saved = h.readDraft()
    assert.equal(saved.requestId, draft.requestId)
    assert.equal(saved.content, draft.content)
    assert.equal(saved.missingMedia, false)
    if (removed) {
      assert.equal(saved.video, '')
      assert.equal(saved.videoCover, '')
    } else {
      assert.notEqual(saved.video, previous.video)
      assert.ok(h.files.has(saved.video))
      assert.ok(h.files.has(saved.videoCover))
    }
    assert.deepEqual(h.submissions, [])
    assert.deepEqual(h.navigations, [])
  })
}

for (const [label, originalExpires, fill] of [
  ['跳过失效原录音后补满照片', true, true],
  ['跳过失效原录音后仍有一个名额', true, false],
  ['原录音可读且名额已满', false, false],
]) {
  test(`第163轮 确认候选录音（${label}）`, async t => {
    renderSavedCompose ??= renderDateScenario()[1]
    const directory = `/data/ours-draft-${draft.requestId}`
    const images = Array.from({ length: 11 }, (_, index) => `${directory}/quota-${index}.jpg`)
    const voice = { path: `${directory}/original.mp3`, duration: 3 }
    const voiceCandidate = { path: `${directory}/candidate.mp3`, duration: 4 }
    const h = scenario({ saved: { ...draft, images, voice, voiceCandidate } })
    const { page } = h
    for (const file of [...images, voiceCandidate.path]) h.files.add(file)
    if (!originalExpires) h.files.add(voice.path)
    const render = () => renderSavedCompose(page.data)
    const node = binding => byBinding(renderSavedCompose, page, binding)
    const tap = binding => dispatchCompose(page, node(binding), 'bindtap')
    await h.open()
    if (originalExpires) {
      tap('onSkipMissingDraftMedia')
      assert.equal(h.modals.at(-1).confirmText, '确认跳过')
      h.modals.at(-1).success({ confirm: true })
      await page.draftSaveQueue
      assert.equal(h.readDraft().voice, null)
      assert.equal(node('onSkipMissingDraftMedia'), undefined)
    } else {
      assert.deepEqual(h.readDraft().voice, voice)
    }
    if (fill) {
      h.files.add('/synthetic-fill-quota.jpg')
      await tap('onPickAlbum')
      assert.equal(h.picks[0].count, 1)
      h.picks[0].success({ tempFiles: [{ fileType: 'image', tempFilePath: '/synthetic-fill-quota.jpg' }] })
      await page.draftSaveQueue
      assert.equal(h.readDraft().images.length, 12)
    }
    assert.match(text(render()), !originalExpires || fill ? /媒体数量已达上限/ : /还可添加 1 个媒体文件/)

    const before = h.draftWrites.length
    await tap('onConfirmVoiceCandidate')
    await page.draftSaveQueue
    const saved = h.readDraft()
    const count = saved.images.length + Number(!!saved.voice)
    const writes = h.draftWrites.length - before
    t.diagnostic(`确认回执：媒体=${count}，草稿写入=${writes}，候选保留=${Number(!!saved.voiceCandidate)}`)
    assert.equal(count, 12)
    assert.equal(writes, fill ? 0 : 1)
    if (fill) {
      assert.deepEqual(saved.voiceCandidate, voiceCandidate)
      assert.ok(node('onConfirmVoiceCandidate'))
      assert.equal(h.toasts.at(-1), '媒体数量已达上限')
      openPhotoTools(page)
      const remove = nodes(render()).find(({ attr }) => attr?.catchtap === 'onRemoveImage' && Number(attr['data-index']) === 11)
      dispatchCompose(page, remove, 'catchtap')
      assert.match(text(render()), /还可添加 1 个媒体文件/)
      await tap('onConfirmVoiceCandidate')
      await page.draftSaveQueue
    }
    const confirmed = h.readDraft()
    assert.deepEqual(confirmed.images, images)
    assert.deepEqual(confirmed.voice, voiceCandidate)
    assert.equal(confirmed.voiceCandidate, null)
    assert.equal(confirmed.requestId, draft.requestId)
    assert.equal(confirmed.content, draft.content)
    assert.equal(confirmed.missingMedia, false)
    assert.equal(node('onConfirmVoiceCandidate'), undefined)
    assert.match(text(render()), /媒体数量已达上限/)
    assert.deepEqual(h.submissions, [])
    assert.deepEqual(h.navigations, [])
  })
}

test('第359轮 原录音失效时，保留操作保存仍可用的新录音', async t => {
  const [, render] = renderDateScenario()
  const voice = { path: '/synthetic-expired-original.mp3', duration: 3 }
  const voiceCandidate = { path: '/synthetic-readable-rerecording.mp3', duration: 4 }
  const h = scenario({ saved: { ...draft, voice, voiceCandidate } })
  h.files.add(voiceCandidate.path)
  await h.open()
  const node = binding => byBinding(render, h.page, binding)
  const tap = control => dispatchCompose(h.page, control, 'bindtap')
  assert.match(text(render(h.page.data)), /缺 1 段语音/)
  assert.equal(h.page.data.voice, null)
  const actions = [node('onConfirmVoiceCandidate'), node('onDiscardVoiceCandidate')]
  const keep = actions.find(action => text(action).includes('保留'))
  tap(keep)
  await h.page.draftSaveQueue

  const reopened = scenario({ disk: { storage: h.storage, files: h.files } })
  await reopened.open()
  const persisted = h.readDraft()
  t.diagnostic(`点击「${text(keep)}」，保存的录音=${Number(!!persisted.voice)}，重开可用录音=${Number(!!reopened.page.data.voice)}，发布=${h.submissions.length}`)
  assert.equal(reopened.page.data.voice?.duration, voiceCandidate.duration)
  assert.equal(reopened.page.data.voiceCandidate, null)
  assert.equal(reopened.page.data.missingDraftMedia, false)
  assert.equal(persisted.content, draft.content)
  assert.ok(h.files.has(persisted.voice.path))
  assert.deepEqual(actions.map(text), ['保留新录音', '丢弃新录音'])
  assert.deepEqual(h.submissions, [])
})

test('第163轮 候选录音在复制时占用最后一个名额', async t => {
  renderSavedCompose ??= renderDateScenario()[1]
  const directory = `/data/ours-draft-${draft.requestId}`
  const images = Array.from({ length: 11 }, (_, index) => `${directory}/quota-${index}.jpg`)
  const voiceCandidate = { path: '/synthetic-confirming.mp3', duration: 4 }
  const photo = '/synthetic-overlap.jpg'
  const h = scenario({ saved: { ...draft, images, voiceCandidate } })
  const { page } = h
  for (const file of [...images, voiceCandidate.path, photo]) h.files.add(file)
  const tap = binding => dispatchCompose(page, byBinding(renderSavedCompose, page, binding), 'bindtap')
  await h.open()
  let copy
  h.controls.copy = options => { copy = options }
  tap('onConfirmVoiceCandidate')
  assert.equal(copy.srcPath, voiceCandidate.path)
  const remaining = page.data.mediaRemaining
  await tap('onPickAlbum')
  h.picks[0]?.success({ tempFiles: [{ fileType: 'image', tempFilePath: photo }] })
  delete h.controls.copy
  h.files.add(copy.destPath)
  copy.success()
  await page.draftSaveQueue
  const saved = h.readDraft()
  const count = saved.images.length + Number(!!saved.voice)
  t.diagnostic(`复制期间：剩余=${remaining}，相册打开=${h.picks.length}，媒体=${count}`)
  assert.equal(count, 12)
  assert.equal(remaining, 0)
  assert.equal(h.picks.length, 0)
  assert.deepEqual(saved.images, images)
  assert.equal(saved.voice?.path, copy.destPath)
  assert.equal(saved.voiceCandidate, null)
  assert.deepEqual(h.submissions, [])
})

async function pendingVideoDraftReceipt(edit = false) {
  renderSavedCompose ??= renderDateScenario()[1]
  const h = scenario({ edit })
  const { page } = h
  const id = edit ? 'edit-id' : ''
  const clip = '/synthetic-autosave.mp4', poster = '/synthetic-autosave.jpg'
  const original = 'cloud://synthetic/published.mp4', originalPoster = 'cloud://synthetic/published.jpg'
  const images = Array.from({ length: 10 }, (_, index) => `cloud://synthetic/published-${index}.jpg`)
  if (edit) h.controls.readMoment = async () => ({
    authorRole: 'A', content: '已发布正文', momentDate: '2026-02-01', images,
    videos: [original], videoCover: originalPoster,
  })
  const render = () => renderSavedCompose(page.data)
  const node = binding => byBinding(renderSavedCompose, page, binding)
  const tap = binding => dispatchCompose(page, node(binding), 'bindtap')
  const player = () => nodes(render()).find(({ tag }) => tag === 'wx-video')?.attr
  await h.open()
  if (edit) {
    assert.equal(player().src, original)
    assert.equal(player().poster, originalPoster)
    assert.match(text(render()), /媒体数量已达上限/)
  }
  assert.equal(node(videoEntry(page)).attr.disabled, false)
  await tap(videoEntry(page))
  page.onHide()
  await page.onShow()
  await page.draftSaveQueue
  for (const file of [clip, poster]) h.files.add(file)
  const copies = new Map()
  h.controls.copy = options => { copies.set(options.srcPath, options) }
  h.picks[0].success({ tempFiles: [{ fileType: 'video', tempFilePath: clip, thumbTempFilePath: poster }] })
  assert.deepEqual([player().src, player().poster], [clip, poster])
  assert.deepEqual([...copies.keys()], [clip, poster])
  const finishCopies = (expired = [clip, poster]) => {
    delete h.controls.copy
    for (const copy of copies.values()) {
      h.files.add(copy.destPath)
      copy.success()
    }
    for (const file of expired) h.files.delete(file)
  }
  return { h, page, id, clip, poster, original, originalPoster, render, node, tap, player, copies, finishCopies }
}

for (const [label, edit, loseClip, losePoster] of [
  ['新建时视频和封面都失效', false, true, true],
  ['新建时仅视频失效', false, true, false],
  ['新建时仅封面失效', false, false, true],
  ['新建时原路径均可读', false, false, false],
  ['编辑时替换视频和封面都失效', true, true, true],
  ['编辑时替换媒体原路径均可读', true, false, false],
]) {
  test(`第163轮 自动保存回执后的播放器（${label}）`, async t => {
    const s = await pendingVideoDraftReceipt(edit)
    const { h, page, id, clip, poster, player, copies } = s
    const requestId = page.requestId
    const before = h.draftWrites.length
    const intent = page.editVideoIntent
    s.finishCopies([loseClip ? clip : '', losePoster ? poster : ''].filter(Boolean))
    await page.draftSaveQueue
    const saved = h.readDraft(id)
    const { src, poster: renderedPoster } = player()
    const readable = [src, renderedPoster].filter(path => h.files.has(path)).length
    const visible = text(s.render())
    t.diagnostic(`当前播放器可读=${readable}/2，已保存提示=${Number(visible.includes('草稿已保存到本机'))}，草稿写入=${h.draftWrites.length - before}`)
    assert.equal(saved.requestId, requestId)
    assert.equal(saved.video, copies.get(clip).destPath)
    assert.equal(saved.videoCover, copies.get(poster).destPath)
    assert.equal(saved.missingMedia, false)
    assert.equal(saved.temporaryMedia, false)
    assert.match(visible, /草稿已保存到本机/)
    assert.equal(page.data.mediaRemaining, edit ? 0 : 10)
    if (edit) assert.match(visible, /媒体数量已达上限/)
    else assert.doesNotMatch(visible, /还可添加 .* 个媒体文件/)
    assert.equal(h.draftWrites.length - before, 1)
    if (edit) {
      assert.equal(saved.editVideoIntent, intent)
      assert.deepEqual(saved.editBase.editVideo, { videos: [s.original], videoCover: s.originalPoster })
      assert.deepEqual(saved.editVideo, { videos: [saved.video], videoCover: saved.videoCover })
    }
    assert.deepEqual(h.submissions, [])
    assert.deepEqual(h.navigations, [])
    assert.deepEqual({ src, poster: renderedPoster }, { src: loseClip ? saved.video : clip, poster: losePoster ? saved.videoCover : poster })
    assert.equal(readable, 2)
  })
}

test('第163轮 回填视频副本时保留尚未落盘的正文', async t => {
  const s = await pendingVideoDraftReceipt()
  const { h, page, player } = s
  const body = '复制期间输入的最新正文'
  dispatchCompose(page, s.node('onContentInput'), 'bindinput', { value: body })
  s.finishCopies()
  await page.draftSaveQueue
  const beforeTextSave = player()
  assert.equal(s.node('onContentInput').attr.value, body)
  assert.doesNotMatch(text(s.render()), /草稿已保存到本机/)
  h.timers.findLast(entry => entry.delay === 600 && entry.callback).callback()
  await page.draftSaveQueue
  const saved = h.readDraft()
  t.diagnostic(`正文落盘前播放器可读=${[beforeTextSave.src, beforeTextSave.poster].filter(path => h.files.has(path)).length}/2`)
  assert.equal(saved.content, body)
  assert.deepEqual([beforeTextSave.src, beforeTextSave.poster], [saved.video, saved.videoCover])
  assert.deepEqual([player().src, player().poster], [saved.video, saved.videoCover])
  assert.ok(h.files.has(saved.video) && h.files.has(saved.videoCover))
  assert.match(text(s.render()), /草稿已保存到本机/)
  assert.deepEqual(h.submissions, [])
})

for (const replace of [false, true]) {
  test(`第163轮 较早的视频复制回执保留用户的${replace ? '更换' : '删除'}`, async () => {
    const s = await pendingVideoDraftReceipt()
    const { h, page, player } = s
    const firstSave = page.draftSaveQueue
    const newer = '/synthetic-newer.mp4', newerPoster = '/synthetic-newer.jpg'
    if (replace) {
      h.files.add(newer)
      h.files.add(newerPoster)
      await s.tap(videoEntry(s.page))
      h.picks[1].success({ tempFiles: [{ fileType: 'video', tempFilePath: newer, thumbTempFilePath: newerPoster }] })
    } else {
      s.tap('onRemoveVideo')
    }
    s.finishCopies()
    await firstSave
    assert.deepEqual([player()?.src, player()?.poster], replace ? [newer, newerPoster] : [undefined, undefined])
    if (!replace) h.timers.findLast(entry => entry.delay === 600 && entry.callback).callback()
    await page.draftSaveQueue
    const saved = h.readDraft()
    if (replace) {
      assert.ok(h.files.has(saved.video) && h.files.has(saved.videoCover))
      assert.notEqual(saved.video, s.copies.get(s.clip).destPath)
      assert.notEqual(saved.videoCover, s.copies.get(s.poster).destPath)
      assert.deepEqual([player().src, player().poster], [newer, newerPoster])
    } else {
      assert.equal(player(), undefined)
      assert.equal(saved, null)
    }
    assert.deepEqual(h.submissions, [])
    assert.deepEqual(h.navigations, [])
  })
}

test('第163轮 回填视频副本后接受已打开的更换选择', async t => {
  const s = await pendingVideoDraftReceipt()
  const { h, page, player } = s
  await s.tap(videoEntry(s.page))
  assert.equal(h.picks.length, 2)
  s.finishCopies()
  await page.draftSaveQueue
  const current = player()
  const first = h.readDraft()
  const next = '/synthetic-picker-next.mp4', poster = '/synthetic-picker-next.jpg'
  h.files.add(next)
  h.files.add(poster)
  h.picks[1].success({ tempFiles: [{ fileType: 'video', tempFilePath: next, thumbTempFilePath: poster }] })
  await page.draftSaveQueue
  const saved = h.readDraft()
  t.diagnostic(`更换回执前播放器可读=${[current.src, current.poster].filter(path => h.files.has(path)).length}/2，更换落盘=${Number(saved.video !== first.video)}`)
  assert.deepEqual([current.src, current.poster], [first.video, first.videoCover])
  assert.deepEqual([player().src, player().poster], [next, poster])
  assert.equal(saved.requestId, first.requestId)
  assert.notEqual(saved.video, first.video)
  assert.ok(h.files.has(saved.video) && h.files.has(saved.videoCover))
  assert.deepEqual(h.submissions, [])
  assert.deepEqual(h.navigations, [])
})

for (const [before, after] of [[2, 1], [1, 2], [2, 2]]) {
  test(`第164轮 发布页返页同步附件名额 ${before}→${after}`, async t => {
    renderSavedCompose ??= renderDateScenario()[1]
    const existing = `/data/ours-draft-${draft.requestId}/kept.jpg`
    const requests = []
    const refresh = defer()
    let responseLimit = before
    const h = scenario({ saved: { ...draft, images: [existing] }, cloud: {
      async callFunction({ data }) {
        requests.push(data.action)
        assert.equal(data.action, 'bootstrap')
        const couple = {
          id: ready.coupleId, startDate: '2020-01-01', memberA: { openid: ready.openid, nickname: '甲' },
          quota: { maxMediaPerMoment: await responseLimit },
        }
        return { result: { ok: true, data: { ...ready, couple } } }
      },
    } })
    const { page } = h
    const render = () => nodes(renderSavedCompose(page.data))
    const gridAdd = view => view.find(({ attr }) => attr?.bindtap === 'onPickAlbum')
    const quotaView = () => {
      const view = render()
      const hint = text(view.find(({ tag, attr }) => tag === 'wx-text' && attr?.class === 'media-hint'))
      return { remaining: hint === '媒体数量已达上限' ? 0 : Number(hint.match(/还可添加 ([0-9]+) 个媒体文件/)?.[1]),
        hasGridAdd: !!gridAdd(view) }
    }
    const tap = node => {
      assert.equal(node.attr.disabled, false)
      return dispatchCompose(page, node, 'bindtap')
    }
    h.files.add(existing)
    h.files.add(pickImage.tempFiles[0].tempFilePath)
    await h.open()
    const initial = { remaining: before - 1, hasGridAdd: true }
    assert.deepEqual(quotaView(), initial)
    page.onHide()
    await page.draftSaveQueue
    const saved = h.readDraft()
    const writes = h.draftWrites.length

    responseLimit = refresh.promise
    const returning = page.onShow()
    try {
      assert.deepEqual(quotaView(), initial)
    } finally {
      refresh.resolve(after)
      await returning
    }
    const returned = quotaView()
    assert.deepEqual(requests, ['bootstrap', 'bootstrap'])
    assert.deepEqual(Array.from(page.data.images), [existing])
    assert.deepEqual(h.readDraft(), saved)
    assert.equal(h.draftWrites.length, writes)

    // Capture the return UI before the top album can refresh a full quota itself.
    await tap(byBinding(renderSavedCompose, page, 'onPickAlbum'))
    const albumCount = h.picks[0]?.count ?? 0
    t.diagnostic(`返页提示剩余=${returned.remaining}，继续加=${Number(returned.hasGridAdd)}，顶部相册可选=${albumCount}`)
    assert.equal(albumCount, after - 1)
    if (after === 1) {
      assert.equal(h.toasts.at(-1), '媒体名额已满')
    } else {
      h.picks[0].fail({ errMsg: 'chooseMedia:fail cancel' })
      assert.deepEqual(h.readDraft(), saved)
    }
    assert.deepEqual(returned, { remaining: after - 1, hasGridAdd: true })

    if (after > 1) {
      await tap(gridAdd(render()))
      assert.equal(h.picks[1].count, 1)
      h.picks[1].success(pickImage)
      await page.draftSaveQueue
      const added = h.readDraft()
      assert.equal(added.requestId, draft.requestId)
      assert.equal(added.images.length, 2)
      assert.equal(added.images[0], existing)
      assert.ok(h.files.has(added.images[1]))
      assert.deepEqual(quotaView(), { remaining: 0, hasGridAdd: true })
    }
  })
}

const emptyVideoReceipt = { tempFiles: [{ fileType: 'video', tempFilePath: '' }] }
const pickerCancelled = { errMsg: 'chooseMedia:fail cancel' }

for (const [edit, returned] of [[false, false], [true, true]]) {
  test(`第165轮 ${edit ? '编辑' : '新建'}草稿在${returned ? '返页后' : '隐藏时'}收到空视频路径`, async t => {
    const s = await pendingVideoDraftReceipt(edit)
    const { h, page, id, player } = s
    s.finishCopies()
    await page.draftSaveQueue
    const saved = h.readDraft(id)
    const intent = page.editVideoIntent
    const writes = h.draftWrites.length

    await s.tap(videoEntry(s.page))
    page.onHide()
    if (returned) await page.onShow()
    h.picks[1].success(emptyVideoReceipt)
    if (!returned) await page.onShow()
    await page.draftSaveQueue

    const paths = [player()?.src, player()?.poster]
    t.diagnostic(`播放器可读=${paths.filter(path => h.files.has(path)).length}/2，原草稿保留=${Number(h.readDraft(id)?.video === saved.video)}，新增写入=${h.draftWrites.length - writes}，提示=${h.toasts.length}`)
    assert.deepEqual(paths, [saved.video, saved.videoCover])
    assert.ok(paths.every(path => h.files.has(path)))
    assert.deepEqual(h.readDraft(id), saved)
    assert.equal(page.editVideoIntent, intent)
    assert.equal(h.draftWrites.length, writes)
    assert.equal(s.node(videoEntry(page)).attr.disabled, false)
    assert.deepEqual(h.toasts, ['没能选到视频'])
    assert.deepEqual(h.submissions, [])
  })
}

test('第165轮 更换视频取消、重复回执和卸载后的空路径不影响当前选择', async () => {
  const s = await pendingVideoDraftReceipt()
  const { h, page } = s
  s.finishCopies()
  await page.draftSaveQueue
  const saved = h.readDraft()
  const writes = h.draftWrites.length
  const replacement = '/synthetic-round165.mp4'
  h.files.add(replacement)

  await s.tap(videoEntry(s.page))
  const cancelled = h.picks[1]
  await s.tap(videoEntry(s.page))
  assert.equal(h.picks.length, 2, 'a queued duplicate tap must not open another picker')
  cancelled.fail(pickerCancelled)
  assert.equal(s.player()?.src, saved.video)
  assert.deepEqual(h.readDraft(), saved)
  assert.equal(h.draftWrites.length, writes)

  await s.tap(videoEntry(s.page))
  const retry = h.picks[2]
  cancelled.success(emptyVideoReceipt)
  cancelled.fail({ errMsg: 'chooseMedia:fail unavailable' })
  assert.equal(s.node(videoEntry(page)).attr.disabled, true)
  assert.equal(s.player()?.src, saved.video)
  assert.deepEqual(h.readDraft(), saved)
  assert.deepEqual(h.toasts, [])
  retry.success({ tempFiles: [{ fileType: 'video', tempFilePath: replacement }] })
  retry.success(emptyVideoReceipt)
  await page.draftSaveQueue
  const updated = h.readDraft()
  assert.equal(s.player()?.src, replacement)
  assert.equal(updated.requestId, saved.requestId)
  assert.equal(updated.videoCover, '')
  assert.ok(h.files.has(updated.video))
  assert.equal(h.draftWrites.length, writes + 1)
  assert.deepEqual(h.toasts, [])

  await s.tap(videoEntry(s.page))
  const abandoned = h.picks[3]
  page.onUnload()
  const reopened = h.createPage()
  const opening = reopened.onLoad({})
  reopened.onShow()
  await opening
  const button = () => byBinding(renderSavedCompose, reopened, 'onPickVideo')
  const reopenedPlayer = nodes(renderSavedCompose(reopened.data)).find(({ tag }) => tag === 'wx-video')
  assert.equal(reopenedPlayer?.attr.src, updated.video)
  const toastsOnReopen = [...h.toasts]
  await dispatchCompose(reopened, button(), 'bindtap')
  const writesOnReopen = h.writes.length
  abandoned.success(emptyVideoReceipt)
  assert.equal(h.writes.length, writesOnReopen)
  assert.equal(button().attr.disabled, true)
  h.picks[4].fail(pickerCancelled)
  assert.equal(button().attr.disabled, false)
  assert.deepEqual(h.readDraft(), updated)
  assert.equal(h.draftWrites.length, writes + 1)
  assert.deepEqual(h.toasts, toastsOnReopen)
  assert.deepEqual(h.submissions, [])
})

const recordPermissionDenied = { errMsg: 'authorize:fail auth deny' }

async function recordingPermissionScenario() {
  renderSavedCompose ??= renderDateScenario()[1]
  const h = scenario()
  const authorizations = [], settings = []
  h.controls.authorize = options => authorizations.push(options)
  h.controls.openSetting = options => settings.push(options)
  await h.open()
  const node = (page, binding) => byBinding(renderSavedCompose, page, binding)
  const tap = (page = h.page) => dispatchCompose(page, node(page, 'onToggleRecord'), 'bindtap')
  const disabled = (page = h.page) => ['onToggleRecord', 'onPickAlbum', 'onPickLivePhoto']
    .filter(binding => node(page, binding)?.attr.disabled).length
  return { h, authorizations, settings, tap, disabled }
}

test('第353轮 录音准备、录制和结束时地点入口不会打开地图', async t => {
  const { h, authorizations, tap } = await recordingPermissionScenario()
  const { page, controls } = h
  const topLocation = () => byBinding(renderSavedCompose, page, 'onPickLocation')
  input(page, '正在补录这条回忆')
  const oldEntry = topLocation()
  const phases = []
  const attempt = () => {
    const row = topLocation()
    dispatchCompose(page, oldEntry, 'bindtap')
    phases.push({ disabled: row.attr.ariaDisabled, opened: !!controls.locationPicker })
    if (controls.locationPicker) {
      controls.locationPicker.fail({ errMsg: 'chooseLocation:fail cancel' })
      controls.locationPicker = undefined
    }
  }
  await tap()
  attempt()
  authorizations[0].success()
  controls.recordStarted()
  attempt()
  await tap()
  attempt()
  const voicePath = '/synthetic-round353.mp3'
  h.files.add(voicePath)
  controls.recordStopped({ tempFilePath: voicePath, duration: 2000 })
  assert.equal(topLocation().attr.ariaDisabled, false)
  dispatchCompose(page, topLocation(), 'bindtap')
  const place = { name: '合成公园', address: '合成地址', latitude: 30, longitude: 120 }
  controls.locationPicker.success(place)
  await page.draftSaveQueue
  assert.deepEqual({ ...page.data.locationFull }, place)
  assert.equal(page.data.content, '正在补录这条回忆')
  assert.ok(page.data.voice?.path)
  assert.equal(controls.recordStops, 1)
  assert.deepEqual(h.submissions, [])
  t.diagnostic(`录音三阶段误开地图次数=${phases.filter(phase => phase.opened).length}，结束后正常选择=1`)
  assert.deepEqual(phases, Array(3).fill({ disabled: true, opened: false }))
})

test('第355轮 地图打开与返页等回执期间不能开始录音', async t => {
  const outcomes = []
  for (const phase of ['切页前', '返页等回执']) {
    const { h, authorizations, tap } = await recordingPermissionScenario()
    const { page, controls } = h
    input(page, '选地点并补录这条回忆')
    const recordButton = () => byBinding(renderSavedCompose, page, 'onToggleRecord')
    const staleRecord = recordButton()
    assert.equal(staleRecord.attr.disabled, false)
    dispatchCompose(page, byBinding(renderSavedCompose, page, 'onPickLocation'), 'bindtap')
    const picker = controls.locationPicker
    assert.ok(picker)
    assert.equal(page.data.locationOpening, true)
    if (phase === '返页等回执') {
      page.onHide()
      await page.onShow()
      assert.equal(page.data.locationPicking, true)
    }

    const disabled = recordButton().attr.disabled
    await dispatchCompose(page, staleRecord, 'bindtap')
    authorizations[0]?.success()
    if (controls.recordStarts) controls.recordStarted()
    if (phase === '切页前') page.onHide()
    const outcome = { phase, disabled, authorized: authorizations.length, started: controls.recordStarts,
      stoppedOnHide: controls.recordStops || 0 }
    outcomes.push(outcome)
    if (controls.recordStarts) {
      if (page.data.recording && !controls.recordStops) page.onHide()
      controls.recordStopped({ duration: 0 })
    }

    const place = { name: '合成公园', address: '合成地址', latitude: 30, longitude: 120 }
    if (phase === '切页前') picker.success(place)
    else picker.complete({ errMsg: 'chooseLocation:fail cancel' })
    if (page.pageHidden) await page.onShow()
    assert.deepEqual(page.data.locationFull ? { ...page.data.locationFull } : null, phase === '切页前' ? place : null)
    assert.equal(recordButton().attr.disabled, false)

    await tap()
    authorizations.at(-1).success()
    assert.equal(controls.recordStarts - outcome.started, 1)
    controls.recordStarted()
    const voicePath = '/synthetic-round355.mp3'
    h.files.add(voicePath)
    await tap()
    controls.recordStopped({ tempFilePath: voicePath, duration: 2000 })
    page.onHide()
    await page.draftSaveQueue
    assert.ok(h.files.has(h.readDraft()?.voice?.path))
    assert.equal(h.readDraft()?.content, '选地点并补录这条回忆')
    assert.equal(h.readDraft()?.locationFull?.name, phase === '切页前' ? place.name : undefined)
    assert.deepEqual(h.submissions, [])
  }
  t.diagnostic(JSON.stringify(outcomes))
  for (const { phase, ...outcome } of outcomes) {
    assert.deepEqual(outcome, { disabled: true, authorized: 0, started: 0, stoppedOnHide: 0 }, phase)
  }
})

test('第355轮 地图打开后迟到的录音名额刷新不能开始录音', async t => {
  const { h, authorizations, tap } = await recordingPermissionScenario()
  const { page, controls } = h
  const quotaRefresh = defer()
  controls.sessionResponse = quotaRefresh.promise
  controls.mediaLimit = 0
  const oldTap = tap()
  assert.equal(page.data.mediaQuotaChecking, true)
  dispatchCompose(page, byBinding(renderSavedCompose, page, 'onPickLocation'), 'bindtap')
  assert.ok(controls.locationPicker)
  controls.mediaLimit = 1
  quotaRefresh.resolve(ready)
  await oldTap
  authorizations[0]?.success()
  t.diagnostic(`地图打开后迟到名额回执触发授权=${authorizations.length}，启录=${controls.recordStarts}`)
  assert.equal(authorizations.length, 0)
  assert.equal(controls.recordStarts, 0)
  controls.locationPicker.fail({ errMsg: 'chooseLocation:fail cancel' })
  await tap()
  authorizations[0].success()
  assert.equal(controls.recordStarts, 1)
  controls.recordStarted()
  await tap()
  controls.recordStopped({ duration: 0 })
})

for (const stage of ['授权', '权限弹窗']) {
  test(`第165轮 录音${stage}同步抛错后可立即重试`, async t => {
    const { h, authorizations, settings, tap, disabled } = await recordingPermissionScenario()
    const nativeError = new Error('synthetic microphone permission bridge failure')
    if (stage === '授权') {
      h.controls.authorize = options => {
        authorizations.push(options)
        if (authorizations.length === 1) throw nativeError
      }
    } else {
      h.controls.showModal = () => { throw nativeError }
    }

    const thrown = []
    try {
      await tap()
      if (stage === '权限弹窗') authorizations[0].fail(recordPermissionDenied)
    } catch (error) {
      thrown.push(error)
    }
    t.diagnostic(`异常外抛=${thrown.length}，等待=${Number(h.page.data.recordPending)}，禁用按钮=${disabled()}/3，提示=${h.toasts.length}`)
    assert.deepEqual(thrown, [])
    assert.equal(h.page.data.recordPending, false)
    assert.equal(disabled(), 0)
    assert.deepEqual(h.toasts, ['暂时无法请求麦克风权限，请重试'])

    await tap()
    await tap()
    assert.equal(authorizations.length, 2)
    const writes = h.writes.length
    const modalCount = h.modals.length
    authorizations[0].success()
    authorizations[0].fail(recordPermissionDenied)
    h.modals[0]?.success({ confirm: true })
    h.modals[0]?.fail({ errMsg: 'showModal:fail' })
    assert.equal(h.writes.length, writes)
    assert.equal(h.modals.length, modalCount)
    assert.equal(settings.length, 0)
    assert.equal(h.toasts.length, 1)
    assert.equal(disabled(), 3)
    assert.equal(h.controls.recordStarts, 0)

    authorizations[1].success()
    authorizations[1].success()
    assert.equal(h.controls.recordStarts, 1)
    h.controls.recordStarted()
    const voicePath = '/synthetic-round165.mp3'
    h.files.add(voicePath)
    await tap()
    h.controls.recordStopped({ tempFilePath: voicePath, duration: 2000 })
    h.page.onHide()
    await h.page.draftSaveQueue
    assert.ok(h.files.has(h.readDraft()?.voice?.path))
    assert.deepEqual(h.submissions, [])
  })
}

for (const outcome of ['取消', '失败']) {
  test(`第165轮 录音权限弹窗${outcome}及换页后的旧回执保持静默`, async () => {
    const { h, authorizations, settings, tap, disabled } = await recordingPermissionScenario()
    await tap()
    authorizations[0].fail(recordPermissionDenied)
    const firstModal = h.modals[0]
    if (outcome === '取消') firstModal.success({ confirm: false, cancel: true })
    else firstModal.fail({ errMsg: 'showModal:fail' })
    assert.equal(disabled(), 0)

    await tap()
    authorizations[1].fail(recordPermissionDenied)
    const abandonedModal = h.modals[1]
    h.page.onHide()
    h.page.onUnload()
    const next = h.createPage()
    const opening = next.onLoad({})
    next.onShow()
    await opening
    await tap(next)
    const writes = h.writes.length
    firstModal.success({ confirm: true })
    abandonedModal.success({ confirm: true })
    abandonedModal.fail({ errMsg: 'showModal:fail' })
    authorizations[1].success()
    authorizations[1].fail(recordPermissionDenied)
    assert.equal(settings.length, 0)
    assert.equal(h.modals.length, 2)
    assert.equal(h.writes.length, writes)
    assert.deepEqual(h.toasts, [])
    assert.equal(h.controls.recordStarts, 0)
    assert.equal(disabled(next), 3)
    authorizations[2].success()
    assert.equal(h.controls.recordStarts, 1)
  })
}

for (const order of ['未切页', '失败先于返页', '失败晚于返页', '常规失败']) {
  test(`第409轮 麦克风设置失败后可重试（${order}）`, async t => {
    const { h, authorizations, settings, tap, disabled } = await recordingPermissionScenario()
    const { page, modals, controls } = h
    const text = '保留原稿，稍后补录语音'
    input(page, text)
    await tap()
    authorizations[0].fail(recordPermissionDenied)
    modals[0].success({ confirm: true })
    assert.equal(settings.length, 1)
    assert.equal(disabled(), 3)

    const failed = { errMsg: 'openSetting:fail synthetic settings unavailable' }
    const first = settings[0]
    if (order === '失败先于返页' || order === '失败晚于返页') page.onHide()
    if (order === '失败晚于返页') await page.onShow()
    if (order === '常规失败') first.fail(failed)
    else first.complete?.(failed)
    if (order === '失败先于返页') {
      assert.equal(controls.recordStarts, 0)
      await page.onShow()
    }

    const blocked = disabled()
    await tap()
    t.diagnostic(`失败后禁用按钮=${blocked}/3，授权累计=${authorizations.length}，录音启动=${controls.recordStarts}`)
    assert.equal(blocked, 0)
    assert.equal(authorizations.length, 2)
    assert.equal(controls.recordStarts, 0)
    assert.equal(page.data.content, text)

    authorizations[1].fail(recordPermissionDenied)
    modals[1].success({ confirm: true })
    assert.equal(settings.length, 2)
    first.fail(failed)
    first.complete?.(failed)
    first.success({ authSetting: { 'scope.record': true } })
    assert.equal(disabled(), 3)
    assert.equal(controls.recordStarts, 0)

    page.onHide()
    const second = settings[1]
    second.complete?.({ errMsg: 'openSetting:ok' })
    second.success({ authSetting: { 'scope.record': true } })
    assert.equal(controls.recordStarts, 0)
    await page.onShow()
    second.complete?.(failed)
    assert.equal(controls.recordStarts, 1)
    controls.recordStarted()
    const voicePath = '/synthetic-round409.mp3'
    h.files.add(voicePath)
    await tap()
    controls.recordStopped({ tempFilePath: voicePath, duration: 2000 })
    page.onHide()
    await page.draftSaveQueue
    assert.equal(h.readDraft()?.content, text)
    assert.ok(h.files.has(h.readDraft()?.voice?.path))
    assert.deepEqual(h.submissions, [])
  })
}

const mediaPickerOk = { errMsg: 'chooseMedia:ok' }
const mediaPickerUnavailable = { errMsg: 'chooseMedia:fail unavailable' }

function renderedLivePhotos(page) {
  return nodes(renderSavedCompose(page.data)).filter(({ tag }) => tag === 'wx-live-photo')
    .map(({ attr: { cover, video, duration } }) => ({ cover, video, duration }))
}

async function pickLivePhoto(h, media) {
  const button = byBinding(renderSavedCompose, h.page, 'onPickLivePhoto')
  assert.equal(button.attr.disabled, false)
  const count = h.picks.length
  await dispatchCompose(h.page, button, 'bindtap')
  const modal = h.modals.at(-1)
  assert.equal(modal.confirmText, '选择视频')
  modal.success({ confirm: true })
  assert.equal(h.picks.length, count + 1)
  const picker = h.picks[count]
  assert.deepEqual(Array.from(picker.mediaType), ['video'])
  assert.deepEqual(Array.from(picker.sourceType), ['album'])
  h.files.add(media.cover)
  h.files.add(media.video)
  picker.success({ ...mediaPickerOk, tempFiles: [{ fileType: 'video', tempFilePath: media.video,
    thumbTempFilePath: media.cover, duration: media.duration }] })
  picker.complete?.(mediaPickerOk)
}

test('第427轮发布：实况说明只开一份，打开失败后保留草稿并可重试', async t => {
  renderSavedCompose ??= renderDateScenario()[1]
  const h = scenario()
  await h.open()
  input(h.page, '准备配上实况的合成草稿')
  const tap = () => dispatchCompose(h.page, byBinding(renderSavedCompose, h.page, 'onPickLivePhoto'), 'bindtap')
  await tap()
  await tap()
  const first = h.modals[0]
  const dialogs = h.modals.length
  const error = { errMsg: 'showModal:fail native dialog unavailable' }
  first.complete?.(error)
  first.fail?.(error)
  const failureHints = h.toasts.filter(title => title === '未能打开实况选择说明，请重试').length
  t.diagnostic(`连点打开说明 ${dialogs} 次，失败提示 ${failureHints} 次`)
  assert.equal(dialogs, 1)
  assert.equal(failureHints, 1)
  assert.equal(h.picks.length, 0)
  assert.equal(h.page.data.content, '准备配上实况的合成草稿')

  await tap()
  const cancelled = h.modals.at(-1)
  cancelled.success({ confirm: false, cancel: true })
  cancelled.complete?.({ errMsg: 'showModal:ok' })
  assert.equal(h.toasts.length, 1)
  assert.equal(h.picks.length, 0)
  h.controls.showModal = () => { throw new Error(error.errMsg) }
  await tap()
  delete h.controls.showModal
  assert.equal(h.toasts.filter(title => title === '未能打开实况选择说明，请重试').length, 2)
  assert.equal(h.picks.length, 0)

  await tap()
  const left = h.modals.at(-1)
  h.page.onHide()
  await h.page.onShow()
  await tap()
  const retried = h.modals.at(-1)
  left.success({ confirm: true })
  left.fail?.(error)
  cancelled.fail?.(error)
  assert.equal(h.picks.length, 0)
  assert.equal(h.toasts.filter(title => title === '未能打开实况选择说明，请重试').length, 2)
  retried.complete?.({ errMsg: 'showModal:ok' })
  retried.success({ confirm: true })
  retried.success({ confirm: true })
  assert.equal(h.picks.length, 1)
  assert.deepEqual(Array.from(h.picks[0].mediaType), ['video'])
  assert.equal(h.page.data.content, '准备配上实况的合成草稿')
  assert.deepEqual(h.submissions, [])
})

async function pendingLivePhotoDraftReceipt() {
  renderSavedCompose ??= renderDateScenario()[1]
  const h = scenario({ measure: true })
  const media = { cover: '/synthetic-live.jpg', video: '/synthetic-live.mp4', duration: 3 }
  const copies = new Map()
  h.controls.copy = options => copies.set(options.srcPath, options)
  await h.open()
  await pickLivePhoto(h, media)
  assert.deepEqual(renderedLivePhotos(h.page), [media])
  assert.equal(h.draftWrites.length, 0)
  assert.equal(copies.size, 2)
  const persisted = { cover: copies.get(media.cover).destPath, video: copies.get(media.video).destPath, duration: media.duration }
  const finish = expired => {
    for (const copy of copies.values()) h.files.add(copy.destPath)
    for (const field of expired) h.files.delete(media[field])
    delete h.controls.copy
    for (const copy of copies.values()) copy.success()
  }
  return { h, media, persisted, finish }
}

for (const [label, expired] of [
  ['仅封面失效', ['cover']], ['仅视频失效', ['video']], ['两条原路径都失效', ['cover', 'video']], ['两条原路径都可读', []],
]) {
  test(`第166轮 实况自动保存后当前页和重开均可预览（${label}）`, async t => {
    const { h, media, persisted, finish } = await pendingLivePhotoDraftReceipt()
    const { page } = h
    finish(expired)
    await page.draftSaveQueue
    const saved = h.readDraft()
    const [current] = renderedLivePhotos(page)
    const reopened = scenario({ disk: { storage: h.storage, files: h.files } })
    await reopened.open()
    const [restored] = renderedLivePhotos(reopened.page)
    const readable = ({ cover, video }) => [cover, video].filter(file => h.files.has(file)).length
    t.diagnostic(`当前预览可读=${readable(current)}/2，重开=${readable(restored)}/2，草稿写入=${h.draftWrites.length}`)
    assert.equal(saved.requestId, page.requestId)
    assert.equal(saved.livePhotos.length, 1)
    assert.deepEqual(saved.livePhotos[0], { ...persisted, id: page.data.livePhotos[0].id })
    assert.equal(saved.missingMedia, false)
    assert.equal(saved.temporaryMedia, false)
    assert.deepEqual(restored, persisted)
    assert.equal(readable(restored), 2)
    assert.equal(h.draftWrites.length, 1)
    assert.equal(h.metrics.mediaCopies, 2)
    assert.equal(page.data.mediaRemaining, 10)
    const visible = text(renderSavedCompose(page.data))
    assert.match(visible, /草稿已保存到本机/)
    assert.doesNotMatch(visible, /还可添加 .* 个媒体文件/)
    assert.deepEqual(h.toasts, ['实况已添加'])
    assert.deepEqual(h.submissions, [])
    assert.deepEqual(current, { cover: expired.includes('cover') ? persisted.cover : media.cover,
      video: expired.includes('video') ? persisted.video : media.video, duration: media.duration })
    assert.equal(readable(current), 2)
  })
}

for (const action of ['追加', '删除', '重选']) {
  test(`第166轮 实况复制回执保留并发${action}`, async () => {
    const { h, persisted, finish } = await pendingLivePhotoDraftReceipt()
    const { page } = h
    const firstSave = page.draftSaveQueue
    const next = { cover: '/synthetic-next-live.jpg', video: '/synthetic-next-live.mp4', duration: 5 }
    const remove = byBinding(renderSavedCompose, page, 'onRemoveLivePhoto')
    const originalId = remove.attr['data-id']
    if (action !== '追加') {
      dispatchCompose(page, remove, 'bindtap')
      h.timers.findLast(entry => entry.delay === 600 && entry.callback).callback()
    }
    if (action !== '删除') await pickLivePhoto(h, next)

    finish(['cover', 'video'])
    await firstSave
    const expected = action === '追加' ? [persisted, next] : action === '重选' ? [next] : []
    assert.deepEqual(renderedLivePhotos(page), expected)
    if (action !== '追加') {
      assert.equal(h.readDraft().livePhotos[0].id, originalId)
      expireMediaRemoval(h)
    }
    await page.draftSaveQueue
    assert.deepEqual(renderedLivePhotos(page), expected)
    const saved = h.readDraft()
    if (action === '删除') {
      assert.equal(saved, null)
      assert.equal(h.draftWrites.length, 1)
    } else {
      assert.equal(saved.requestId, page.requestId)
      assert.equal(saved.livePhotos.length, expected.length)
      assert.equal(saved.livePhotos.some(item => item.id === originalId), action === '追加')
      assert.equal(saved.livePhotos.at(-1).duration, next.duration)
      assert.ok(saved.livePhotos.every(({ cover, video }) => h.files.has(cover) && h.files.has(video)))
      assert.equal(h.draftWrites.length, 2)
    }
    assert.deepEqual(h.submissions, [])
  })
}

test('第166轮 编辑更换视频保存后保留已发布的实况和其他媒体', async () => {
  renderSavedCompose ??= renderDateScenario()[1]
  const h = scenario({ edit: true, measure: true })
  const { page } = h
  const livePhoto = { cover: 'cloud://synthetic/live.jpg', video: 'cloud://synthetic/live.mp4', duration: 4 }
  const images = ['cloud://synthetic/published.jpg']
  const voice = { fileID: 'cloud://synthetic/voice.mp3', duration: 2 }
  h.controls.readMoment = async () => ({ authorRole: 'A', content: '已有回忆', momentDate: '2026-02-01',
    images, livePhotos: [livePhoto], videos: ['cloud://synthetic/old.mp4'], voices: [voice] })
  await h.open()
  assert.deepEqual(renderedLivePhotos(page), [livePhoto])
  const button = byBinding(renderSavedCompose, page, videoEntry(page))
  assert.equal(button.attr.disabled, false)
  await dispatchCompose(page, button, 'bindtap')
  const replacement = '/synthetic-edit-video.mp4'
  h.files.add(replacement)
  h.picks[0].success({ ...mediaPickerOk, tempFiles: [{ fileType: 'video', tempFilePath: replacement }] })
  h.picks[0].complete?.(mediaPickerOk)
  await page.draftSaveQueue

  const saved = h.readDraft('edit-id')
  assert.deepEqual(renderedLivePhotos(page), [livePhoto])
  assert.deepEqual(saved.livePhotos, [{ ...livePhoto, id: 'existing-0' }])
  assert.deepEqual(saved.images, images)
  assert.deepEqual(saved.voice, { path: voice.fileID, duration: voice.duration })
  assert.deepEqual(saved.editBase.editVideo.videos, ['cloud://synthetic/old.mp4'])
  assert.deepEqual(saved.editVideo.videos, [saved.video])
  assert.ok(h.files.has(saved.video))
  assert.equal(h.metrics.mediaCopies, 1)
  assert.equal(h.draftWrites.length, 1)
  assert.deepEqual(h.submissions, [])
})

test('编辑媒体旧稿：附件快照缺少实况和录音时，续写视频不能把它们当作待移除', async () => {
  renderSavedCompose ??= renderDateScenario()[1]
  const h = scenario({ edit: true })
  const live = { cover: 'cloud://synthetic/live.jpg', video: 'cloud://synthetic/live.mp4', duration: 4 }
  const voice = { fileID: 'cloud://synthetic/voice.mp3', duration: 2 }
  const original = { authorRole: 'A', content: '旧编辑稿', momentDate: '2026-02-01', tag: 'daily',
    images: ['cloud://synthetic/photo.jpg'], videos: ['cloud://synthetic/original.mp4'], livePhotos: [live], voices: [voice] }
  h.controls.readMoment = async () => original
  h.load('pages/compose/compose-store.ts').confirmedMomentVideoEdit = () => undefined
  const replacement = '/saved-replacement.mp4'
  h.files.add(replacement)
  h.storage.set('OURS_DRAFT_V2_space_A_edit-id', { ...draft, requestId: 'old-edit', content: original.content,
    images: original.images, video: replacement, livePhotos: [], voice: null,
    editVideo: { videos: [replacement], videoCover: '' },
    editBase: { content: original.content, tagSelected: 'daily', momentDate: original.momentDate,
      locationFull: null, editImages: original.images, editVideo: { videos: original.videos, videoCover: '' } } })
  await h.open()
  assert.equal(h.page.requestId, 'old-edit')
  assert.deepEqual(renderedLivePhotos(h.page), [live])
  assert.deepEqual(structuredClone(h.page.data.voice), { path: voice.fileID, duration: voice.duration })
  assert.equal(h.modals.length, 0)
  let changes
  h.controls.submit = (_id, patch) => { changes = structuredClone(patch); return { id: 'edit-id' } }
  await dispatchCompose(h.page, byBinding(renderSavedCompose, h.page, 'onSubmit'), 'bindtap')
  assert.equal(h.page.data.saved, true, h.page.data.uploadFailure)
  assert.deepEqual(Object.keys(changes), ['videoMedia'])
  assert.equal(changes.videoMedia.videos.length, 1)
  assert.ok(h.files.has(changes.videoMedia.videos[0]))
})

async function albumPickerReceiptScenario() {
  renderSavedCompose ??= renderDateScenario()[1]
  const h = scenario()
  h.files.add(pickImage.tempFiles[0].tempFilePath)
  await h.open()
  const tap = (page = h.page) => {
    const button = byBinding(renderSavedCompose, page, 'onPickAlbum')
    assert.equal(button.attr.disabled, false)
    return dispatchCompose(page, button, 'bindtap')
  }
  const disabled = (page = h.page) => {
    const buttons = nodes(renderSavedCompose(page.data)).filter(({ tag, attr }) =>
      tag === 'wx-button' && ['onPickAlbum', 'onPickLivePhoto', 'onToggleRecord'].includes(attr?.bindtap))
    assert.equal(buttons.length, 3)
    return buttons.filter(({ attr }) => attr.disabled).length
  }
  return { h, tap, disabled }
}

for (const [label, receipt, visible, notices] of [
  ['返页后失败', mediaPickerUnavailable, true, ['没能选到媒体']], ['隐藏时取消', pickerCancelled, false, []],
]) {
  test(`第166轮 相册只收到 complete（${label}）后可重试`, async t => {
    const { h, tap, disabled } = await albumPickerReceiptScenario()
    assert.equal(disabled(), 0)
    await tap()
    const first = h.picks[0]
    assert.equal(disabled(), 3)
    h.page.onHide()
    if (visible) await h.page.onShow()
    first.complete?.(receipt)
    if (!visible) await h.page.onShow()
    const disabledAfterReceipt = disabled()
    if (disabledAfterReceipt === 0) await tap()
    t.diagnostic(`回执后禁用=${disabledAfterReceipt}/5，含重试相册打开=${h.picks.length}，草稿写入=${h.draftWrites.length}`)
    assert.equal(disabledAfterReceipt, 0)
    assert.equal(h.picks.length, 2)
    assert.deepEqual(h.toasts, notices)
    assert.equal(h.draftWrites.length, 0)

    const patches = h.writes.length
    first.complete?.(receipt)
    first.fail(mediaPickerUnavailable)
    first.success(pickImage)
    assert.equal(h.writes.length, patches)
    assert.equal(disabled(), 3)
    assert.deepEqual(h.toasts, notices)
    assert.equal(h.readDraft(), null)

    const retry = h.picks[1]
    retry.success(pickImage)
    assert.equal(disabled(), 0)
    retry.complete?.(mediaPickerOk)
    retry.complete?.(mediaPickerOk)
    retry.success(pickImage)
    await h.page.draftSaveQueue
    assert.equal(disabled(), 0)
    assert.deepEqual(h.toasts, notices)
    const saved = h.readDraft()
    assert.equal(saved.images.length, 1)
    assert.ok(h.files.has(saved.images[0]))
    assert.equal(h.draftWrites.length, 1)
    assert.deepEqual(h.submissions, [])
  })
}

test('第166轮 相册正常 success 或 fail 后的 complete 不影响当前选择', async t => {
  const { h, tap, disabled } = await albumPickerReceiptScenario()
  await tap()
  const cancelled = h.picks[0]
  cancelled.fail(pickerCancelled)
  const disabledAfterCancel = disabled()
  await tap()
  const succeeded = h.picks[1]
  cancelled.complete?.(pickerCancelled)
  cancelled.fail(mediaPickerUnavailable)
  assert.equal(disabled(), 3)
  assert.deepEqual(h.toasts, [])
  succeeded.success(pickImage)
  assert.equal(disabled(), 0)
  await h.page.draftSaveQueue
  const saved = h.readDraft()

  await tap()
  succeeded.complete?.(mediaPickerOk)
  succeeded.complete?.(mediaPickerOk)
  succeeded.success(pickImage)
  assert.equal(disabled(), 3)
  const failed = h.picks[2]
  failed.fail(mediaPickerUnavailable)
  failed.complete?.(mediaPickerUnavailable)
  failed.complete?.(mediaPickerUnavailable)
  t.diagnostic(`正常取消后禁用=${disabledAfterCancel}/5，正常失败加 complete 后提示=${h.toasts.length}，草稿写入=${h.draftWrites.length}`)
  assert.equal(disabledAfterCancel, 0)
  assert.equal(disabled(), 0)
  assert.deepEqual(h.toasts, ['没能选到媒体'])
  assert.equal(saved.images.length, 1)
  assert.deepEqual(h.readDraft(), saved)
  assert.equal(h.draftWrites.length, 1)
})

test('第166轮 已卸载发布页的相册回执不影响新页面的选择', async () => {
  const { h, tap, disabled } = await albumPickerReceiptScenario()
  await tap()
  const abandoned = h.picks[0]
  h.page.onHide()
  h.page.onUnload()
  const next = h.createPage()
  const opening = next.onLoad({})
  next.onShow()
  await opening
  await tap(next)
  const patches = h.writes.length
  abandoned.complete?.(mediaPickerUnavailable)
  abandoned.success(pickImage)
  abandoned.fail(mediaPickerUnavailable)
  assert.equal(h.writes.length, patches)
  assert.equal(disabled(next), 3)
  assert.deepEqual(h.toasts, [])
  h.picks[1].fail(pickerCancelled)
  h.picks[1].complete?.(pickerCancelled)
  assert.equal(disabled(next), 0)
  assert.equal(h.readDraft(), null)
  assert.deepEqual(h.draftWrites, [])
})

for (const entry of ['grid', 'video', 'edit video', 'live']) {
  test(`第170轮 ${entry} 取消可重选，成功 complete 不抢先消费选片结果`, async t => {
    renderSavedCompose ??= renderDateScenario()[1]
    const images = ['/data/ours-draft-restored-request/retained.jpg']
    const editing = entry === 'edit video'
    const h = scenario(editing ? { edit: true } : { saved: { ...draft, images } })
    const { page } = h
    const video = entry.includes('video')
    const live = entry === 'live'
    h.controls.readMoment = async () => ({ authorRole: 'A', content: '已有回忆', momentDate: draft.momentDate,
      images, videos: ['cloud://synthetic/original.mp4'] })
    for (const file of [...images, '/synthetic-new.jpg', '/synthetic-new.mp4', '/synthetic-cover.jpg']) h.files.add(file)
    await h.open()
    const control = () => byBinding(renderSavedCompose, page, video ? videoEntry(page) : live ? 'onPickLivePhoto' : 'onPickAlbum')
    const formMedia = () => structuredClone([page.data.images, page.data.video, page.data.livePhotos])
    const tap = () => dispatchCompose(page, control(), 'bindtap')
    const pick = async () => {
      assert.equal(control().attr.disabled, false)
      await tap()
      if (live) h.modals.at(-1).success({ confirm: true })
    }
    const upload = { ...mediaPickerOk, tempFiles: video || live
      ? [{ fileType: 'video', tempFilePath: '/synthetic-new.mp4', thumbTempFilePath: '/synthetic-cover.jpg', duration: 4 }]
      : [{ fileType: 'image', tempFilePath: '/synthetic-new.jpg' }] }
    const retained = formMedia()
    const notices = h.toasts.length
    await pick()
    assert.equal(h.picks.length, 1)
    h.picks[0].complete(pickerCancelled)
    assert.deepEqual(formMedia(), retained)
    assert.deepEqual(h.draftWrites, [])
    assert.equal(h.toasts.length, notices)
    await pick()
    assert.equal(h.picks.length, 2)
    const active = h.picks[1]
    h.picks[0].success(upload)
    h.picks[0].fail(mediaPickerUnavailable)
    h.picks[0].complete(mediaPickerOk)
    assert.deepEqual(formMedia(), retained)
    assert.equal(control().attr.disabled, true)
    active.complete(mediaPickerOk)
    const locked = control().attr.disabled
    // A tap queued behind complete must not open another picker before success returns.
    if (locked) await tap()
    active.success(upload)
    active.complete(mediaPickerOk)
    active.success(upload)
    await page.draftSaveQueue
    const after = formMedia()
    t.diagnostic(`相册或视频选择打开=${h.picks.length}，成功 complete 后仍锁定=${Number(locked)}，` +
      `新媒体已接收=${Number(JSON.stringify(after) !== JSON.stringify(retained))}，草稿写入=${h.draftWrites.length}`)
    assert.equal(locked, true)
    assert.equal(control().attr.disabled, false)
    assert.equal(h.picks.length, 2)
    assert.equal(h.draftWrites.length, 1)
    assert.deepEqual(h.submissions, [])
    assert.deepEqual(h.toasts.slice(notices), live ? ['实况已添加'] : [])
    if (live) {
      assert.deepEqual(renderedLivePhotos(page), [{ cover: '/synthetic-cover.jpg', video: '/synthetic-new.mp4', duration: 4 }])
      assert.deepEqual(after[0], images)
    } else if (video) {
      assert.equal(after[1], '/synthetic-new.mp4')
      assert.deepEqual(after[0], images)
    } else {
      assert.deepEqual(after[0], [...images, '/synthetic-new.jpg'])
    }
  })
}

test('第220轮 长草稿恢复后可在正文前核对日期和地点', async t => {
  renderSavedCompose ??= renderDateScenario()[1]
  const content = Array.from({ length: 35 }, (_, index) => `第 ${index + 1} 行合成回忆`).join('\n')
  const place = { name: '城南公园', address: '合成市南门路 88 号', latitude: 30, longitude: 120 }
  const h = scenario({ saved: { ...draft, content, location: place, locationFull: place } })
  await h.open()
  const { page } = h
  const tree = nodes(renderSavedCompose(page.data))
  const date = tree.find(node => node.attr?.bindchange === 'onPickMomentDate')
  const body = tree.find(node => node.attr?.bindinput === 'onContentInput')
  const location = tree.find(node => node.tag === 'wx-view' && node.attr?.bindtap === 'onPickLocation')
  assert.equal(tree.filter(node => node.attr?.bindtap === 'onPickLocation').length, 1)
  assert.match(text(date), /2026-02-01/)
  assert.match(text(location), /城南公园.*合成市南门路 88 号/)
  assert.equal(body.attr.value, content)
  t.diagnostic(`正文前可核对的日期与地点项=${[date, location].filter(node => tree.indexOf(node) < tree.indexOf(body)).length}/2`)
  assert.ok(tree.indexOf(date) < tree.indexOf(location) && tree.indexOf(location) < tree.indexOf(body))
  assert.equal(location.attr.ariaDisabled, false)

  dispatchCompose(page, location, 'bindtap')
  h.controls.locationPicker.success({ ...place, name: '城北公园' })
  h.controls.locationPicker.complete({ errMsg: 'chooseLocation:ok' })
  assert.match(text(byBinding(renderSavedCompose, page, 'onPickLocation')), /城北公园/)
  dispatchCompose(page, byBinding(renderSavedCompose, page, 'onClearLocation'), 'bindtap')
  assert.match(text(byBinding(renderSavedCompose, page, 'onPickLocation')), /选择地点/)
  assert.equal(page.data.content, content)
  assert.equal(page.data.momentDate, draft.momentDate)
})

test('恢复混合草稿后在原位核对附件并直接删除视频', async () => {
  const [, render] = renderDateScenario()
  const dir = '/data/ours-draft-' + draft.requestId
  const saved = { ...draft, images: [dir + '/a.jpg', dir + '/expired.jpg'], video: dir + '/video.mp4',
    livePhotos: [{ id: 'fixture-live', video: dir + '/live.mp4', cover: dir + '/live.jpg', duration: 3 }],
    voice: { path: dir + '/voice.mp3', duration: 8 } }
  const h = scenario({ saved })
  for (const file of [saved.images[0], saved.video, saved.voice.path, saved.livePhotos[0].cover, saved.livePhotos[0].video]) h.files.add(file)
  await h.open()
  const { page } = h
  const frame = () => nodes(render(page.data))
  const first = frame()
  const body = first.findIndex(node => node.tag === 'wx-textarea')
  const photo = first.findIndex(node => node.tag === 'wx-image' && node.attr.src === saved.images[0])
  const player = first.findIndex(node => node.tag === 'wx-video' && node.attr.src === saved.video)
  const date = first.findIndex(node => node.tag === 'wx-picker')
  assert.ok(date < body && body < photo && photo < player)
  assert.ok(first.some(node => node.attr?.bindtap === 'onToggleVoicePreview'))
  assert.ok(first.some(node => node.attr?.bindtap === 'onReplaceMissingPhotos'))
  assert.ok(first.some(node => node.tag === 'wx-live-photo'))
  assert.equal(first.some(node => node.attr?.bindtap === 'onViewDraftAttachments'), false)
  await dispatchCompose(page, byBinding(render, page, 'onRemoveVideo'), 'bindtap')
  assert.equal(frame().some(node => node.tag === 'wx-video'), false)
  assert.equal(page.data.content, saved.content)
  assert.deepEqual(h.controls.scrolls ?? [], [])
  assert.deepEqual(h.submissions, [])
})

// 第 234 轮记录（2026-12-02，北京时间）
// 02:02 查工作树并回看第 224、228、232 轮，确认此前覆盖附件摘要、附件定位和保存区日期。
// 02:03 先运行合成草稿修前对照，0/1，正文已回填但缺少末尾续写入口。随后修改发布页。
// 02:04–02:05 定向验收，第 220、224、228、234 轮 4/4，第 232 轮 2/2。
// 类型、原生 WXSS 编译和差异空白检查通过。焦点和光标用原生编译 WXML 与合成事件验证，真机待验。
test('第234轮 正常恢复长草稿后可直接从正文末尾续写', async () => {
  renderSavedCompose ??= renderDateScenario()[1]
  const content = '合成的长草稿\n'.repeat(35) + '最后一句 🌙'
  const h = scenario({ saved: { ...draft, content } })
  await h.open()
  const { page } = h
  const tree = (target = page) => nodes(renderSavedCompose(target.data))
  const resumeButton = (target = page) => tree(target).find(node => node.attr?.bindtap === 'onResumeDraftContent')
  const editor = (target = page) => tree(target).find(node => node.attr?.bindinput === 'onContentInput')
  const button = resumeButton()
  assert.equal(editor().attr.value, content)
  assert.equal(button?.tag, 'wx-button', '恢复的正文前有一步直达末尾的入口')
  assert.equal(text(button).trim(), '从末尾续写')
  const entry = tree()
  assert.ok(entry.findIndex(node => node.attr?.bindtap === 'onResumeDraftContent') <
    entry.findIndex(node => node.attr?.bindinput === 'onContentInput'))
  assert.ok(!editor().attr.focus, '恢复后由用户主动打开键盘')
  dispatchCompose(page, button, 'bindtap')
  assert.equal(editor().attr.focus, true)
  assert.equal(editor().attr.cursor, content.length)
  assert.equal(editor().attr.value, content)
  assert.equal(resumeButton().attr.disabled, true)
  assert.equal(h.draftWrites.length, 0)

  page[editor().attr.bindfocus]({ type: 'focus' })
  const continued = `${content}\n合成的续写内容`
  dispatchCompose(page, editor(), 'bindinput', { value: continued })
  page[editor().attr.bindblur]({ type: 'blur' })
  assert.equal(editor().attr.focus, false)
  dispatchCompose(page, resumeButton(), 'bindtap')
  assert.equal(editor().attr.cursor, continued.length, '再次续写使用当前正文末尾')
  page.onHide()
  await page.draftSaveQueue
  dispatchCompose(page, button, 'bindtap')
  assert.equal(editor().attr.focus, false, '页面隐藏后旧按钮事件不会重新聚焦')
  assert.equal(h.readDraft().content, continued)
  assert.deepEqual(h.submissions, [])

  const reopened = h.createPage()
  const restoring = reopened.onLoad({})
  reopened.onShow()
  await restoring
  assert.equal(editor(reopened).attr.value, continued)
  assert.equal(editor(reopened).attr.focus, false)
  dispatchCompose(reopened, resumeButton(reopened), 'bindtap')
  assert.equal(editor(reopened).attr.cursor, continued.length)

  const blank = scenario()
  await blank.open()
  input(blank.page, '尚未恢复过的新稿')
  assert.equal(resumeButton(blank.page), undefined)
  const pending = scenario({ saved: { ...draft, content, pendingResult: true } })
  await pending.open()
  assert.equal(resumeButton(pending.page), undefined)
})

test('第363轮 同一图文草稿从末尾续写转入保存时释放正文焦点', async t => {
  const [, render] = renderDateScenario()
  const content = '合成的长草稿\n'.repeat(35) + '末句 🌙'
  const images = ['a.jpg', 'b.jpg'].map(file => `/data/ours-draft-${draft.requestId}/${file}`)
  const h = scenario({ saved: { ...draft, content, images } })
  for (const image of images) h.files.add(image)
  const { page } = h
  const node = (binding, target = page) => byBinding(render, target, binding)
  const tap = (binding, target = page) => dispatchCompose(target, node(binding, target), 'bindtap')
  await h.open()
  const field = node('onContentInput')
  const resume = node('onResumeDraftContent')
  assert.equal(field.attr.value, content)
  assert.deepEqual(Array.from(page.data.images), images)
  tap('onResumeDraftContent')
  assert.equal(node('onContentInput').attr.cursor, content.length)
  page[field.attr.bindfocus]({ type: 'focus' })
  assert.equal(page.data.textareaFocused, true)
  const continued = `${content}\n继续写入的内容`
  dispatchCompose(page, field, 'bindinput', { value: continued })

  const receipt = defer()
  h.controls.submit = (_input, _progress, state) => {
    state('sending', 'round363-receipt')
    return receipt.promise
  }
  const saving = tap('onSubmit')
  const focusAtSave = page.data.textareaFocused
  assert.equal(node('onContentInput').attr.disabled, true)
  page[field.attr.bindfocus]({ type: 'focus' })
  const focusAfterDelayedEvent = page.data.textareaFocused
  await flush()
  receipt.reject(new Error('合成发布结果待确认'))
  await saving

  assert.equal(text(node('onSubmit')).trim(), '查询保存结果')
  assert.equal(node('onResumeDraftContent'), undefined)
  assert.equal(node('onContentInput').attr.disabled, true)
  const footer = nodes(render(page.data)).find(el => el.attr?.class?.split(/\s+/).includes('compose-footer'))
  const stickyWhilePending = footer.attr.class.split(/\s+/).includes('compose-footer--sticky')
  assert.deepEqual(h.submissions.map(({ requestId, content, images }) => [requestId, content, Array.from(images)]),
    [[draft.requestId, continued, images]])

  page.onHide()
  await page.draftSaveQueue
  await page.onShow()
  dispatchCompose(page, resume, 'bindtap')
  assert.equal(node('onContentInput').attr.focus, false)
  page.onUnload()
  const reopened = h.createPage()
  await reopened.onLoad({})
  assert.equal(reopened.requestId, draft.requestId)
  assert.equal(node('onContentInput', reopened).attr.value, continued)
  assert.equal(node('onResumeDraftContent', reopened), undefined)
  const stored = h.readDraft()
  assert.deepEqual([stored.requestId, stored.content, stored.images, stored.pendingResult, stored.pendingMediaReceipts],
    [draft.requestId, continued, images, true, ['round363-receipt']])
  t.diagnostic(`保存接管时正文焦点=${Number(focusAtSave)}，迟到焦点回执后=${Number(focusAfterDelayedEvent)}，待确认时保存区吸底=${Number(stickyWhilePending)}，原请求=${h.submissions.length}，重开照片=${stored.images.length}`)
  assert.deepEqual({ focusAtSave, focusAfterDelayedEvent, stickyWhilePending },
    { focusAtSave: false, focusAfterDelayedEvent: false, stickyWhilePending: true })
})

function assertLockedComposeLocation(h) {
  const { page } = h
  const originalLocation = page.data.locationFull
  const location = { name: '合成地点', address: '合成地址', latitude: 30, longitude: 120 }
  try {
    for (const value of [null, location]) {
      page.setData({ locationFull: value })
      const row = byBinding(renderSavedCompose, page, 'onPickLocation')
      assert.equal(row.attr.ariaDisabled, true)
      assert.equal(row.attr.hoverClass, 'none')
      assert.doesNotMatch(text(row), /选择地点|更换/)
      assert.match(text(row), value ? /合成地点.*合成地址/ : /未选地点/)
      dispatchCompose(page, row, 'bindtap')
      assert.equal(h.controls.locationPicker, undefined)
      assert.deepEqual(page.data.locationFull, value)
    }
  } finally {
    page.setData({ locationFull: originalLocation })
  }
}

test('第170轮 发布待确认显示待查日期，查询期间不得改写', async t => {
  renderSavedCompose ??= renderDateScenario()[1]
  const h = scenario({ saved: { ...draft, pendingResult: true } })
  const { page } = h
  const receipt = defer()
  h.controls.submit = () => receipt.promise
  await h.open()
  const node = binding => byBinding(renderSavedCompose, page, binding)
  const picker = node('onPickMomentDate')
  assert.equal(picker.attr.disabled, true)
  assert.equal(text(node('onSubmit')).trim(), '查询保存结果')
  const confirming = dispatchCompose(page, node('onSubmit'), 'bindtap')
  let shown = ''
  try {
    await flush()
    const tree = nodes(renderSavedCompose(page.data))
    const panel = tree.find(el => el.attr?.class?.split(/\s+/).includes('upload-panel'))
    shown = text(panel)
    assert.match(shown, /正在确认发布结果/)
    dispatchCompose(page, picker, 'bindchange', { value: '2026-03-01' })
    assert.equal(page.data.momentDate, draft.momentDate)
    assert.deepEqual(h.submissions.map(({ requestId, momentDate }) => [requestId, momentDate]), [[draft.requestId, draft.momentDate]])
  } finally {
    receipt.reject(new Error('合成回执未确认'))
    await confirming
  }
  t.diagnostic(`确认面板日期可见=${Number(shown.includes(draft.momentDate))}，确认点击=1，原请求查询=${h.submissions.length}`)
  assert.match(shown, /草稿日期 · 2026-02-01/)
  assert.match(text(picker), /草稿日期 · 2026-02-01/)
  assert.doesNotMatch(text(picker), /改日期/)
  assert.equal(h.readDraft().momentDate, draft.momentDate)
  assert.equal(h.readDraft().pendingResult, true)
  assert.equal(node('onPickMomentDate').attr.disabled, true)
  assertLockedComposeLocation(h)
  assert.deepEqual(h.modals, [])
})

test('第170轮 修正稿确认时区分草稿日期和已发布回忆的日期', async () => {
  renderSavedCompose ??= renderDateScenario()[1]
  const originalDate = '2026-01-08'
  const receipt = defer()
  const lookupIds = [], unexpected = []
  const ok = data => ({ result: { ok: true, data } })
  const h = scenario({ saved: { ...draft, publishCorrection: true }, cloud: { async callFunction({ data: { action, payload } }) {
    if (action === 'bootstrap') return ok({ ...ready, couple: { id: ready.coupleId, startDate: '2020-01-01',
      memberA: { openid: ready.openid, nickname: '我' } } })
    if (action === 'runMediaCleanup') return ok(null)
    if (action === 'getPublishedMoment') {
      lookupIds.push(payload.requestId)
      return receipt.promise
    }
    unexpected.push(action)
    return { result: { ok: false, error: 'unexpected synthetic request' } }
  } } })
  const { page } = h
  await h.load('services/session.ts').bootstrapSession()
  await h.open()
  const tree = () => nodes(renderSavedCompose(page.data))
  const node = binding => byBinding(renderSavedCompose, page, binding)
  const submit = node('onSubmit')
  assert.equal(text(submit).trim(), '保存')
  const confirming = dispatchCompose(page, submit, 'bindtap')
  let shown
  try {
    await flush()
    shown = text(tree().find(el => el.attr?.class?.split(/\s+/).includes('upload-panel')))
  } finally {
    receipt.resolve(ok({ id: 'synthetic-published', content: draft.content, tag: draft.tagSelected,
      momentDate: originalDate, location: null, images: [] }))
    await confirming
  }
  assert.match(shown, /正在确认发布结果.*草稿日期 · 2026-02-01/)
  assert.ok(!shown.includes(originalDate))
  assert.deepEqual(lookupIds, [draft.requestId])
  assert.deepEqual(unexpected, [])
  assert.equal(page.data.existingMomentId, 'synthetic-published')
  assert.equal(node('onPickMomentDate').attr.disabled, true)
  assertLockedComposeLocation(h)
  assert.equal(h.readDraft().momentDate, draft.momentDate)
})

test('第170轮 照片满额仍显示已选总数，移除后可取消或重选', async t => {
  renderSavedCompose ??= renderDateScenario()[1]
  const h = scenario()
  const { page } = h
  const initial = ['/synthetic-first.jpg', '/synthetic-second.jpg']
  for (const file of [...initial, '/picked.jpg']) h.files.add(file)
  h.controls.mediaLimit = 2
  await h.open()
  const tree = () => nodes(renderSavedCompose(page.data))
  const byClass = name => tree().find(node => node.attr?.class?.split(/\s+/).includes(name))
  const count = () => {
    return tree().filter(node => node.attr?.bindtap === 'onPreviewDraftImage' && node.tag === 'wx-image').length
  }
  const add = () => byBinding(renderSavedCompose, page, 'onPickAlbum')
  await dispatchCompose(page, byBinding(renderSavedCompose, page, 'onPickAlbum'), 'bindtap')
  assert.equal(h.picks[0].count, 2)
  h.picks[0].success({ ...mediaPickerOk, tempFiles: initial.map(tempFilePath => ({ fileType: 'image', tempFilePath })) })
  await page.draftSaveQueue
  const full = count()
  assert.equal(add().attr.disabled, false)
  dispatchCompose(page, byBinding(renderSavedCompose, page, 'onRemoveImage'), 'catchtap')
  const removed = count()
  await dispatchCompose(page, add(), 'bindtap')
  assert.equal(h.picks[1].count, 1)
  h.picks[1].fail(pickerCancelled)
  const cancelled = count()
  const afterCancel = Array.from(page.data.images)
  await dispatchCompose(page, add(), 'bindtap')
  h.picks[1].success(pickImage)
  const afterStale = count()
  h.picks[2].success(pickImage)
  await page.draftSaveQueue
  const final = count()
  t.diagnostic(`已选总数（满额／移除／取消／旧成功／重选）=${[full, removed, cancelled, afterStale, final].map(s => s || '不可见').join(' → ')}`)
  assert.deepEqual([full, removed, cancelled, afterStale, final], [2, 1, 1, 1, 2])
  assert.deepEqual(afterCancel, [initial[1]])
  assert.deepEqual(Array.from(page.data.images), [initial[1], '/picked.jpg'])
  assert.equal(h.readDraft().images.length, 2)
  assert.deepEqual(h.toasts, [])
})

for (const failure of ['storage', 'attachment']) {
  test(`第172轮 返页原地重试本机草稿 (${failure})`, async t => {
    const [renderHome, renderCompose] = renderDateScenario()
    const photo = '/synthetic-resume.jpg'
    const content = '一起散步后补上的正文'
    const h = scenario({ saved: { ...draft, images: [photo] } })
    h.files.add(photo)
    const { page } = h
    const node = binding => byBinding(renderCompose, page, binding)
    const visible = () => text(renderCompose(page.data))
    const retry = () => node('onRetryDraftSave')
    const home = h.loadPage('home')
    home.setData({ ready: true, canContinueDraft: true })
    const openCompose = () => dispatchCompose(home, byBinding(renderHome, home, 'onTapCompose'), 'bindtap')
    openCompose()
    assert.deepEqual(h.navigations, ['/pages/compose/compose'])
    await h.open()
    dispatchCompose(page, node('onContentInput'), 'bindinput', { value: content })
    h.controls.failStorage = failure === 'storage'
    h.controls.copy = ({ fail }) => fail(new Error('synthetic attachment copy failure'))
    page.onHide()
    await page.draftSaveQueue.catch(() => {})
    await page.onShow()
    assert.equal(node('onContentInput').attr.value, content)
    assert.match(visible(), failure === 'storage' ? /草稿未能保存/ : /部分媒体未保存到本机/)
    assert.equal(h.readDraft().content, failure === 'storage' ? draft.content : content)
    assert.equal(h.readDraft().images[0], photo)
    t.diagnostic(`返页原地重试入口=${Number(!!retry())}，正文仍在表单=${Number(node('onContentInput').attr.value === content)}，原照片可读=${Number(h.files.has(photo))}`)
    assert.ok(retry())

    h.controls.failStorage = false
    const copy = defer()
    h.controls.copy = options => copy.promise.then(() => {
      h.files.add(options.destPath)
      options.success()
    })
    const before = h.draftWrites.length
    const button = retry()
    dispatchCompose(page, button, 'bindtap')
    const saving = page.draftSaveQueue
    assert.match(visible(), /正在保存草稿到本机/)
    assert.equal(retry(), undefined)
    dispatchCompose(page, button, 'bindtap')
    assert.equal(page.draftSaveQueue, saving)
    copy.resolve()
    await saving
    const saved = h.readDraft()
    t.diagnostic(`点击=1，新增草稿写入=${h.draftWrites.length - before}，本机照片副本=${Number(saved.images[0] !== photo && h.files.has(saved.images[0]))}，发布请求=${h.submissions.length}`)
    assert.equal(h.draftWrites.length - before, 1)
    assert.equal(saved.requestId, draft.requestId)
    assert.equal(saved.content, content)
    assert.notEqual(saved.images[0], photo)
    assert.ok(h.files.has(saved.images[0]))
    assert.match(visible(), /草稿已保存到本机/)
    assert.equal(retry(), undefined)
    assert.ok(h.timers.every(({ delay, callback }) => delay !== 600 || !callback))
    assert.deepEqual(h.navigations, ['/pages/compose/compose'])
    assert.deepEqual(h.submissions, [])

    h.files.delete(photo)
    await page.onShow()
    assert.equal(node('onRemoveImage').attr['data-src'], saved.images[0])
    const reopened = scenario({ disk: { storage: h.storage, files: h.files } })
    await reopened.open()
    assert.equal(byBinding(renderCompose, reopened.page, 'onContentInput').attr.value, content)
    assert.equal(byBinding(renderCompose, reopened.page, 'onRemoveImage').attr['data-src'], saved.images[0])
  })
}

for (const outcome of ['saved', 'storage failure', 'attachment failure', 'new input', 'unload', 'source expires on return']) {
  test(`第173轮 手动重试在途再次隐藏 (${outcome})`, async t => {
    const [, render] = renderDateScenario()
    const photo = '/synthetic-retry.jpg'
    const content = '合成草稿的本次修改'
    const latest = '重试在途又补了一句'
    const h = scenario({ saved: { ...draft, images: [photo] }, measure: true })
    const { page } = h
    const node = binding => byBinding(render, page, binding)
    const visible = () => text(render(page.data))
    const inputText = value => dispatchCompose(page, node('onContentInput'), 'bindinput', { value })
    const retry = () => dispatchCompose(page, node('onRetryDraftSave'), 'bindtap')
    h.files.add(photo)
    await h.open()
    inputText(content)
    h.controls.failStorage = true
    h.controls.copy = ({ fail }) => fail(new Error('synthetic copy failure'))
    page.onHide()
    await page.draftSaveQueue.catch(() => {})
    await page.onShow()
    assert.equal(h.readDraft().content, draft.content)

    const gate = defer()
    h.controls.failStorage = outcome === 'storage failure'
    h.controls.copy = options => gate.promise.then(() => {
      if (outcome === 'attachment failure') return options.fail(new Error('synthetic retry copy failure'))
      h.files.add(options.destPath)
      options.success()
    })
    const writesBefore = h.draftWrites.length
    const copiesBefore = h.metrics.mediaCopies
    retry()
    const saving = page.draftSaveQueue
    const inPlace = nodes(render(page.data)).find(element => element.tag === 'wx-button' &&
      element.attr?.class?.split(' ').includes('compose-draft-retry'))
    const inPlaceDisabled = Number(!!inPlace?.attr.disabled)
    if (inPlace) assert.match(text(inPlace), /正在保存草稿到本机/)
    if (outcome === 'new input') inputText(latest)
    page.onHide()
    const afterHide = page.draftSaveQueue
    let reopened
    if (outcome === 'unload') {
      page.onUnload()
      reopened = h.createPage()
    } else if (outcome === 'source expires on return') {
      h.files.delete(photo)
      await page.onShow()
    }
    const afterTransition = page.draftSaveQueue
    const extraQueue = Number(afterHide !== saving) + Number(afterTransition !== afterHide)
    const opening = reopened?.onLoad({})
    reopened?.onShow()
    gate.resolve()
    await afterTransition.catch(() => {})
    if (reopened) {
      await opening
      assert.equal(byBinding(render, reopened, 'onContentInput').attr.value, content)
      assert.ok(h.writes.every(write => !write.unloaded))
    } else {
      await page.onShow()
    }
    const writes = h.draftWrites.length - writesBefore
    const copies = h.metrics.mediaCopies - copiesBefore
    const saved = h.readDraft()
    const retryAvailable = Number(!!node('onRetryDraftSave'))
    t.diagnostic(`生命周期额外排队=${extraQueue}，本机写入=${writes}，复制尝试=${copies}，原位禁用按钮=${inPlaceDisabled}，返页可重试=${retryAvailable}，最新正文已写入=${Number(saved.content === latest)}`)
    assert.equal(saved.requestId, draft.requestId)
    if (outcome === 'storage failure' || outcome === 'attachment failure') {
      assert.equal(saved.content, outcome === 'storage failure' ? draft.content : content)
      assert.equal(saved.images[0], photo)
      assert.ok(h.files.has(photo))
      assert.equal(node('onContentInput').attr.value, content)
      assert.match(visible(), outcome === 'storage failure' ? /草稿未能保存/ : /部分媒体未保存到本机/)
      assert.equal(retryAvailable, 1)
      h.controls.failStorage = false
      h.controls.copy = options => {
        h.files.add(options.destPath)
        options.success()
      }
      const before = h.draftWrites.length
      retry()
      await page.draftSaveQueue
      const recovered = h.readDraft()
      t.diagnostic(`再点一次新增写入=${h.draftWrites.length - before}，本机照片存在=${Number(h.files.has(recovered.images[0]))}`)
      assert.equal(h.draftWrites.length - before, 1)
      assert.equal(recovered.content, content)
      assert.notEqual(recovered.images[0], photo)
      assert.ok(h.files.has(recovered.images[0]))
      assert.match(visible(), /草稿已保存到本机/)
    } else {
      assert.equal(saved.content, outcome === 'new input' ? latest : content)
      assert.notEqual(saved.images[0], photo)
      assert.ok(h.files.has(saved.images[0]))
    }
    assert.deepEqual(h.submissions, [])
    assert.deepEqual(h.navigations, [])
    assert.equal(extraQueue, outcome === 'new input' ? 1 : 0)
    assert.equal(writes, outcome === 'storage failure' ? 0 : outcome === 'new input' ? 2 : 1)
    assert.equal(copies, 1)
    assert.equal(inPlaceDisabled, 1)
  })
}

test('第173轮 草稿重试迟到回执保留两个账号各自的原稿', async t => {
  const [, render] = renderDateScenario()
  const photo = '/synthetic-account-retry.jpg'
  const original = { ...draft, ownerOpenid: ready.openid, images: [photo] }
  const disk = { storage: new Map([['OURS_DRAFT_V2_space_A_new', original]]), files: new Set([photo]) }
  const h = accountDraftScenario(disk)
  const { page } = h
  const node = binding => byBinding(render, page, binding)
  await h.open()
  dispatchCompose(page, node('onContentInput'), 'bindinput', { value: 'A 尚未写入的修改' })
  h.controls.failStorage = true
  page.onHide()
  await page.draftSaveQueue.catch(() => {})
  await page.onShow()
  h.controls.failStorage = false
  let copy
  h.controls.copy = options => { copy = options }
  const saving = dispatchCompose(page, node('onRetryDraftSave'), 'bindtap')
  const failure = assert.rejects(saving, /账号已切换/)
  assert.ok(copy)
  page.onHide()

  h.network.openid = 'other-member'
  await h.session.bootstrapSession()
  await page.onShow()
  assert.equal(node('onContentInput'), undefined)
  assert.equal(node('onRetryDraftSave'), undefined)
  const other = accountDraftScenario(disk, 'other-member')
  await other.open()
  input(other.page, 'B 自己的草稿')
  await other.page.saveDraft()
  disk.files.add(copy.destPath)
  copy.success()
  await failure
  await page.draftSaveQueue.catch(() => {})
  assert.equal(h.readDraft()?.content, 'B 自己的草稿')
  assert.equal(disk.files.has(copy.destPath), false)
  assert.equal(disk.files.has(photo), true)
  assert.equal(h.draftWrites.length, 0)
  h.network.openid = ready.openid
  await h.session.bootstrapSession()
  assert.equal(h.readDraft()?.content, original.content)
  assert.equal(h.readDraft()?.requestId, original.requestId)
  assert.equal(node('onContentInput'), undefined)
  t.diagnostic(`旧页新写入=${h.draftWrites.length}，迟到副本保留=${Number(disk.files.has(copy.destPath))}，A 原照片保留=${Number(disk.files.has(photo))}`)
})

for (const kind of ['照片', '视频']) {
  test(`第175轮 切后台并重开补选${kind}，旧页定时保存不覆盖新草稿`, async t => {
    renderSavedCompose ??= renderDateScenario()[1]
    const oldPhoto = `/data/ours-draft-${draft.requestId}/kept.jpg`
    const selected = kind === '照片' ? '/round175-new.jpg' : '/round175-new.mp4'
    const h = scenario({ saved: { ...draft, images: [oldPhoto] } })
    for (const path of [oldPhoto, selected]) h.files.add(path)
    const { page } = h
    const tap = (target, binding, event = 'bindtap', detail) =>
      dispatchCompose(target, byBinding(renderSavedCompose, target, binding), event, detail)
    const input = (target, value) => tap(target, 'onContentInput', 'bindinput', { value })
    await h.open()
    input(page, '后台前的合成正文')
    const backgroundTimer = h.timers.findLast(timer => timer.delay === 600 && timer.callback)
    assert.ok(backgroundTimer)
    page.onHide()
    await page.draftSaveQueue
    assert.equal(h.readDraft().content, '后台前的合成正文')

    const next = h.createPage()
    await next.onLoad({})
    await next.onShow()
    assert.equal(next.data.content, '后台前的合成正文')
    input(next, '重开后的合成正文')
    await tap(next, kind === '照片' ? 'onPickAlbum' : videoEntry(next))
    h.picks[0].success({ ...mediaPickerOk, tempFiles: [{ tempFilePath: selected, fileType: kind === '照片' ? 'image' : 'video' }] })
    await next.draftSaveQueue
    const latest = h.readDraft()
    const selectedCopy = kind === '照片' ? latest.images[1] : latest.video
    assert.ok(h.files.has(selectedCopy))

    const before = h.draftWrites.length
    backgroundTimer.callback?.()
    await page.draftSaveQueue
    const persisted = h.readDraft()
    const reopened = h.createPage()
    await reopened.onLoad({})
    const restoredSelection = kind === '照片' ? reopened.data.images[1] : reopened.data.video
    t.diagnostic(`迟到旧页写入=${h.draftWrites.length - before}，重开后新${kind}=${Number(restoredSelection === selectedCopy)}，最新正文=${Number(reopened.data.content === latest.content)}`)
    assert.equal(h.draftWrites.length - before, 0)
    assert.deepEqual(persisted, latest)
    assert.equal(restoredSelection, selectedCopy)
    assert.equal(reopened.data.content, '重开后的合成正文')
    assert.deepEqual(h.submissions, [])
  })
}

test('第175轮 草稿重开后点选照片直接全屏、按当前顺序滑看', async t => {
  renderSavedCompose ??= renderDateScenario()[1]
  const directory = `/data/ours-draft-${draft.requestId}`
  const images = [`${directory}/first.jpg`, `${directory}/second.jpg`]
  const h = scenario({ saved: { ...draft, images } })
  for (const path of images) h.files.add(path)
  await h.open()
  h.page.onHide()
  h.page.onUnload()
  await h.page.draftSaveQueue
  const reopened = h.createPage()
  await reopened.onLoad({})
  await reopened.onShow()
  const photos = () => nodes(renderSavedCompose(reopened.data)).filter(node => node.tag === 'wx-image')
  const selected = photos()[1]
  const before = h.draftWrites.length
  if (selected.attr.bindtap) await dispatchCompose(reopened, selected, 'bindtap')
  t.diagnostic(`操作次数=1，原生预览打开=${h.controls.previews?.length || 0}，额外草稿写入=${h.draftWrites.length - before}`)
  assert.equal(selected.attr.ariaLabel, '预览第 2 张照片')
  assert.deepEqual(h.controls.previews, [{ current: images[1], urls: images }])
  assert.equal(h.draftWrites.length, before)
  assert.deepEqual(reopened.data.images, images)
  assert.deepEqual(h.submissions, [])
})

for (const action of ['留在当前页', '切后台再返回', '删除选中的照片']) {
  test(`第175轮 混合照片预览的签链晚到（${action}）`, async t => {
    renderSavedCompose ??= renderDateScenario()[1]
    const local = `/data/ours-draft-${draft.requestId}/local.jpg`
    const selected = 'cloud://space/selected.jpg'
    const unavailable = 'cloud://space/unavailable.jpg'
    const signed = 'https://synthetic.invalid/selected.jpg'
    const h = scenario({ saved: { ...draft, images: [unavailable, selected, local] } })
    h.files.add(local)
    await h.open()
    const { page } = h
    const gate = defer()
    const requested = []
    h.load('utils/cloud-url-cache.ts').resolveCloudUrls = ids => {
      requested.push(...ids)
      return gate.promise
    }
    const thumbnail = index => nodes(renderSavedCompose(page.data)).filter(node => node.tag === 'wx-image')[index]
    const opening = dispatchCompose(page, thumbnail(1), 'bindtap')
    assert.deepEqual(requested, [unavailable, selected])
    if (action === '切后台再返回') {
      page.onHide()
      await page.onShow()
    } else if (action === '删除选中的照片') {
      openPhotoTools(page)
      const remove = nodes(renderSavedCompose(page.data)).find(({ attr }) =>
        attr?.catchtap === 'onRemoveImage' && attr['data-src'] === selected)
      dispatchCompose(page, remove, 'catchtap')
    }
    const notices = h.toasts.length
    gate.resolve({ [selected]: signed })
    await opening
    const stays = action === '留在当前页'
    t.diagnostic(`原生预览打开=${h.controls.previews?.length || 0}，迟到提示=${h.toasts.length - notices}`)
    assert.deepEqual(h.controls.previews || [], stays ? [{ current: signed, urls: [signed, local] }] : [])
    assert.equal(h.toasts.length, notices)
    assert.deepEqual(h.submissions, [])
  })
}

test('第380轮 用户取消草稿原图预览时不提示失败或重新签名', async t => {
  renderSavedCompose ??= renderDateScenario()[1]
  const local = `/data/ours-draft-${draft.requestId}/cover.jpg`
  const cloud = 'cloud://space/round380-cancel.jpg'
  const url = 'https://synthetic.invalid/round380-cancel.jpg'
  const h = scenario({ saved: { ...draft, images: [local, cloud] } })
  h.files.add(local)
  await h.open()
  const { page, controls } = h
  let signings = 0
  controls.mediaCloud = { async getTempFileURL({ fileList }) {
    signings++
    return { fileList: fileList.map(fileID => ({ fileID, status: 0, tempFileURL: url })) }
  } }
  const callbacks = []
  controls.previewImage = options => callbacks.push(options)
  const open = () => dispatchCompose(page, nodes(renderSavedCompose(page.data)).find(node =>
    node.attr?.bindtap === 'onPreviewDraftImage' && node.attr['data-src'] === cloud), 'bindtap')
  const cancelled = { errMsg: 'previewImage:fail cancel' }
  const toastCount = h.toasts.length
  const writeCount = h.draftWrites.length
  await open()
  callbacks[0].fail(cancelled)
  callbacks[0].complete(cancelled)
  const failureUI = !!page.data.failedPhotoPreview
  await open()
  t.diagnostic(`取消误报=${Number(failureUI)}，取消后重开额外签名=${signings - 1}`)
  assert.equal(failureUI, false)
  assert.equal(h.toasts.length, toastCount)
  assert.equal(signings, 1)
  assert.deepEqual(controls.previews, [{ current: url, urls: [local, url] }, { current: url, urls: [local, url] }])
  callbacks[1].complete(cancelled)
  assert.equal(page.data.previewingImageIndex, -1)
  assert.equal(page.data.failedPhotoPreview, null)
  assert.equal(h.draftWrites.length, writeCount)
  assert.deepEqual(h.readDraft().images, [local, cloud])
  assert.equal(h.submissions.length, 0)
})

test('第391轮 草稿原图的迟到重试不会覆盖同图的新失败', async t => {
  renderSavedCompose ??= renderDateScenario()[1]
  const local = `/data/ours-draft-${draft.requestId}/cover.jpg`
  const h = scenario({ saved: { ...draft, images: [local] } })
  h.files.add(local)
  await h.open()
  const { page, controls } = h
  const callbacks = []
  controls.previewImage = options => callbacks.push(options)
  const find = predicate => nodes(renderSavedCompose(page.data)).find(node => predicate(node.attr))
  const retry = () => find(attr => attr?.class?.includes('compose-photo-grid__retry'))
  const tap = node => dispatchCompose(page, node, 'bindtap')
  const failure = { errMsg: 'previewImage:fail synthetic' }
  await tap(find(attr => attr?.bindtap === 'onPreviewDraftImage' && attr['data-src'] === local))
  callbacks[0].fail(failure)
  const old = retry()
  await tap(old)
  callbacks[1].fail(failure)
  const current = retry()
  await tap(old)
  const staleOpens = callbacks.length - 2
  t.diagnostic(`旧重试额外打开原图=${staleOpens}，新失败提示保留=${Number(!!retry())}`)
  assert.equal(staleOpens, 0)
  assert.ok(retry())
  await tap(current)
  assert.equal(callbacks.length, 3)
  callbacks[2].success({ errMsg: 'previewImage:ok' })
  await tap(current)
  assert.equal(callbacks.length, 3)
  assert.equal(retry(), undefined)
  assert.deepEqual(Array.from(page.data.images), [local])
  assert.equal(page.data.content, draft.content)
  assert.equal(h.submissions.length, 0)
})

test('第336轮 从草稿核对附件进入复览，失效原图在原页重签后仍可继续编辑', async t => {
  renderSavedCompose ??= renderDateScenario()[1]
  const local = `/data/ours-draft-${draft.requestId}/cover.jpg`
  const cloud = 'cloud://space/round336.jpg'
  const expired = 'https://synthetic.invalid/stale.jpg'
  const fresh = 'https://synthetic.invalid/fresh.jpg'
  const h = scenario({ saved: { ...draft, images: [local, cloud] } })
  h.files.add(local)
  await h.open()
  const { page, controls } = h
  const signing = []
  const signatures = [expired, fresh]
  controls.mediaCloud = { async getTempFileURL({ fileList }) {
    signing.push([...fileList])
    return { fileList: fileList.map(fileID => ({ fileID, status: 0, tempFileURL: signatures.shift() })) }
  } }
  const callbacks = []
  controls.previewImage = options => callbacks.push(options)
  const rendered = () => nodes(renderSavedCompose(page.data))
  const find = (binding, src) => rendered().find(node => node.attr?.bindtap === binding &&
    (src === undefined || node.attr['data-src'] === src))
  const writes = h.draftWrites.length
  assert.equal(find('onViewDraftAttachments'), undefined)
  assert.deepEqual(controls.scrolls ?? [], [])
  await dispatchCompose(page, find('onPreviewDraftImage', cloud), 'bindtap')
  const failure = { errMsg: 'previewImage:fail synthetic expired URL' }
  callbacks[0].fail(failure)
  callbacks[0].complete(failure)
  const retry = rendered().find(node => node.attr?.class?.includes('compose-photo-grid__retry'))
  await dispatchCompose(page, retry || find('onPreviewDraftImage', cloud), 'bindtap')
  t.diagnostic(`可见重试=${Number(!!retry)}，实际签链=${signing.length}，原图地址已更新=${Number(controls.previews[1]?.current === fresh)}`)
  assert.equal(retry?.tag, 'wx-button')
  assert.match(text(retry), /重试预览第 2 张照片/)
  assert.deepEqual(signing, [[cloud], [cloud]])
  assert.deepEqual(controls.previews, [{ current: expired, urls: [local, expired] }, { current: fresh, urls: [local, fresh] }])
  const ok = { errMsg: 'previewImage:ok' }
  callbacks[1].success(ok)
  assert.equal(h.draftWrites.length, writes)
  page.onHide()
  await page.draftSaveQueue
  await page.onShow()
  callbacks[0].complete(failure)
  assert.equal(rendered().some(node => node.attr?.class?.includes('compose-photo-grid__retry')), false)
  assert.deepEqual(Array.from(page.data.images), [local, cloud])
  assert.equal(page.data.content, draft.content)
  assert.deepEqual(h.readDraft().images, [local, cloud])
  assert.equal(h.submissions.length, 0)
  input(page, '核对后继续编辑')
  await page.saveDraft()
  assert.equal(h.readDraft().content, '核对后继续编辑')
})

test('第190轮 同一草稿照片连点只发起一次原生预览，失败后可重试', async t => {
  renderSavedCompose ??= renderDateScenario()[1]
  const images = ['first.jpg', 'second.jpg'].map(name => `/data/ours-draft-${draft.requestId}/${name}`)
  const h = scenario({ saved: { ...draft, images } })
  for (const image of images) h.files.add(image)
  const callbacks = []
  h.controls.previewImage = options => callbacks.push(options)
  await h.open()
  const { page } = h
  const thumbnail = () => nodes(renderSavedCompose(page.data)).filter(node => node.tag === 'wx-image')[1]
  const tap = () => dispatchCompose(page, thumbnail(), 'bindtap')
  const notices = h.toasts.length
  const writes = h.draftWrites.length

  const status = () => nodes(renderSavedCompose(page.data)).filter(node => node.attr?.class === 'grid__preview-status')
  await tap()
  await tap()
  const pendingLabels = status().map(node => text(node))
  const pendingAria = thumbnail().attr.ariaLabel
  const initialCalls = callbacks.length
  const failure = { errMsg: 'previewImage:fail synthetic' }
  callbacks[0].fail(failure)
  const failureNotices = h.toasts.length - notices
  const labelsAfterFailure = status().length
  await tap()
  const retries = callbacks.length - initialCalls
  t.diagnostic(`连点原生调用=${initialCalls}，打开状态=${pendingLabels.length}，失败提示=${failureNotices}，手动重试调用=${retries}，额外草稿写入=${h.draftWrites.length - writes}`)

  assert.equal(initialCalls, 1)
  assert.deepEqual(pendingLabels, ['正在打开…'])
  assert.equal(pendingAria, '正在打开第 2 张照片')
  assert.equal(failureNotices, 1)
  assert.equal(labelsAfterFailure, 0)
  assert.equal(retries, 1)
  callbacks[0].complete(failure)
  assert.equal(status().length, 1)
  assert.equal(h.toasts.length, notices + 1)
  callbacks[1].success({ errMsg: 'previewImage:ok' })
  callbacks[1].complete({ errMsg: 'previewImage:ok' })
  assert.equal(status().length, 0)
  assert.equal(thumbnail().attr.ariaLabel, '预览第 2 张照片')
  assert.deepEqual(h.controls.previews, Array(2).fill({ current: images[1], urls: images }))
  assert.equal(h.draftWrites.length, writes)
  assert.deepEqual(page.data.images, images)
})

for (const action of ['重排后继续点看', '重排后又恢复原顺序']) {
  test(`第190轮 等待中的签链不接管重排后的草稿预览（${action}）`, async t => {
    renderSavedCompose ??= renderDateScenario()[1]
    const local = `/data/ours-draft-${draft.requestId}/local.jpg`
    const cloud = 'cloud://space/round190.jpg'
    const signed = 'https://synthetic.invalid/round190.jpg'
    const h = scenario({ saved: { ...draft, images: [cloud, local] } })
    h.files.add(local)
    await h.open()
    const { page } = h
    const gates = [defer(), defer()]
    const requested = []
    h.load('utils/cloud-url-cache.ts').resolveCloudUrls = ids => {
      requested.push([...ids])
      return gates[requested.length - 1].promise
    }
    const view = () => nodes(renderSavedCompose(page.data))
    const status = () => view().filter(node => node.attr?.class === 'grid__preview-status')
    const tap = src => dispatchCompose(page, view().find(node => node.attr?.bindtap === 'onPreviewDraftImage' && node.attr['data-src'] === src), 'bindtap')
    const move = () => dispatchCompose(page, byBinding(renderSavedCompose, page, 'onSetImageCover'), 'catchtap')
    const notices = h.toasts.length
    const opening = tap(cloud)
    const repeat = tap(cloud)
    const requestsBeforeReorder = requested.length
    const pendingBeforeReorder = status().length
    move()
    if (action === '重排后又恢复原顺序') move()
    const pendingAfterReorder = status().length
    gates[0].resolve({ [cloud]: signed })
    gates[1].resolve({ [cloud]: signed })
    await Promise.all([opening, repeat])
    const staleCalls = h.controls.previews?.length || 0
    t.diagnostic(`连点签链=${requestsBeforeReorder}，等待标记=${pendingBeforeReorder}→${pendingAfterReorder}，迟到打开=${staleCalls}`)

    assert.equal(requestsBeforeReorder, 1)
    assert.equal(pendingBeforeReorder, 1)
    assert.equal(pendingAfterReorder, 0)
    assert.equal(staleCalls, 0)
    assert.equal(h.toasts.length, notices)
    await tap(cloud)
    const order = action === '重排后继续点看' ? [local, signed] : [signed, local]
    assert.deepEqual(h.controls.previews, [{ current: signed, urls: order }])
    assert.deepEqual(requested, [[cloud], [cloud]])
    assert.equal(status().length, 0)
  })
}

test('第190轮 签链等待时改点另一张，旧失败不清除新照片的打开状态', async () => {
  renderSavedCompose ??= renderDateScenario()[1]
  const cloud = 'cloud://space/round190-selection.jpg'
  const signed = 'https://synthetic.invalid/round190-selection.jpg'
  const local = `/data/ours-draft-${draft.requestId}/local.jpg`
  const h = scenario({ saved: { ...draft, images: [cloud, local] } })
  h.files.add(local)
  await h.open()
  const { page } = h
  const first = defer(), next = defer()
  const requests = [first.promise, next.promise]
  h.load('utils/cloud-url-cache.ts').resolveCloudUrls = () => requests.shift()
  const thumbnails = () => nodes(renderSavedCompose(page.data)).filter(node => node.attr?.bindtap === 'onPreviewDraftImage')
  const labels = () => thumbnails().map(node => node.attr.ariaLabel)
  const tap = index => dispatchCompose(page, thumbnails()[index], 'bindtap')
  const notices = h.toasts.length
  const firstOpen = tap(0)
  assert.deepEqual(labels(), ['正在打开第 1 张照片，封面', '预览第 2 张照片'])
  const nextOpen = tap(1)
  assert.deepEqual(labels(), ['预览第 1 张照片，封面', '正在打开第 2 张照片'])
  first.reject(new Error('synthetic old signing failure'))
  await firstOpen
  assert.deepEqual(labels(), ['预览第 1 张照片，封面', '正在打开第 2 张照片'])
  assert.equal(h.toasts.length, notices)
  assert.deepEqual(h.controls.previews || [], [])
  next.resolve({ [cloud]: signed })
  await nextOpen
  assert.deepEqual(h.controls.previews, [{ current: local, urls: [signed, local] }])
  assert.deepEqual(labels(), ['预览第 1 张照片，封面', '预览第 2 张照片'])
})

test('第190轮 原生预览返页后，旧失败回执不打断新预览', async () => {
  renderSavedCompose ??= renderDateScenario()[1]
  const image = `/data/ours-draft-${draft.requestId}/photo.jpg`
  const h = scenario({ saved: { ...draft, images: [image] } })
  h.files.add(image)
  const callbacks = []
  h.controls.previewImage = options => callbacks.push(options)
  await h.open()
  const { page } = h
  const thumbnail = () => byBinding(renderSavedCompose, page, 'onPreviewDraftImage')
  const tap = () => dispatchCompose(page, thumbnail(), 'bindtap')
  await tap()
  page.onHide()
  await page.onShow()
  assert.equal(thumbnail().attr.ariaLabel, '预览第 1 张照片')
  await tap()
  const notices = h.toasts.length
  const failure = { errMsg: 'previewImage:fail synthetic' }
  callbacks[0].fail(failure)
  callbacks[0].complete(failure)
  assert.equal(h.toasts.length, notices)
  assert.equal(thumbnail().attr.ariaLabel, '正在打开第 1 张照片')
  callbacks[1].complete(failure)
  assert.equal(h.toasts.length, notices + 1)
  assert.equal(thumbnail().attr.ariaLabel, '预览第 1 张照片')
  await tap()
  assert.equal(callbacks.length, 3)
  callbacks[2].complete({ errMsg: 'previewImage:ok' })
  assert.equal(thumbnail().attr.ariaLabel, '预览第 1 张照片')
})

test('第252轮 多图草稿一次将末张设为封面并保持其他照片顺序', async t => {
  renderSavedCompose ??= renderDateScenario()[1]
  const folder = `/data/ours-draft-${draft.requestId}`
  const images = Array.from({ length: 5 }, (_, index) => `${folder}/photo-${index + 1}.jpg`)
  const open = async () => {
    const h = scenario({ saved: { ...draft, images } })
    images.forEach(image => h.files.add(image))
    await h.open()
    openPhotoTools(h.page)
    return h
  }
  const control = (page, action, image) => nodes(renderSavedCompose(page.data)).find(node =>
    node.attr?.catchtap === action && node.attr['data-src'] === image &&
    (action !== 'onStepImage' || Number(node.attr['data-step']) === -1))
  const last = images.at(-1)
  const expected = [last, ...images.slice(0, -1)]
  const baseline = await open()
  for (let step = 0; step < 4; step++) {
    dispatchCompose(baseline.page, control(baseline.page, 'onStepImage', last), 'catchtap')
  }
  assert.deepEqual(Array.from(baseline.page.data.images), expected)
  baseline.page.onUnload()
  const h = await open()
  const button = control(h.page, 'onSetImageCover', last)
  t.diagnostic(`前移 4 次，末张直接设为封面入口 ${Number(Boolean(button))}`)
  assert.ok(button)
  assert.equal(button.tag, 'wx-button')
  dispatchCompose(h.page, button, 'catchtap')
  assert.deepEqual(Array.from(h.page.data.images), expected)
  const badge = nodes(renderSavedCompose(h.page.data)).find(node => node.attr?.class === 'grid__photo-position')
  assert.equal(text(badge), '封面')
  assert.equal(control(h.page, 'onSetImageCover', last), undefined)
  dispatchCompose(h.page, button, 'catchtap')
  assert.deepEqual(Array.from(h.page.data.images), expected)
  h.page.onHide()
  await h.page.draftSaveQueue
  assert.deepEqual(Array.from(h.readDraft().images), expected)
  const reopened = h.createPage()
  await reopened.onLoad({})
  assert.deepEqual(Array.from(reopened.data.images), expected)
  reopened.onUnload()
  assert.equal(h.submissions.length, 0)
})

test('第285轮 双图草稿一次设为封面，延续第240轮封面反馈并在重开后保留', async t => {
  renderSavedCompose ??= renderDateScenario()[1]
  const folder = `/data/ours-draft-${draft.requestId}`
  const images = [`${folder}/a.jpg`, `${folder}/b.gif`]
  const h = scenario({ saved: { ...draft, images } })
  images.forEach(image => h.files.add(image))
  await h.open()
  const { page } = h
  const view = () => nodes(renderSavedCompose(page.data))
  const cards = () => Array.from(view().filter(card =>
    card.children.some(child => child.attr?.bindtap === 'onPreviewDraftImage')), card => {
    const thumbnail = card.children.find(child => child.attr?.bindtap === 'onPreviewDraftImage')
    const position = nodes(card).find(child => child.attr?.class === 'grid__photo-position')
    return [thumbnail.attr['data-src'], position ? text(position) : '', thumbnail.attr.ariaLabel]
  })
  const actions = data => nodes(renderSavedCompose(data)).filter(node =>
    ['onSetImageCover', 'onStepImage'].includes(node.attr?.catchtap))
  const buttons = actions(page.data)
  t.diagnostic(`双图排序入口 ${buttons.length} 个，明确设为封面 ${buttons.filter(node => node.attr.catchtap === 'onSetImageCover').length} 个`)
  assert.equal(buttons.length, 1)
  const [button] = buttons
  assert.equal(button.tag, 'wx-button')
  assert.equal(button.attr.catchtap, 'onSetImageCover')
  assert.equal(button.attr['data-src'], images[1])
  assert.equal(text(button), '设为封面')
  assert.equal(button.attr.ariaLabel, '将第 2 张照片设为封面')
  assert.equal(button.attr.disabled, false)
  const secondCard = view().find(card => card.children.some(child =>
    child.attr?.bindtap === 'onPreviewDraftImage' && child.attr['data-src'] === images[1]))
  assert.equal(secondCard.children.find(child => child.attr?.catchtap === 'onSetImageCover')?.attr['data-src'], images[1])
  assert.deepEqual(cards(), [
    [images[0], '封面', '预览第 1 张照片，封面'],
    [images[1], '第 2 张', '预览第 2 张照片'],
  ])

  for (const [state, value, visible] of [
    ['posting', true, true], ['draftExitNavigating', true, true],
    ['pendingResult', true, false], ['existingMomentId', 'synthetic-moment', false],
  ]) {
    const idle = page.data[state]
    page.setData({ [state]: value })
    const waiting = actions(page.data)
    assert.equal(waiting.length, Number(visible), state)
    if (visible) assert.equal(waiting[0].attr.disabled, true, state)
    dispatchCompose(page, button, 'catchtap')
    assert.deepEqual(Array.from(page.data.images), images, state)
    page.setData({ [state]: idle })
  }
  assert.equal(actions({ ...page.data, draggingImageIndex: 1 })[0].attr.disabled, true)
  assert.equal(actions({ ...page.data, images: images.slice(0, 1) }).length, 0)
  assert.equal(h.draftWrites.length, 0)

  dispatchCompose(page, button, 'catchtap')
  const expected = [images[1], images[0]]
  const expectedCards = [
    [images[1], '封面', '预览第 1 张照片，封面'],
    [images[0], '第 2 张', '预览第 2 张照片'],
  ]
  assert.deepEqual(cards(), expectedCards)
  const [nextButton] = actions(page.data)
  assert.equal(actions(page.data).length, 1)
  assert.equal(nextButton.attr['data-src'], images[0])
  dispatchCompose(page, button, 'catchtap')
  assert.deepEqual(cards(), expectedCards)
  page.onHide()
  await page.draftSaveQueue
  assert.equal(h.draftWrites.length, 1)
  assert.deepEqual(h.readDraft().images, expected)
  const reopened = h.createPage()
  await reopened.onLoad({})
  assert.deepEqual(Array.from(reopened.data.images), expected)
  const reopenedThumbnail = byBinding(renderSavedCompose, reopened, 'onPreviewDraftImage')
  assert.equal(reopenedThumbnail.attr.ariaLabel, '预览第 1 张照片，封面')
  assert.equal(reopenedThumbnail.attr['data-src'], images[1])
  reopened.onUnload()
  assert.equal(h.submissions.length, 0)
  t.diagnostic(`一次点击后当前封面 ${path.basename(images[1])}，草稿写入 ${h.draftWrites.length} 次，重开顺序一致`)
})

test('第302轮 / 第319轮 原位补选及删除实际附件，保留失效提示', async () => {
  renderSavedCompose ??= renderDateScenario()[1]
  const folder = `/data/ours-draft-${draft.requestId}`
  const content = '合成长草稿\n'.repeat(35)
  const livePhotos = ['first', 'second', 'expired'].map(id => ({
    id, cover: `${folder}/${id}.jpg`, video: `${folder}/${id}.mp4`, duration: 3,
  }))
  const saved = { ...draft, content, images: [`${folder}/a.jpg`, `${folder}/expired.jpg`], livePhotos,
    video: `${folder}/video.mp4`, videoCover: `${folder}/poster.jpg`,
    voice: { path: `${folder}/voice.mp3`, duration: 8 } }
  const h = scenario({ saved, measure: true })
  for (const file of [saved.images[0], saved.video, ...livePhotos.slice(0, 2).flatMap(({ cover, video }) => [cover, video]),
    saved.voice.path]) h.files.add(file)
  await h.open()
  const { page } = h
  const frame = (data = page.data) => nodes(renderSavedCompose(data))
  const tap = (binding, event = 'bindtap') => dispatchCompose(page, byBinding(renderSavedCompose, page, binding), event)
  assert.deepEqual(structuredClone(page.data.missingAttachments), { photo: 1, live: 1 })
  assert.equal(page.data.videoCoverMissing, true)
  h.files.add(pickImage.tempFiles[0].tempFilePath)
  await tap('onReplaceMissingPhotos')
  h.picks.at(-1).success(pickImage)
  await page.draftSaveQueue
  assert.deepEqual(structuredClone(page.data.missingAttachments), { live: 1 })
  for (const [binding, event] of [['onRemoveLivePhoto', 'bindtap'], ['onRemoveLivePhoto', 'bindtap'],
    ['onRemoveImage', 'catchtap'], ['onRemoveImage', 'catchtap'], ['onRemoveVideo', 'bindtap'], ['onRemoveVoice', 'bindtap']]) {
    await tap(binding, event)
  }
  assert.equal(frame().some(node => ['onViewDraftAttachments', 'onViewDraftContent'].includes(node.attr?.bindtap)), false)
  assert.equal(frame().some(node => node.attr?.bindtap === 'onPickAlbum'), true)
  assert.equal(page.data.missingDraftMedia, true)
  assert.equal(page.data.content, content)
  assert.deepEqual(h.submissions, [])
  assert.deepEqual(h.controls.scrolls ?? [], [])
})

test('第309轮 原生日历改回今天，旧回执不覆盖且不提交', async t => {
  renderSavedCompose ??= renderDateScenario()[1]
  const h = scenario({ saved: draft })
  await h.open()
  const { page } = h
  t.after(() => page.onUnload())
  const picker = () => byBinding(renderSavedCompose, page, 'onPickMomentDate')
  const before = h.timers.length
  const original = page.data.momentDate
  const today = page.data.maxMomentDate
  assert.ok(original < today)
  const button = picker()
  assert.ok(button, '历史日期草稿应保留原生日期选择器')
  dispatchCompose(page, button, 'bindchange', { value: today })
  assert.equal(page.data.momentDate, today)
  assert.equal(picker().attr.value, today)
  assert.equal(h.timers.length, before + 1)
  dispatchCompose(page, button, 'bindchange', { value: original })
  assert.equal(h.timers.length, before + 1)
  page.saveDraft()
  await page.draftSaveQueue
  assert.equal(h.readDraft().momentDate, today)
  assert.equal(h.readDraft().content, draft.content)
  assert.equal(h.readDraft().tagSelected, draft.tagSelected)
  assert.deepEqual(h.submissions, [])
})

async function openPhotoOrderDraft() {
  const images = Array.from('ABCDEFGH', name => `/data/ours-draft-${draft.requestId}/${name}.jpg`)
  const h = scenario({ saved: { ...draft, images } })
  images.forEach(image => h.files.add(image))
  await h.open()
  // 先经正常写入补齐储存格式，再测量操作本身的调度与写入。
  h.page.saveDraft()
  await h.page.draftSaveQueue
  h.draftWrites.length = 0
  assert.equal(photoOrderButtons(h.page.data).length, 0)
  openPhotoTools(h.page)
  return { ...h, images }
}

test('第305轮 既有相邻路径将第 8 张移到第 2 位，始终保留 A 封面', async t => {
  renderSavedCompose ??= renderDateScenario()[1]
  const { page, images, timers } = await openPhotoOrderDraft()
  const view = () => nodes(renderSavedCompose(page.data))
  const moveUp = () => view().find(({ attr }) => attr?.catchtap === 'onStepImage' &&
    attr['data-src'] === images[7] && Number(attr['data-step']) === -1)
  assert.ok(view().some(({ attr }) => attr?.bindlongpress === 'onLongPressImage'))
  assert.ok(view().some(({ attr }) => attr?.catchtap === 'onSetImageCover'))
  const before = timers.length
  let taps = 0
  while (page.data.images[1] !== images[7] && taps < 7) {
    dispatchCompose(page, moveUp(), 'catchtap')
    assert.equal(page.data.images[0], images[0])
    taps++
  }
  assert.deepEqual(Array.from(page.data.images), [images[0], images[7], ...images.slice(1, 7)])
  assert.equal(taps, 6)
  const scheduled = timers.slice(before).filter(timer => timer.delay === 600).length
  assert.equal(scheduled, 6)
  t.diagnostic(`相邻点击=${taps}，保存调度=${scheduled}，顺序=AHBCDEFG，封面=A`)
  page.onUnload()
  await page.draftSaveQueue
})

test('第460批 补选并调整照片后，旧前后移按钮不能挪到不同的相邻照片', async () => {
  const [, render] = renderDateScenario()
  const [a, b, c] = ['a', 'b', 'c'].map(name => `cloud://fixture/${name}.jpg`)
  const h = scenario({ saved: { ...draft, images: [a, b, c, '/lost.jpg'] } })
  await h.open()
  const { page } = h
  openPhotoTools(page, render)
  const forward = src => nodes(render(page.data)).find(({ attr }) => attr?.catchtap === 'onStepImage' &&
    attr['data-src'] === src && Number(attr['data-step']) === 1)
  const tap = node => dispatchCompose(page, node, 'catchtap')
  const old = forward(b)
  await dispatchCompose(page, byBinding(render, page, 'onReplaceMissingPhotos'), 'bindtap')
  h.files.add('/replacement.jpg')
  h.picks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: '/replacement.jpg' }] })
  await page.draftSaveQueue
  const replacement = page.data.images[3]
  tap(forward(c))
  const before = h.timers.length
  tap(old)
  assert.deepEqual(Array.from(page.data.images), [a, b, replacement, c])
  assert.equal(h.timers.length, before)
  tap(forward(b))
  assert.deepEqual(Array.from(page.data.images), [a, replacement, b, c])
  page.onUnload()
  await page.draftSaveQueue
  const saved = h.readDraft()
  assert.deepEqual(Array.from(saved.images), [a, saved.images[1], b, c])
  assert.ok(h.files.has(saved.images[1]))
  assert.notEqual(saved.images[1], replacement, '补选照片已转存为持久副本')
  const reopened = scenario({ disk: { storage: h.storage, files: h.files } })
  await reopened.open()
  assert.deepEqual(Array.from(reopened.page.data.images), Array.from(saved.images))
  assert.equal(reopened.page.data.missingDraftMedia, false)
})

test('第476批 重开长草稿，整批重选八张照片再成稿', async t => {
  const [, render] = renderDateScenario()
  const images = Array.from({ length: 8 }, (_, i) => `cloud://fixture/old-${i}.jpg`)
  const content = '杭州旅行合成长草稿。\n'.repeat(70)
  const voice = { path: 'cloud://fixture/voice.mp3', duration: 8 }
  const h = scenario({ saved: { ...draft, content, images, voice } })
  await h.open()
  const { page } = h
  t.after(() => { if (!page.unloaded) page.onUnload() })
  const find = binding => byBinding(render, page, binding)
  const tap = binding => dispatchCompose(page, find(binding), 'bindtap')
  assert.equal(find('onRemoveAllDraftImages'), undefined)
  openPhotoTools(page, render)
  const clear = find('onRemoveAllDraftImages')
  if (!clear) {
    let taps = 0
    while (page.data.images.length) {
      dispatchCompose(page, find('onRemoveImage'), 'catchtap')
      taps++
    }
    t.diagnostic(`整组移除点按=${taps}，移除后附件槽=${page.data.mediaRemaining}`)
    assert.fail('缺少整组移除入口')
  }
  assert.equal(clear.tag, 'wx-button')
  const cancelled = tap('onRemoveAllDraftImages')
  tap('onRemoveAllDraftImages')
  assert.equal(h.modals.length, 1)
  h.modals[0].complete({})
  await cancelled
  assert.deepEqual(Array.from(page.data.images), images)

  const stale = tap('onRemoveAllDraftImages')
  page.onHide()
  await page.onShow()
  h.modals[1].success({ confirm: true })
  await stale
  assert.deepEqual(Array.from(page.data.images), images)

  const before = h.draftWrites.length
  const confirmed = tap('onRemoveAllDraftImages')
  assert.match(h.modals[2].title, /8 张照片/)
  h.modals[2].success({ confirm: true })
  await confirmed
  const otherTimers = [page.businessDayTimer, ...Object.values(page.mediaMountTimers ?? {})]
  const save = h.timers.filter((timer, index) => timer.callback && !otherTimers.includes(index + 1))
  assert.equal(save.length, 1)
  save[0].callback()
  await page.draftSaveQueue
  assert.equal(h.draftWrites.length - before, 1)
  assert.equal(page.data.images.length, 0)
  assert.equal(page.data.content, content)
  assert.equal(h.readDraft().content, content)
  assert.deepEqual(structuredClone(h.readDraft().voice), voice)
  assert.equal(h.readDraft().images.length, 0)

  await tap('onPickAlbum')
  const replacements = ['/round476-first.jpg', '/round476-second.jpg']
  replacements.forEach(file => h.files.add(file))
  const result = { tempFiles: replacements.map(tempFilePath => ({ fileType: 'image', tempFilePath })) }
  h.picks.at(-1).success(result)
  await page.draftSaveQueue
  const saved = h.readDraft()
  assert.equal(saved.images.length, 2)
  assert.ok(saved.images.every(file => h.files.has(file)))
  page.onUnload()
  await page.draftSaveQueue
  const reopened = scenario({ disk: { storage: h.storage, files: h.files } })
  await reopened.open()
  t.after(() => reopened.page.onUnload())
  assert.equal(reopened.page.data.content, content)
  assert.deepEqual(Array.from(reopened.page.data.images), Array.from(saved.images))
  dispatchCompose(reopened.page, byBinding(render, reopened.page, 'onOpenDraftPreview'), 'bindtap')
  assert.equal(reopened.page.data.draftPreviewOpen, true)
  reopened.controls.submit = async () => ({ id: 'round476-published' })
  await dispatchCompose(reopened.page, byBinding(render, reopened.page, 'onSubmitDraftPreview'), 'bindtap')
  assert.equal(reopened.submissions.length, 1)
  assert.equal(reopened.submissions[0].content, content)
  assert.equal(reopened.submissions[0].momentDate, draft.momentDate)
  assert.deepEqual(Array.from(reopened.submissions[0].images), Array.from(saved.images))
  const autoReturn = reopened.timers.find(timer => timer.delay === 500 && timer.callback)
  assert.ok(autoReturn)
  await autoReturn.callback()
  assert.deepEqual(reopened.navigations, ['/pages/moments/moments'])
  assert.equal(reopened.readDraft(), null)
  assert.equal(h.picks.length, 1)
  t.diagnostic('整组移除点按=2，确认后的草稿写入=1，重新选择相册调用=1，发布写入=1，返回回忆列表')
})

test('正文仍聚焦时一次点按即可预览成稿', async t => {
  const [, render] = renderDateScenario()
  const h = scenario({ saved: draft })
  await h.open()
  const { page } = h
  t.after(() => page.onUnload())
  const field = byBinding(render, page, 'onContentInput')
  page[field.attr.bindfocus]({ type: 'focus' })
  assert.equal(page.data.textareaFocused, true)
  dispatchCompose(page, field, 'bindinput', { value: '聚焦时输入的正文' })
  dispatchCompose(page, byBinding(render, page, 'onOpenDraftPreview'), 'bindtap')
  assert.equal(page.data.draftPreviewOpen, true)
  assert.equal(page.data.textareaFocused, false)
  assert.equal(page.data.resumeContentCursor, null)
  assert.equal(page.data.content, '聚焦时输入的正文')
})

test('第476批 成稿确认期间旧单张删除事件不能移除照片', async t => {
  const [, render] = renderDateScenario()
  const images = ['cloud://fixture/a.jpg', 'cloud://fixture/b.jpg']
  const h = scenario({ saved: { ...draft, images } })
  await h.open()
  const { page } = h
  t.after(() => page.onUnload())
  const find = binding => byBinding(render, page, binding)
  const old = find('onRemoveImage')
  dispatchCompose(page, find('onOpenDraftPreview'), 'bindtap')
  assert.equal(page.data.draftPreviewOpen, true)
  dispatchCompose(page, old, 'catchtap')
  t.diagnostic(`成稿期间误删张数=${images.length - page.data.images.length}`)
  assert.deepEqual(Array.from(page.data.images), images)
  dispatchCompose(page, find('onCloseDraftPreview'), 'bindtap')
  dispatchCompose(page, old, 'catchtap')
  assert.deepEqual(Array.from(page.data.images), images)
  dispatchCompose(page, find('onRemoveImage'), 'catchtap')
  assert.deepEqual(Array.from(page.data.images), images.slice(1))
})

test('第479批 从成稿点第七张看全组，退出看图后直接发布', async t => {
  const [, render] = renderDateScenario()
  const images = Array.from({ length: 8 }, (_, i) => `/data/ours-draft-${draft.requestId}/${i}.jpg`)
  const content = '杭州旅行长草稿。\n'.repeat(35)
  const h = scenario({ saved: { ...draft, content, images } })
  images.forEach(file => h.files.add(file))
  await h.open()
  const { page } = h
  t.after(() => page.onUnload())
  const find = binding => byBinding(render, page, binding)
  const photo = position => nodes(render(page.data)).find(node =>
    node.attr?.bindtap === 'onPreviewDraftImage' && node.attr['data-preview'] !== undefined &&
    Number(node.attr['data-index']) === position - 1)
  const tap = node => dispatchCompose(page, node, 'bindtap')
  tap(find('onOpenDraftPreview'))
  const selected = photo(7)
  if (!selected) {
    tap(nodes(render(page.data)).find(node => node.attr?.bindtap === 'onCloseDraftPreview' && node.attr['data-edit']))
    tap(nodes(render(page.data)).find(node => node.attr?.bindtap === 'onPreviewDraftImage' && Number(node.attr['data-index']) === 6))
    assert.equal(h.controls.previews.length, 1)
    t.diagnostic('成稿到第七张点按=2，需退出成稿；查看后直接确认发布入口=0')
    assert.fail('成稿照片没有全屏预览入口')
  }
  assert.ok(photo(1), '封面也能预览')
  const writes = h.draftWrites.length
  const timers = h.timers.length
  h.controls.previewImage = options => options.fail({ errMsg: 'previewImage:fail image unavailable' })
  await tap(selected)
  assert.match(h.toasts.at(-1), /无法预览/)
  h.controls.previewImage = options => options.complete({ errMsg: 'previewImage:ok' })
  const retry = nodes(render(page.data)).find(node => node.attr?.bindtap === 'onPreviewDraftImage' &&
    node.attr['data-preview'] !== undefined && node.attr['data-attempt'] !== undefined)
  assert.ok(retry, '原来的成稿就地重试')
  await tap(retry)
  assert.equal(h.controls.previews.length, 2)
  assert.deepEqual(h.controls.previews[1], { current: images[6], urls: images })
  assert.equal(page.data.draftPreviewOpen, true)
  assert.equal(h.draftWrites.length, writes)
  assert.equal(h.timers.length, timers)
  const editThumb = nodes(render(page.data)).find(node => node.attr?.bindtap === 'onPreviewDraftImage' &&
    node.attr['data-preview'] === undefined && Number(node.attr['data-index']) === 6)
  if (editThumb) await tap(editThumb)
  assert.equal(h.controls.previews.length, 2)
  tap(find('onCloseDraftPreview'))
  await tap(selected)
  tap(find('onOpenDraftPreview'))
  await tap(selected)
  assert.equal(h.controls.previews.length, 2, '收起及重开后旧成稿入口不再发起预览')
  h.controls.submit = async () => ({ id: 'round479-published' })
  await tap(find('onSubmitDraftPreview'))
  assert.equal(h.submissions.length, 1)
  assert.equal(h.submissions[0].content, content)
  assert.deepEqual(Array.from(h.submissions[0].images), images)
  const autoReturn = h.timers.find(timer => timer.delay === 500 && timer.callback)
  assert.ok(autoReturn)
  await autoReturn.callback()
  assert.deepEqual(h.navigations, ['/pages/moments/moments'])
  t.diagnostic('成稿到第七张点按=1，整组顺序一致；预览草稿写入=0，直接发布写入=1，返回回忆列表')
})

test('第479批 成稿期间和收起后拒绝旧视频、实况和录音删除事件', async t => {
  const [, render] = renderDateScenario()
  const folder = `/data/ours-draft-${draft.requestId}`
  const live = { id: 'live', cover: `${folder}/live.jpg`, video: `${folder}/live.mp4`, duration: 3 }
  const video = `${folder}/video.mp4`
  const voice = { path: `${folder}/voice.mp3`, duration: 8 }
  const h = scenario({ saved: { ...draft, livePhotos: [live], video, voice } })
  ;[live.cover, live.video, video, voice.path].forEach(file => h.files.add(file))
  await h.open()
  const { page } = h
  t.after(() => page.onUnload())
  const find = binding => byBinding(render, page, binding)
  const tap = node => dispatchCompose(page, node, 'bindtap')
  const bindings = ['onRemoveLivePhoto', 'onRemoveVideo', 'onRemoveVoice']
  const old = bindings.map(find)
  assert.ok(old.every(Boolean))
  const count = () => page.data.livePhotos.length + Number(!!page.data.video) + Number(!!page.data.voice)
  assert.equal(count(), 3)
  tap(find('onOpenDraftPreview'))
  assert.equal(page.data.draftPreviewOpen, true)
  old.forEach(tap)
  t.diagnostic(`成稿期间误删附件=${3 - count()}`)
  assert.equal(count(), 3)
  tap(find('onCloseDraftPreview'))
  old.forEach(tap)
  assert.equal(count(), 3)
  bindings.forEach(binding => tap(find(binding)))
  assert.equal(count(), 0)
})

const photoOrderButtons = data => nodes(renderSavedCompose(data)).filter(node => node.attr?.catchtap === 'onTapImageOrder')

test('第305轮 编译模板两击 8→2，只调度一次保存，重开后可继续写草稿', async t => {
  renderSavedCompose ??= renderDateScenario()[1]
  const h = await openPhotoOrderDraft()
  const { page, images } = h
  const button = number => photoOrderButtons(page.data).find(node => Number(node.attr['data-index']) === number - 1)
  const tap = (node, target = page) => dispatchCompose(target, node, 'catchtap')
  const before = h.timers.length
  const source = button(8)
  assert.equal(source.tag, 'wx-button')
  assert.equal(source.attr.ariaLabel, '移动第 8 张照片')
  tap(source)
  assert.deepEqual(Array.from(page.data.images), images)
  assert.equal(h.timers.length, before)
  assert.ok(nodes(renderSavedCompose(page.data)).some(node => node.attr?.class?.includes('grid__badge--order-source')))
  const destination = button(2)
  assert.equal(destination.attr.ariaLabel, '移到第 2 位')
  assert.equal(button(1), undefined)
  tap(destination)
  tap(destination)
  tap(source)
  const expected = [images[0], images[7], ...images.slice(1, 7)]
  assert.deepEqual(Array.from(page.data.images), expected)
  assert.equal(button(8).attr.ariaLabel, '移动第 8 张照片')
  const scheduled = h.timers.slice(before)
  assert.deepEqual(scheduled.map(timer => timer.delay), [600])
  scheduled[0].callback()
  await page.draftSaveQueue
  assert.equal(h.draftWrites.length, 1)
  assert.deepEqual(h.readDraft().images, expected)
  page.onHide()
  await page.draftSaveQueue
  page.onUnload()
  await page.draftSaveQueue
  assert.equal(h.draftWrites.length, 1)
  const reopened = h.createPage()
  await reopened.onLoad({})
  assert.deepEqual(Array.from(reopened.data.images), expected)
  dispatchCompose(reopened, byBinding(renderSavedCompose, reopened, 'onContentInput'), 'bindinput', { value: '继续写草稿' })
  reopened.onHide()
  await reopened.draftSaveQueue
  assert.equal(h.draftWrites.length, 2)
  assert.equal(h.readDraft().content, '继续写草稿')
  assert.deepEqual(h.readDraft().images, expected)
  assert.equal(h.submissions.length, 0)
  t.diagnostic('快捷点击=2，排序保存调度=1，排序落盘=1，重开续写落盘=1，顺序=AHBCDEFG，封面=A')
})

test('第305轮 同位取消、入口门槛及隐藏和重开后的迟到点击', async () => {
  renderSavedCompose ??= renderDateScenario()[1]
  const h = await openPhotoOrderDraft()
  const { page, images } = h
  const button = (number, target = page) => photoOrderButtons(target.data).find(node => Number(node.attr['data-index']) === number - 1)
  const tap = (node, target = page) => dispatchCompose(target, node, 'catchtap')
  for (let count = 0; count < 4; count++) {
    assert.equal(photoOrderButtons({ ...page.data, images: images.slice(0, count) }).length, 0)
  }
  assert.deepEqual(Array.from(photoOrderButtons({ ...page.data, images: images.slice(0, 4) }),
    node => Number(node.attr['data-index'])), [1, 3])
  for (const state of [{ pendingResult: true }, { existingMomentId: 'synthetic' }, { saved: true }]) {
    assert.equal(photoOrderButtons({ ...page.data, ...state }).length, 0)
  }
  const before = h.timers.length
  tap(button(8))
  const closedDestination = button(2)
  dispatchCompose(page, byBinding(renderSavedCompose, page, 'onTogglePhotoTools'), 'bindtap')
  assert.equal(photoOrderButtons(page.data).length, 0)
  assert.equal(page.data.imageOrderIndex, -1)
  tap(closedDestination)
  openPhotoTools(page)
  tap(closedDestination)
  assert.deepEqual(Array.from(page.data.images), images)
  tap(button(8))
  const cancelledDestination = button(2)
  const cancel = button(8)
  assert.equal(text(cancel), '取消')
  tap(cancel)
  assert.equal(button(8).attr.ariaLabel, '移动第 8 张照片')
  tap(cancelledDestination)
  assert.equal(h.timers.length, before)
  assert.equal(h.draftWrites.length, 0)
  const oldSource = button(8)
  tap(oldSource)
  const oldDestination = button(2)
  page.onHide()
  tap(oldDestination)
  await page.draftSaveQueue
  await page.onShow()
  tap(oldSource)
  tap(oldDestination)
  assert.equal(button(8).attr.ariaLabel, '移动第 8 张照片')
  tap(button(8))
  const unloadedDestination = button(2)
  page.onUnload()
  tap(unloadedDestination)
  await page.draftSaveQueue
  const reopened = h.createPage()
  await reopened.onLoad({})
  assert.equal(photoOrderButtons(reopened.data).length, 0)
  openPhotoTools(reopened)
  tap(oldSource, reopened)
  assert.equal(button(8, reopened).attr.ariaLabel, '移动第 8 张照片')
  tap(button(8, reopened), reopened)
  tap(unloadedDestination, reopened)
  assert.equal(button(2, reopened).attr.ariaLabel, '移到第 2 位')
  tap(button(8, reopened), reopened)
  assert.deepEqual(Array.from(page.data.images), images)
  assert.deepEqual(Array.from(reopened.data.images), images)
  assert.deepEqual(h.readDraft().images, images)
  assert.equal(h.timers.slice(before).filter(timer => timer.delay === 600).length, 0)
  assert.equal(h.draftWrites.length, 0)
})


test('T3:B1 two ordinary drafts survive a fresh process with their own dates and photos', async () => {
  const [, render] = renderDateScenario()
  const first = scenario()
  first.controls.verifyDraftOwner = true
  const tap = (h, binding, event = 'bindtap', detail) => dispatchCompose(h.page, byBinding(render, h.page, binding), event, detail)
  const write = async (h, name, date) => {
    await tap(h, 'onContentInput', 'bindinput', { value: name })
    await tap(h, 'onPickMomentDate', 'bindchange', { value: date })
    const file = `/${name}.jpg`
    h.files.add(file)
    await tap(h, 'onPickAlbum')
    h.picks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: file }] })
    await flush()
    h.page.onUnload()
    await h.page.draftSaveQueue
  }
  await first.open()
  await write(first, '一月正文', '2026-01-09')
  const disk = { storage: first.storage, files: first.files }
  const second = scenario({ disk })
  second.controls.verifyDraftOwner = true
  await second.open({ newDraft: '1' })
  await write(second, '二月正文', '2026-02-10')
  disk.files.delete('/一月正文.jpg')
  disk.files.delete('/二月正文.jpg')
  const reopened = scenario({ disk })
  reopened.controls.verifyDraftOwner = true
  await reopened.open({ draftId: second.page.draftId })
  const primary = reopened.readDraft()
  assert.deepEqual([primary.content, primary.momentDate, primary.images.length], ['一月正文', '2026-01-09', 1])
  const local = reopened.page.data
  assert.deepEqual([local.content, local.momentDate, local.images.length], ['二月正文', '2026-02-10', 1])
  assert.ok(disk.files.has(primary.images[0]) && disk.files.has(local.images[0]))
  assert.notEqual(primary.images[0], local.images[0])
  await tap(reopened, 'onContentInput', 'bindinput', { value: '二月接着写' })
  await tap(reopened, 'onSubmit')
  assert.deepEqual(reopened.submissions.map(({ requestId, content, momentDate }) => [requestId, content, momentDate]),
    [[second.page.requestId, '二月接着写', '2026-02-10']])
  assert.equal(reopened.readDraft('', undefined, second.page.draftId), null)
  const final = scenario({ disk })
  final.controls.verifyDraftOwner = true
  await final.open()
  assert.deepEqual([final.page.requestId, final.page.data.content, final.page.data.momentDate, ...final.page.data.images],
    [first.page.requestId, '一月正文', '2026-01-09', primary.images[0]])
})


async function losePublishReply(runtime) {
  const pending = runtime.page.onSubmit()
  await flush()
  const retry = runtime.timers.findLast(timer => timer.delay === 400 && timer.callback)
  assert.ok(retry, 'the first transport failure schedules the existing idempotent retry')
  retry.callback()
  await pending
}

test('T3:B1 homepage opens the original lost publish receipt and confirms without creating', async () => {
  const [renderHome, renderCompose] = renderDateScenario()
  const server = syntheticDateSpace('2020-01-01')
  const writer = server.client('A')
  await writer.open({ newDraft: '1' })
  input(writer.page, '仅发布一次的原稿')
  writer.network.afterCall = (action, result) => {
    if (action === 'addMoment' && result.ok) throw new Error('丢回包')
    return result
  }
  await losePublishReply(writer)
  const { requestId, draftId } = writer.page
  const original = writer.readDraft('', undefined, draftId)
  assert.equal(original.pendingResult, true)
  const receipt = [...original.pendingMediaReceipts]
  assert.equal(receipt.length, 1)
  const [publishedId] = server.records.keys()
  assert.ok(publishedId)
  writer.page.onUnload()
  await writer.page.draftSaveQueue

  const reader = server.client('A')
  for (const [key, value] of writer.storage) reader.storage.set(key, value)
  const home = reader.loadPage('home')
  await home.onLoad({})
  await home.onShow()
  const entry = byBinding(renderHome, home, 'onTapAdditionalDraft')
  assert.match(text(entry), /有一页回忆正在路上/)
  assert.match(entry.attr.ariaLabel, /确认发布结果/)
  dispatchCompose(home, entry, 'bindtap')
  const url = new URL(reader.navigations.at(-1), 'https://fixture.test')
  assert.deepEqual(Object.fromEntries(url.searchParams), { draftId, confirmRequest: requestId })
  home.onHide()
  await reader.open(Object.fromEntries(url.searchParams))
  assert.equal(reader.page.requestId, requestId)
  assert.equal(reader.page.data.content, original.content)
  const confirm = () => dispatchCompose(reader.page, byBinding(renderCompose, reader.page, 'onSubmit'), 'bindtap')
  const before = server.requests.length
  reader.network.afterCall = (action, result) => action === 'getPublishedMoment' ? { ok: true, data: null } : result
  await confirm()
  assert.match(reader.page.data.uploadFailure, /暂未查到/)
  assert.equal(reader.readDraft('', undefined, draftId).pendingResult, true)
  assert.deepEqual([...reader.readDraft('', undefined, draftId).pendingMediaReceipts], receipt)
  assert.deepEqual(server.requests.slice(before).filter(({ action }) => ['addMoment', 'validateMoment'].includes(action)), [])
  delete reader.network.afterCall
  const retry = byBinding(renderCompose, reader.page, 'onRetryOriginalPublish')
  assert.equal(text(retry).trim(), '重新提交这份回忆')
  await dispatchCompose(reader.page, retry, 'bindtap')
  assert.equal(reader.page.data.savedPublishId, publishedId)
  assert.equal(reader.readDraft('', undefined, draftId), null)
  assert.deepEqual([...server.records.keys()], [publishedId])
  assert.equal(server.requests.slice(before).filter(({ action }) => action === 'addMoment').length, 0)
  home.onUnload()
})

test('T3:B1 delayed homepage confirmation cannot clear a receipt after a space switch', async () => {
  const [, render] = renderDateScenario()
  const server = syntheticDateSpace('2020-01-01')
  const h = server.client('A')
  await h.open()
  input(h.page, '切换空间前的待确认稿')
  h.network.afterCall = (action, result) => {
    if (action === 'addMoment' && result.ok) throw new Error('丢回包')
    return result
  }
  await losePublishReply(h)
  const original = h.readDraft()
  h.page.onUnload()
  const receipt = h.createPage()
  await receipt.onLoad({ confirmRequest: original.requestId })
  const reply = defer()
  h.network.afterCall = (action, result) => action === 'getPublishedMoment' ? reply.promise.then(() => result) : result
  const confirming = dispatchCompose(receipt, byBinding(render, receipt, 'onSubmit'), 'bindtap')
  await flush()
  assert.equal(server.requests.at(-1).action, 'getPublishedMoment')
  server.moveToSpace('another-space')
  await h.session.syncSession(true)
  reply.resolve()
  await confirming
  assert.equal(receipt.data.savedPublishId, '')
  const retained = h.storage.get('OURS_DRAFT_V2_space-258_A_new')
  assert.equal(retained.pendingResult, true)
  assert.deepEqual(retained.pendingMediaReceipts, [...original.pendingMediaReceipts])
  assert.equal(server.records.size, 1)
  assert.equal(server.requests.filter(({ action }) => action === 'addMoment').length, 2)
})


test('T3:B1 typed missing attachments can be filled across restart without losing good files', async () => {
  const [, render] = renderDateScenario()
  const tap = (h, binding) => dispatchCompose(h.page, byBinding(render, h.page, binding), 'bindtap')
  const seen = h => text(render(h.page.data))
  const existingImage = 'cloud://fixture/kept.jpg'
  const existingVoice = { path: 'cloud://fixture/kept.mp3', duration: 7 }
  const first = scenario({ saved: { ...draft, images: [existingImage, '/lost-1.jpg', '/lost-2.jpg'],
    video: '/lost.mp4', voice: existingVoice } })
  await first.open()
  assert.match(seen(first), /缺 2 张照片/)
  assert.match(seen(first), /缺 1 段视频附件/)
  await tap(first, 'onReplaceMissingPhotos')
  assert.equal(first.picks.at(-1).count, 2)
  assert.deepEqual([...first.picks.at(-1).mediaType], ['image'])
  first.picks.at(-1).fail({ errMsg: 'chooseMedia:fail cancel' })
  assert.match(seen(first), /缺 2 张照片/)
  await tap(first, 'onReplaceMissingPhotos')
  first.files.add('/replacement-1.jpg')
  first.picks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: '/replacement-1.jpg' }] })
  await first.page.draftSaveQueue
  assert.match(seen(first), /缺 1 张照片/)
  first.page.onUnload()
  await first.page.draftSaveQueue
  first.files.delete('/replacement-1.jpg')

  const second = scenario({ disk: { storage: first.storage, files: first.files } })
  await second.open()
  assert.match(seen(second), /缺 1 张照片/)
  assert.match(seen(second), /缺 1 段视频附件/)
  const savedReplacement = second.page.data.images[1]
  assert.ok(second.files.has(savedReplacement))
  await tap(second, 'onReplaceMissingPhotos')
  assert.equal(second.picks.at(-1).count, 1)
  second.files.add('/replacement-2.jpg')
  second.picks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: '/replacement-2.jpg' }] })
  await second.page.draftSaveQueue
  const videoPicker = nodes(render(second.page.data)).find(node => node.attr?.bindtap === 'onPickVideo' && text(node) === '补选视频')
  await dispatchCompose(second.page, videoPicker, 'bindtap')
  assert.deepEqual([...second.picks.at(-1).mediaType], ['video'])
  second.files.add('/replacement.mp4')
  second.picks.at(-1).success({ tempFiles: [{ fileType: 'video', tempFilePath: '/replacement.mp4' }] })
  await second.page.draftSaveQueue
  assert.equal(second.page.data.missingDraftMedia, false)
  assert.doesNotMatch(seen(second), /缺 [12]/)
  const restored = second.readDraft()
  assert.equal(restored.images.length, 3)
  assert.deepEqual([...restored.images.slice(0, 2)], [existingImage, savedReplacement])
  assert.deepEqual(restored.voice, existingVoice)
  assert.ok(second.files.has(restored.video))
})


test('T3:B1 an expired replacement restores its count without consuming a legacy unknown gap', async () => {
  const [, render] = renderDateScenario()
  const h = scenario({ saved: { ...draft, missingMedia: true, images: ['/expired.jpg'] } })
  await h.open()
  const tap = () => dispatchCompose(h.page, byBinding(render, h.page, 'onReplaceMissingPhotos'), 'bindtap')
  await tap()
  h.picks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: '/already-expired.jpg' }] })
  await h.page.draftSaveQueue
  assert.equal(h.readDraft().missingAttachments.photo, 1)
  assert.equal(h.readDraft().missingUnknownMedia, true)
  assert.equal(h.page.data.missingAttachments.photo, 1)
  await tap()
  h.files.add('/readable.jpg')
  h.picks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: '/readable.jpg' }] })
  await h.page.draftSaveQueue
  assert.equal(h.readDraft().missingAttachments, undefined)
  assert.equal(h.readDraft().missingMedia, true)
  assert.equal(h.readDraft().images.length, 1)
})


for (const switched of [false, true]) test(`T3:B1 homepage waits for a new slot save (${switched ? 'switched space' : 'same space'})`, async () => {
  const [renderHome] = renderDateScenario()
  const server = syntheticDateSpace('2020-01-01')
  const h = server.client('A')
  const home = h.loadPage('home')
  await h.open({ newDraft: '1' })
  input(h.page, '首页返回前保存的新草稿')
  h.files.add('/pending.jpg')
  h.page.setData({ images: ['/pending.jpg'] })
  const copies = []
  h.controls.copy = options => copies.push(options)
  h.page.onUnload()
  assert.equal(copies.length, 1)
  await home.onLoad({})
  await home.onShow()
  assert.equal(byBinding(renderHome, home, 'onTapAdditionalDraft'), undefined)
  if (switched) {
    server.moveToSpace('another-space')
    await h.session.syncSession(true)
  }
  for (const copy of copies) { h.files.add(copy.destPath); copy.success() }
  await h.page.draftSaveQueue.catch(() => {})
  await flush()
  assert.equal(Boolean(byBinding(renderHome, home, 'onTapAdditionalDraft')), !switched)
  home.onUnload()
})

test('第437轮普通写回忆：相册和拍摄各一次进入，取消及失败后保留草稿并可发布', async t => {
  const [, render] = renderDateScenario()
  const h = scenario()
  const { page } = h
  const node = binding => byBinding(render, page, binding)
  const tap = binding => dispatchCompose(page, node(binding), 'bindtap')
  await h.open()
  input(page, '一起散步的两张照片')
  const camera = node('onPickComposeCamera') ? 'onPickComposeCamera' : 'onPickAlbum'
  await tap('onPickAlbum')
  const album = h.picks.at(-1)
  album.fail({ errMsg: 'chooseMedia:fail cancel' })
  await tap(camera)
  const cameraPick = h.picks.at(-1)
  cameraPick.fail({ errMsg: 'chooseMedia:fail unavailable' })
  assert.equal(page.data.content, '一起散步的两张照片')
  assert.equal(page.data.images.length, 0)
  assert.deepEqual(h.toasts, ['没能选到媒体'])
  assert.equal(h.submissions.length, 0)
  for (const [binding, file] of [['onPickAlbum', '/walk-1.jpg'], [camera, '/walk-2.jpg']]) {
    h.files.add(file)
    await tap(binding)
    page.onHide()
    await page.onShow()
    h.picks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: file }] })
    await page.draftSaveQueue
  }
  assert.equal(h.picks.length, 4)
  assert.equal(h.readDraft().images.length, 2)
  h.controls.submit = async () => ({ id: 'round437-walk' })
  await tap('onSubmit')
  assert.equal(h.submissions.length, 1)
  assert.equal(h.submissions[0].content, '一起散步的两张照片')
  assert.equal(h.submissions[0].images.length, 2)
  assert.equal(page.data.saved, true)
  const autoReturn = h.timers.find(timer => timer.delay === 500 && timer.callback)
  assert.ok(autoReturn)
  await autoReturn.callback()
  assert.deepEqual(h.navigations, ['/pages/moments/moments'])
  assert.equal(h.readDraft(), null)
  const sourceSteps = { album: album.sourceType.length, camera: cameraPick.sourceType.length }
  t.diagnostic(`相册和拍摄到目标来源所需动作（入口点按 + 混合来源选择）=${JSON.stringify(sourceSteps)}；取消/失败各一次，发布 ${h.submissions.length} 次`)
  assert.deepEqual([...album.sourceType], ['album', 'camera'])
  assert.deepEqual([...cameraPick.sourceType], ['album', 'camera'])
})

test('S14-C keeps native textarea input off the data bridge until blur', async () => {
  const h = scenario({ measure: true })
  await h.open()
  const { page, metrics, writes } = h
  const [, render] = renderDateScenario()
  const field = () => byBinding(render, page, 'onContentInput')
  const before = metrics.contentPatches
  dispatchCompose(page, field(), 'bindinput', { value: '  ' })
  assert.equal(page.data.hasContent, true)
  assert.equal(page.data.hasTrimmedContent, false)
  assert.equal(page.data.canPost, false)
  dispatchCompose(page, field(), 'bindinput', { value: '  琴' })
  assert.equal(page.data.hasTrimmedContent, true)
  assert.equal(page.data.canPost, true)
  const afterTransition = writes.length
  dispatchCompose(page, field(), 'bindinput', { value: '  琴声落下  ', cursor: 6 })
  assert.equal(page.data.content, '  琴声落下  ')
  assert.equal(writes.length, afterTransition)
  assert.equal(metrics.contentPatches, before)
  dispatchCompose(page, field(), 'bindblur')
  assert.equal(metrics.contentPatches, before + 1)
  dispatchCompose(page, byBinding(render, page, 'onOpenDraftPreview'), 'bindtap')
  assert.equal(metrics.contentPatches, before + 2)
  assert.match(text(render(page.data)), /琴声落下/)
})

test('S14-C native recorder interruption stops the timer and waveform before the stop callback', async () => {
  const h = scenario()
  await h.open()
  const { page, controls } = h
  const [, render] = renderDateScenario()
  const wave = () => nodes(render(page.data)).find(node => node.attr?.class?.split(/\s+/).includes('recording-wave'))
  await page.onToggleRecord()
  controls.recordStarted()
  assert.ok(page.recordTimer)
  assert.ok(wave())
  const path = 'wxfile://interrupted.mp3'
  h.files.add(path)
  page.recordStartedAt = Date.now() - 2000
  controls.recordInterrupted()
  controls.recordInterrupted()
  assert.equal(page.recordTimer, 0)
  assert.equal(wave(), undefined)
  assert.equal(controls.recordStops, 1)
  assert.deepEqual(h.toasts, ['录音已被系统中断'])
  page.recordStartedAt -= 10000
  controls.recordInterruptionEnded()
  controls.recordInterruptionEnded()
  controls.recordInterrupted()
  controls.recordInterruptionEnded()
  assert.equal(controls.recordStops, 2)
  assert.equal(page.ownsRecording, true)
  assert.equal(page.data.recordPending, true)
  controls.recordStopped({ tempFilePath: path, duration: 0 })
  assert.equal(page.data.recording, false)
  assert.equal(page.data.recordPending, false)
  assert.equal(page.data.voice.duration, 2)
})

test('中断后退出仍等原录音终态，迟到文件只存入原草稿', async () => {
  const h = scenario()
  await h.open()
  const { page, controls } = h
  input(page, '原稿')
  await page.onToggleRecord()
  controls.recordStarted()
  controls.recordInterrupted()
  page.onHide()
  page.onUnload()
  await page.draftSaveQueue
  controls.recordInterruptionEnded()
  assert.equal(controls.recordStops, 2)
  controls.verifyDraftOwner = true
  const next = h.createPage()
  const opening = next.onLoad({ newDraft: '1' })
  next.onShow()
  await opening
  assert.equal(next.data.editError, '')
  assert.notEqual(next.draftId, page.draftId)
  await next.onToggleRecord()
  assert.equal(controls.recordStarts, 1)
  assert.equal(h.toasts.at(-1), '上一段录音正在结束，请稍后重试')
  const path = 'wxfile://late-interrupted.mp3'
  h.files.add(path)
  controls.recordStopped({ tempFilePath: path, duration: 2300 })
  await flush()
  assert.equal(h.readDraft().requestId, page.requestId)
  assert.equal(h.readDraft().voice.duration, 2)
  assert.ok(!next.data.voice && !next.data.voiceCandidate)
  assert.ok(h.writes.every(write => !write.unloaded))
  next.onUnload()
})

test('录音终态后迟到的中断结束不停止下一段，普通停止也不重试', async () => {
  for (const terminal of ['stop', 'error']) {
    const h = scenario()
    await h.open()
    const { page, controls } = h
    await page.onToggleRecord()
    controls.recordStarted()
    controls.recordInterrupted()
    if (terminal === 'stop') controls.recordStopped({ duration: 0 })
    else controls.recordFailed({ errMsg: 'interrupted' })
    controls.recordInterruptionEnded()
    await page.onToggleRecord()
    controls.recordStarted()
    controls.recordInterruptionEnded()
    assert.equal(controls.recordStarts, 2)
    assert.equal(controls.recordStops, 1)
    await page.onToggleRecord()
    controls.recordInterruptionEnded()
    assert.equal(controls.recordStops, 2)
    controls.recordStopped({ duration: 0 })
  }
})

test('S14-C ignores repeated preview taps and delayed play while pause is pending', async () => {
  const h = scenario()
  await h.open()
  const { page, controls } = h
  const callbacks = {}
  let plays = 0, pauses = 0
  controls.createAudio = () => ({
    onPlay(callback) { callbacks.play = callback },
    onPause(callback) { callbacks.pause = callback },
    onEnded() {}, onError() {}, stop() {}, destroy() {},
    play() { plays++ }, pause() { pauses++ },
  })
  const path = 'wxfile://preview.mp3'
  h.files.add(path)
  page.setData({ voice: { path, duration: 2 } })
  h.load('utils/cloud-url-cache.ts').resolveCloudUrl = async () => path
  await page.onToggleVoicePreview()
  callbacks.play()
  assert.equal(page.data.voicePlaying, true)
  await page.onToggleVoicePreview()
  callbacks.play()
  await page.onToggleVoicePreview()
  assert.equal(page.data.voicePlaying, false)
  assert.equal(plays, 1)
  assert.equal(pauses, 1)
  callbacks.pause()
  await page.onToggleVoicePreview()
  callbacks.play()
  assert.equal(plays, 2)
  assert.equal(page.data.voicePlaying, true)
  await page.onToggleVoicePreview()
  page.stopVoicePreview()
  assert.equal(page.voicePausePending, false)
})

test('S14-C sends upload progress only when the percent or hint changes', async () => {
  const h = scenario()
  await h.open()
  const { page, controls, writes } = h
  const upload = defer()
  let report
  controls.submit = (_, progress) => { report = progress; return upload.promise }
  input(page, '保留上传正文')
  const saving = page.onSubmit()
  try {
    await flush()
    const before = writes.length
    report(30, '上传附件')
    report(30, '上传附件')
    assert.equal(writes.length, before + 1)
    report(30, '上传图片')
    report(31, '上传图片')
    assert.equal(writes.length, before + 3)
  } finally {
    upload.reject(new Error('synthetic upload failure'))
    await saving
  }
})

test('P6 多草稿轻量摘要索引消除 50 份线性读盘并在索引缺失时安全重建', async () => {
  const storage = new Map()
  const files = new Set()
  const session = { status: 'ready', coupleId: 'space', openid: 'member', role: 'A' }
  let draftReads = 0
  let infoScans = 0
  const wx = {
    env: { USER_DATA_PATH: '/data' },
    getStorageInfoSync() { infoScans++; return { keys: [...storage.keys()] } },
    getStorageSync(key) {
      if (key.startsWith('OURS_DRAFT_V2_')) draftReads++
      return structuredClone(storage.get(key))
    },
    setStorageSync(key, value) { storage.set(key, structuredClone(value)) },
    removeStorageSync(key) { storage.delete(key) },
    getFileSystemManager: () => ({
      accessSync() {}, mkdirSync() {}, copyFile(o) { o.success() }, readdirSync: () => [], rmdirSync() {}, unlinkSync() {},
    }),
  }
  const modules = new Map()
  const api = {
    getSession: () => session,
    getVerifiedReadySession: () => session,
    requireSession: () => session,
    captureCoupleWriteSession: () => ({ getCurrent: () => session }),
  }
  function loadDraftMod(file) {
    if (file === 'services/session.ts') return api
    if (file === 'services/date.ts') return { todayKey: () => '2026-12-12' }
    if (modules.has(file)) return modules.get(file)
    const { outputText } = ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    })
    const exports = {}
    modules.set(file, exports)
    vm.runInContext(`(function(exports, require) {\n${outputText}\n})`, vm.createContext({ wx, Error, console, Map, Set, Date }))(
      exports, id => loadDraftMod(path.posix.join(path.posix.dirname(file), `${id}.ts`)),
    )
    return exports
  }
  const reader = loadDraftMod('services/compose-draft.ts')
  const writer = loadDraftMod('pages/compose/compose-draft-writer.ts')
  const indexKey = 'OURS_DRAFT_INDEX_V1_space_A_member'
  for (let i = 0; i < 50; i++) {
    const num = String(i).padStart(2, '0')
    storage.set(`OURS_DRAFT_V2_space_A_new:account:member:draft:d${num}`, {
      ownerOpenid: 'member', requestId: `req-${num}`, content: `第 ${num} 份草稿内容`,
      tagSelected: 'daily', momentDate: `2026-11-${String((i % 28) + 1).padStart(2, '0')}`,
      location: '公园', locationFull: { name: '公园', address: '东门', latitude: 1, longitude: 2 },
      images: [], video: '', videoCover: '', livePhotos: [], voice: null,
    })
  }
  // 1) 索引缺失时回退全量枚举并重建索引
  const firstList = reader.listAdditionalComposeDrafts(true)
  assert.equal(firstList.length, 50)
  assert.equal(infoScans, 1)
  assert.equal(draftReads, 50)
  assert.equal(storage.get(indexKey)?.entries?.length, 50)

  // 2) 后续读取走单键摘要索引，0 次全量读盘和 0 次 getStorageInfoSync
  draftReads = 0
  infoScans = 0
  reader.invalidateDraftCache()
  const fastList = reader.listAdditionalComposeDrafts(true)
  assert.equal(fastList.length, 50)
  assert.equal(infoScans, 0)
  assert.equal(draftReads, 0)
  assert.equal(fastList[0].draft.locationFull.name, '公园')

  // 3) 写入新草稿与清理草稿保持索引实时同步
  const saved = await writer.saveComposeDraft({
    requestId: 'req-51', content: '新增的第 51 份草稿', tagSelected: 'daily', momentDate: '2026-12-12',
    location: '', locationFull: null, images: [], video: '', videoCover: '', livePhotos: [], voice: null,
  }, '', false, false, { draftId: 'd51' })
  writer.protectComposePublishRequest(saved, { pendingResult: true })
  assert.equal(reader.listAdditionalComposeDrafts(true)[0].draft.pendingResult, true)
  assert.equal(reader.listAdditionalComposeDrafts(true)[0].draftId, 'd51')
  assert.equal(writer.clearComposeDraft('req-51', '', undefined, 'd51'), true)
  assert.equal(reader.listAdditionalComposeDrafts(true).length, 50)

  // 4) 索引损坏时安全回退全量枚举并重建合法索引
  storage.set(indexKey, { v: 1, entries: [{ draftId: 'bad', requestId: 'r', date: '2026-12-12', preview: '',
    updatedAt: 1, confirmRequest: '', location: 'bad-location',
    attachment: { images: -1, livePhotos: 0, video: false, voice: false, missingMedia: false } }] })
  reader.invalidateDraftCache()
  infoScans = 0
  draftReads = 0
  const repaired = reader.listAdditionalComposeDrafts(true)
  assert.equal(repaired.length, 50)
  assert.equal(infoScans, 1)
  assert.equal(draftReads, 50)
  assert.equal(storage.get(indexKey)?.entries?.length, 50)
})

test('U11 app.ts redirectToSetup 保留合法 homeVoice 与 homeSameDay 并过滤非法参数', () => {
  let appDef
  let currentPages = []
  const session = { status: 'needsInviteCode', openid: 'u', coupleId: null, role: 'A' }
  const wxStub = {
    reLaunch({ success }) { success?.() },
    getAccountInfoSync: () => ({}),
    onNetworkStatusChange() {},
  }
  const appCode = ts.transpileModule(fs.readFileSync(path.join(root, 'app.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText
  const mocks = {
    './config/env': { CLOUD_ENV_ID: 'test' },
    './services/session': {
      bootstrapSession: async () => session,
      captureSessionAccount: () => () => true,
      getSession: () => session,
      getVerifiedReadySession: () => null,
      StaleSessionError: class extends Error {},
    },
    './services/compose-draft': { invalidateComposeDraftCheckCache() {} },
    './services/theme': { applyThemeChrome() {} },
    './services/upload-cleanup': { retryUploadCleanup() {}, scheduleColdUploadCleanup() {} },
  }
  vm.runInContext(`(function(exports, require) {\n${appCode}\n})`, vm.createContext({
    wx: wxStub, Error, console, Promise,
    App: def => { appDef = def },
    getCurrentPages: () => currentPages,
  }))({}, id => mocks[id])

  currentPages = [{ route: 'pages/moment-detail/moment-detail', momentId: 'm1', options: {
    id: 'm1', tag: 'travel', homeVoice: '1', homeSameDay: '2026-10-01',
  } }]
  appDef.redirectToSetup()
  assert.equal(appDef.takeDetailReturn()(), '/pages/moment-detail/moment-detail?id=m1&tag=travel&homeVoice=1&homeSameDay=2026-10-01')

  // 非法参数不得进入恢复链接
  currentPages = [{ route: 'pages/moment-detail/moment-detail', momentId: 'm2', options: {
    id: 'm2', homeVoice: '2', homeSameDay: '2026-02-30',
  } }]
  appDef.redirectToSetup()
  assert.equal(appDef.takeDetailReturn()(), '/pages/moment-detail/moment-detail?id=m2')

  // 已切到邻条回忆时，不把原入口的 homeVoice / homeSameDay 泄漏给邻条
  currentPages = [{ route: 'pages/moment-detail/moment-detail', momentId: 'm3', options: {
    id: 'm1', homeVoice: '1', homeSameDay: '2026-10-01',
  } }]
  appDef.redirectToSetup()
  assert.equal(appDef.takeDetailReturn()(), '/pages/moment-detail/moment-detail?id=m3')
})
