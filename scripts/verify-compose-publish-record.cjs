const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')
const { chooseComposeExit, discardDraft, exitBinding, mockComposeExitSheets } = require('./compose-exit-fixture.cjs')

const root = path.join(__dirname, '../miniprogram')
const scripts = new Map()

function scenario(disk = { storage: new Map(), files: new Set(['/image.jpg', '/video.mp4']) }, clock = Date, { realCloudUrls = false } = {}) {
  const calls = [], uploads = [], releases = [], toasts = [], navigations = []
  const authorizations = [], modals = [], settings = [], mediaPicks = [], pageScrolls = []
  let session = {
    status: 'ready', role: 'A', coupleId: 'space', openid: 'author',
    couple: { memberA: { nickname: 'Author', avatarUrl: '' } },
  }
  const { storage, files } = disk
  let sessionGeneration = 0
  const controls = {
    recorderGets: 0, starts: 0, stops: 0, cloud: () => ({ ok: true, data: null }),
    gridMeasurements: [], dragVibrations: 0,
    audioInterrupted: false, audioInterruptionListeners: new Set(),
    interruptAudio() {
      this.audioInterrupted = true
      for (const listener of [...this.audioInterruptionListeners]) listener()
    },
    changeSession(identity) {
      Object.assign(session, identity)
      sessionGeneration++
    },
  }
  const recorder = {
    onStart(callback) { controls.started = callback },
    onStop(callback) {
      if (controls.listenerFailure) throw new Error('recorder listener unavailable')
      controls.stopped = callback
    },
    onError(callback) { controls.failed = callback },
    start() { controls.starts++ },
    stop() {
      controls.stops++
      if (controls.stopFailure) throw new Error('recorder stop unavailable')
    },
  }
  const wx = {
    authorize: options => authorizations.push(options),
    showModal(options) {
      modals.push(options)
      controls.onShowModal?.()
    },
    openSetting(options) {
      settings.push(options)
      controls.onOpenSetting?.()
    },
    getRecorderManager() {
      controls.recorderGets++
      if (controls.recorderFailure) throw new Error('recorder unavailable')
      return recorder
    },
    chooseMedia(options) {
      mediaPicks.push(options)
      if (controls.chooseMediaError) throw controls.chooseMediaError
    },
    chooseLocation(options) {
      if (controls.onChooseLocation) return controls.onChooseLocation(options)
      if (controls.locationError) options.fail(controls.locationError)
      else options.success(controls.location)
    },
    getSystemInfoSync: () => ({ platform: 'ios', windowWidth: 375 }),
    createSelectorQuery() {
      let complete
      const query = {
        select(selector) {
          if (controls.onSelect && selector !== '.grid') controls.onSelect(selector)
          else assert.equal(selector, '.grid')
          return query
        },
        selectAll(selector) { assert.ok(['.reel-stream .scene', '#feed-photo-album .photo-album__tile'].includes(selector), selector); return query },
        selectViewport() { return query },
        scrollOffset() { return query },
        boundingClientRect(callback) { complete = callback; return query },
        exec(callback) {
          if (callback) callback([[], { scrollTop: 0 }])
          else controls.gridMeasurements.push(complete)
        },
      }
      return query
    },
    vibrateShort() { controls.dragVibrations++ },
    setNavigationBarTitle() {},
    pageScrollTo: options => pageScrolls.push(options),
    previewImage: options => controls.previewImage?.(options),
    showActionSheet: options => {
      if (controls.onShowActionSheet) controls.onShowActionSheet(options)
      else options.fail({ errMsg: 'showActionSheet:fail unavailable' })
    },
    showToast: ({ title }) => toasts.push(title),
    navigateTo(options) {
      navigations.push(options.url)
      controls.onNavigateTo?.(options)
    },
    async navigateBack(options = {}) {
      controls.beforeNavigateBack?.()
      navigations.push('back')
      await controls.onNavigateBack?.(options)
      options.success?.({ errMsg: 'navigateBack:ok' })
    },
    switchTab(options) {
      navigations.push(options.url)
      if (controls.nativeSwitchTab) return controls.nativeSwitchTab(options)
      controls.onSwitchTab?.()
      options.success?.()
      return Promise.resolve()
    },
    stopPullDownRefresh() {},
    env: { USER_DATA_PATH: '/data' },
    getStorageSync(key) {
      controls.beforeStorageRead?.(key)
      return structuredClone(storage.get(key))
    },
    setStorageSync(key, value) {
      if (controls.rejectDraftWrite || (controls.rejectPendingWrite && value?.pendingResult)) throw new Error('storage unavailable')
      storage.set(key, structuredClone(value))
      controls.onStorageWrite?.(key, value)
    },
    removeStorageSync(key) {
      controls.beforeStorageRemove?.(key)
      storage.delete(key)
      controls.onStorageRemove?.(key)
    },
    getFileSystemManager: () => ({
      getFileInfo: ({ success }) => success({ size: 10 }),
      mkdirSync() {},
      copyFile({ srcPath, destPath, success, fail }) {
        if (!files.has(srcPath)) return fail(new Error('missing file'))
        const complete = () => {
          files.add(destPath)
          success()
        }
        if (controls.copyDraftMedia) controls.copyDraftMedia(complete)
        else complete()
      },
      accessSync(file) { assert.ok(files.has(file)) },
      readdirSync(dir) { return [...files].filter(file => file.startsWith(`${dir}/`)).map(file => path.basename(file)) },
      unlinkSync: file => files.delete(file),
      unlink: ({ filePath }) => files.delete(filePath),
      rmdirSync(dir) { for (const file of files) if (file.startsWith(`${dir}/`)) files.delete(file) },
    }),
    cloud: {
      getTempFileURL: options => controls.getTempFileURL(options),
      async callFunction({ data: { action, payload } }) {
        calls.push([action, structuredClone(payload)])
        if (action === 'registerUploadIntent' && controls.uploadIntent) return { result: await controls.uploadIntent(payload) }
        if (action === 'registerUploadIntent') return { result: { ok: true, data: { cloudPath: payload.cloudPath } } }
        return { result: await controls.cloud(action, payload) }
      },
      uploadFile({ cloudPath, filePath, success, fail }) {
        const fileID = controls.makeCloudFileId?.(cloudPath) || `cloud://uploaded-${uploads.length + 1}`
        uploads.push({ filePath, fileID })
        if (controls.upload) return controls.upload({ fileID, success, fail })
        if (controls.uploadFailure) fail(new Error('upload network unavailable'))
        else success({ fileID })
      },
    },
    get getImageInfo() { return controls.getImageInfo },
    get compressImage() { return controls.compressImage },
    getVideoInfo({ success, fail }) {
      if (controls.badVideo) fail(new Error('unreadable video'))
      else success({ width: 1280, height: 720, bitrate: 1800, fps: 30 })
    },
    compressVideo(options) {
      if (controls.compress) controls.compress(options)
      else options.success({ tempFilePath: '/compressed.mp4' })
    },
    onAudioInterruptionBegin: listener => controls.audioInterruptionListeners.add(listener),
    offAudioInterruptionBegin: listener => controls.audioInterruptionListeners.delete(listener),
    createInnerAudioContext() {
      if (controls.createAudio) return controls.createAudio()
      let onPlay
      return {
        onPlay: handler => { onPlay = handler }, onPause() {}, onStop() {}, onEnded() {}, onError() {},
        play() { controls.playedAudio = this.src; onPlay() }, stop() {}, destroy() {},
      }
    },
  }
  const mocks = {
    'app.ts': { getAppInstance: () => ({ waitBoot: async () => {}, resolvePendingInvite: async () => 'none' }) },
    'services/page-boot.ts': { ensureCloudReadyState: async () => 'ready', ensureCloudReady: async () => true },
    'services/session.ts': {
      coupleId: () => session.coupleId, requireSession: () => session, getSession: () => session,
      getVerifiedReadySession: () => controls.verifiedDraftSession ? session : null,
      isReadySessionFresh: () => Boolean(controls.verifiedDraftSession),
      async syncSession(force = false) {
        if (controls.syncSession) return controls.syncSession()
        if (force) session = { ...session }
        return session
      },
      captureSessionAccount() {
        const { openid } = session
        return () => session.openid === openid
      },
      captureCoupleWriteSession: () => {
        const { openid, coupleId, role } = session
        const generation = sessionGeneration
        return { coupleId, role, getCurrent: () => generation === sessionGeneration && openid === session.openid ? session : null }
      },
    },
    'services/upload-cleanup.ts': {
      holdUpload() {},
      releaseUploads(owner, ids, used) { releases.push({ ids: [...ids], used: [...used] }) },
      async retryUploadCleanup() {},
    },
    'services/moments-feed-cache.ts': {
      feedCacheKey() {}, takePrefetchedFeed: async () => null,
      prefetchMomentsFeed: () => controls.onFeedPrefetch?.(), invalidateMomentsFeedPrefetch() {},
    },
    ...(!realCloudUrls && { 'utils/cloud-url-cache.ts': { resolveCloudUrl: async file => file } }),
  }
  const definitions = new Map()
  const components = new Map()
  let timerId = 0
  const timers = new Set()
  const removalTimers = new Map()
  const context = vm.createContext({
    wx, console: { warn() {} }, Date: clock, Error,
    getCurrentPages: () => controls.pages || [],
    setTimeout(callback, delay) {
      const id = ++timerId
      if (delay === 500 || delay === 900) controls.returnDelay = delay
      if (delay === 6000) {
        removalTimers.set(id, callback)
        return id
      }
      if (delay === 3000 && controls.onWishDeadline) {
        timers.add(id)
        controls.onWishDeadline(() => { if (timers.delete(id)) callback() })
        return id
      }
      if (delay === 250 && controls.compressImage) {
        timers.add(id)
        setImmediate(() => { if (timers.delete(id)) callback() })
        return id
      }
      // The real URL cache settles through controlled SDK responses in these scenarios.
      if (delay < 5000 && !(realCloudUrls && delay === 4000)) {
        timers.add(id)
        queueMicrotask(() => { if (timers.delete(id)) callback() })
      }
      return id
    },
    clearTimeout(id) { timers.delete(id); removalTimers.delete(id) }, setInterval: () => 1, clearInterval() {},
  })
  const modules = new Map()
  function load(file) {
    if (mocks[file]) return mocks[file]
    if (modules.has(file)) return modules.get(file)
    if (!scripts.has(file)) {
      const { outputText } = ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
      })
      scripts.set(file, new vm.Script(`(function(exports, require, Page, Component) {\n${outputText}\n})`, { filename: file }))
    }
    const exports = {}
    modules.set(file, exports)
    scripts.get(file).runInContext(context)(exports,
      id => load(path.join(path.dirname(file), `${id}.ts`)),
      page => definitions.set(file, page),
      component => components.set(file, component))
    return exports
  }
  function mount(route) {
    const file = `${route}.ts`
    load(file)
    const definition = definitions.get(file)
    const page = {
      ...definition,
      route,
      data: structuredClone(definition.data),
      setData(values, rendered) {
        assert.notEqual(this.unloaded, true, 'must not update an unloaded page')
        Object.assign(this.data, values)
        this._syncEmbedded?.()
        rendered?.()
      },
    }
    if (route === 'pages/moments/moments') {
      const embeddedFile = 'subpages/map/components/embedded-map/embedded-map.ts'
      load(embeddedFile)
      const compDef = components.get(embeddedFile)
      const embedded = {
        ...compDef.methods,
        route: 'subpages/map/components/embedded-map/embedded-map',
        properties: Object.fromEntries(Object.entries(compDef.properties).map(([k, v]) => [k, structuredClone(v.value)])),
        data: structuredClone(compDef.data),
        setData(values, rendered) { Object.assign(this.data, values); rendered?.() },
        triggerEvent(name, detail) {
          const events = {
            ready: 'onEmbeddedMapReady', placeselect: 'onEmbeddedMapPlaceSelect',
            openfootprint: 'onEmbeddedMapOpenFootprint', openplace: 'onEmbeddedMapOpenPlace',
            openstory: 'onEmbeddedMapOpenStory', recordvisit: 'onEmbeddedMapRecordVisit', compose: 'onTapCompose',
          }
          if (events[name] && typeof page[events[name]] === 'function') {
            page[events[name]]({ detail })
          }
        },
        _attached: false,
      }
      page.embeddedMap = embedded
      page.selectComponent = selector => selector === '#embedded-map' ? embedded : null
      page._syncEmbedded = () => {
        const prev = { ...embedded.properties }
        embedded.properties.active = page.data.bootState === 'ready' && page.data.viewMode === 'map'
        embedded.properties.themeId = page.data.themeId
        embedded.properties.deletedMoments = page.data.deletedMoments
        embedded.properties.refreshToken = page.data.embeddedMapRefreshToken
        embedded.properties.invalidateToken = page.data.embeddedMapInvalidateToken
        embedded.properties.checkToken = page.data.embeddedMapCheckToken
        embedded.properties.resetToken = page.data.embeddedMapResetToken
        embedded.properties.hideToken = page.data.embeddedMapHideToken
        embedded.properties.restorePlaceId = page.data.embeddedMapRestorePlaceId
        embedded.properties.restoreToken = page.data.embeddedMapRestoreToken
        embedded.properties.mountAttempt = page.data.embeddedMapAttempt
        if (!embedded._attached && page.data.embeddedMapActivated) {
          embedded._attached = true
          compDef.lifetimes.attached.call(embedded)
        } else if (embedded._attached) {
          if (embedded.properties.mountAttempt !== prev.mountAttempt) compDef.observers.mountAttempt.call(embedded, embedded.properties.mountAttempt)
          if (embedded.properties.active !== prev.active) compDef.observers.active.call(embedded, embedded.properties.active)
          if (embedded.properties.resetToken !== prev.resetToken) compDef.observers.resetToken.call(embedded, embedded.properties.resetToken)
          if (embedded.properties.invalidateToken !== prev.invalidateToken) compDef.observers.invalidateToken.call(embedded, embedded.properties.invalidateToken)
          if (embedded.properties.checkToken !== prev.checkToken) compDef.observers.checkToken.call(embedded, embedded.properties.checkToken)
          if (embedded.properties.refreshToken !== prev.refreshToken) compDef.observers.refreshToken.call(embedded, embedded.properties.refreshToken)
          if (embedded.properties.hideToken !== prev.hideToken) compDef.observers.hideToken.call(embedded, embedded.properties.hideToken)
          if (embedded.properties.restoreToken !== prev.restoreToken) compDef.observers.restoreToken.call(embedded, embedded.properties.restoreToken)
        }
      }
    }
    if (route === 'pages/compose/compose') mockComposeExitSheets(page, wx)
    return page
  }
  return {
    calls, uploads, releases, controls, toasts, navigations, authorizations, modals, settings, mediaPicks, pageScrolls, files, storage,
    async expirePhotoRemoval(page) {
      const expire = removalTimers.get(page.removalTimer)
      assert.equal(page.data.undoLabel, '已移除一张照片')
      assert.ok(expire, '应提供 6 秒撤销窗口')
      removalTimers.delete(page.removalTimer)
      expire()
      assert.equal(page.data.undoLabel, '')
      await page.draftSaveQueue
    },
    get session() { return session },
    readDraft: load('services/compose-draft.ts').readComposeDraft,
    waitForDraft: load('services/compose-draft.ts').waitForComposeDraftSave,
    saveDraft: load('pages/compose/compose-draft-writer.ts').saveComposeDraft,
    ...(realCloudUrls && { cloudUrls: load('utils/cloud-url-cache.ts') }),
    restart: () => scenario(disk, clock),
    callOurs: load('services/cloud-api.ts').callOurs,
    updateMoment: load('pages/compose/compose-store.ts').updateMoment,
    prepareAnniversaryDateDraft: load('services/moments-list-state.ts').prepareAnniversaryDateDraft,
    prepareWishFulfillDraft: load('services/moments-list-state.ts').prepareWishFulfillDraft,
    consumeFreshPublishPolaroid: load('services/moments-list-state.ts').consumeFreshPublishPolaroid,
    mount,
    mountComponent(route, props, triggerEvent) {
      const file = `${route}.ts`
      load(file)
      const definition = components.get(file)
      const component = {
        ...definition.methods,
        route,
        properties: props,
        data: { ...structuredClone(definition.data), ...props },
        setData(values) { Object.assign(this.data, values) },
        triggerEvent,
      }
      for (const [keys, observe] of Object.entries(definition.observers)) {
        observe.call(component, ...keys.split(',').map(key => component.data[key.trim()]))
      }
      return component
    },
    async open(options = {}) {
      const form = mount('pages/compose/compose')
      const opening = form.onLoad(options)
      form.onShow()
      await opening
      return form
    },
  }
}

const absent = { ok: true, data: null }
const rejected = { ok: false, error: '已达到媒体数量额度，请联系管理员' }
const transportFailure = () => { throw new Error('network unavailable') }
const actions = calls => calls.map(([action]) => action).filter(action => action !== 'registerUploadIntent')
const content = (form, value) => form.onContentInput({ detail: { value } })
const saved = (payload, id = 'saved-id') => ({ ok: true, data: { ...payload, id, content: payload.content.trim() } })

test('G2-C: recover a mood and seal a photo capsule without a fresh Polaroid marker', async t => {
  const h = scenario()
  const form = await h.open()
  content(form, '写给未来')
  form.onToggleMood()
  form.onPickMood({ currentTarget: { dataset: { key: 'rainy' } } })
  form.onToggleCapsule()
  form.onPickCapsuleDate({ detail: { value: form.data.maxMomentDate } })
  assert.equal(form.data.unlockDate, '', 'today is not a valid opening date')
  assert.equal(form.data.unlockCountdown, '')
  await form.onSubmit()
  assert.equal(h.calls.some(([action]) => action === 'addMoment'), false)
  form.onPickCapsuleDate({ detail: { value: form.data.tomorrowKey } })
  assert.equal(form.data.unlockCountdown, '（还有 1 天）')
  await form.onPickAlbum()
  h.mediaPicks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: '/image.jpg' }] })
  form.onHide()
  await form.draftSaveQueue
  form.onUnload()
  const restarted = h.restart()
  const reopened = await restarted.open()
  t.after(() => reopened.onUnload())
  assert.equal(reopened.data.moodLabel, '小雨')
  assert.equal(reopened.data.capsuleEnabled, true)
  assert.equal(reopened.data.unlockDate, form.data.tomorrowKey)
  reopened.onOpenDraftPreview({ currentTarget: { dataset: {} } })
  const preview = compiledComposeAction(reopened, 'onCloseDraftPreview', undefined, 'bind:close')
  assert.equal(preview.attr.draggable, true)
  assert.ok(composeNodeText(preview).includes('小雨'))
  assert.ok(composeNodeText(preview).includes('封存至 ' + reopened.data.unlockDateLabel))
  reopened.onCloseDraftPreview({ currentTarget: { dataset: { preview: reopened.data.draftPreviewRevision } } })
  assert.equal(reopened.data.textareaFocused, false)
  restarted.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload, 'sealed-photo') : absent
  await reopened.onSubmit()
  assert.equal(reopened.data.saved, true, reopened.data.uploadFailure)
  const [, payload] = restarted.calls.find(([action]) => action === 'addMoment')
  assert.equal(payload.mood, 'rainy')
  assert.equal(payload.unlockDate, form.data.tomorrowKey)
  assert.equal(restarted.consumeFreshPublishPolaroid('sealed-photo'), false)
  assert.equal(restarted.controls.returnDelay, 900)
  assert.equal(restarted.toasts.includes('已保存'), false)
  assert.ok(!visibleComposeText(reopened).includes(reopened.data.unlockDateLabel))
})

test('G2-C: a wish photo publication refreshes a conflicting version and keeps its receipt until manual return', async t => {
  const h = scenario()
  h.controls.verifiedDraftSession = true
  const { token } = h.prepareWishFulfillDraft({ coupleId: h.session.coupleId, wishId: 'wish-one', title: '去海边', version: 4 })
  const form = await h.open({ wishFulfill: token })
  t.after(() => form.onUnload())
  assert.equal(form.data.wishTitle, '去海边')
  assert.equal(form.data.content, '去海边')
  form.onToggleCapsule()
  assert.equal(form.data.capsuleEnabled, false)
  form.onHide()
  await form.draftSaveQueue
  assert.equal(form.hasNewDraft, false)
  await form.onShow()
  await form.onPickAlbum()
  h.mediaPicks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: '/image.jpg' }] })
  await form.draftSaveQueue
  let resolveFulfillment, retryStarted
  const fulfillment = new Promise(resolve => { resolveFulfillment = resolve })
  const retry = new Promise(resolve => { retryStarted = resolve })
  h.controls.onWishDeadline = () => {}
  h.controls.pages = [{ route: 'subpages/wishes/wishes' }, form]
  h.controls.cloud = (action, payload) => {
    if (action === 'addMoment') return saved(payload, 'wish-photo')
    if (action === 'listWishes') return { ok: true, data: { items: [{ id: 'wish-one' }], version: 8, counts: {} } }
    if (action === 'fulfillWish') {
      if (payload.version === 4) return { ok: false, error: '心愿清单版本冲突，请刷新后再试' }
      retryStarted()
      return fulfillment
    }
    return absent
  }
  const submitting = form.onSubmit()
  await retry
  assert.equal(form.data.saved, false)
  assert.deepEqual(h.navigations, [])
  resolveFulfillment({ ok: true, data: { item: { id: 'wish-one' }, version: 9 } })
  await submitting
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(form.data.saved, true, form.data.uploadFailure)
  assert.deepEqual(h.navigations, [])
  assert.equal(form.data.savedPublishId, 'wish-photo')
  const back = compiledComposeAction(form, 'onReturnAfterSave')
  const text = node => typeof node === 'string' ? node : node.children.map(text).join('')
  assert.match(text(renderCompose(form.data)), /终于一起做到了/)
  assert.equal(text(back).trim(), '回到心愿清单')
  assert.notEqual(back.attr.disabled, true)
  await form[back.attr.bindtap]({ currentTarget: { dataset: { recovery: back.attr['data-recovery'] } } })
  assert.deepEqual(h.navigations, ['back'])
  const wishCalls = h.calls.filter(([action]) => ['fulfillWish', 'listWishes'].includes(action))
  assert.deepEqual(wishCalls.map(([action]) => action), ['fulfillWish', 'listWishes', 'fulfillWish'])
  for (const [index, version] of [[0, 4], [2, 8]]) {
    assert.deepEqual(JSON.parse(JSON.stringify(wishCalls[index][1])), { coupleId: h.session.coupleId,
      wishId: 'wish-one', fulfilled: true, momentId: 'wish-photo', fulfilledDate: form.data.momentDate, version })
  }
  assert.equal(h.consumeFreshPublishPolaroid('wish-photo'), true)
  assert.equal(h.consumeFreshPublishPolaroid('wish-photo'), false)
})

test('A6: retry uploads only the failed photo from the same saved draft', async () => {
  const harness = scenario()
  harness.files.add('/second.jpg')
  const form = await harness.open()
  content(form, 'two photos')
  await form.onPickAlbum()
  harness.mediaPicks.at(-1).success({ tempFiles: ['/image.jpg', '/second.jpg'].map(tempFilePath => ({ fileType: 'image', tempFilePath })) })
  await form.draftSaveQueue
  const [firstPhoto, secondPhoto] = harness.readDraft().images
  assert.ok(firstPhoto.startsWith('/data/ours-draft-'))
  let allowSecond = false
  harness.controls.upload = ({ fileID, success, fail }) => {
    if (!allowSecond && harness.uploads.at(-1).filePath === secondPhoto) fail(new Error('offline'))
    else success({ fileID })
  }
  harness.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload) : absent
  await form.onSubmit()
  assert.match(form.data.uploadFailure, /上传图片失败 · 第 2 个文件/)
  assert.equal(harness.uploads.filter(file => file.filePath === firstPhoto).length, 1)
  assert.equal(harness.uploads.filter(file => file.filePath === secondPhoto).length, 3)
  assert.equal(harness.calls.filter(([action]) => action === 'addMoment').length, 0)
  allowSecond = true
  await form.onSubmit()
  assert.equal(form.data.saved, true)
  assert.equal(harness.uploads.filter(file => file.filePath === firstPhoto).length, 1)
  assert.equal(harness.uploads.filter(file => file.filePath === secondPhoto).length, 4)
  const registrations = harness.calls.filter(([action]) => action === 'registerUploadIntent').map(([, payload]) => payload)
  assert.equal(registrations.filter(payload => payload.cloudPaths).length, 1, '旧桩首批已降级')
  assert.equal(registrations.filter(payload => payload.cloudPath).length, 3, '重试只登记尚未上传的照片')
  const committed = harness.calls.find(([action]) => action === 'addMoment')[1]
  assert.deepEqual(committed.images, [harness.uploads[0].fileID, harness.uploads.at(-1).fileID])
})

test('T1:B1 a deleted publish request exits confirmation and only an explicit new draft can create', async () => {
  const h = scenario()
  const form = await h.open()
  const requestId = form.requestId
  content(form, '保留这段文字')
  h.controls.cloud = (action) => {
    if (action === 'addMoment') throw new Error('lost create response')
    return absent
  }
  await form.onSubmit()
  assert.equal(h.readDraft().pendingResult, true)
  h.controls.cloud = action => action === 'getPublishedMoment'
    ? { ok: false, error: '这条回忆已发布，后来被删除', creationDeleted: true } : absent
  await form.onSubmit()
  assert.equal(form.data.pendingResult, false)
  assert.equal(form.data.publishDeleted, true)
  assert.match(form.data.uploadFailure, /后来被删除/)
  assert.equal(h.readDraft().publishDeleted, true)
  const reopened = await h.open()
  const count = h.calls.length
  await reopened.onSubmit()
  assert.equal(h.calls.length, count)
  const newDraft = round194Tap(reopened, 'onStartFromPublishDraft')()
  h.modals.at(-1).success({ confirm: true })
  await newDraft
  assert.notEqual(reopened.requestId, requestId)
  assert.equal(h.readDraft().publishDeleted, false)
  assert.equal(h.readDraft().content, '保留这段文字')
  h.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload) : absent
  await reopened.onSubmit()
  assert.equal(reopened.data.saved, true)
  assert.equal(h.calls.filter(([action]) => action === 'addMoment').at(-1)[1].requestId, reopened.requestId)
})

test('T1:B1 #3 saving the text correction retains different media until a user starts a new draft', async () => {
  const h = scenario()
  const form = await h.open()
  content(form, '修正文字')
  await form.onPickAlbum()
  h.mediaPicks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: '/image.jpg' }] })
  await form.draftSaveQueue
  const requestId = form.requestId
  const published = { id: 'published', authorRole: 'A', content: '原发布文字', tag: 'daily',
    momentDate: form.data.momentDate, images: ['cloud://other-photo'], location: null }
  h.controls.cloud = (action, payload) => {
    if (['getPublishedMoment', 'getMoment'].includes(action)) return { ok: true, data: published }
    if (action === 'compareAndUpdateMomentFields') return saved(payload, published.id)
    return absent
  }
  await form.onSubmit()
  assert.equal(form.data.correctionMediaPending, true)
  assert.equal(h.uploads.length, 0)
  const originalImage = h.readDraft().images[0]
  let navigation
  h.controls.onNavigateTo = options => { navigation = options }
  const opening = round194Tap(form, 'onApplyPublishCorrection')()
  h.modals.at(-1).success({ confirm: true })
  await opening
  form.onHide()
  const edit = await h.open({ id: published.id, correction: requestId })
  edit.getOpenerEventChannel = () => ({ emit: (name, value) => navigation.events[name](value) })
  await edit.onSubmit()
  assert.equal(edit.data.saved, true)
  await form.onShow()
  assert.equal(form.data.saved, false)
  assert.equal(form.data.correctionMediaPending, true)
  assert.equal(h.readDraft().requestId, requestId)
  assert.equal(h.readDraft().images[0], originalImage)
  assert.ok(h.files.has(originalImage))
  const resumed = await h.open()
  const cancelled = round194Tap(resumed, 'onStartFromPublishDraft')()
  h.modals.at(-1).success({ confirm: false })
  await cancelled
  assert.equal(h.readDraft().requestId, requestId)
  const starting = round194Tap(resumed, 'onStartFromPublishDraft')()
  h.modals.at(-1).success({ confirm: true })
  await starting
  assert.notEqual(resumed.requestId, requestId)
  assert.equal(resumed.data.existingMomentId, '')
  assert.equal(h.readDraft().images.length, 1)
  assert.ok(h.files.has(h.readDraft().images[0]))
  assert.equal(h.files.has(originalImage), false)
})

test('T1:B1 #4 a committed replacement is confirmed after eleven minutes and after a process restart', async () => {
  for (const mode of ['same-page', 'same-page-missing', 'restart']) {
    const restart = mode === 'restart'
    let now = Date.now()
    const clock = class extends Date { static now() { return now } }
    const h = scenario(undefined, clock)
    const baseline = { id: 'edit-video', authorRole: 'A', content: '旧文字', tag: 'daily', images: [],
      videos: ['cloud://old-video'], videoCover: 'cloud://old-cover', editVersions: { videoMedia: 'before' } }
    let current = baseline
    h.controls.cloud = (action, payload) => {
      if (action === 'getMoment') return { ok: true, data: current }
      if (action === 'compareAndUpdateMomentFields') {
        current = { ...current, ...payload.videoMedia, content: payload.content, editVersions: { videoMedia: 'after', content: 'after' } }
        throw new Error('lost response')
      }
      return absent
    }
    const form = await h.open({ id: baseline.id })
    h.files.add('/cover.jpg')
    await form.onPickVideo()
    h.mediaPicks.at(-1).success({ tempFiles: [{ fileType: 'video', tempFilePath: '/video.mp4', thumbTempFilePath: '/cover.jpg' }] })
    content(form, '同一次更新的文字')
    await form.onSubmit()
    assert.equal(h.uploads.length, 2)
    assert.equal(form.data.saved, false)
    assert.equal(h.readDraft(baseline.id).content, '同一次更新的文字')
    assert.equal(current.videos[0], h.uploads[1].fileID)
    now += 11 * 60 * 1000
    const retry = restart ? h.restart() : h
    const seen = retry.calls.length
    retry.controls.cloud = (action, payload) => {
      if (action === 'getMoment') return { ok: true, data: current }
      if (action === 'compareAndUpdateMomentFields') {
        assert.equal(payload.videoMedia.videos[0], current.videos[0])
        return { ok: true, data: current }
      }
      return absent
    }
    if (mode !== 'same-page') {
      h.files.delete(h.readDraft(baseline.id).video)
      h.files.delete(h.readDraft(baseline.id).videoCover)
      h.files.delete('/video.mp4')
      h.files.delete('/cover.jpg')
    }
    const resumed = restart ? await retry.open({ id: baseline.id }) : form
    assert.equal(resumed.data.editConflict, false)
    assert.equal(resumed.data.missingDraftMedia, false)
    assert.equal(retry.modals.length, 0)
    await resumed.onSubmit()
    assert.equal(resumed.data.saved, true)
    assert.equal(h.uploads.length, 2)
    if (restart) assert.equal(retry.uploads.length, 0)
    assert.ok(retry.calls.slice(seen).some(([action]) => action === 'getMoment'))
    assert.equal(retry.readDraft(baseline.id), null)
  }
})

async function openVideoEditBeforeLateCommit() {
  const original = scenario()
  const baseline = { id: 'late-video-edit', authorRole: 'A', content: '现有文字', tag: 'daily', images: [],
    videos: ['cloud://original-video'], videoCover: 'cloud://original-cover', editVersions: { videoMedia: 'before' } }
  let sentMedia
  original.controls.cloud = (action, payload) => {
    if (action === 'getMoment') return { ok: true, data: baseline }
    if (action === 'compareAndUpdateMomentFields') {
      sentMedia = structuredClone(payload.videoMedia)
      return transportFailure()
    }
    return absent
  }
  const form = await original.open({ id: baseline.id })
  original.files.add('/cover.jpg')
  await form.onPickVideo()
  original.mediaPicks.at(-1).success({ tempFiles: [{ fileType: 'video', tempFilePath: '/video.mp4', thumbTempFilePath: '/cover.jpg' }] })
  await form.onSubmit()
  assert.equal(form.data.saved, false)
  assert.equal(original.uploads.length, 2)
  assert.deepEqual(sentMedia, { videos: [original.uploads[1].fileID], videoCover: original.uploads[0].fileID })
  const draft = original.readDraft(baseline.id)
  assert.ok(draft.editVideoIntent)
  for (const file of [draft.video, draft.videoCover, '/video.mp4', '/cover.jpg']) original.files.delete(file)

  let current = baseline
  const reads = []
  const retry = original.restart()
  retry.controls.cloud = (action, payload) => {
    if (action === 'getMoment') {
      reads.push(current)
      return { ok: true, data: current }
    }
    if (action === 'compareAndUpdateMomentFields') {
      assert.deepEqual(structuredClone(payload.videoMedia), sentMedia)
      return { ok: true, data: current }
    }
    return absent
  }
  const reopened = await retry.open({ id: baseline.id })
  assert.deepEqual(reads, [baseline])
  assert.equal(reopened.data.video, baseline.videos[0])
  assert.equal(reopened.data.missingDraftMedia, true)
  assert.equal(reopened.data.canPost, true)
  assert.equal(reopened.requestId, draft.requestId)
  return { retry, reopened, draft, baseline, reads, commit() {
    current = { ...baseline, ...sentMedia, editVersions: { videoMedia: 'after' } }
    return current
  } }
}

test('T1:R1 Save recovers the same video edit when its commit arrives after the cold-start read', async () => {
  const { retry, reopened, draft, baseline, reads, commit } = await openVideoEditBeforeLateCommit()
  const committed = commit()
  await reopened.onSubmit()

  assert.deepEqual(reads, [baseline, committed])
  assert.equal(reopened.data.saved, true)
  assert.equal(reopened.data.missingDraftMedia, false)
  assert.equal(reopened.data.video, committed.videos[0])
  assert.equal(reopened.data.videoCover, committed.videoCover)
  assert.equal(reopened.editVideoIntent, draft.editVideoIntent)
  assert.deepEqual(retry.uploads, [])
  assert.equal(retry.calls.some(([action]) => action === 'registerUploadIntent'), false)
  assert.equal(retry.readDraft(baseline.id), null)
})

test('T1:R1 an empty Save check retains the edit intent across another restart, until confirmed skip', async () => {
  const { retry, reopened, draft, baseline, reads } = await openVideoEditBeforeLateCommit()
  await reopened.onSubmit()
  assert.deepEqual(reads, [baseline, baseline])
  assert.equal(reopened.data.saved, false)
  assert.match(reopened.data.uploadFailure, /先确认跳过/)
  assert.equal(retry.readDraft(baseline.id).editVideoIntent, draft.editVideoIntent)
  assert.deepEqual(retry.uploads, [])

  const restarted = retry.restart()
  restarted.controls.cloud = retry.controls.cloud
  const next = await restarted.open({ id: baseline.id })
  assert.equal(next.editVideoIntent, draft.editVideoIntent)
  next.onSkipMissingDraftMedia()
  restarted.modals.at(-1).success({ confirm: false })
  assert.equal(next.editVideoIntent, draft.editVideoIntent)
  next.onSkipMissingDraftMedia()
  restarted.modals.at(-1).success({ confirm: true })
  assert.equal(next.editVideoIntent, '')
  assert.equal(next.data.missingDraftMedia, false)
  assert.equal(next.data.video, baseline.videos[0])
  const readCount = reads.length
  await next.onSubmit()
  assert.equal(next.data.saved, true)
  assert.equal(reads.length, readCount)
  assert.deepEqual(restarted.uploads, [])
})

test('T1:R1 choosing a new video replaces the unavailable selection and its edit intent', async () => {
  const { retry, reopened, draft, baseline } = await openVideoEditBeforeLateCommit()
  await reopened.onPickVideo()
  retry.mediaPicks.at(-1).fail({ errMsg: 'chooseMedia:fail cancel' })
  assert.equal(reopened.editVideoIntent, draft.editVideoIntent)
  assert.equal(reopened.data.missingDraftMedia, true)

  retry.files.add('/replacement.mp4')
  await reopened.onPickVideo()
  retry.mediaPicks.at(-1).success({ tempFiles: [{ fileType: 'video', tempFilePath: '/replacement.mp4' }] })
  await reopened.draftSaveQueue
  assert.ok(reopened.editVideoIntent)
  assert.notEqual(reopened.editVideoIntent, draft.editVideoIntent)
  assert.equal(retry.readDraft(baseline.id).editVideoIntent, reopened.editVideoIntent)
  assert.equal(retry.readDraft(baseline.id).missingMedia, false)
  assert.equal(reopened.data.missingDraftMedia, false)
})

test('T1:B1 #4 persisted uncommitted files are revalidated and a new selection cannot consume their receipt', async () => {
  const h = scenario()
  const base = { id: 'video-edit', authorRole: 'A', content: '现有文字', tag: 'daily', images: [],
    videos: [], videoCover: '' }
  h.controls.cloud = (action) => {
    if (action === 'getMoment') return { ok: true, data: base }
    if (action === 'compareAndUpdateMomentFields') throw new Error('lost response before commit')
    return absent
  }
  const form = await h.open({ id: base.id })
  const pick = async (harness, page) => {
    await page.onPickVideo()
    harness.mediaPicks.at(-1).success({ tempFiles: [{ fileType: 'video', tempFilePath: '/video.mp4' }] })
    await page.draftSaveQueue
  }
  await pick(h, form)
  await form.onSubmit()
  const firstID = h.uploads[0].fileID
  const retry = h.restart()
  retry.controls.cloud = (action, payload) => {
    if (action === 'getMoment') return { ok: true, data: base }
    if (action === 'compareAndUpdateMomentFields') {
      assert.equal(payload.videoMedia.videos[0], firstID)
      return { ok: false, error: '媒体文件无法读取，请重新选择后重试' }
    }
    return absent
  }
  const reopened = await retry.open({ id: base.id })
  await reopened.onSubmit()
  assert.match(reopened.data.uploadFailure, /已失效/)
  assert.equal(retry.uploads.length, 0)
  const priorIntent = reopened.editVideoIntent
  await pick(retry, reopened)
  assert.notEqual(reopened.editVideoIntent, priorIntent)
  retry.controls.cloud = (action, payload) => {
    if (action === 'getMoment') return { ok: true, data: base }
    if (action === 'compareAndUpdateMomentFields') {
      // An older response may acknowledge the request without returning the replacement.
      return { ok: true, data: base }
    }
    return absent
  }
  await reopened.onSubmit()
  assert.equal(retry.uploads.length, 1)
  assert.equal(reopened.data.saved, false)
  assert.match(reopened.data.uploadFailure, /视频保存结果未确认/)
})

test('T1:B1 #8 missing replacement cover restores a video and displays the same cover notice', async () => {
  const h = scenario()
  const moment = { id: 'cover-edit', authorRole: 'A', content: '原回忆', tag: 'daily', images: [], videos: [] }
  h.controls.cloud = action => action === 'getMoment' ? { ok: true, data: moment } : absent
  const form = await h.open({ id: moment.id })
  h.files.add('/cover.jpg')
  await form.onPickVideo()
  h.mediaPicks.at(-1).success({ tempFiles: [{ fileType: 'video', tempFilePath: '/video.mp4', thumbTempFilePath: '/cover.jpg' }] })
  await form.draftSaveQueue
  h.files.delete(h.readDraft(moment.id).videoCover)
  const retry = h.restart()
  retry.controls.cloud = h.controls.cloud
  const reopened = await retry.open({ id: moment.id })
  assert.equal(reopened.data.videoCover, '')
  assert.equal(reopened.data.videoCoverMissing, true)
  assert.equal(reopened.data.missingDraftMedia, false)
  assert.match(reopened.data.video, /\.mp4$/)
  assert.match(fs.readFileSync(path.join(root, 'pages/compose/compose.wxml'), 'utf8'), /videoCoverMissing.*\n\s*<text>视频封面未保存/)
})

test('T1:B1 #12 registration failure identifies the attachment and its form order', async () => {
  const h = scenario()
  h.files.add('/second.jpg')
  const form = await h.open()
  await form.onPickAlbum()
  h.mediaPicks.at(-1).success({ tempFiles: ['/image.jpg', '/second.jpg'].map(tempFilePath => ({ fileType: 'image', tempFilePath })) })
  let registrations = 0
  h.controls.uploadIntent = payload => {
    if (payload.cloudPaths) return { ok: false, error: '上传路径无效' }
    return ++registrations === 2 ? { ok: false, error: 'offline' }
      : { ok: true, data: { cloudPath: payload.cloudPath } }
  }
  await form.onSubmit()
  assert.equal(form.data.uploadFailure, '第 2 张照片登记失败，请重试')
  assert.equal(h.uploads.length, 1)
  assert.equal(h.calls.some(([action]) => action === 'addMoment'), false)
})

for (const mode of ['batch', 'legacy', 'capacity', 'preview capacity', 'partial receipt']) {
  test(`M1-B 九张照片登记回执 ${mode}`, async () => {
    const h = scenario()
    const photos = Array.from({ length: 9 }, (_, i) => `/photo-${i}.jpg`)
    photos.forEach(file => h.files.add(file))
    const form = await h.open()
    await form.onPickAlbum()
    h.mediaPicks.at(-1).success({ tempFiles: photos.map(tempFilePath => ({ fileType: 'image', tempFilePath })) })
    await form.draftSaveQueue
    const withPreviews = mode === 'batch' || mode === 'preview capacity'
    if (withPreviews) {
      h.controls.getImageInfo = ({ src, success }) => {
        const width = src.startsWith('/compressed-') ? 500 : 1500
        success({ width, height: width })
      }
      h.controls.compressImage = ({ src, success }) => {
        const tempFilePath = `/compressed-${path.basename(src)}`
        h.files.add(tempFilePath)
        success({ tempFilePath })
      }
    }
    const registered = new Set()
    h.controls.makeCloudFileId = cloudPath => {
      assert.ok(registered.has(cloudPath), '先确认登记，再开始上传')
      return `cloud://fixture/${cloudPath}`
    }
    h.controls.uploadIntent = ({ cloudPaths, cloudPath }) => {
      if (cloudPaths) {
        assert.equal(h.uploads.length, 0)
        if (mode === 'legacy') return { ok: false, error: '上传路径无效' }
        if (mode === 'capacity' || (mode === 'preview capacity' && cloudPaths.length > 9)) {
          return { ok: false, error: '媒体清理队列已满，请清理后重试' }
        }
        if (mode === 'partial receipt') return { ok: true, data: { cloudPaths: cloudPaths.slice(1) } }
        cloudPaths.forEach(id => registered.add(id))
        return { ok: true, data: { cloudPaths: [...cloudPaths].reverse() } }
      }
      assert.equal(mode, 'legacy')
      assert.ok(cloudPath)
      registered.add(cloudPath)
      return { ok: true, data: { cloudPath } }
    }
    h.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload) : absent
    await form.onSubmit()
    const registrations = h.calls.filter(([action]) => action === 'registerUploadIntent').map(([, payload]) => payload)
    const batches = registrations.filter(payload => payload.cloudPaths)
    assert.deepEqual(batches.map(payload => payload.cloudPaths.length),
      mode === 'preview capacity' ? [18, 9] : [withPreviews ? 18 : 9])
    assert.ok(batches.every(payload => payload.coupleId === h.session.coupleId))
    assert.equal(registrations.filter(payload => payload.cloudPath).length, mode === 'legacy' ? 9 : 0)
    if (mode === 'capacity' || mode === 'partial receipt') {
      assert.match(form.data.uploadFailure, mode === 'capacity' ? /媒体清理队列已满/ : /登记结果未确认/)
      assert.equal(h.uploads.length, 0)
      assert.equal(h.calls.some(([action]) => action === 'addMoment'), false)
      assert.equal(h.readDraft().images.length, 9)
    } else {
      assert.equal(form.data.saved, true, form.data.uploadFailure)
      const committed = h.calls.find(([action]) => action === 'addMoment')[1]
      assert.equal(committed.images.length, 9)
      assert.equal(registered.size, mode === 'batch' ? 18 : 9)
      assert.equal(h.uploads.length, registered.size)
      assert.equal(committed.imagePreviews?.length || 0, mode === 'batch' ? 9 : 0)
      assert.deepEqual(committed.images, h.uploads.filter(item => !item.filePath.startsWith('/compressed-')).map(item => item.fileID))
      assert.ok([...h.files].every(file => !file.startsWith('/compressed-')), '预览临时文件已清理')
    }
  })
}

test('T1:B1 #6 an unscoped legacy draft stays in place until an explicit import', async () => {
  const h = scenario()
  const key = 'OURS_COMPOSE_DRAFT'
  h.storage.set(key, { content: '旧稿文字', tag: 'travel' })
  const first = await h.open()
  assert.equal(first.data.content, '')
  assert.equal(first.data.legacyDraftAvailable, true)
  const cancelling = first.onImportLegacyDraft()
  h.modals.at(-1).success({ confirm: false })
  await cancelling
  assert.equal(h.storage.get(key).content, '旧稿文字')
  assert.equal(h.readDraft(), null)
  h.session.openid = 'another-user'
  h.session.coupleId = 'another-space'
  const second = await h.open()
  assert.equal(second.data.content, '')
  const importing = second.onImportLegacyDraft()
  h.modals.at(-1).success({ confirm: true })
  await importing
  assert.equal(second.data.content, '旧稿文字')
  assert.equal(h.readDraft().tagSelected, 'travel')
  assert.equal(h.storage.has(key), false)
  assert.equal(h.storage.has('OURS_DRAFT_V2_space_A_new'), false)
})

test('T1:B1 #9 a confirmed fresh draft cleans the known replaced directory only after a successful save', async () => {
  const h = scenario()
  const before = await h.open()
  content(before, '旧文字')
  await before.onPickAlbum()
  h.mediaPicks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: '/image.jpg' }] })
  await before.draftSaveQueue
  const oldImage = h.readDraft().images[0]
  const reopened = h.restart()
  let failReads = true
  reopened.controls.beforeStorageRead = key => {
    if (failReads && key.startsWith('OURS_DRAFT_V2_')) throw new Error('read unavailable')
  }
  const form = await reopened.open()
  assert.equal(form.data.draftReadFailed, true)
  const starting = form.onStartNewDraft()
  reopened.modals.at(-1).success({ confirm: true })
  await starting
  assert.equal(form.data.draftReadFailed, false)
  failReads = false
  reopened.controls.rejectDraftWrite = true
  content(form, '新文字')
  await assert.rejects(form.saveDraft(), /storage unavailable/)
  assert.ok(h.files.has(oldImage))
  assert.equal(h.readDraft().content, '旧文字')
  reopened.controls.rejectDraftWrite = false
  await form.onPickAlbum()
  reopened.mediaPicks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: '/image.jpg' }] })
  await form.draftSaveQueue
  assert.equal(h.readDraft().content, '新文字')
  assert.ok(h.files.has(h.readDraft().images[0]))
  assert.equal(h.files.has(oldImage), false)
})

test('A5: re-recording preserves the saved voice until the user chooses the replacement', async () => {
  const harness = scenario()
  harness.files.add('/original.mp3')
  harness.files.add('/candidate.mp3')
  const form = await harness.open()
  async function record(tempFilePath, duration) {
    await form.onToggleRecord()
    harness.authorizations.at(-1).success()
    harness.controls.started()
    await form.onToggleRecord()
    harness.controls.stopped({ tempFilePath, duration })
    await new Promise(resolve => setImmediate(resolve))
    await form.draftSaveQueue
  }
  await record('/original.mp3', 2900)
  assert.equal(harness.readDraft().voice.duration, 3)
  await record('/candidate.mp3', 4100)
  assert.equal(form.data.voiceCandidate.duration, 4)
  assert.equal(harness.readDraft().voice.duration, 3)
  assert.equal(harness.readDraft().voiceCandidate.duration, 4)
  await form.onToggleVoicePreview()
  assert.equal(harness.controls.playedAudio, '/original.mp3')
  await form.onToggleVoicePreview({ currentTarget: { dataset: { source: 'candidate' } } })
  assert.equal(harness.controls.playedAudio, '/candidate.mp3')
  assert.equal(form.data.voicePlaying, true)
  await form.onSubmit()
  assert.match(harness.toasts.at(-1), /确认是否替换/)
  form.onDiscardVoiceCandidate()
  await form.draftSaveQueue
  assert.equal(harness.readDraft().voice.duration, 3)
  assert.equal(harness.readDraft().voiceCandidate, null)
  await record('/candidate.mp3', 4100)
  await form.onCancel()
  const reopened = await harness.restart().open()
  assert.equal(reopened.data.voice.duration, 3)
  assert.equal(reopened.data.voiceCandidate.duration, 4)
  reopened.onConfirmVoiceCandidate()
  await reopened.draftSaveQueue
  assert.equal(reopened.data.voiceCandidate, null)
  assert.equal(harness.readDraft().voice.duration, 4)
})

test('A3: a confirmed publish opens a correction on the original record and retires the source draft after saving', async () => {
  const harness = scenario()
  const published = { id: 'published', authorRole: 'A', content: '原发布文字', tag: 'daily', images: [] }
  const requestId = 'publish-correction-a3'
  await harness.saveDraft({ requestId, existingMomentId: published.id, content: '修正后的文字', tagSelected: 'daily',
    momentDate: new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10), locationFull: null,
    images: [], livePhotos: [], video: '', videoCover: '', voice: null })
  harness.controls.cloud = (action, payload) => action === 'getMoment' ? { ok: true, data: published }
    : action === 'compareAndUpdateMomentFields' ? saved(payload, published.id) : absent
  const source = await harness.open()
  const opening = round194Tap(source, 'onApplyPublishCorrection')()
  harness.modals.at(-1).success({ confirm: true })
  await opening
  assert.match(harness.navigations.at(-1), /compose\?id=published&correction=publish-correction-a3$/)
  const edit = await harness.open({ id: published.id, correction: requestId })
  assert.equal(edit.data.content, '修正后的文字')
  assert.equal(harness.readDraft().existingMomentId, published.id)
  await edit.onSubmit()
  assert.equal(edit.data.saved, true)
  assert.equal(harness.readDraft(), null)
  assert.equal(harness.calls.filter(([action]) => action === 'addMoment').length, 0)
  const [, patch] = harness.calls.find(([action]) => action === 'compareAndUpdateMomentFields')
  assert.equal(patch.momentId, published.id)
  assert.equal(patch.content, '修正后的文字')
  assert.equal(patch.baseline.fields.content, published.content)
})

test('A4: published photo and video changes are restored, uploaded and retried on the same record', async () => {
  const harness = scenario()
  harness.files.add('/poster.jpg')
  const photos = ['cloud://photo-a', 'cloud://photo-b', 'cloud://photo-c']
  const original = { id: 'media-record', authorRole: 'A', content: '回忆原文', tag: 'daily', images: photos,
    videos: ['cloud://original-video'], videoCover: 'cloud://original-cover' }
  let loseWrite = true
  harness.controls.cloud = (action, payload) => {
    if (action === 'getMoment') return { ok: true, data: original }
    if (action === 'compareAndUpdateMomentFields') {
      if (loseWrite) throw new Error('receipt lost')
      return { ok: true, data: { ...original, images: payload.images, ...payload.videoMedia } }
    }
    return absent
  }
  const form = await harness.open({ id: original.id })
  form.onStepImage({ currentTarget: { dataset: { index: 2, step: -1, src: photos[2], neighbor: photos[1] } } })
  form.onRemoveImage({ currentTarget: { dataset: { index: 0, src: form.data.images[0] } } })
  await form.onPickVideo()
  harness.mediaPicks.at(-1).success({ tempFiles: [{ fileType: 'video', tempFilePath: '/video.mp4', thumbTempFilePath: '/poster.jpg' }] })
  await form.draftSaveQueue
  await harness.expirePhotoRemoval(form)
  const reopened = await harness.open({ id: original.id })
  assert.deepEqual([...reopened.data.images], [photos[2], photos[1]])
  assert.match(reopened.data.video, /^\/data\/ours-draft-/)
  await reopened.onSubmit()
  assert.equal(reopened.data.saved, false)
  assert.equal(harness.uploads.length, 2)
  loseWrite = false
  await reopened.onSubmit()
  assert.equal(reopened.data.saved, true)
  assert.equal(harness.uploads.length, 2, 'retry after an unknown result reuses both cloud files')
  const edits = harness.calls.filter(([action]) => action === 'compareAndUpdateMomentFields').map(([, payload]) => payload)
  assert.equal(edits.length, 3)
  assert.deepEqual(edits[2], edits[0])
  assert.deepEqual(edits[2].baseline.fields.images, photos)
  assert.deepEqual(edits[2].images, [photos[2], photos[1]])
  assert.equal(edits[2].videoMedia.videoCover, harness.uploads[0].fileID)
  assert.equal(edits[2].videoMedia.videos[0], harness.uploads[1].fileID)
  assert.equal(harness.readDraft(original.id), null)
})

test('A6: delayed compression cancellation keeps the draft and sends no write', async () => {
  const harness = scenario()
  let completeCompression
  harness.controls.compress = options => { completeCompression = options.success }
  const form = await harness.open()
  await form.onPickVideo()
  harness.mediaPicks.at(-1).success({ tempFiles: [{ fileType: 'video', tempFilePath: '/video.mp4' }] })
  await form.draftSaveQueue
  const submission = form.onSubmit()
  await new Promise(resolve => setImmediate(resolve))
  assert.match(form.data.uploadHint, /压缩视频/)
  tapComposeUploadCancel(form)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(form.data.cancelDelayed, true)
  assert.equal(form.data.posting, true)
  completeCompression({ tempFilePath: '/compressed.mp4' })
  await submission
  assert.equal(form.data.cancelDelayed, false)
  assert.equal(form.data.posting, false)
  assert.equal(harness.readDraft().requestId, form.requestId)
  assert.equal(harness.uploads.length, 0)
  assert.equal(harness.calls.some(([action]) => action === 'addMoment'), false)
})

function compileTemplates(routes) {
  const devTools = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
  const bundled = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }[process.platform]
  const compiler = process.env.WXML_COMPILER || (fs.existsSync(devTools)
    ? devTools : require.resolve(`miniprogram-compiler/bin/${bundled}`))
  if (process.platform !== 'win32' && !(fs.statSync(compiler).mode & 0o100)) {
    fs.chmodSync(compiler, (fs.statSync(compiler).mode & 0o777) | 0o100)
  }
  const templates = routes.map(route => `${route}.wxml`)
  const view = vm.createContext({ window: {}, console })
  vm.runInContext(execFileSync(compiler, ['-d', '-cc', '0', ...templates], { cwd: root, encoding: 'utf8' }), view)
  return new Map(routes.map((route, index) => [route, view.$gwx(templates[index])]))
}

for (const embedded of [false, true]) {
  const name = embedded ? '第334轮：从回忆足迹写到访并返回原站' : '第333轮：同名地点的到访草稿、保存重试和原站回程'
  test(name, t => verifyFootprintVisit(t, embedded))
  test(`第458轮 ${embedded ? '回忆足迹' : '独立足迹'}：地图打开期间暂停保存，取消或失败后继续编辑`,
    t => verifyFootprintVisit(t, embedded, true))
}

async function verifyFootprintVisit(t, embedded, checkLocationOpening = false) {
  const { loadCloud, post } = require('./verify-map-boundaries.cjs')
  const mapRoute = embedded ? 'pages/moments/moments' : 'subpages/map/map'
  const embeddedRoute = 'subpages/map/components/embedded-map/embedded-map'
  const detailRoute = 'pages/moment-detail/moment-detail'
  const render = compileTemplates(embedded ? [mapRoute, embeddedRoute, composeRoute, detailRoute] : [mapRoute, composeRoute, detailRoute])
  const nodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : []
  const text = node => typeof node === 'string' ? node : node.children.map(text).join('')
  const renderTarget = page => render.get(page.route)(page.route === embeddedRoute ? { ...page.properties, ...page.data } : page.data)
  const find = (page, binding, name) => nodes(renderTarget(page)).find(node => node.attr?.[binding] === name)
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const dispatch = (page, action) => page[action.attr.bindtap]({ currentTarget: { dataset: {
    id: action.attr['data-id'], mode: action.attr['data-mode'], placeId: action.attr['data-place-id'],
    placeEntryRevision: action.attr['data-place-entry-revision'],
    placeActionRevision: action.attr['data-place-action-revision'], recovery: action.attr['data-recovery'],
    retryMode: action.attr['data-retry-mode'], retryBootState: action.attr['data-retry-boot-state'],
    retryRevision: action.attr['data-retry-revision'], locationRevision: action.attr['data-location-revision'],
  } } })
  const tap = (page, name) => {
    const action = find(page, 'bindtap', name)
    assert.ok(action, `${name}: ${JSON.stringify({ error: page.data.editError, loading: page.data.draftLoading, readFailed: page.data.draftReadFailed, changed: page.data.draftAccountChanged })}`)
    assert.notEqual(action.attr.disabled, true)
    return name === exitBinding ? chooseComposeExit(page, action) : dispatch(page, action)
  }
  const station = { name: '河岸花园', address: '测试东路', latitude: 31.22, longitude: 121.48 }
  const sameName = { ...station, address: '测试西路', latitude: 31.11 }
  const sameStation = { ...station, address: '测试东路新地址', latitude: 31.22001 }
  const stationId = '31.2200,121.4800'
  const month = '2024-11'
  const modes = checkLocationOpening ? ['changed-place'] : embedded
    ? ['save', 'cancel', 'retry', 'changed-place', 'removed-place', 'switched-space', 'switched-account', 'background', 'navigation-retry', 'refresh-retry']
    : ['cancel', 'retry', 'cross-month', 'changed-place', 'same-station', 'switched-space', 'background']
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [Clock.now()])) }
    static now() { return Date.parse('2025-11-30T16:05:00Z') }
  }
  for (const mode of modes) {
    await t.test(mode, async () => {
      const rows = [station, sameName].map((location, i) => post(`station-${i}`, location.latitude, location.longitude, {
        location, momentDate: `${month}-18`, sortAt: Date.parse(`${month}-18T12:00:00Z`),
      }))
      const cloud = loadCloud(rows)
      const h = scenario(undefined, Clock)
      h.session.openid = 'owner'
      Object.assign(h.session.couple, { id: 'space', startDate: '2020-01-01' })
      h.session.couple.memberA.openid = h.session.openid
      h.controls.verifiedDraftSession = true
      h.controls.cloud = (action, payload) => cloud.invoke(action, payload)
      const previous = await h.open()
      content(previous, '先前尚未完稿')
      await previous.draftSaveQueue
      previous.onHide()
      previous.onUnload()
      const map = h.mount(mapRoute)
      map.onLoad?.({ month })
      await map.onShow()
      const requests = []
      h.controls.onNavigateTo = request => requests.push(request)
      const embeddedMap = embedded ? map.embeddedMap : map
      if (embedded) {
        const mapTab = find(map, 'data-mode', 'map')
        assert.ok(mapTab)
        dispatch(map, mapTab)
        await flush()
        const stationChip = id => nodes(renderTarget(embeddedMap)).find(node =>
          node.attr?.bindtap === 'onTapMapPlace' && node.attr['data-id'] === id)
        dispatch(embeddedMap, stationChip('31.1100,121.4800'))
        const stale = find(embeddedMap, 'bindtap', 'onRecordMapVisit')
        dispatch(embeddedMap, stationChip(stationId))
        dispatch(embeddedMap, stale)
        assert.equal(requests.length, 0, '旧同名站按钮不能打开当前站的草稿')
        const action = find(embeddedMap, 'bindtap', 'onRecordMapVisit')
        assert.equal(action.attr['data-place-id'], stationId)
        assert.equal(action.children.join(''), '记一次到访')
        tap(embeddedMap, 'onRecordMapVisit')
        tap(embeddedMap, 'onRecordMapVisit')
        assert.equal(requests.length, 1)
        if (mode === 'navigation-retry') {
          const failure = { errMsg: 'navigateTo:fail webview count limit exceed' }
          requests[0].fail(failure)
          requests[0].complete?.(failure)
          assert.equal(h.toasts.filter(title => /未能打开/.test(title)).length, 1)
          const failedOptions = Object.fromEntries(new URL(requests[0].url, 'https://ours.test').searchParams)
          const failedForm = await h.open(failedOptions)
          assert.match(failedForm.data.editError, /本站入口已失效/)
          failedForm.onUnload()
          tap(embeddedMap, 'onRecordMapVisit')
          assert.equal(requests.length, 2)
        }
      } else {
        map.selectPlace(stationId)
        const menu = find(map, 'catchtap', 'onOpenStationMenu')
        assert.ok(menu)
        map[menu.attr.catchtap]({ currentTarget: { dataset: { placeActionRevision: menu.attr['data-place-action-revision'] } } })
        tap(map, 'onTapCompose')
      }
      const options = Object.fromEntries(new URL(h.navigations.at(-1), 'https://ours.test').searchParams)
      assert.ok(options.footprintVisit)
      map.onHide()
      if (mode === 'switched-space') h.controls.changeSession({ coupleId: 'different-space' })
      if (mode === 'switched-account') h.controls.changeSession({ openid: 'partner', role: 'B' })
      const form = await h.open(options)
      if (mode === 'switched-space' || mode === 'switched-account') {
        assert.match(form.data.editError, /本站入口已失效/)
        assert.equal(form.data.locationFull, null)
        assert.equal(rows.length, 2)
        return
      }
      h.controls.pages = [map, form]
      let returned
      h.controls.onNavigateBack = () => {
        assert.equal(h.controls.pages.pop(), form)
        form.onHide()
        form.onUnload()
        returned = map.onShow()
        return returned
      }
      const expectedDate = embedded ? '2025-12-01' : `${month}-01`
      assert.deepEqual(structuredClone(form.data.locationFull), station)
      assert.equal(form.data.momentDate, expectedDate)
      assert.equal(form.data.content, '')
      assert.equal(h.readDraft().content, '先前尚未完稿')
      h.controls.onChooseLocation = () => assert.fail('预填地点不应要求系统定位')
      if (mode === 'cancel') {
        await tap(form, exitBinding)
        await form.draftSaveQueue
        assert.equal(h.readDraft('', undefined, form.draftId), null)
      } else {
        let body = `本次到访 ${mode}`
        content(form, body)
        if (checkLocationOpening) {
          const picks = []
          h.controls.onChooseLocation = options => picks.push(options)
          const footerPlace = () => nodes(render.get(composeRoute)(form.data)).find(node =>
            node.attr?.bindtap === 'onPickLocation')
          const actionName = embedded ? 'onSubmit' : exitBinding
          const staleSave = find(form, 'bindtap', actionName)
          const before = h.navigations.length
          assert.equal(staleSave.attr.disabled, false)
          assert.match(text(footerPlace()), /河岸花园.*测试东路/)
          dispatch(form, footerPlace())
          assert.equal(picks.length, 1)
          assert.deepEqual([picks[0].latitude, picks[0].longitude], [station.latitude, station.longitude])
          const disabledWhileOpening = find(form, 'bindtap', actionName).attr.disabled
          await (embedded ? dispatch(form, staleSave) : chooseComposeExit(form, staleSave))
          const writes = h.calls.filter(([action]) => action === 'addMoment').length
          const exits = h.navigations.length - before
          t.diagnostic(`${actionName}：打开地图时禁用=${disabledWhileOpening}，发布写入=${writes}，退出导航=${exits}`)
          assert.deepEqual({ writes, exits, disabledWhileOpening }, { writes: 0, exits: 0, disabledWhileOpening: true })

          form.onHide()
          await form.onShow()
          assert.equal(find(form, 'bindtap', actionName).attr.disabled, true)
          picks[0].fail(locationCancelled)
          assert.deepEqual(h.toasts, [])
          assert.match(text(footerPlace()), /河岸花园.*测试东路/)
          assert.equal(find(form, 'bindinput', 'onContentInput').attr.value, body)
          assert.equal(find(form, 'bindtap', actionName).attr.disabled, false)

          dispatch(form, footerPlace())
          form.onHide()
          picks[1].fail(locationFailure)
          await form.onShow()
          assert.deepEqual(h.toasts, ['地点选择失败，请重试'])
          const editor = find(form, 'bindinput', 'onContentInput')
          assert.equal(editor.attr.value, body)
          assert.equal(editor.attr.disabled, false)
          assert.deepEqual(structuredClone(form.data.locationFull), station)
          assert.deepEqual([picks[1].latitude, picks[1].longitude], [station.latitude, station.longitude])
          body += '，回来补完正文'
          form[editor.attr.bindinput]({ detail: { value: body }, currentTarget: { dataset: { recovery: editor.attr['data-recovery'] } } })
          assert.equal(find(form, 'bindinput', 'onContentInput').attr.value, body)
        }
        if (mode === 'cross-month') {
          const picker = find(form, 'bindchange', 'onPickMomentDate')
          assert.ok(picker)
          form[picker.attr.bindchange]({ detail: { value: '2024-12-02' } })
        }
        const expectedLocation = mode === 'changed-place' ? sameName : mode === 'same-station' ? sameStation
          : mode === 'removed-place' ? null : station
        if (expectedLocation !== station) {
          if (expectedLocation) {
            h.controls.onChooseLocation = options => options.success(expectedLocation)
            tap(form, 'onPickLocation')
          } else tap(form, 'onClearLocation')
          assert.deepEqual(structuredClone(form.data.locationFull), expectedLocation)
        }
        const requestId = form.requestId
        if (mode === 'retry') {
          h.controls.cloud = (action, payload) => action === 'addMoment'
            ? { ok: false, error: '已达到动态数量额度，请联系管理员' } : cloud.invoke(action, payload)
          await tap(form, 'onSubmit')
          assert.equal(rows.length, 2)
          assert.equal(h.controls.pages.at(-1), form)
          const draft = h.readDraft('', undefined, form.draftId)
          assert.deepEqual(structuredClone(draft.locationFull), station)
          assert.equal(draft.content, '本次到访 retry')
          assert.equal(draft.requestId, requestId)
          h.controls.cloud = (action, payload) => cloud.invoke(action, payload)
        }
        if (mode === 'background') {
          h.controls.cloud = (action, payload) => {
            if (action === 'addMoment') form.onHide()
            return cloud.invoke(action, payload)
          }
        }
        if (mode === 'refresh-retry') {
          h.controls.cloud = (action, payload) => action === 'listMapPlaces'
            ? { ok: false, error: '合成足迹网络故障' } : cloud.invoke(action, payload)
        }
        const beforeSave = h.navigations.length
        await tap(form, 'onSubmit')
        await flush()
        if (mode === 'background') await form.onShow()
        assert.equal(rows.length, 3)
        const published = rows.at(-1)
        assert.equal(published.content, body)
        assert.deepEqual(published.location, expectedLocation)
        assert.equal(published.momentDate, mode === 'cross-month' ? '2024-12-02' : expectedDate)
        assert.deepEqual(h.calls.filter(([action]) => action === 'addMoment').map(([, payload]) => payload.requestId),
          mode === 'retry' ? [requestId, requestId] : [requestId])
        const view = () => find(form, 'bindtap', 'onViewSavedPublish')
        const back = () => find(form, 'bindtap', 'onReturnAfterSave')
        if (mode === 'retry' || mode === 'changed-place') {
          t.diagnostic(`${mapRoute} ${mode}：新增=${rows.length - 2}，自动返回=${h.navigations.length - beforeSave}，查看入口=${Number(!!view())}`)
        }
        assert.equal(h.navigations.length, beforeSave, '发布成功后等待用户选择')
        assert.equal(h.controls.pages.at(-1), form)
        assert.equal(view()?.tag, 'wx-button')
        assert.equal(text(view()), '查看这条回忆')
        assert.equal(text(back()).trim(), '返回本站')
        assert.equal(find(form, 'bindtap', 'onContinueAfterPublish'), undefined)
        const receipt = text(render.get(composeRoute)(form.data))
        assert.ok(receipt.includes(`回忆日期 · ${published.momentDate}`))
        assert.equal(receipt.includes('地点已更改，这条回忆不会显示在本站。'), mode === 'changed-place')
        assert.equal(receipt.includes('已移除地点，这条回忆不会计入足迹。'), mode === 'removed-place')
        if (mode === 'cross-month') assert.ok(receipt.includes('已保存至 2024-12 足迹'))
        assert.equal(h.readDraft('', undefined, form.draftId), null)

        if (mode === 'retry' || mode === 'changed-place' || mode === 'cross-month') {
          const readsBeforeView = h.calls.filter(([action]) => action === 'listMapPlaces').length
          if (mode === 'retry') {
            await tap(form, 'onViewSavedPublish')
            dispatch(form, view())
            dispatch(form, back())
            assert.equal(h.navigations.length, beforeSave + 1)
            assert.equal(back().attr.disabled, true)
            requests.at(-1).complete({ errMsg: 'navigateTo:fail synthetic stack limit' })
            assert.equal(h.toasts.at(-1), '无法打开回忆，请重试')
            assert.equal(view().attr.disabled, false)
          }
          await tap(form, 'onViewSavedPublish')
          const request = requests.at(-1)
          assert.equal(request.url, `/${detailRoute}?id=${encodeURIComponent(published._id)}`)
          request.success({ errMsg: 'navigateTo:ok' })
          form.onHide()
          const detail = h.mount(detailRoute)
          h.controls.pages.push(detail)
          await detail.onLoad(Object.fromEntries(new URL(request.url, 'https://ours.test').searchParams))
          assert.equal(detail.data.item?.id, published._id)
          assert.ok(text(render.get(detailRoute)(detail.data)).includes(published.content))
          detail.onHide()
          detail.onUnload()
          h.controls.pages.pop()
          await form.onShow()
          assert.equal(view().attr.disabled, false)
          assert.equal(h.calls.filter(([action]) => action === 'listMapPlaces').length, readsBeforeView)
        }
        if (mode === 'retry') {
          h.controls.beforeNavigateBack = () => { throw new Error('synthetic return failure') }
          await tap(form, 'onReturnAfterSave')
          assert.equal(text(back()).trim(), '重试返回本站')
          assert.equal(h.controls.pages.at(-1), form)
          delete h.controls.beforeNavigateBack
        }
        await tap(form, 'onReturnAfterSave')
        assert.equal(rows.length, 3, '查看与返回只导航，不重复写入')
      }
      await returned
      await flush()
      assert.equal(h.navigations.at(-1), 'back')
      if (mode === 'refresh-retry') {
        assert.match(embeddedMap.data.loadError, /合成足迹网络故障/)
        assert.equal(embeddedMap.data.selectedMapPlaceId, stationId)
        assert.equal(embeddedMap.data.selectedMapPlace.momentCount, 1)
        assert.ok(find(embeddedMap, 'bindtap', 'onRecordMapVisit').attr.disabled)
        h.controls.cloud = (action, payload) => cloud.invoke(action, payload)
        tap(embeddedMap, 'onRetryMap')
        await flush()
        assert.equal(embeddedMap.data.loadError, '')
        assert.equal(rows.length, 3, '足迹重试只重读，不重复写入')
      }
      const count = ['save', 'retry', 'same-station', 'background', 'navigation-retry', 'refresh-retry'].includes(mode) ? 2 : 1
      if (embedded) {
        assert.equal(map.data.viewMode, 'map')
        assert.equal(embeddedMap.data.selectedMapPlaceId, stationId)
        assert.equal(embeddedMap.data.mapOverview, false)
        assert.equal(embeddedMap.data.selectedMapPlace.momentCount, count)
        const latest = find(embeddedMap, 'data-id', rows.at(-1)._id)
        if (count === 2) assert.equal(latest.attr.bindtap, 'onTapMapStory')
      } else {
        assert.equal(map.data.selectedPlaceId, stationId)
        assert.equal(map.data.monthKey, month)
        assert.equal(map.data.selectedPlace.momentCount, count)
        assert.equal(map.data.selectedPlace.latestMomentId, 'station-0', '原站仍按回忆日期显示 11 月 18 日的较新记录')
      }
      assert.equal(embeddedMap.data.places.find(place => place.id === '31.1100,121.4800')?.momentCount, mode === 'changed-place' ? 2 : 1)
      assert.equal(h.readDraft().content, '先前尚未完稿')
      assert.equal(h.toasts.includes('已保存至 2024-12 足迹'), mode === 'cross-month')
      assert.equal(h.toasts.includes('已保存，地点已更改'), mode === 'changed-place' || mode === 'removed-place')
    })
  }
}

test('第360轮：详情编译入口预填可靠地点，保留草稿并返回原回忆', async t => {
  const { loadCloud, post } = require('./verify-map-boundaries.cjs')
  const detailRoute = 'pages/moment-detail/moment-detail'
  const templates = compileTemplates([detailRoute, composeRoute])
  const nodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : []
  const text = node => typeof node === 'string' ? node : node.children.map(text).join('')
  const find = (page, handler) => nodes(templates.get(page.route)(page.data)).find(node => node.attr?.bindtap === handler)
  const tap = (page, node) => {
    assert.ok(node)
    return page[node.attr.bindtap]({ currentTarget: { dataset: Object.fromEntries(
      Object.entries(node.attr).filter(([key]) => key.startsWith('data-')).map(([key, value]) => [
        key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value,
      ]),
    ) } })
  }
  const location = { name: '合成湖畔', address: '合成东路', latitude: 31.220123, longitude: 121.480321 }
  const cases = [
    ['地点名和坐标', { ...location, address: '' }, true],
    ['地址和旧字符串坐标', { ...location, name: '', latitude: '0', longitude: '121.480321' }, true],
    ['只有地点名', { name: location.name }, false],
    ['只有地址', { address: location.address }, false],
    ['只有坐标', { ...location, name: '  ', address: '' }, false],
    ['坐标缺失', { ...location, latitude: null }, false],
    ['坐标为空', { ...location, longitude: '  ' }, false],
    ['坐标超范围', { ...location, latitude: 91 }, false],
    ['非法坐标', { ...location, longitude: '合成东经' }, false],
    ['只有地点键', null, false, { locationKey: '31.2201,121.4803' }],
    ['系统回忆', location, false, { kind: 'system' }],
  ]
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [Clock.now()])) }
    static now() { return Date.parse('2025-11-30T16:05:00Z') }
  }
  const setup = (sourceLocation = location, fields = {}) => {
    const date = '2024-10-12'
    const source = post('source', 0, 0, { location: sourceLocation, authorRole: 'B', authorOpenid: 'partner',
      content: '原回忆完整正文', tag: 'travel', images: [], sortAt: Date.parse(`${date}T12:00:00Z`), ...fields })
    const next = post('next', 31.1, 121.48, { authorRole: 'A', authorOpenid: 'owner', content: '下一条正文',
      images: [], momentDate: '2024-10-13', sortAt: Date.parse('2024-10-13T12:00:00Z') })
    const rows = [source, next]
    const cloud = loadCloud(rows, [], { memberB: { openid: 'partner' } })
    const h = scenario(undefined, Clock, { realCloudUrls: true })
    h.session.openid = 'owner'
    Object.assign(h.session.couple, { id: 'space', startDate: '2020-01-01' })
    h.session.couple.memberA.openid = h.session.openid
    h.controls.verifiedDraftSession = true
    h.controls.cloud = (action, payload) => cloud.invoke(action, payload)
    h.controls.onChooseLocation = () => assert.fail('预填地点无需唤起定位')
    return { h, rows, source, cloud }
  }
  const openDetail = async h => {
    const detail = h.mount(detailRoute)
    h.controls.pages = [detail]
    await detail.onLoad({ id: 'source' })
    assert.equal(detail.data.item?.id, 'source')
    return detail
  }
  const entry = detail => {
    assert.equal(find(detail, 'onRecordPlaceVisit'), undefined)
    const more = find(detail, 'onToggleMore')
    if (more) tap(detail, more)
    return find(detail, 'onRecordPlaceVisit')
  }
  const optionsOf = request => Object.fromEntries(new URL(request.url, 'https://ours.test').searchParams)
  for (const [description, place, reusable, fields] of cases) {
    await t.test(description, async () => {
      const { h } = setup(place, fields)
      const detail = await openDetail(h)
      const button = entry(detail)
      assert.equal(!!button, reusable)
      if (reusable) {
        assert.equal(button.tag, 'wx-button')
        assert.equal(text(button), '在这里再记一条')
        tap(detail, button)
        detail.onHide()
        const options = optionsOf({ url: h.navigations[0] })
        const form = await h.open(options)
        assert.deepEqual(structuredClone(form.data.locationFull), {
          ...place, latitude: Number(place.latitude), longitude: Number(place.longitude),
        })
        form.onUnload()
      }
      detail.onUnload()
    })
  }
  for (const mode of [
    '空白取消', '写过正文后取消', '新建成功', '后台保存后返回', '旧按钮翻页', '切空间或账号的旧按钮',
    '待交接切空间', '打开草稿后切空间', '原详情离开时撤销交接', '失败可以重试',
  ]) {
    await t.test(mode, async () => {
      const { h, rows, source, cloud } = setup()
      const original = structuredClone(source)
      const previous = await h.open()
      content(previous, '普通未完稿')
      await previous.draftSaveQueue
      previous.onHide()
      previous.onUnload()
      await previous.draftSaveQueue
      const priorDraft = structuredClone(h.readDraft())
      const priorStorage = structuredClone(h.storage)
      const detail = await openDetail(h)
      const button = entry(detail)
      const requests = []
      h.controls.onNavigateTo = request => requests.push(request)

      if (mode === '旧按钮翻页') {
        const next = find(detail, 'onTapPrev')
        assert.equal(next.attr['data-neighbor-id'], 'next')
        const moving = tap(detail, next)
        tap(detail, button)
        await moving
        assert.equal(detail.data.item.id, 'next')
        tap(detail, button)
        assert.equal(requests.length, 0)
        detail.onUnload()
        return
      }
      if (mode === '切空间或账号的旧按钮') {
        h.controls.changeSession({ coupleId: 'other-space' })
        tap(detail, button)
        h.controls.changeSession({ coupleId: 'space', openid: 'other-account', role: 'B' })
        tap(detail, button)
        h.controls.changeSession({ openid: 'owner', role: 'A' })
        tap(detail, button)
        assert.equal(requests.length, 0, '切回原空间账号也不能复活旧按钮')
        detail.onUnload()
        return
      }

      tap(detail, button)
      tap(detail, button)
      assert.equal(requests.length, 1)
      if (mode === '失败可以重试') {
        const failure = { errMsg: 'navigateTo:fail webview count limit exceed' }
        requests[0].complete(failure)
        requests[0].fail(failure)
        assert.equal(h.toasts.filter(title => title === '未能打开写回忆，请重试').length, 1)
        const failed = await h.open(optionsOf(requests[0]))
        assert.match(failed.data.editError, /请返回原回忆/)
        assert.equal(failed.data.locationFull, null)
        failed.onUnload()
        tap(detail, button)
        assert.equal(requests.length, 2)
      }
      const request = requests.at(-1)
      const options = optionsOf(request)
      assert.deepEqual(Object.keys(options).sort(), ['footprintVisit', 'fromMomentDetail'])
      detail.onHide()
      tap(detail, button)
      assert.equal(requests.at(-1), request)
      if (mode === '原详情离开时撤销交接') detail.onUnload()
      if (mode === '待交接切空间') h.controls.changeSession({ coupleId: 'other-space' })
      const form = await h.open(options)
      request.success({ errMsg: 'navigateTo:ok' })
      if (mode === '待交接切空间' || mode === '原详情离开时撤销交接') {
        assert.match(form.data.editError, /请返回原回忆/)
        assert.equal(form.data.locationFull, null)
        assert.equal(find(form, 'onSubmit'), undefined)
        assert.deepEqual(h.storage, priorStorage)
        assert.equal(rows.length, 2)
        form.onUnload()
        if (mode !== '原详情离开时撤销交接') detail.onUnload()
        return
      }

      assert.equal(form.data.editing, false)
      assert.equal(form.data.momentDate, '2025-12-01')
      assert.equal(form.data.content, '')
      assert.equal(form.data.tagSelected, '')
      assert.equal(form.data.images.length, 0)
      assert.deepEqual(structuredClone(form.data.locationFull), location)
      assert.ok(form.draftId && form.requestId !== priorDraft.requestId)
      const draftId = form.draftId
      assert.deepEqual(structuredClone(h.readDraft()), priorDraft)
      if (mode === '打开草稿后切空间') {
        content(form, '旧空间待发布')
        await form.draftSaveQueue
        const submit = find(form, 'onSubmit')
        assert.equal(!!submit.attr.disabled, false)
        const originalSpaceStorage = structuredClone(h.storage)
        h.controls.changeSession({ coupleId: 'other-space' })
        await tap(form, submit)
        assert.equal(h.calls.some(([action]) => action === 'addMoment'), false)
        assert.deepEqual(h.storage, originalSpaceStorage)
        assert.equal(h.readDraft(), null)
        assert.equal(h.readDraft('', undefined, draftId), null)
        form.onHide()
        form.onUnload()
        await form.draftSaveQueue.catch(() => {})
        h.controls.changeSession({ coupleId: 'space' })
        assert.deepEqual(structuredClone(h.readDraft()), priorDraft)
        assert.equal(h.readDraft('', undefined, draftId).content, '旧空间待发布')
        assert.deepEqual(h.storage, originalSpaceStorage)
        detail.onUnload()
        return
      }
      h.controls.pages.push(form)
      let returned
      h.controls.onNavigateBack = () => {
        assert.equal(h.controls.pages.pop(), form)
        form.onHide()
        form.onUnload()
        returned = detail.onShow()
        return returned
      }
      if (mode === '新建成功' || mode === '后台保存后返回') {
        content(form, '本轮新增合成回忆')
        await form.draftSaveQueue
        assert.equal(h.readDraft('', undefined, draftId).content, '本轮新增合成回忆')
        assert.deepEqual(structuredClone(h.readDraft()), priorDraft)
        if (mode === '后台保存后返回') {
          h.controls.cloud = (action, payload) => {
            if (action === 'addMoment') form.onHide()
            return cloud.invoke(action, payload)
          }
        }
        await tap(form, find(form, 'onSubmit'))
        if (mode === '后台保存后返回') await form.onShow()
        assert.equal(h.controls.pages.at(-1), form)
        const view = find(form, 'onViewSavedPublish')
        assert.equal(text(view), '查看这条回忆')
        if (mode === '新建成功') {
          await tap(form, view)
          const request = requests.at(-1)
          const saved = rows.at(-1)
          assert.equal(request.url, `/${detailRoute}?id=${encodeURIComponent(saved._id)}`)
          request.success({ errMsg: 'navigateTo:ok' })
          form.onHide()
          const savedDetail = h.mount(detailRoute)
          h.controls.pages.push(savedDetail)
          await savedDetail.onLoad(optionsOf(request))
          assert.equal(savedDetail.data.item.id, saved._id)
          assert.equal(savedDetail.data.item.content, saved.content)
          savedDetail.onHide()
          savedDetail.onUnload()
          h.controls.pages.pop()
          await form.onShow()
          h.controls.beforeNavigateBack = () => { throw new Error('synthetic return failure') }
          await tap(form, find(form, 'onReturnAfterSave'))
          assert.equal(text(find(form, 'onReturnAfterSave')).trim(), '重试返回原回忆')
          delete h.controls.beforeNavigateBack
        }
        const back = find(form, 'onReturnAfterSave')
        assert.equal(text(back).trim(), mode === '新建成功' ? '重试返回原回忆' : '返回原回忆')
        await tap(form, back)
        assert.equal(rows.length, 3)
        const [creation] = h.calls.filter(([action]) => action === 'addMoment')
        assert.equal(h.calls.filter(([action]) => action === 'addMoment').length, 1)
        assert.equal(creation[1].momentDate, '2025-12-01')
        assert.deepEqual(structuredClone(rows.at(-1).location), location)
        assert.notEqual(rows.at(-1)._id, source._id)
        assert.equal(rows.at(-1).content, '本轮新增合成回忆')
      } else {
        if (mode === '写过正文后取消') content(form, '退出前写的合成新稿')
        await chooseComposeExit(form, find(form, exitBinding))
        assert.equal(rows.length, 2)
        assert.equal(h.calls.some(([action]) => action === 'addMoment'), false)
      }
      await returned
      await form.draftSaveQueue
      assert.equal(h.navigations.at(-1), 'back')
      assert.deepEqual(h.controls.pages, [detail])
      assert.deepEqual(source, original)
      assert.equal(detail.data.item.id, 'source')
      assert.equal(detail.data.item.content, original.content)
      assert.ok(text(templates.get(detailRoute)(detail.data)).includes(original.content))
      if (mode === '写过正文后取消') {
        assert.equal(h.readDraft('', undefined, draftId).content, '退出前写的合成新稿')
        for (const [key, value] of priorStorage) assert.deepEqual(h.storage.get(key), value)
      } else {
        assert.equal(h.readDraft('', undefined, draftId), null)
        const expectedStorage = new Map(priorStorage)
        if (mode === '新建成功' || mode === '后台保存后返回') {
          expectedStorage.set('ours:compose:recent-places:space', [location])
        }
        assert.deepEqual(h.storage, expectedStorage)
      }
      assert.deepEqual(structuredClone(h.readDraft()), priorDraft)
      tap(detail, button)
      assert.equal(h.navigations.at(-1), 'back', '返回原文后拒绝之前渲染的按钮')
      assert.ok(entry(detail))
      detail.onUnload()
    })
  }
})

test('第366轮：纪念日原始日期补记，独立草稿和原面板返页', async () => {
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [Clock.now()])) }
    static now() { return Date.parse('2025-11-30T16:05:00Z') }
  }
  const route = 'subpages/anniversaries/anniversaries'
  const templates = compileTemplates([route, composeRoute])
  const nodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : []
  const action = (page, name, id) => nodes(templates.get(page.route)(page.data)).find(node =>
    node.attr?.bindtap === name && (!id || node.attr['data-id'] === id))
  const tap = (page, node) => {
    assert.ok(node)
    const dataset = Object.fromEntries(Object.entries(node.attr).filter(([key]) => key.startsWith('data-'))
      .map(([key, value]) => [key.slice(5), value]))
    return page[node.attr.bindtap]({ currentTarget: { dataset } })
  }
  const h = scenario(undefined, Clock)
  h.session.couple.startDate = '2020-01-01'
  h.controls.verifiedDraftSession = true
  const anniversaries = [
    { id: 'exact', date: '2024-02-29' }, { id: 'past', date: '2019-12-31' },
    { id: 'future', date: '2025-12-02' }, { id: 'today', date: '2025-12-01' },
  ].map(row => ({ ...row, _id: row.id, title: row.id, yearly: true }))
  const rows = []
  h.controls.cloud = (name, payload) => {
    if (name === 'listAnniversaries') return { ok: true, data: anniversaries }
    if (name === 'listMoments') return { ok: true, data: {
      items: rows.filter(row => row.momentDate === payload.dayMemoryDate),
      matchedDate: payload.dayMemoryDate, timelineVersion: rows.length, nextCursor: null, total: rows.length,
    } }
    if (name === 'getOnThisDay') return { ok: true, data: { date: '2025-12-01', items: [], timelineVersion: 0 } }
    if (name === 'addMoment') {
      const row = { ...payload, id: 'new-memory', _id: 'new-memory', authorRole: 'A', images: [] }
      rows.push(row)
      return { ok: true, data: row }
    }
    return { ok: true, data: null }
  }
  const normal = await h.open()
  content(normal, '合成普通草稿')
  normal.onUnload()
  await normal.draftSaveQueue
  const page = h.mount(route)
  await page.onShow()
  const entry = () => action(page, 'onComposeDayMemory')
  for (const [id, visible] of [['past', false], ['future', false], ['today', true], ['exact', true]]) {
    await tap(page, action(page, 'onShowDayMemories', id))
    assert.equal(!!entry(), visible, id)
  }
  const beforeHistory = entry()
  await tap(page, action(page, 'onShowHistoricalMemories', 'exact'))
  assert.equal(page.data.dayMemories.history, true)
  assert.equal(entry(), undefined)
  tap(page, beforeHistory)
  assert.equal(h.navigations.length, 0)
  await tap(page, action(page, 'onShowDayMemories', 'exact'))
  const requests = []
  h.controls.onNavigateTo = request => requests.push(request)
  const options = request => Object.fromEntries(new URL(request.url, 'https://ours.test').searchParams)
  tap(page, entry())
  const failed = requests.at(-1)
  const toastCount = h.toasts.length
  failed.complete()
  const failureToasts = h.toasts.slice(toastCount)
  tap(page, entry())
  assert.deepEqual({ prompts: failureToasts, attempts: requests.length }, {
    prompts: ['未能打开记录，请重试'], attempts: 2,
  }, '第436轮：空完成回执须提示并解除补记导航锁')
  requests.at(-1).fail()
  assert.match((await h.open(options(failed))).data.editError, /日期入口已失效/)
  const launch = async () => {
    const button = entry()
    const count = requests.length
    tap(page, button)
    tap(page, button)
    failed.complete({ errMsg: 'navigateTo:fail late' })
    tap(page, button)
    assert.equal(requests.length, count + 1)
    page.onHide()
    tap(page, button)
    assert.equal(requests.length, count + 1)
    const request = requests.at(-1)
    const form = await h.open(options(request))
    const openedToastCount = h.toasts.length
    request.success()
    request.complete()
    assert.equal(h.toasts.length, openedToastCount, '已成功打开的空完成回执无需提示')
    assert.equal(form.data.editError, '')
    assert.equal(form.data.momentDate, '2024-02-29')
    assert.equal(form.data.content, '')
    assert.ok(form.draftId)
    assert.match((await h.open(options(request))).data.editError, /日期入口已失效/)
    h.controls.pages = [page, form]
    h.controls.onNavigateBack = async () => {
      assert.equal(h.controls.pages.pop(), form)
      form.onHide()
      form.onUnload()
      await page.onShow()
    }
    return { button, form }
  }
  const cancelled = await launch()
  await chooseComposeExit(cancelled.form, action(cancelled.form, exitBinding))
  await cancelled.form.draftSaveQueue
  assert.equal(rows.length, 0)
  assert.equal(h.readDraft('', undefined, cancelled.form.draftId), null)
  assert.equal(page.data.dayMemories.id, 'exact')
  tap(page, cancelled.button)
  assert.equal(requests.length, 3)
  const saved = await launch()
  content(saved.form, '合成闰日回忆')
  const submit = action(saved.form, 'onSubmit')
  await Promise.all([tap(saved.form, submit), tap(saved.form, submit)])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.calls.filter(([name]) => name === 'addMoment').length, 1)
  assert.equal(rows[0].momentDate, '2024-02-29')
  await tap(saved.form, action(saved.form, 'onReturnAfterSave'))
  assert.equal(h.navigations.at(-1), 'back')
  assert.equal(page.data.dayMemories.id, 'exact')
  assert.equal(page.data.dayMemories.date, '2024-02-29')
  assert.deepEqual(Array.from(page.data.dayMemories.entries, item => item.id), ['new-memory'])
  assert.equal(h.readDraft().content, '合成普通草稿')
  page.onUnload()
})

test('第391轮：从纪念日名称查找直接补记原日并返回同一组结果', async t => {
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [Clock.now()])) }
    static now() { return Date.parse('2025-11-30T16:05:00Z') }
  }
  const route = 'subpages/anniversaries/anniversaries'
  const templates = compileTemplates([route, composeRoute])
  const nodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : []
  const render = page => nodes(templates.get(page.route)(page.data))
  const action = (page, binding, id) => render(page).find(node =>
    node.attr?.bindtap === binding && (!id || node.attr['data-id'] === id))
  const tap = (page, node) => {
    assert.ok(node)
    const dataset = Object.fromEntries(Object.entries(node.attr).filter(([key]) => key.startsWith('data-'))
      .map(([key, value]) => [key.slice(5), value]))
    return page[node.attr.bindtap]({ currentTarget: { dataset } })
  }
  const h = scenario(undefined, Clock)
  h.session.couple.startDate = '2020-01-01'
  h.controls.verifiedDraftSession = true
  const anniversaries = [
    { id: 'exact', date: '2024-02-29' }, { id: 'other', date: '2023-02-28' },
    { id: 'past', date: '2019-12-31' }, { id: 'future', date: '2025-12-02' },
  ].map(row => ({ ...row, _id: row.id, title: '海边约定', yearly: true }))
  const published = []
  h.controls.cloud = (name, payload) => {
    if (name === 'listAnniversaries') return { ok: true, data: anniversaries }
    if (name === 'listMoments') return { ok: true, data: {
      items: published, matchedDate: payload.dayMemoryDate, timelineVersion: published.length, nextCursor: null,
    } }
    if (name === 'addMoment') {
      const row = { ...payload, id: 'new-memory', _id: 'new-memory', authorRole: 'A', images: [] }
      published.push(row)
      return { ok: true, data: row }
    }
    return { ok: true, data: null }
  }
  const normal = await h.open()
  content(normal, '合成普通草稿')
  normal.onUnload()
  await normal.draftSaveQueue
  const page = h.mount(route)
  await page.onShow()
  const lookup = value => {
    const input = render(page).find(node => node.attr?.bindinput === 'onNameLookupInput')
    page[input.attr.bindinput]({ detail: { value } })
  }
  tap(page, action(page, 'onToggleLookup'))
  lookup('海边')
  const direct = id => action(page, 'onComposeNameMatch', id)
  const directAvailable = !!direct('exact')
  const requests = []
  h.controls.onNavigateTo = request => requests.push(request)
  if (directAvailable) {
    assert.ok(direct('other'))
    assert.equal(direct('past'), undefined)
    assert.equal(direct('future'), undefined)
    const old = direct('exact')
    lookup('约定')
    tap(page, old)
    assert.equal(requests.length, 0)
    lookup('海边')
  }
  const launch = async () => {
    if (directAvailable) return tap(page, direct('exact'))
    if (!action(page, 'onComposeDayMemory')) await tap(page, action(page, 'onOpenNameMatchMemories', 'exact'))
    return tap(page, action(page, 'onComposeDayMemory'))
  }
  await launch()
  const failed = requests.at(-1)
  failed.fail()
  const failedOptions = Object.fromEntries(new URL(failed.url, 'https://ours.test').searchParams)
  assert.match((await h.open(failedOptions)).data.editError, /日期入口已失效/)
  await launch()
  await launch()
  failed.complete({ errMsg: 'navigateTo:fail late' })
  assert.equal(requests.length, 2)
  const request = requests.at(-1)
  page.onHide()
  const form = await h.open(Object.fromEntries(new URL(request.url, 'https://ours.test').searchParams))
  request.success()
  assert.equal(form.data.editError, '')
  assert.equal(form.data.momentDate, '2024-02-29')
  assert.equal(form.data.content, '')
  h.controls.pages = [page, form]
  h.controls.onNavigateBack = async () => {
    assert.equal(h.controls.pages.pop(), form)
    form.onHide()
    form.onUnload()
    await page.onShow()
  }
  content(form, '合成闰日回忆')
  await tap(form, action(form, 'onSubmit'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(published.length, 1)
  assert.equal(published[0].momentDate, '2024-02-29')
  await tap(form, action(form, 'onReturnAfterSave'))
  assert.equal(h.navigations.at(-1), 'back')
  assert.equal(page.data.nameQuery, '海边')
  assert.equal(page.data.nameMatches.length, 4)
  assert.equal(h.readDraft().content, '合成普通草稿')
  const dayReads = h.calls.filter(([name]) => name === 'listMoments').length
  t.diagnostic(`首次进补记点按=${directAvailable ? 1 : 2}，日回忆列表读取=${dayReads}，导航失败后成功发布=${published.length}，返页保留查找命中=${page.data.nameMatches.length}`)
  page.onUnload()
  assert.equal(directAvailable, true)
  assert.equal(dayReads, 0)
})

const round395AnniversaryRoute = 'subpages/anniversaries/anniversaries'

async function openRound395Anniversaries() {
  const h = scenario()
  h.controls.verifiedDraftSession = true
  const rows = ['2024-02-29', '2023-02-28'].map((date, index) =>
    ({ id: `coast-${index}`, title: '海边约定', date, yearly: true, version: 1 }))
  let offline = true
  h.controls.cloud = (name, payload) => {
    if (name === 'listAnniversaries') return { ok: true, data: rows }
    if (name === 'updateAnniversaryOnce') {
      if (offline) throw new Error('synthetic offline')
      const index = rows.findIndex(row => row.id === payload.anniversaryId)
      const saved = { ...rows[index], ...payload.changes, version: 2 }
      rows[index] = saved
      return { ok: true, data: { requestId: payload.requestId, saved } }
    }
    return { ok: true, data: null }
  }
  const render = compileTemplates([round395AnniversaryRoute]).get(round395AnniversaryRoute)
  const page = h.mount(round395AnniversaryRoute)
  await page.onShow()
  const find = (binding, action, id) => composeTreeNodes(render(page.data)).find(node =>
    node.attr?.[binding] === action && (!id || node.attr['data-id'] === id))
  const dispatch = (node, binding, detail) => {
    assert.ok(node, `缺少编译控件 ${binding}`)
    const dataset = Object.fromEntries(Object.entries(node.attr).filter(([key]) => key.startsWith('data-'))
      .map(([key, value]) => [key.slice(5), value]))
    return page[node.attr[binding]]({ currentTarget: { dataset }, detail })
  }
  const action = (handler, id) => find('bindtap', handler, id)
  const tap = (handler, id) => dispatch(action(handler, id), 'bindtap')
  const type = (handler, value) => dispatch(find('bindinput', handler), 'bindinput', { value })
  tap('onToggleLookup')
  type('onNameLookupInput', '海边')
  return { h, rows, page, action, tap, type, dispatch, online: () => { offline = false } }
}

test('第395轮 同名纪念日从查找直接编辑，保存失败后重试并回到原查找', async t => {
  const f = await openRound395Anniversaries()
  const { h, page, rows } = f
  try {
    const direct = Boolean(f.action('onEditNameMatch', 'coast-0'))
    const openings = direct ? ['onEditNameMatch'] : ['onJumpToNameMatch', 'onEdit']
    for (const handler of openings) f.tap(handler, 'coast-0')
    t.diagnostic(`从同名查找打开指定编辑=${openings.length} 次操作，定位=${h.pageScrolls.length} 次`)
    assert.equal(openings.length, 1)
    assert.equal(page.data.editingId, 'coast-0')
    assert.equal(page.data.dateDraft, '2024-02-29')
    assert.equal(h.pageScrolls.length, 1)
    f.type('onTitleInput', '海边约定 · 闰日')
    await f.tap('onSubmitEdit')
    assert.equal(page.data.editingId, 'coast-0')
    assert.equal(page.data.titleDraft, '海边约定 · 闰日')
    assert.ok(f.action('onConfirmEdit'))
    const attempts = () => h.calls.filter(([name]) => name === 'updateAnniversaryOnce').map(([, payload]) => payload)
    const failed = attempts().length
    assert.ok(failed >= 1)
    f.online()
    await f.tap('onConfirmEdit')
    assert.equal(attempts().length, failed + 1)
    assert.equal(new Set(attempts().map(item => item.requestId)).size, 1)
    assert.ok(attempts().every(item => item.anniversaryId === 'coast-0'))
    assert.equal(rows[0].title, '海边约定 · 闰日')
    assert.equal(rows[1].title, '海边约定')
    assert.equal(page.data.editingId, '')
    f.tap('onReturnToNameMatches', 'coast-0')
    assert.equal(h.pageScrolls.at(-1).selector, '#anniversary-name-lookup')
    assert.equal(page.data.nameQuery, '海边')
    assert.equal(page.data.nameMatches.length, 2)
    f.tap('onEditNameMatch', 'coast-1')
    assert.equal(page.data.dateDraft, '2023-02-28')
    f.tap('onCancelEdit')
    assert.equal(attempts().length, failed + 1)
  } finally {
    page.onUnload()
  }
})

test('第395轮 纪念日离页后迟到的清空查找不会抹掉原词', async t => {
  const f = await openRound395Anniversaries()
  const { h, page } = f
  const oldClear = f.action('onClearNameLookup')
  const oldJump = f.action('onJumpToNameMatch', 'coast-1')
  try {
    page.onHide()
    f.dispatch(oldJump, 'bindtap')
    f.dispatch(oldClear, 'bindtap')
    t.diagnostic(`离页后误清空=${Number(!page.data.nameQuery)}，误定位=${h.pageScrolls.length}`)
    assert.equal(page.data.nameQuery, '海边')
    assert.deepEqual(h.pageScrolls, [])
    await page.onShow()
    assert.equal(page.data.nameMatches.length, 2)
    f.tap('onClearNameLookup')
    assert.equal(page.data.nameQuery, '')
    assert.equal(page.data.nameMatches.length, 0)
  } finally {
    page.onUnload()
  }
})

async function openTimelineFilters(timeline, action, dispatch) {
  if (!timeline.data.timelineFiltersOpen) {
    await dispatch(timeline, action(timeline, 'onToggleTimelineFilters'))
  }
}

async function pickTimelineMonth(timeline, action, dispatch, value) {
  await openTimelineFilters(timeline, action, dispatch)
  await dispatch(timeline, action(timeline, 'onPickPlaceMonth', 'bindchange'), 'bindchange', { value })
  return dispatch(timeline, action(timeline, 'onApplyTimelineFilters'))
}

async function collectionTagComposeFixture(t, extraRoutes = [], cloudOptions) {
  const { loadCloud, post } = require('./verify-map-boundaries.cjs')
  const route = 'pages/moments/moments'
  const templates = compileTemplates([route, composeRoute, ...extraRoutes])
  const nodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : []
  const render = page => nodes(templates.get(page.route)(page.data))
  const find = (page, binding, key, value) => render(page).find(node =>
    node.attr?.[binding] && node.attr[key] === value)
  const action = (page, name, binding = 'bindtap') => find(page, binding, binding, name)
  const text = node => typeof node === 'string' ? node : node.children.map(text).join('')
  const dispatch = (page, node, binding = 'bindtap', detail = {}) => {
    assert.ok(node, `missing compiled ${binding} control`)
    return page[node.attr[binding]]({ detail, currentTarget: { dataset: Object.fromEntries(
      Object.entries(node.attr).filter(([key]) => key.startsWith('data-')).map(([key, value]) => [
        key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value,
      ]),
    ) } })
  }
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [Clock.now()])) }
    static now() { return Date.parse('2025-11-30T16:05:00Z') }
  }
  const rows = [
    post('theme-source', 31.22, 121.48, { content: '合成旧旅行', tag: 'travel', momentDate: '2024-11-18', images: [] }),
    post('theme-daily', 31.22, 121.48, { content: '合成日常', tag: 'daily', images: [] }),
    post('theme-legacy', 31.22, 121.48, { content: '合成旧主题', tag: 'legacy', images: [] }),
  ]
  const cloud = loadCloud(rows, [], cloudOptions)
  const h = scenario(undefined, Clock)
  h.session.openid = 'owner'
  Object.assign(h.session.couple, { id: 'space', startDate: '2020-01-01' })
  h.session.couple.memberA.openid = h.session.openid
  h.controls.verifiedDraftSession = true
  h.controls.cloud = (name, payload) => cloud.invoke(name, payload)
  const timeline = h.mount(route)
  h.controls.pages = [timeline]
  t.after(() => timeline.onUnload())
  await timeline.onShow()
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const entry = () => action(timeline, 'onComposeCollectionTag')
  const tap = (page, name) => name === exitBinding
    ? chooseComposeExit(page, action(page, name)) : dispatch(page, action(page, name))
  h.controls.onSelect = selector => assert.match(selector, /^#collection-(tag|place)-\d+$/)
  const tab = async mode => {
    dispatch(timeline, find(timeline, 'bindtap', 'data-mode', mode))
    await flush()
  }
  const openTheme = async tag => {
    if (timeline.data.collectionSection !== 'tags') {
      dispatch(timeline, find(timeline, 'bindtap', 'data-collection-section', 'tags'))
    }
    const card = render(timeline).find(node => node.attr?.bindtap === 'onTapCollectionTag' &&
      node.attr['data-key'] === tag && !node.attr['data-media-filter'])
    dispatch(timeline, card)
    await flush()
    assert.equal(timeline.data.filterTag, tag)
  }
  const opens = () => h.navigations.filter(url => url.startsWith('/pages/compose/compose?')).length
  const writes = () => h.calls.filter(([name]) => name === 'addMoment')
  const listReads = () => h.calls.filter(([name]) => name === 'listMoments')
  const collectionReads = () => h.calls.filter(([name]) => name === 'listMomentCollections').length
  const visible = id => render(timeline).some(node => node.attr?.['data-id'] === id)
  const requests = []
  h.controls.onNavigateTo = options => requests.push(options)
  const launch = async (priorDraftId) => {
    const button = entry()
    const before = opens()
    dispatch(timeline, button)
    dispatch(timeline, button)
    assert.equal(opens(), before + 1)
    timeline.onHide()
    dispatch(timeline, button)
    assert.equal(opens(), before + 1)
    const options = Object.fromEntries(new URL(requests.at(-1).url, 'https://ours.test').searchParams)
    assert.deepEqual(Object.keys(options), ['collectionTagDraft'])
    const form = await h.open(options)
    const replay = await h.open(options)
    assert.match(replay.data.editError, /主题入口已失效/)
    assert.equal(action(replay, 'onSubmit'), undefined)
    replay.onUnload()
    h.controls.pages = [timeline, form]
    h.controls.onNavigateBack = async () => {
      assert.equal(h.controls.pages.pop(), form)
      form.onHide()
      form.onUnload()
      await timeline.onShow()
    }
    assert.equal(form.data.draftLoading, false)
    assert.equal(form.data.editError, '')
    assert.equal(form.data.tagSelected, 'travel')
    assert.equal(form.data.momentDate, '2025-12-01')
    assert.equal(form.data.content, '')
    assert.equal(form.data.locationFull, null)
    assert.ok(form.draftId && form.draftId !== priorDraftId)
    const selected = render(form).find(node => node.attr?.bindtap === 'onPickTag' && node.attr['data-key'] === 'travel')
    assert.equal(text(selected), '旅行')
    assert.ok(composeTreeNodes(selected).some(node => node.tag === 'wx-ui-icon' && node.attr?.name === 'check'))
    assert.equal(!!action(form, 'onSubmit').attr.disabled, true)
    return { form, button }
  }
  return { h, cloud, rows, timeline, render, action, text, dispatch, flush, entry, tap, tab, openTheme,
    opens, writes, listReads, collectionReads, visible, requests, launch }
}

test('第365轮：从主题合辑结果直接写同主题回忆', async t => {
  const { h, rows, timeline, render, action, text, dispatch, flush, entry, tap, tab, openTheme,
    opens, writes, listReads, collectionReads, visible, requests, launch } = await collectionTagComposeFixture(t)
  const defaultDraft = await h.open()
  content(defaultDraft, '合成普通未完稿')
  defaultDraft.onUnload()
  await defaultDraft.draftSaveQueue
  const otherDraft = await h.open({ newDraft: '1' })
  content(otherDraft, '合成另一份独立草稿')
  otherDraft.onUnload()
  await otherDraft.draftSaveQueue
  const priorStorage = structuredClone(h.storage)
  const checkPriorDrafts = () => {
    for (const [key, value] of priorStorage) assert.deepEqual(h.storage.get(key), value)
    assert.equal(h.readDraft().content, '合成普通未完稿')
    assert.equal(h.readDraft('', undefined, otherDraft.draftId).content, '合成另一份独立草稿')
  }
  const launchWithPriorDrafts = async () => {
    const result = await launch(otherDraft.draftId)
    checkPriorDrafts()
    return result
  }
  await openTimelineFilters(timeline, action, dispatch)
  const plainTravel = render(timeline).find(node => node.attr?.bindtap === 'onPickFilter' && node.attr['data-key'] === 'travel')
  dispatch(timeline, plainTravel)
  await tap(timeline, 'onApplyTimelineFilters')
  await flush()
  assert.equal(entry(), undefined, '普通时间线标签筛选不出现入口')
  await tab('collections')
  dispatch(timeline, render(timeline).find(node => node.attr?.['data-collection-section'] === 'places'))
  const place = render(timeline).find(node => node.attr?.bindtap === 'onTapCollectionPlace')
  dispatch(timeline, place)
  await flush()
  assert.equal(entry(), undefined, '地点合辑不出现入口')
  await tab('collections')
  await openTheme('legacy')
  assert.equal(entry(), undefined, '旧标签不可用于发布')
  await tab('collections')
  await openTheme('travel')
  assert.ok(visible('theme-source'))
  const entries = render(timeline).filter(node => node.attr?.bindtap === 'onComposeCollectionTag')
  assert.equal(entries.length, 1)
  assert.equal(entries[0].tag, 'wx-button')
  assert.equal(text(entries[0]), '写一条同主题回忆')
  tap(timeline, 'onTogglePhotos')
  await flush()
  assert.equal(entry()?.tag, 'wx-button', '照片筛选也可从主题合辑起稿')
  dispatch(timeline, entries[0])
  assert.equal(opens(), 0)
  tap(timeline, 'onTogglePhotos')
  await flush()
  const oldTravel = entry()
  await tab('collections')
  await openTheme('travel')
  await tap(timeline, 'onTogglePhotos')
  await flush()
  assert.equal(timeline.data.mediaFilter, 'image')
  assert.equal(entry()?.tag, 'wx-button', '从主题照片入口打开时也可起稿')
  await tab('collections')
  await openTheme('daily')
  assert.equal(entry().attr['data-tag'], 'daily')
  dispatch(timeline, oldTravel)
  await tab('collections')
  await openTheme('travel')
  dispatch(timeline, oldTravel)
  assert.equal(opens(), 0, '换主题和重开同一主题都拒绝旧按钮')

  await openTimelineFilters(timeline, action, dispatch)
  const picker = action(timeline, 'onPickPlaceMonth', 'bindchange')
  await dispatch(timeline, picker, 'bindchange', { value: '2024-11' })
  await tap(timeline, 'onApplyTimelineFilters')
  const queriesBeforeCancel = listReads().length
  const aggregatesBeforeCancel = collectionReads()
  const empty = await launchWithPriorDrafts()
  t.diagnostic(`旅行合辑可见原回忆 1 条，同主题写回忆按钮 ${entries.length} 个，直达发布页 ${opens()} 次（连点两次）`)
  await tap(empty.form, exitBinding)
  await empty.form.draftSaveQueue
  assert.equal(timeline.data.filterTag, 'travel')
  assert.equal(timeline.data.dateMonth, 11)
  assert.equal(listReads().length - queriesBeforeCancel, 0)
  assert.equal(collectionReads() - aggregatesBeforeCancel, 0)
  assert.equal(writes().length, 0)
  assert.equal(h.readDraft('', undefined, empty.form.draftId), null)
  assert.deepEqual(h.storage, priorStorage)
  dispatch(timeline, empty.button)
  assert.equal(opens(), 1, '回到主题后拒绝离开前的旧按钮')

  const edited = await launchWithPriorDrafts()
  dispatch(edited.form, action(edited.form, 'onContentInput', 'bindinput'), 'bindinput', { value: '合成取消前写的正文' })
  await tap(edited.form, exitBinding)
  await edited.form.draftSaveQueue
  assert.equal(h.readDraft('', undefined, edited.form.draftId).content, '合成取消前写的正文')
  assert.equal(h.readDraft('', undefined, edited.form.draftId).tagSelected, 'travel')
  assert.equal(writes().length, 0)
  checkPriorDrafts()

  tap(timeline, 'onClearPlaceMonth')
  await flush()
  const aggregatesBeforeSave = collectionReads()
  await pickTimelineMonth(timeline, action, dispatch, '2025-12')
  assert.equal(visible('theme-source'), false)
  assert.ok(entry(), '合法主题的空月份仍可补写今天')
  const queriesBeforePublish = listReads().length
  const fresh = await launchWithPriorDrafts()
  assert.notEqual(fresh.form.draftId, edited.form.draftId)
  dispatch(fresh.form, action(fresh.form, 'onContentInput', 'bindinput'), 'bindinput', { value: '合成新旅行回忆' })
  await fresh.form.draftSaveQueue
  assert.equal(h.readDraft('', undefined, fresh.form.draftId).content, '合成新旅行回忆')
  const submit = action(fresh.form, 'onSubmit')
  assert.equal(!!submit.attr.disabled, false)
  await Promise.all([dispatch(fresh.form, submit), dispatch(fresh.form, submit)])
  await flush()
  assert.equal(writes().length, 1)
  assert.equal(writes()[0][1].tag, 'travel')
  assert.equal(writes()[0][1].momentDate, '2025-12-01')
  assert.equal(rows.length, 4)
  assert.equal(rows.at(-1).tag, 'travel')
  assert.equal(rows.at(-1).content, '合成新旅行回忆')
  assert.equal(text(action(fresh.form, 'onReturnAfterSave')).trim(), '返回主题合辑')
  await tap(fresh.form, 'onReturnAfterSave')
  await flush()
  assert.equal(timeline.data.filterTag, 'travel')
  assert.equal(timeline.data.viewMode, 'timeline')
  assert.equal(timeline.data.dateYear, 2025)
  assert.equal(timeline.data.dateMonth, 12)
  assert.ok(action(timeline, 'onReturnToCollections'))
  assert.equal(visible('theme-source'), false)
  assert.ok(visible(rows.at(-1)._id))
  assert.equal(visible('theme-daily'), false)
  assert.equal(h.navigations.at(-1), 'back')
  assert.deepEqual(listReads().slice(queriesBeforePublish).map(([, { tag, year, month }]) => [tag, year, month]),
    [['travel', 2025, 12]])
  assert.equal(collectionReads() - aggregatesBeforeSave, 0)
  assert.equal(h.readDraft('', undefined, fresh.form.draftId), null)
  assert.equal(h.readDraft('', undefined, edited.form.draftId).content, '合成取消前写的正文')
  checkPriorDrafts()
  dispatch(timeline, fresh.button)
  assert.equal(opens(), 3)
  t.diagnostic(`空稿取消新增草稿 0 份、写入 0 次、返页列表读取 0 次；发布写入 ${writes().length} 次，返页主题列表读取 ${listReads().length - queriesBeforePublish} 次、合辑聚合读取 0 次，当月可见旅行回忆 0 → 1 条`)
  tap(timeline, 'onClearPlaceMonth')
  await flush()
  assert.ok(visible('theme-source'))
  assert.ok(visible(rows.at(-1)._id))

  dispatch(timeline, entry())
  const lateRequest = requests.at(-1)
  const lateOptions = Object.fromEntries(new URL(lateRequest.url, 'https://ours.test').searchParams)
  for (const tag of ['daily', 'travel']) {
    if (!timeline.data.timelineFiltersOpen) tap(timeline, 'onToggleTimelineFilters')
    const filter = render(timeline).find(node => node.attr?.bindtap === 'onPickFilter' && node.attr['data-key'] === tag)
    dispatch(timeline, filter)
    await tap(timeline, 'onApplyTimelineFilters')
    await flush()
  }
  assert.equal(timeline.data.filterTag, 'travel')
  const late = await h.open(lateOptions)
  assert.match(late.data.editError, /主题入口已失效/, '切走筛选再切回后，未领取的旧交接也已失效')
  assert.equal(action(late, 'onSubmit'), undefined)
  late.onUnload()
  assert.equal(writes().length, 1)
  checkPriorDrafts()
})

for (const tag of ['travel', 'daily']) {
  test(`第420轮：主题合辑补记可查看回执并返回原主题（${tag === 'travel' ? '同主题' : '改选标签'}）`, async t => {
    const detailRoute = 'pages/moment-detail/moment-detail'
    const { h, cloud, rows, timeline, render, action, text, dispatch, flush, tap, tab, openTheme,
      writes, listReads, collectionReads, visible, requests, launch } = await collectionTagComposeFixture(t, [detailRoute])
    await tab('collections')
    await openTheme('travel')
    await pickTimelineMonth(timeline, action, dispatch, '2024-11')
    assert.ok(visible('theme-source'))
    const readsBefore = listReads().length
    const aggregatesBefore = collectionReads()
    const { form } = await launch()
    const body = '合成主题合辑补记'
    const date = '2024-11-22'
    dispatch(form, action(form, 'onContentInput', 'bindinput'), 'bindinput', { value: body })
    dispatch(form, action(form, 'onPickMomentDate', 'bindchange'), 'bindchange', { value: date })
    if (tag !== 'travel') dispatch(form, render(form).find(node => node.attr?.bindtap === 'onPickTag' && node.attr['data-key'] === tag))
    const draftRequest = form.requestId
    const navigationsBefore = h.navigations.length
    h.controls.cloud = (name, payload) => name === 'validateMoment' ? transportFailure() : cloud.invoke(name, payload)
    await tap(form, 'onSubmit')
    assert.match(render(form).map(text).join(''), /network unavailable/)
    assert.equal(action(form, 'onSubmit').attr.disabled, false)
    assert.equal(h.readDraft('', undefined, form.draftId).requestId, draftRequest)
    assert.equal(writes().length, 0)
    assert.equal(h.navigations.length, navigationsBefore)
    h.controls.cloud = (name, payload) => cloud.invoke(name, payload)
    await tap(form, 'onSubmit')
    await flush()

    const published = rows.at(-1)
    assert.deepEqual(writes().map(([, payload]) => [payload.requestId, payload.tag, payload.momentDate]), [[draftRequest, tag, date]])
    assert.equal(rows.length, 4)
    assert.equal(published.content, body)
    const view = () => action(form, 'onViewSavedPublish')
    const back = () => action(form, 'onReturnAfterSave')
    const notice = '标签已更改，这条回忆不会显示在原主题合辑。'
    const receiptText = () => text(render(form)[0])
    const returnedQueries = () => listReads().slice(readsBefore).map(([, { tag, year, month }]) => [tag, year, month])
    t.diagnostic(`校验失败后重试，写入=${writes().length}，查看入口=${Number(!!view())}，自动返回=${h.navigations.length - navigationsBefore}，主题列表读取=${JSON.stringify(returnedQueries())}，合辑聚合读取=${collectionReads() - aggregatesBefore}，改标签提示=${Number(receiptText().includes(notice))}`)
    assert.equal(h.navigations.length, navigationsBefore, '回执应等用户选择')
    assert.equal(view()?.tag, 'wx-button')
    assert.equal(text(view()), '查看这条回忆')
    assert.equal(text(back()).trim(), '返回主题合辑')
    assert.equal(text(action(form, 'onContinueAfterPublish')).trim(), '继续写原主题')
    assert.match(receiptText(), /回忆日期 · 2024-11-22/)
    assert.equal(receiptText().includes(notice), tag !== 'travel')
    assert.equal(h.readDraft('', undefined, form.draftId), null)

    const firstView = view()
    await dispatch(form, firstView)
    await dispatch(form, firstView)
    await tap(form, 'onReturnAfterSave')
    assert.equal(h.navigations.length - navigationsBefore, 1, '打开详情期间只发起一次导航')
    assert.equal(view().attr.disabled, true)
    requests.at(-1).complete({ errMsg: 'navigateTo:fail synthetic stack limit' })
    assert.equal(h.toasts.at(-1), '无法打开回忆，请重试')
    assert.equal(view().attr.disabled, false)
    await tap(form, 'onViewSavedPublish')
    const detailUrl = `/pages/moment-detail/moment-detail?id=${encodeURIComponent(published._id)}`
    assert.deepEqual(h.navigations.slice(navigationsBefore), [detailUrl, detailUrl])
    const request = requests.at(-1)
    request.success({ errMsg: 'navigateTo:ok' })
    form.onHide()
    const detail = h.mount(detailRoute)
    h.controls.pages.push(detail)
    await detail.onLoad(Object.fromEntries(new URL(request.url, 'https://ours.test').searchParams))
    assert.equal(detail.data.item?.id, published._id)
    assert.ok(text(render(detail)[0]).includes(body))
    detail.onHide()
    detail.onUnload()
    h.controls.pages.pop()
    await form.onShow()
    assert.equal(view().attr.disabled, false)
    assert.equal(text(back()).trim(), '返回主题合辑')
    assert.equal(listReads().length - readsBefore, 0)

    h.controls.beforeNavigateBack = () => { throw new Error('synthetic return failure') }
    await tap(form, 'onReturnAfterSave')
    assert.equal(text(back()).trim(), '重试返回主题合辑')
    assert.equal(listReads().length - readsBefore, 0)
    delete h.controls.beforeNavigateBack
    await tap(form, 'onReturnAfterSave')
    await flush()
    assert.equal(h.navigations.at(-1), 'back')
    assert.equal(timeline.data.viewMode, 'timeline')
    assert.deepEqual([timeline.data.filterTag, timeline.data.dateYear, timeline.data.dateMonth], ['travel', 2024, 11])
    assert.ok(action(timeline, 'onReturnToCollections'))
    assert.ok(visible('theme-source'))
    assert.equal(visible(published._id), tag === 'travel')
    assert.deepEqual(returnedQueries(), [['travel', 2024, 11]])
    assert.equal(collectionReads() - aggregatesBefore, 0)
    assert.equal(writes().length, 1)
    t.diagnostic(`打开详情失败后重试成功，返回失败后重试成功，回程=旅行/2024-11，列表读取=1，合辑聚合读取=0，新记录在原主题可见=${Number(visible(published._id))}`)
  })
}

for (const publishNext of [true, false]) {
  test(`第444轮：从发布回执一键继续原主题并${publishNext ? '发布返回' : '取消返回'}`, async t => {
    const { h, rows, timeline, render, action, text, dispatch, flush, tap, tab, openTheme,
      writes, listReads, collectionReads, visible, launch } = await collectionTagComposeFixture(t)
    const input = (form, value) => dispatch(form, action(form, 'onContentInput', 'bindinput'), 'bindinput', { value })
    const pickDate = (form, value) => dispatch(form, action(form, 'onPickMomentDate', 'bindchange'), 'bindchange', { value })
    for (const [options, body] of [[{}, '合成普通草稿'], [{ newDraft: '1' }, '合成独立草稿']]) {
      const draft = await h.open(options)
      input(draft, body)
      draft.onUnload()
      await draft.draftSaveQueue
    }
    const otherSlots = structuredClone(h.storage)
    assert.equal(otherSlots.size, 2)
    await tab('collections')
    await openTheme('travel')
    await pickTimelineMonth(timeline, action, dispatch, '2024-11')
    const { form } = await launch()
    const firstDate = '2024-11-22'
    const firstTag = publishNext ? 'daily' : 'travel'
    input(form, '合成第一条回忆')
    pickDate(form, firstDate)
    if (firstTag !== 'travel') {
      dispatch(form, render(form).find(node => node.attr?.bindtap === 'onPickTag' && node.attr['data-key'] === firstTag))
    }
    const firstDraftId = form.draftId
    await tap(form, 'onSubmit')
    await flush()
    const first = rows.at(-1)
    assert.deepEqual(writes().map(([, payload]) => [payload.requestId, payload.tag, payload.momentDate]),
      [[firstDraftId, firstTag, firstDate]])
    const continueButton = action(form, 'onContinueAfterPublish')
    assert.equal(continueButton?.tag, 'wx-button')
    assert.equal(text(continueButton).trim(), '继续写原主题')
    assert.equal(continueButton.attr.disabled, false)

    const cloudCalls = h.calls.length
    const navigations = h.navigations.length
    const lists = listReads().length
    const aggregates = collectionReads()
    const localIO = []
    h.controls.beforeStorageRead = key => localIO.push(['read', key])
    h.controls.onStorageWrite = key => localIO.push(['write', key])
    h.controls.onStorageRemove = key => localIO.push(['remove', key])
    const receiptVersion = form.data.draftRecoveryVersion
    await Promise.all([dispatch(form, continueButton), dispatch(form, continueButton)])
    await flush()
    const secondDraftId = form.draftId
    assert.ok(secondDraftId && secondDraftId !== firstDraftId)
    assert.equal(form.data.draftRecoveryVersion, receiptVersion + 1)
    assert.equal(form.requestId, secondDraftId)
    assert.equal(form.data.tagSelected, 'travel')
    assert.equal(form.data.momentDate, '2025-12-01')
    assert.equal(form.data.content, '')
    assert.equal(form.data.images.length, 0)
    assert.equal(form.data.livePhotos.length, 0)
    assert.equal(form.data.video, '')
    assert.equal(form.data.voice, null)
    assert.equal(form.data.locationFull, null)
    assert.equal(action(form, 'onSubmit').attr.disabled, true)
    assert.equal(action(form, 'onContinueAfterPublish'), undefined)
    assert.equal(h.calls.length, cloudCalls)
    assert.equal(h.navigations.length, navigations)
    assert.deepEqual(localIO, [])

    if (publishNext) {
      delete h.controls.beforeStorageRead
      delete h.controls.onStorageWrite
      delete h.controls.onStorageRemove
      input(form, '合成第二条旅行回忆')
      pickDate(form, '2024-11-23')
      await tap(form, 'onSubmit')
      await flush()
      assert.equal(text(action(form, 'onReturnAfterSave')).trim(), '返回主题合辑')
      assert.equal(listReads().length, lists)
      assert.equal(collectionReads(), aggregates)
      assert.deepEqual(writes().map(([, payload]) => [payload.requestId, payload.tag, payload.momentDate]),
        [[firstDraftId, firstTag, firstDate], [secondDraftId, 'travel', '2024-11-23']])
      assert.equal(rows.at(-1).content, '合成第二条旅行回忆')
      await tap(form, 'onReturnAfterSave')
      assert.ok(visible(rows.at(-1)._id))
    } else {
      await tap(form, exitBinding)
      assert.equal(writes().length, 1)
      assert.deepEqual(localIO.filter(([operation, key]) => operation !== 'read' || key !== 'OURS_THEME_ID'), [])
    }
    assert.deepEqual(h.navigations.slice(navigations), ['back'])
    assert.deepEqual([timeline.data.viewMode, timeline.data.filterTag, timeline.data.dateYear, timeline.data.dateMonth],
      ['timeline', 'travel', 2024, 11])
    assert.ok(action(timeline, 'onReturnToCollections'))
    assert.equal(visible(first._id), firstTag === 'travel')
    assert.deepEqual(listReads().slice(lists).map(([, { tag, year, month }]) => [tag, year, month]), [['travel', 2024, 11]])
    assert.equal(collectionReads(), aggregates)
    assert.equal(h.readDraft('', undefined, firstDraftId), null)
    assert.equal(h.readDraft('', undefined, secondDraftId), null)
    for (const [key, value] of otherSlots) assert.deepEqual(h.storage.get(key), value)
    t.diagnostic(`续写入口=1 次点按，续写期间云调用和本地草稿读写=0，回程读取=1，合辑聚合读取=0，发布写入=${writes().length}`)
  })
}

test('第455轮：续写原主题后，上一稿的正文和焦点事件不能修改下一稿', async t => {
  const { h, render, action, tap, tab, openTheme, writes, launch } = await collectionTagComposeFixture(t)
  const textarea = form => render(form).find(node => node.attr?.bindinput === 'onContentInput')
  const send = (form, node, type, detail = {}) => form[node.attr[`bind${type}`]]({
    type, detail, currentTarget: { dataset: { recovery: node.attr['data-recovery'] } },
  })
  await tab('collections')
  await openTheme('travel')
  const { form } = await launch()
  const firstTextarea = textarea(form)
  send(form, firstTextarea, 'input', { value: '已发布的第一稿', cursor: 7 })
  await tap(form, 'onSubmit')
  await tap(form, 'onContinueAfterPublish')

  const nextTextarea = textarea(form)
  assert.ok(nextTextarea)
  assert.equal(nextTextarea.attr.focus, false)
  send(form, firstTextarea, 'focus')
  send(form, firstTextarea, 'input', { value: '上一稿迟到的输入', cursor: 8 })
  t.diagnostic(`旧焦点接管=${Number(form.data.textareaFocused)}，旧正文混入=${Number(!!form.data.content)}`)
  assert.deepEqual([form.data.textareaFocused, form.data.content, form.data.canPost], [false, '', false])

  send(form, nextTextarea, 'focus')
  send(form, nextTextarea, 'input', { value: '独立的第二稿', cursor: 6 })
  send(form, firstTextarea, 'blur')
  assert.equal(form.data.textareaFocused, true)
  send(form, nextTextarea, 'blur')
  assert.equal(form.data.textareaFocused, false)
  await tap(form, exitBinding)
  assert.equal(h.readDraft('', undefined, form.draftId).content, '独立的第二稿')
  assert.deepEqual(writes().map(([, payload]) => [payload.content, payload.tag]), [['已发布的第一稿', 'travel']])
})

for (const outcome of ['取消', '发布照片', '发布纯文字']) {
  test(`第445轮：主题照片列表起稿并${outcome}`, async t => {
    const { h, rows, timeline, render, action, text, dispatch, flush, entry, tap, tab, openTheme,
      opens, writes, listReads, collectionReads, visible, launch } = await collectionTagComposeFixture(t, [], {
      sign: async ({ fileList }) => ({ fileList: fileList.map(fileID => ({ fileID, tempFileURL: 'https://fixture.invalid/uploaded.jpg' })) }),
      measureFile: () => 17,
    })
    rows[0].images = ['https://fixture.invalid/theme-source.jpg']
    await tab('collections')
    await openTheme('travel')
    await tap(timeline, 'onTogglePhotos')
    await pickTimelineMonth(timeline, action, dispatch, '2024-11')
    const scope = () => [timeline.data.viewMode, timeline.data.filterTag, timeline.data.dateYear,
      timeline.data.dateMonth, timeline.data.mediaFilter]
    assert.deepEqual(scope(), ['timeline', 'travel', 2024, 11, 'image'])
    assert.ok(visible('theme-source'))
    assert.equal(visible('theme-daily'), false)
    await dispatch(timeline, action(timeline, 'onSearchInput', 'bindinput'), 'bindinput', { value: '未提交的旅行搜索' })
    const direct = entry()
    const hasHint = render(timeline).some(node => node.attr?.class === 'collection-compose-hint' &&
      text(node).includes('纯文字'))
    const before = listReads().length
    const aggregates = collectionReads()
    if (!direct) await tap(timeline, 'onTogglePhotos')
    const { form } = await launch()
    assert.equal(opens(), 1)
    assert.equal(form.data.images.length, 0)
    const entryReads = listReads().length - before
    let published
    if (outcome === '取消') {
      await tap(form, exitBinding)
      assert.equal(writes().length, 0)
    } else {
      await dispatch(form, action(form, 'onPickMomentDate', 'bindchange'), 'bindchange', { value: '2024-11-23' })
      if (outcome === '发布照片') {
        h.controls.makeCloudFileId = path => `cloud://fixture/${path}`
        await tap(form, 'onPickAlbum')
        h.mediaPicks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: '/image.jpg' }] })
        await form.draftSaveQueue
      } else {
        dispatch(form, action(form, 'onContentInput', 'bindinput'), 'bindinput', { value: '合成旅行纯文字回忆' })
      }
      await tap(form, 'onSubmit')
      await flush()
      assert.equal(writes().length, 1)
      assert.deepEqual(writes().map(([, { tag, momentDate, images }]) => [tag, momentDate, images.length]),
        [['travel', '2024-11-23', Number(outcome === '发布照片')]])
      published = rows.at(-1)._id
      await tap(form, 'onReturnAfterSave')
    }
    await flush()
    const returnReads = listReads().slice(before + entryReads).map(([, { tag, year, month, mediaFilter }]) =>
      [tag, year, month, mediaFilter])
    const newVisible = published ? visible(published) : null
    t.diagnostic(`直达=${Number(Boolean(direct))}，点按=${direct ? 1 : 2}，起稿前列表读取=${entryReads}，` +
      `回程筛选=${JSON.stringify(scope())}，回程读取=${JSON.stringify(returnReads)}，新记录可见=${newVisible}，发布=${writes().length}`)
    assert.equal(direct?.tag, 'wx-button')
    assert.equal(hasHint, true)
    assert.equal(entryReads, 0)
    assert.deepEqual(scope(), ['timeline', 'travel', 2024, 11, 'image'])
    assert.equal(timeline.data.searchKeyword, '未提交的旅行搜索')
    assert.ok(action(timeline, 'onReturnToCollections'))
    assert.ok(visible('theme-source'))
    assert.equal(visible('theme-daily'), false)
    assert.deepEqual(returnReads, published ? [['travel', 2024, 11, 'image']] : [])
    assert.equal(collectionReads(), aggregates)
    assert.equal(newVisible, published ? outcome === '发布照片' : null)
    if (outcome === '发布纯文字') {
      await tap(timeline, 'onTogglePhotos')
      assert.ok(visible(published), '纯文字回忆可在取消照片筛选后查看')
      assert.deepEqual(scope(), ['timeline', 'travel', 2024, 11, ''])
    }
  })
}

for (const recover of [false, true]) {
  test(`第454轮：多选删换后核对照片并回原主题${recover ? '（失败重试）' : ''}`, async t => {
    const { h, rows, timeline, render, action, dispatch, flush, tap, tab, openTheme,
      writes, listReads, collectionReads, visible, launch } = await collectionTagComposeFixture(t, [], {
      sign: async ({ fileList }) => ({ fileList: fileList.map(fileID => ({ fileID, tempFileURL: 'https://fixture.invalid/photo.jpg' })) }),
      measureFile: () => 17,
    })
    rows[0].images = ['https://fixture.invalid/source.jpg']
    await tab('collections')
    await openTheme('travel')
    await tap(timeline, 'onTogglePhotos')
    await pickTimelineMonth(timeline, action, dispatch, '2024-11')
    const scope = () => [timeline.data.filterTag, timeline.data.dateYear, timeline.data.dateMonth, timeline.data.mediaFilter]
    const sourceScope = ['travel', 2024, 11, 'image']
    assert.deepEqual(scope(), sourceScope)
    assert.ok(visible('theme-source'))
    const readsBefore = listReads().length
    const aggregatesBefore = collectionReads()
    const { form } = await launch()
    t.after(() => { if (!form.unloaded) form.onUnload() })
    h.controls.makeCloudFileId = cloudPath => `cloud://fixture/${cloudPath}`
    const body = '合成正文\n选三张，删中间一张，再补一张。'
    const requestId = form.requestId
    const readDraft = () => h.readDraft('', undefined, form.draftId)
    await dispatch(form, action(form, 'onContentInput', 'bindinput'), 'bindinput', { value: body })
    await dispatch(form, action(form, 'onPickMomentDate', 'bindchange'), 'bindchange', { value: '2024-11-23' })
    const pick = async () => {
      const album = render(form).find(node => node.attr?.bindtap === 'onPickAlbum')
      assert.equal(!!album?.attr.disabled, false)
      await dispatch(form, album)
      const picker = h.mediaPicks.at(-1)
      assert.deepEqual(Array.from(picker.sourceType), ['album', 'camera'])
      return picker
    }
    const selectPhotos = async (picker, paths) => {
      for (const file of paths) h.files.add(file)
      const files = { errMsg: 'chooseMedia:ok', tempFiles: paths.map(tempFilePath => ({ fileType: 'image', tempFilePath })) }
      picker.success(files)
      picker.complete(files)
      await form.draftSaveQueue
    }
    const initial = ['/photo-a.jpg', '/photo-b.png', '/photo-c.webp']
    await selectPhotos(await pick(), initial)
    const [first, removed, third] = readDraft().images
    assert.deepEqual([first, removed, third].map(file => path.extname(file)), ['.jpg', '.png', '.webp'])
    const slotsBeforeDelete = form.data.mediaRemaining
    openPhotoTools(form)
    const remove = render(form).find(node => node.attr?.catchtap === 'onRemoveImage' && node.attr['data-index'] === 1)
    await dispatch(form, remove, 'catchtap')
    await flush()
    await form.draftSaveQueue
    assert.deepEqual(Array.from(form.data.images), [initial[0], initial[2]])
    assert.deepEqual(readDraft().images, [first, removed, third])
    await h.expirePhotoRemoval(form)
    assert.deepEqual(readDraft().images, [first, third])
    assert.equal(form.data.mediaRemaining, slotsBeforeDelete + 1)
    if (recover) {
      const picker = await pick()
      const error = { errMsg: 'chooseMedia:fail synthetic offline' }
      picker.fail(error)
      picker.complete(error)
      assert.deepEqual(h.toasts, ['没能选到媒体'])
      assert.equal(form.data.mediaPickerPending, false)
      assert.equal(readDraft().content, body)
      assert.deepEqual(readDraft().images, [first, third])
    }
    await selectPhotos(await pick(), ['/photo-d.gif'])
    const order = readDraft().images
    assert.deepEqual(order.slice(0, 2), [first, third])
    assert.equal(path.extname(order[2]), '.gif')
    assert.equal(order.length, 3)
    assert.equal(form.data.mediaRemaining, slotsBeforeDelete)
    const localOrder = Array.from(form.data.images)
    assert.deepEqual(localOrder.map(file => path.extname(file)), ['.jpg', '.webp', '.gif'])
    assert.equal(listReads().length, readsBefore)
    const observe = observeRound350Draft(h, form)
    await tap(form, 'onOpenDraftPreview')
    const preview = () => render(form).find(node => node.attr?.class === 'compose-draft-preview card-soft')
    const previewPhotos = () => composeTreeNodes(preview()).filter(node => node.tag === 'wx-image').map(node => node.attr.src)
    assert.ok(preview())
    assert.ok(composeNodeText(preview()).includes(body))
    assert.ok(composeNodeText(preview()).includes('2024-11-23'))
    const tagStamp = composeTreeNodes(preview()).find(node => node.attr?.class === 'compose-draft-preview__stamp')
    assert.ok(tagStamp)
    assert.equal(composeNodeText(tagStamp), '旅行')
    const direct = previewPhotos()
    const strip = composeTreeNodes(preview()).find(node => node.attr?.class === 'compose-draft-preview__photos')
    const extraReviewTaps = Number(direct.length < localOrder.length)
    if (extraReviewTaps) {
      await tap(form, 'onToggleDraftCoverPicker')
      assert.deepEqual(previewPhotos(), localOrder)
    }
    const close = render(form).find(node => node.attr?.['bind:close'] === 'onCloseDraftPreview')
    await dispatch(form, close, 'bind:close')
    assert.deepEqual(await observe(), round350ReadOnly)
    assert.deepEqual(readDraft().images, order)
    assert.equal(readDraft().requestId, requestId)

    if (recover) {
      h.controls.upload = ({ fileID, success, fail }) => {
        if (h.uploads.at(-1).filePath === order[2]) fail(new Error('synthetic upload failure'))
        else success({ fileID })
      }
      await tap(form, 'onSubmit')
      assert.match(form.data.uploadFailure, /上传图片失败 · 第 3 个文件/)
      assert.deepEqual(readDraft().images, order)
      assert.equal(readDraft().content, body)
      assert.equal(readDraft().requestId, requestId)
      assert.equal(writes().length, 0)
      assert.equal(listReads().length, readsBefore)
      assert.equal(h.navigations.includes('back'), false)
      delete h.controls.upload
    }
    const submit = action(form, 'onSubmit')
    await Promise.all([dispatch(form, submit), dispatch(form, submit)])
    assert.equal(form.data.saved, true, form.data.uploadFailure || h.toasts.at(-1))
    assert.equal(writes().length, 1)
    const payload = writes()[0][1]
    const uploadsFor = file => h.uploads.filter(upload => upload.filePath === file)
    assert.deepEqual(order.map(file => uploadsFor(file).length), [1, 1, recover ? 4 : 1])
    assert.equal(uploadsFor(removed).length, 0)
    assert.deepEqual(payload.images, order.map(file => uploadsFor(file).at(-1).fileID))
    assert.deepEqual([payload.requestId, payload.content, payload.momentDate, payload.tag], [requestId, body, '2024-11-23', 'travel'])
    const published = rows.at(-1)._id
    assert.deepEqual(rows.at(-1).images, payload.images)
    assert.equal(listReads().length, readsBefore)

    if (recover) {
      const cloud = h.controls.cloud
      let failRefresh = true
      h.controls.cloud = (name, args) => {
        if (name === 'listMoments' && failRefresh) {
          failRefresh = false
          return { ok: false, error: '合成来源刷新失败' }
        }
        return cloud(name, args)
      }
    }
    await tap(form, 'onReturnAfterSave')
    await flush()
    assert.deepEqual(scope(), sourceScope)
    assert.ok(visible('theme-source'))
    if (recover) {
      assert.equal(visible(published), false)
      assert.equal(listReads().length - readsBefore, 1)
      await tap(timeline, 'onRetry')
      await flush()
    }
    assert.ok(visible(published))
    assert.deepEqual(scope(), sourceScope)
    assert.equal(listReads().length - readsBefore, recover ? 2 : 1)
    assert.deepEqual(listReads().slice(readsBefore).map(([, { tag, year, month, mediaFilter }]) => [tag, year, month, mediaFilter]),
      recover ? [sourceScope, sourceScope] : [sourceScope])
    assert.equal(collectionReads(), aggregatesBefore)
    assert.equal(h.navigations.filter(target => target === 'back').length, 1)
    assert.equal(writes().length, 1)
    assert.equal(readDraft(), null)
    t.diagnostic(`相册打开=${h.mediaPicks.length}，照片=3→2→3，成稿直接可核对=${direct.length}/3，额外点按=${extraReviewTaps}，核对额外读写和滚动=0，` +
      `上传=${h.uploads.length}（删图上传=0），发布=${writes().length}，返回=1，来源读取=${listReads().length - readsBefore}，合辑聚合=0`)
    assert.deepEqual(direct, localOrder, '打开成稿即可按最终顺序核对全部照片')
    assert.equal(strip?.attr.scrollX, true)
    assert.deepEqual(composeTreeNodes(strip).filter(node => node.tag === 'wx-image').map(node => node.attr.ariaLabel),
      ['放大查看第 2 张照片', '放大查看第 3 张照片'])
  })
}

test('第445轮：普通时间线的原生照片按钮切换筛选并拒绝旧事件', async t => {
  const { rows, timeline, render, action, text, dispatch, listReads, visible } = await collectionTagComposeFixture(t)
  rows[0].images = ['https://fixture.invalid/theme-source.jpg']
  rows[1].momentDate = '2024-11-19'
  await pickTimelineMonth(timeline, action, dispatch, '2024-11')
  const controls = () => render(timeline).filter(node => node.attr?.bindtap === 'onTogglePhotos')
  const apply = () => dispatch(timeline, action(timeline, 'onApplyTimelineFilters'))
  await openTimelineFilters(timeline, action, dispatch)
  const [off] = controls()
  assert.equal(controls().length, 1)
  assert.equal(text(off), '只看照片')
  assert.equal(off.attr.ariaPressed, false)
  assert.ok(visible('theme-daily'))
  const before = listReads().length
  await dispatch(timeline, off)
  assert.equal(listReads().length, before)
  assert.ok(visible('theme-daily'))
  await apply()
  await openTimelineFilters(timeline, action, dispatch)
  const [on] = controls()
  assert.equal(controls().length, 1)
  assert.equal(on.attr.ariaPressed, true)
  assert.ok(visible('theme-source'))
  assert.equal(visible('theme-daily'), false)
  await dispatch(timeline, off)
  assert.equal(controls()[0].attr.ariaPressed, true)
  await dispatch(timeline, on)
  assert.equal(controls()[0].attr.ariaPressed, false)
  assert.equal(listReads().length, before + 1)
  await apply()
  assert.ok(visible('theme-daily'))
  const queries = listReads().slice(before).map(([, { year, month, mediaFilter }]) => [year, month, mediaFilter ?? ''])
  assert.deepEqual(queries, [[2024, 11, 'image'], [2024, 11, '']])
  t.diagnostic(`编译节点=${off.tag}，按下状态=false→true→false，每次切换读取 1 次，旧事件读取 0 次`)
  assert.equal(off.tag, 'wx-button')
  assert.equal(on.tag, 'wx-button')
})

test('round 253: a located recap draft stays editable after rejection and recovers through Footprints', async () => {
  const { loadCloud, post } = require('./verify-map-boundaries.cjs')
  const routes = ['pages/moments/moments', 'pages/compose/compose', 'pages/profile/profile',
    'subpages/map/map', 'pages/moment-detail/moment-detail', 'subpages/map/components/footprint-map/footprint-map']
  const renderers = compileTemplates(routes)
  const nodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : []
  const text = node => typeof node === 'string' ? node : node.children.map(text).join('')
  const render = page => nodes(renderers.get(page.route)(page.data))
  const one = (page, attribute, value, context = () => true) => {
    const matches = render(page).filter(node => node.attr?.[attribute] === value && context(node))
    assert.equal(matches.length, 1, `${page.route}: ${attribute}=${value}`)
    return matches[0]
  }
  const checkedAction = (page, name, label) => {
    const node = one(page, 'bindtap', name)
    assert.equal(text(node).trim(), label)
    assert.notEqual(node.attr.disabled, true)
    assert.ok(!node.attr.class?.split(/\s+/).includes('is-disabled'))
    return node
  }
  const tap = (page, node, dataset = {}) => page[node.attr.bindtap]({ currentTarget: { dataset } })
  const routeOptions = (url, route) => {
    const parsed = new URL(url, 'https://ours.test')
    assert.equal(parsed.pathname, `/${route}`)
    return Object.fromEntries(parsed.searchParams)
  }
  const flush = () => new Promise(resolve => setImmediate(resolve))

  const location = { name: '河岸花园', address: '上海市浦东新区测试路 1 号', latitude: 31.22, longitude: 121.48 }
  const otherLocation = { ...location, address: '上海市闵行区测试路 2 号', latitude: 31.11 }
  const rows = [post('earlier-memory', 31.11, 121.48, {
    location: otherLocation, content: '另一站的原文', momentDate: '2024-11-18', sortAt: Date.parse('2024-11-18T12:00:00Z'),
  }), post('other-month', 31.22, 121.48, {
    location, content: '同一站上个月的原文', momentDate: '2024-10-18', sortAt: Date.parse('2024-10-18T12:00:00Z'),
  })]
  const initialIds = new Set(rows.map(row => row._id))
  const cloud = loadCloud(rows)
  const connect = harness => {
    harness.session.openid = 'owner'
    Object.assign(harness.session.couple, { id: 'space', startDate: '2020-01-01' })
    harness.session.couple.memberA.openid = harness.session.openid
    harness.controls.cloud = (action, payload) => cloud.invoke(action, payload)
  }
  // December 1 in UTC+8 while the UTC clock still reads November.
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [Clock.now()])) }
    static now() { return Date.parse('2025-11-30T16:05:00Z') }
  }
  const first = scenario(undefined, Clock)
  const open = async harness => {
    connect(harness)
    const recap = harness.mount(routes[0])
    await recap.onShow()
    assert.equal(recap.data.recapMonth, 12)
    const recapTab = one(recap, 'data-mode', 'recap')
    tap(recap, recapTab, { mode: recapTab.attr['data-mode'] })
    await flush()
    const details = one(recap, 'bindtap', 'onToggleRecapDetails')
    tap(recap, details, { monthKey: details.attr['data-month-key'], revision: details.attr['data-revision'] })
    const yearPicker = one(recap, 'bindchange', 'onPickRecapYear',
      node => nodes(node).some(child => child.attr?.class === 'recap-year'))
    const yearIndex = recap.data.recapYears.indexOf(2024)
    assert.ok(yearIndex >= 0)
    recap[yearPicker.attr.bindchange]({
      currentTarget: { dataset: { revision: yearPicker.attr['data-revision'] } },
      detail: { value: String(yearIndex) },
    })
    const month = one(recap, 'data-month', 11)
    tap(recap, month, {
      month: month.attr['data-month'], year: month.attr['data-year'], revision: month.attr['data-revision'],
    })
    await flush()
    assert.equal(recap.data.recapStats?.total, 1)
    assert.equal(recap.data.secondaryError, '')
    const before = harness.navigations.length
    const action = checkedAction(recap, 'onTapRecapCompose', '补记本月')
    tap(recap, action, { monthKey: action.attr['data-month-key'], recapRevision: action.attr['data-recap-revision'] })
    assert.equal(harness.navigations.length, before + 1)
    const options = routeOptions(harness.navigations.at(-1), routes[1])
    assert.deepEqual(options, { recapMonth: '2024-11' })
    recap.onHide()
    const form = await harness.open(options)
    harness.controls.pages = [recap, form]
    harness.controls.onNavigateBack = async () => {
      assert.equal(harness.controls.pages.pop(), form)
      form.onHide()
      form.onUnload()
      await recap.onShow()
    }
    assert.equal(form.data.minMomentDate, '2020-01-01')
    assert.equal(form.data.maxMomentDate, '2025-12-01')
    return form
  }
  const form = await open(first)
  first.controls.location = location
  const pickLocation = () => tap(form, one(form, 'bindtap', 'onPickLocation'))
  first.controls.locationError = { errMsg: 'chooseLocation:fail auth deny' }
  pickLocation()
  assert.equal(form.data.locationFull, null)
  assert.equal(first.modals.at(-1).title, '需要位置权限')
  first.modals.at(-1).success({ confirm: true })
  assert.equal(first.settings.length, 1)
  delete first.controls.locationError
  pickLocation()
  const input = page => one(page, 'bindinput', 'onContentInput')
  const type = (page, value) => page[input(page).attr.bindinput]({ detail: { value } })
  const checkDraft = (harness, page, value, pending) => {
    assert.equal(page.data.fromRecap, true)
    assert.equal(page.data.momentDate, '2024-11-01')
    assert.equal(page.requestId, requestId)
    assert.equal(page.data.pendingResult, pending)
    assert.equal(input(page).attr.value, value)
    assert.equal(Boolean(input(page).attr.disabled), pending)
    const headerLocation = one(page, 'bindtap', 'onPickLocation', node => node.tag === 'wx-view')
    assert.match(text(headerLocation), /河岸花园/)
    assert.equal(headerLocation.attr.ariaDisabled, pending)
    assert.match(text(headerLocation), /河岸花园.*浦东新区/)
    const disk = harness.readDraft()
    assert.equal(disk.requestId, requestId)
    assert.equal(disk.pendingResult, pending)
    assert.equal(disk.momentDate, '2024-11-01')
    assert.equal(disk.content, value)
    assert.deepEqual(structuredClone(disk.locationFull), location)
  }
  const exit = async (harness, page) => {
    const before = harness.navigations.length
    await chooseComposeExit(page, checkedAction(page, exitBinding, '离开'))
    assert.deepEqual(harness.navigations.slice(before), ['back'])
    assert.equal(harness.controls.pages.length, 1)
    await page.draftSaveQueue
  }
  const submit = (page, label) => tap(page, checkedAction(page, 'onSubmit', label))
  const requestId = form.requestId
  assert.ok(requestId)
  const original = '傍晚坐在河岸花园的长椅上。'
  const corrected = '傍晚坐在河岸花园的长椅上。散步后看见了晚霞。'
  type(form, original)
  first.controls.cloud = (action, payload) => action === 'addMoment'
    ? { ok: false, error: '已达到动态数量额度，请联系管理员' } : cloud.invoke(action, payload)
  await submit(form, '保存')
  assert.equal(first.toasts.at(-1), '已达到动态数量额度，请联系管理员')
  assert.equal(rows.length, initialIds.size)
  checkDraft(first, form, original, false)
  type(form, corrected)
  assert.equal(input(form).attr.value, corrected)
  await exit(first, form)

  const second = first.restart()
  const restored = await open(second)
  checkDraft(second, restored, corrected, false)
  second.controls.cloud = (action, payload) => action === 'addMoment'
    ? transportFailure() : cloud.invoke(action, payload)
  await submit(restored, '保存')
  assert.equal(rows.length, initialIds.size)
  checkDraft(second, restored, corrected, true)
  assert.match(text(renderers.get(restored.route)(restored.data)), /保存结果待确认/)
  checkedAction(restored, 'onSubmit', '查询保存结果')
  await exit(second, restored)

  const third = second.restart()
  const pending = await open(third)
  checkDraft(third, pending, corrected, true)
  assert.match(text(renderers.get(pending.route)(pending.data)), /保存结果待确认/)
  let releaseLookup
  let lookupStarted
  const lookupGate = new Promise(resolve => { releaseLookup = resolve })
  const started = new Promise(resolve => { lookupStarted = resolve })
  third.controls.cloud = async (action, payload) => {
    if (action === 'getPublishedMoment') {
      lookupStarted()
      await lookupGate
    }
    return cloud.invoke(action, payload)
  }
  const confirming = submit(pending, '查询保存结果')
  await started
  const visibleWhileChecking = text(renderers.get(pending.route)(pending.data))
  releaseLookup()
  await confirming
  assert.equal(pending.data.publishResultNotFound, true)
  assert.equal(third.readDraft().pendingResult, true)
  assert.equal(rows.length, initialIds.size)
  assert.ok(!third.calls.some(([action]) => action === 'addMoment' || action === 'validateMoment'))
  const resubmit = checkedAction(pending, 'onRetryOriginalPublish', '重新提交这份回忆')
  await tap(pending, resubmit, { recovery: resubmit.attr['data-recovery'], attempt: resubmit.attr['data-attempt'] })
  assert.match(visibleWhileChecking, /正在确认发布结果/)
  assert.doesNotMatch(visibleWhileChecking, /保存结果待确认|草稿已保存到本机/)
  await flush()
  const publishActions = ['getPublishedMoment', 'validateMoment', 'addMoment']
  for (const harness of [first, second, third]) {
    const publishCalls = harness.calls.filter(([action]) => publishActions.includes(action))
    const expectedActions = harness === second ? [...publishActions, 'addMoment'] : harness === third ? ['getPublishedMoment', ...publishActions] : publishActions
    assert.deepEqual(actions(publishCalls), expectedActions)
    for (const [action, payload] of publishCalls) {
      assert.equal(payload.coupleId, 'space')
      if (action !== 'validateMoment') assert.equal(payload.requestId, requestId)
    }
    assert.equal(harness.uploads.length, 0)
  }
  assert.equal(pending.data.saved, true)
  assert.deepEqual(third.navigations.slice(1), [])
  await tap(pending, checkedAction(pending, 'onReturnAfterSave', '返回月回顾'))
  assert.deepEqual(third.navigations.slice(1), ['back'])
  assert.equal(third.controls.pages.length, 1)
  assert.equal(third.controls.pages[0].data.recapStats?.total, 2)
  assert.equal(third.readDraft(), null)
  assert.equal(rows.length, initialIds.size + 1)
  const [published] = rows.filter(row => !initialIds.has(row._id))
  assert.equal(published.content, corrected)
  assert.equal(published.momentDate, '2024-11-01')
  assert.equal(published.authorOpenid, 'owner')
  assert.equal(published.authorRole, 'A')
  assert.equal(published.coupleId, 'space')
  assert.deepEqual(published.location, location)
  assert.deepEqual(published.images, [])

  const profile = third.mount(routes[2])
  await profile.onShow()
  assert.equal(profile.data.profileError, '')
  const footprintEntry = one(profile, 'bindtap', 'onTapMap')
  assert.equal(footprintEntry.tag, 'wx-button')
  assert.equal(footprintEntry.attr.ariaLabel, '我们的足迹，一起走过的城与地')
  tap(profile, footprintEntry)
  assert.deepEqual(third.navigations.slice(2), ['/subpages/map/map'])
  profile.onHide()
  const map = third.mount(routes[3])
  map.onLoad()
  await map.onShow()
  await flush()
  assert.equal(map.data.placeCount, 2)
  const locationKey = '31.2200,121.4800'
  const chip = one(map, 'data-id', locationKey)
  assert.equal(chip.attr.ariaLabel, `${location.name}，${location.address}，2 条回忆，最近记录 2024.11.1`)
  const mapBinding = one(map, 'bindselect', 'onSelectMapPlace')
  const component = third.mountComponent(routes[5], {
    places: map.data.places,
    selectedId: mapBinding.attr.selectedId,
    overview: mapBinding.attr.overview,
    themeId: mapBinding.attr.themeId,
  }, (event, detail) => {
    assert.equal(event, 'select')
    map[mapBinding.attr.bindselect]({ detail })
  })
  const marker = component.data.markers.find(item => item.latitude === location.latitude)
  assert.ok(marker.callout.content.includes(location.address))
  const mapNode = one(component, 'bindmarkertap', 'onMarkerTap')
  component[mapNode.attr.bindmarkertap]({ detail: { markerId: marker.id } })
  await flush()
  assert.equal(map.data.selectedPlaceId, locationKey)
  const story = one(map, 'id', 'footprint-place-story')
  assert.ok(['onTapStory', 'onOpenMapStory'].includes(story.attr.bindtap))
  assert.match(text(story), /2 条回忆/)
  assert.ok(text(story).includes(corrected))

  const openPlace = one(map, 'catchtap', 'onOpenPlace', node => !node.attr['data-media-filter'])
  assert.equal(text(openPlace), '查看全部回忆')
  map[openPlace.attr.catchtap]({ currentTarget: { dataset: { placeActionRevision: openPlace.attr['data-place-action-revision'] } } })
  assert.equal(third.navigations.at(-1), '/pages/moments/moments')
  map.onUnload()
  const [timeline] = third.controls.pages
  await timeline.onShow()
  assert.equal(timeline.data.locationKey, locationKey)
  const filterToggle = one(timeline, 'bindtap', 'onToggleTimelineFilters')
  await tap(timeline, filterToggle, { actionRevision: filterToggle.attr['data-action-revision'] })
  const monthPicker = one(timeline, 'bindchange', 'onPickPlaceMonth')
  assert.equal(monthPicker.attr.fields, 'month')
  assert.ok(render(timeline).some(node => node.attr?.['data-id'] === 'other-month' && node.attr.bindtap === 'onTapScene'))
  await timeline[monthPicker.attr.bindchange]({
    detail: { value: '2024-11' },
    currentTarget: { dataset: { pickerRevision: monthPicker.attr['data-picker-revision'], draftRevision: monthPicker.attr['data-draft-revision'] } },
  })
  const apply = one(timeline, 'bindtap', 'onApplyTimelineFilters')
  await tap(timeline, apply, { draftRevision: apply.attr['data-draft-revision'], actionRevision: apply.attr['data-action-revision'] })
  const scenes = render(timeline).filter(node => node.attr?.bindtap === 'onTapScene')
  assert.deepEqual(scenes.map(node => node.attr['data-id']), [published._id])
  assert.ok(text(scenes[0]).includes(corrected))
  tap(timeline, scenes[0], {
    id: scenes[0].attr['data-id'], feedSceneRevision: scenes[0].attr['data-feed-scene-revision'],
  })
  const detailOptions = routeOptions(third.navigations.at(-1), routes[4])
  assert.equal(detailOptions.id, published._id)
  assert.deepEqual(JSON.parse(detailOptions.filters), { locationKey, year: 2024, month: 11 })
  const detail = third.mount(routes[4])
  await Promise.all([detail.onLoad(detailOptions), detail.onShow()])
  const caption = render(detail).filter(node => node.attr?.class?.split(/\s+/).includes('caption'))
  assert.deepEqual(caption.map(text), [corrected])
})

test('ordinary media receipt is stored before create leaves and survives a new process', async () => {
  const first = scenario()
  const form = await first.open()
  content(form, '进程重启前的草稿')
  form.setData({ images: ['/image.jpg'] })
  const reachedCloud = new Promise(resolve => {
    first.controls.cloud = (action, payload) => {
      if (action !== 'addMoment') return absent
      const draft = first.readDraft()
      assert.equal(draft.requestId, payload.requestId)
      assert.equal(draft.pendingResult, true)
      assert.match(draft.images[0], /^\/data\/ours-draft-/)
      assert.deepEqual([...JSON.parse(draft.pendingMediaReceipts[0])[0]], payload.images)
      assert.equal(payload.images[0], first.uploads[0].fileID)
      resolve(saved(payload))
      return new Promise(() => {})
    }
  })
  const submission = form.onSubmit()
  const committed = await Promise.race([reachedCloud, submission.then(() => assert.fail('create never reached cloud'))])
  const restarted = first.restart()
  const restored = await restarted.open()
  assert.equal(restored.requestId, form.requestId)
  assert.equal(restored.data.pendingResult, true)
  restarted.controls.cloud = () => committed
  await restored.onSubmit()
  assert.deepEqual(actions(restarted.calls), ['getPublishedMoment'])
  assert.equal(restarted.readDraft(), null)
})

for (const pendingResult of [false, true]) {
  test(`skipping a lost draft photo keeps the newly selected photo (${pendingResult ? 'previous result pending' : 'new draft'})`, async () => {
    const first = scenario()
    const form = await first.open()
    form.setData({ images: ['/image.jpg'], pendingResult })
    form.onHide()
    await form.draftSaveQueue
    const original = first.readDraft()
    assert.equal(original.images.length, 1)
    first.files.delete(original.images[0])
    first.files.delete('/image.jpg')
    first.files.add('/new.jpg')

    const harness = first.restart()
    harness.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload) : absent
    const restored = await harness.open()
    assert.equal(restored.data.images.length, 0)
    assert.equal(restored.data.missingDraftMedia, true)
    if (pendingResult) {
      const stale = await first.restart().open({ draftRequest: original.requestId })
      assert.equal(stale.data.editError, '这份草稿已变化，请返回后重新打开')
      assert.equal(stale.data.canPost, false)
      stale.onUnload()
      restored.onSkipMissingDraftMedia()
      assert.equal(harness.modals.length, 0)
      await restored.onSubmit()
      await retryMissingResult(harness, restored)
      assert.equal(harness.calls[0][0], 'getPublishedMoment')
      assert.equal(harness.calls[0][1].requestId, original.requestId)
      assert.equal(restored.data.pendingResult, false)
      assert.equal(restored.data.publishCorrection, true)
    }

    await restored.onPickAlbum()
    harness.mediaPicks[0].success({ tempFiles: [{ fileType: 'image', tempFilePath: '/new.jpg' }] })
    assert.deepEqual([...restored.data.images], ['/new.jpg'])
    restored.onSkipMissingDraftMedia()
    assert.match(harness.modals[0].content, /新添加的照片.*保留/)
    harness.modals[0].success({ confirm: false, cancel: true })
    await restored.onSubmit()
    assert.equal(restored.data.missingDraftMedia, true)
    const unconfirmed = harness.readDraft()
    assert.equal(unconfirmed.missingMedia, true)
    assert.equal(unconfirmed.images.length, 1)
    assert.ok(harness.files.has(unconfirmed.images[0]))
    assert.ok(!actions(harness.calls).includes('addMoment'))
    assert.equal(harness.uploads.length, 0)

    restored.onSkipMissingDraftMedia()
    harness.modals[1].success({ confirm: true })
    await restored.draftSaveQueue
    assert.equal(harness.readDraft().missingMedia, false)
    assert.equal(harness.readDraft().images[0], unconfirmed.images[0])
    assert.ok(!actions(harness.calls).includes('addMoment'))
    assert.equal(harness.uploads.length, 0)

    await restored.onSubmit()
    const publish = harness.calls.find(([action]) => action === 'addMoment')?.[1]
    assert.equal(publish?.requestId, original.requestId)
    assert.deepEqual(harness.uploads.map(upload => upload.filePath), unconfirmed.images)
    assert.deepEqual(publish.images, [harness.uploads[0].fileID])
  })
}

for (const restart of [false, true]) {
  test(`#60 an unpublished video can be saved after its optional poster is lost (${restart ? 'restart' : 'same page'})`, async () => {
    const first = scenario()
    first.files.add('/poster.jpg')
    const form = await first.open()
    form.setData({ video: '/video.mp4', videoCover: '/poster.jpg' })
    content(form, '保留的视频草稿')
    form.onHide()
    await form.draftSaveQueue
    const original = first.readDraft()
    assert.match(original.videoCover, /^\/data\/ours-draft-/)
    first.files.delete(original.videoCover)
    first.files.delete('/poster.jpg')

    const harness = restart ? first.restart() : first
    let restored = form
    if (restart) {
      first.files.delete('/video.mp4')
      restored = await harness.open()
      assert.equal(restored.data.video, original.video)
      assert.equal(restored.data.videoCover, '')
      assert.equal(restored.data.missingDraftMedia, false)
    } else {
      await form.onShow()
    }
    harness.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload) : absent
    await restored.onSubmit()
    const publish = harness.calls.find(([action]) => action === 'addMoment')?.[1]
    assert.ok(publish, 'the user can save without first acknowledging missing media')
    assert.equal(publish.requestId, original.requestId)
    assert.equal(publish.content, original.content)
    assert.equal(publish.videos.length, 1)
    assert.ok(!publish.videoCover)
    assert.equal(harness.readDraft(), null)
  })
}

for (const state of ['pendingResult', 'publishCorrection']) {
  test(`#60 a missing poster is still reported while the original publish is unresolved (${state})`, async () => {
    const first = scenario()
    first.files.add('/poster.jpg')
    const form = await first.open()
    form.setData({ video: '/video.mp4', videoCover: '/poster.jpg', [state]: true })
    content(form, '等待确认的视频')
    form.onHide()
    await form.draftSaveQueue
    const original = first.readDraft()
    first.files.delete(original.videoCover)
    const restarted = first.restart()
    const restored = await restarted.open()
    assert.equal(restored.requestId, original.requestId)
    assert.equal(restored.data[state], true)
    assert.equal(restored.data.video, original.video)
    assert.equal(restored.data.videoCover, '')
    assert.equal(restored.data.missingDraftMedia, true)
  })
}

test('ordinary media creation is blocked if its pending receipt cannot be stored', async () => {
  const harness = scenario()
  const form = await harness.open()
  content(form, '应当保留的内容')
  form.setData({ images: ['/image.jpg'] })
  harness.controls.rejectPendingWrite = true
  await form.onSubmit()
  assert.deepEqual(actions(harness.calls), ['getPublishedMoment', 'validateMoment'])
  assert.equal(harness.uploads.length, 1)
  assert.equal(harness.readDraft().pendingResult, false)
  assert.equal(harness.readDraft().content, '应当保留的内容')
  assert.equal(form.data.pendingResult, false)
})

test('a late success keeps a newer draft revision using the same request ID', async () => {
  const harness = scenario()
  const form = await harness.open()
  content(form, '原草稿')
  form.setData({ images: ['/image.jpg'] })
  harness.controls.cloud = async (action, payload) => {
    if (action !== 'addMoment') return absent
    await harness.saveDraft({ ...harness.readDraft(), content: '较新的草稿', pendingResult: false, pendingMediaReceipts: [] })
    return saved(payload)
  }
  await form.onSubmit()
  assert.equal(harness.readDraft().requestId, form.requestId)
  assert.equal(harness.readDraft().content, '较新的草稿')
})

async function uncertainPublish(harness, type = 'image', date) {
  const form = await harness.open()
  if (date) pickReceiptDate(form, date)
  content(form, '原草稿')
  if (type === 'image') form.setData({ images: ['/image.jpg'] })
  else form.setData({ video: '/video.mp4' })
  let prior
  harness.controls.cloud = (action, payload) => {
    if (action !== 'addMoment') return absent
    prior ||= saved(payload)
    return transportFailure()
  }
  await form.onSubmit()
  assert.deepEqual(actions(harness.calls), [
    'getPublishedMoment', 'validateMoment', ...(type === 'video' ? ['validateMoment'] : []), 'addMoment', 'addMoment',
  ])
  assert.equal(form.data.pendingResult, true)
  assert.equal(harness.readDraft().pendingResult, true)
  assert.deepEqual(harness.releases[0], { ids: ['cloud://uploaded-1'], used: [] })
  return { form, prior, requestId: form.requestId }
}

for (const lookupFails of [false, true]) {
  test(`cancelled confirmation preserves the old draft when the lookup ${lookupFails ? 'fails' : 'finds it'}`, async () => {
    const first = scenario()
    const { prior, requestId } = await uncertainPublish(first)
    first.files.delete('/image.jpg')
    const harness = first.restart()
    const form = await harness.open()
    const oldDraft = harness.readDraft()
    let finishLookup
    let lookupStarted
    const started = new Promise(resolve => { lookupStarted = resolve })
    const lookup = new Promise((resolve, reject) => {
      finishLookup = () => lookupFails ? reject(new Error('network unavailable')) : resolve(prior)
    })
    harness.controls.cloud = action => {
      assert.equal(action, 'getPublishedMoment')
      lookupStarted()
      return lookup
    }
    const confirmation = form.onSubmit()
    assert.equal(form.data.uploadHint, '正在准备草稿…')
    assert.equal(form.data.uploadProgress, -1)
    await started
    const checkingHint = form.data.uploadHint
    const checkingProgress = form.data.uploadProgress
    tapComposeUploadCancel(form)
    const cancellingHint = form.data.uploadHint
    assert.equal(form.data.canCancelUpload, false)
    finishLookup()
    await confirmation

    assert.equal(form.data.posting, false)
    assert.equal(form.data.pendingResult, true)
    assert.deepEqual(harness.readDraft(), oldDraft)
    assert.ok(harness.files.has(oldDraft.images[0]))
    assert.deepEqual(actions(harness.calls), Array(lookupFails ? 2 : 1).fill('getPublishedMoment'))
    assert.deepEqual(harness.uploads, [])
    assert.deepEqual(harness.navigations, [])
    assert.equal(harness.toasts.at(-1), '已取消确认')
    assert.equal(checkingHint, '正在确认保存结果…')
    assert.equal(checkingProgress, -1)
    assert.equal(cancellingHint, '正在取消…')

    harness.controls.cloud = () => prior
    await form.onSubmit()
    assert.equal(harness.calls.at(-1)[1].requestId, requestId)
    assert.equal(harness.readDraft(), null)
    assert.equal(form.data.saved, true)
    assert.equal(harness.toasts.includes('已保存'), false)
  })
}

async function retryMissingResult(harness, form) {
  assert.equal(form.data.pendingResult, true)
  assert.equal(form.data.publishResultNotFound, true)
  assert.equal(harness.readDraft().pendingResult, true)
  assert.equal(harness.readDraft().requestId, form.requestId)
  const node = compiledComposeAction(form, 'onRetryOriginalPublish')
  await form.onRetryOriginalPublish({ currentTarget: { dataset: {
    recovery: node.attr['data-recovery'], attempt: node.attr['data-attempt'],
  } } })
}

async function rejectOnRetry(harness, form) {
  const start = harness.calls.length
  harness.controls.cloud = action => action === 'validateMoment' ? rejected : absent
  await form.onSubmit()
  assert.deepEqual(actions(harness.calls.slice(start)), ['getPublishedMoment'])
  await retryMissingResult(harness, form)
  assert.deepEqual(actions(harness.calls.slice(start)), ['getPublishedMoment', 'getPublishedMoment', 'validateMoment'])
  assert.equal(form.data.pendingResult, false, 'definitive media rejection should unlock the form')
  assert.equal(harness.readDraft().pendingResult, false)
}

test('definitive rejection unlocks the persisted draft, then correction reconciles and creates with its original request ID', async () => {
  const harness = scenario()
  const { form, requestId } = await uncertainPublish(harness)
  await rejectOnRetry(harness, form)
  form.onUnload()
  const restored = await harness.open()
  assert.equal(restored.requestId, requestId)
  assert.equal(restored.data.pendingResult, false)
  restored.onRemoveImage({ currentTarget: { dataset: { index: 0, src: restored.data.images[0] } } })
  content(restored, '已修正')
  harness.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload) : absent
  const start = harness.calls.length
  await restored.onSubmit()
  const retry = harness.calls.slice(start)
  assert.deepEqual(actions(retry), ['getPublishedMoment', 'validateMoment', 'addMoment'])
  assert.equal(retry[0][1].requestId, requestId)
  assert.equal(retry[2][1].requestId, requestId)
  assert.equal(retry[2][1].content, '已修正')
  assert.deepEqual(retry[2][1].images, [])
  assert.equal(harness.readDraft(), null)
  assert.equal(restored.data.saved, true)
  assert.equal(harness.toasts.includes('已保存'), false)
})

test('an old commit found at reconciliation or returned from create preserves corrections and links to the existing record', async () => {
  for (const foundAt of ['getPublishedMoment', 'addMoment']) {
    const harness = scenario()
    const { form, prior, requestId } = await uncertainPublish(harness)
    await rejectOnRetry(harness, form)
    content(form, '修改后的文字')
    const start = harness.calls.length
    harness.controls.cloud = action => action === foundAt ? prior : absent
    await form.onSubmit()
    assert.deepEqual(actions(harness.calls.slice(start)), foundAt === 'addMoment'
      ? ['getPublishedMoment', 'validateMoment', 'addMoment'] : ['getPublishedMoment'])
    if (foundAt === 'addMoment') assert.deepEqual(harness.releases.at(-1), { ids: ['cloud://uploaded-2'], used: ['cloud://uploaded-1'] })
    assert.equal(form.requestId, requestId)
    assert.equal(harness.readDraft().content, '修改后的文字')
    assert.equal(harness.toasts.includes('已保存'), false)
    assert.deepEqual(harness.navigations, [])
    form.onUnload()
    const restored = await harness.open()
    await round194Tap(restored, 'onViewPublishedMoment')()
    assert.deepEqual(harness.navigations, ['/pages/moment-detail/moment-detail?id=saved-id'])
    assert.equal(harness.readDraft().images.length, 1)
    restored.onHide()
    await restored.onShow()
    const discard = round194Tap(restored, 'onDiscardPublishCorrection')
    const cancelled = discard()
    harness.modals.at(-1).success({ confirm: false })
    await cancelled
    assert.equal(harness.readDraft().content, '修改后的文字')
    const discarded = discard()
    harness.modals.at(-1).success({ confirm: true })
    await discarded
    assert.equal(harness.readDraft(), null)
    assert.equal(harness.navigations.at(-1), 'back')
  }
})

test('after unlocking and reopening, an original receipt completes only if the media draft was left intact', async () => {
  for (const removeImage of [false, true]) {
    const harness = scenario()
    const { form, prior } = await uncertainPublish(harness)
    await rejectOnRetry(harness, form)
    if (removeImage) form.onRemoveImage({ currentTarget: { dataset: { index: 0, src: form.data.images[0] } } })
    form.onUnload()
    const restored = await harness.open()
    harness.controls.cloud = () => prior
    await restored.onSubmit()
    if (removeImage) {
      assert.equal(harness.readDraft().existingMomentId, 'saved-id')
      assert.equal(harness.readDraft().images.length, 0)
      assert.equal(harness.toasts.includes('已保存'), false)
    } else {
      assert.equal(harness.readDraft(), null)
      assert.equal(restored.data.saved, true)
      assert.equal(harness.toasts.includes('已保存'), false)
    }
  }
})

test('cancel keeps a corrected publish draft open until the remaining photo and text are saved', async () => {
  const first = scenario()
  first.files.add('/second.jpg')
  const original = await first.open()
  content(original, '原正文')
  await original.onPickAlbum()
  first.mediaPicks.at(-1).success({ tempFiles: ['/image.jpg', '/second.jpg'].map(tempFilePath => ({ fileType: 'image', tempFilePath })) })
  first.controls.cloud = action => action === 'addMoment' ? transportFailure() : absent
  await original.onSubmit()
  const pending = first.readDraft()
  assert.equal(pending.pendingResult, true)
  assert.equal(pending.images.length, 2)
  original.onHide()
  original.onUnload()
  await first.waitForDraft()
  first.files.delete(pending.images[1])
  first.files.delete('/second.jpg')

  const harness = first.restart()
  const form = await harness.open()
  assert.equal(form.data.missingDraftMedia, true)
  assert.deepEqual([...form.data.images], [pending.images[0]])
  await form.onSubmit()
  assert.deepEqual(actions(harness.calls), ['getPublishedMoment'])
  await retryMissingResult(harness, form)
  assert.deepEqual(actions(harness.calls), ['getPublishedMoment', 'getPublishedMoment'])
  assert.equal(harness.calls[0][1].requestId, pending.requestId)
  assert.equal(form.data.publishCorrection, true)

  const markup = fs.readFileSync(path.join(root, 'pages/compose/compose.wxml'), 'utf8')
  const [, skipMissing] = markup.match(/bindtap="(\w+)"[^>]*>跳过失效媒体</)
  harness.controls.rejectDraftWrite = true
  form[skipMissing]()
  harness.modals.at(-1).success({ confirm: true })
  content(form, '修正后的正文')
  await chooseComposeExit(form, compiledComposeAction(form, exitBinding))
  assert.deepEqual(harness.navigations, [], 'leaving after a failed write would lose the correction')
  assert.equal(harness.toasts.at(-1), '草稿保存失败，请重试')
  assert.equal(form.data.content, '修正后的正文')
  assert.equal(harness.readDraft().content, '原正文')

  harness.controls.rejectDraftWrite = false
  let draftAtNavigation
  harness.controls.beforeNavigateBack = () => { draftAtNavigation = harness.readDraft() }
  await chooseComposeExit(form, compiledComposeAction(form, exitBinding))
  assert.deepEqual(harness.navigations, ['back'])
  assert.equal(draftAtNavigation.content, '修正后的正文')
  assert.equal(draftAtNavigation.missingMedia, false)
  assert.deepEqual(draftAtNavigation.images, [pending.images[0]])
  form.onHide()
  form.onUnload()
  await harness.waitForDraft()
  const reopened = await harness.restart().open()
  assert.equal(reopened.requestId, pending.requestId)
  assert.equal(reopened.data.publishCorrection, true)
  assert.equal(reopened.data.missingDraftMedia, false)
  assert.equal(reopened.data.content, '修正后的正文')
  assert.deepEqual([...reopened.data.images], [pending.images[0]])
  assert.deepEqual(actions(harness.calls), ['getPublishedMoment', 'getPublishedMoment'])
  assert.deepEqual(harness.uploads, [])
})

test('matching corrected media receipts complete after reopening, including a create that returns a prior matching commit', async () => {
  for (const foundAt of ['getPublishedMoment', 'addMoment']) {
    const harness = scenario()
    const { form } = await uncertainPublish(harness)
    await rejectOnRetry(harness, form)
    content(form, '修正后仍附图片')
    let corrected
    harness.controls.cloud = (action, payload) => {
      if (action !== 'addMoment') return absent
      corrected ||= saved(payload)
      return transportFailure()
    }
    await form.onSubmit()
    await form.onSubmit()
    await retryMissingResult(harness, form)
    assert.equal(harness.readDraft().pendingResult, true)
    assert.equal(harness.readDraft().pendingMediaReceipts.length, 2)
    form.onUnload()
    const restored = await harness.open()
    harness.controls.cloud = action => action === foundAt ? corrected : absent
    await restored.onSubmit()
    if (foundAt === 'addMoment') await retryMissingResult(harness, restored)
    assert.equal(harness.readDraft(), null)
    assert.equal(restored.data.saved, true)
    assert.equal(harness.toasts.includes('已保存'), false)
  }
})

test('a missing lookup followed by video compression failure or post-compression rejection unlocks the original draft', async () => {
  for (const badVideo of [false, true]) {
    const harness = scenario()
    const { form, requestId } = await uncertainPublish(harness, 'video')
    harness.controls.badVideo = badVideo
    harness.controls.cloud = (action, payload) => action === 'validateMoment' && payload.mediaBytes > 0 ? rejected : absent
    const start = harness.calls.length
    await form.onSubmit()
    assert.deepEqual(actions(harness.calls.slice(start)), ['getPublishedMoment'])
    await retryMissingResult(harness, form)
    assert.deepEqual(actions(harness.calls.slice(start)), ['getPublishedMoment', 'getPublishedMoment', 'validateMoment', ...(badVideo ? [] : ['validateMoment'])])
    assert.equal(harness.readDraft().requestId, requestId)
    assert.equal(harness.readDraft().pendingResult, false)
    form.onRemoveVideo({ currentTarget: { dataset: { src: form.data.video } } })
    assert.equal(form.data.video, '')
  }
})

test('a differing old receipt preserves the restored draft without a correction flag', async () => {
  const harness = scenario()
  const { form, prior, requestId } = await uncertainPublish(harness)
  assert.equal(form.data.publishCorrection, false)
  // A lost local photo makes the restored fields differ while confirmation is still pending.
  const draft = harness.readDraft()
  assert.equal(draft.pendingMediaReceipts.length, 1)
  assert.equal(draft.trustedUploadReceipts, undefined)
  harness.files.delete(draft.images[0])
  const restored = await harness.open()
  assert.equal(restored.data.pendingResult, true)
  assert.equal(restored.data.images.length, 0)
  harness.controls.cloud = () => prior
  await restored.onSubmit()
  assert.equal(harness.readDraft().requestId, requestId)
  assert.equal(harness.readDraft().existingMomentId, 'saved-id')
  assert.equal(harness.readDraft().content, '原草稿')
  assert.equal(harness.toasts.includes('已保存'), false)
  assert.deepEqual(harness.navigations, [])
})

test('a retry business rejection preserves a lost first publish receipt and its original business message', async () => {
  for (const firstResultUnknown of [false, true]) {
    const harness = scenario()
    const form = await harness.open()
    content(form, '可能已发布')
    form.setData({ images: ['/image.jpg'] })
    let original
    harness.controls.cloud = (action, payload) => {
      if (action !== 'addMoment') return absent
      if (firstResultUnknown && !original) {
        original = saved(payload)
        return transportFailure()
      }
      return rejected
    }
    await form.onSubmit()
    assert.equal(actions(harness.calls).filter(action => action === 'addMoment').length, firstResultUnknown ? 2 : 1)
    assert.equal(form.data.pendingResult, firstResultUnknown)
    assert.equal(harness.readDraft().pendingResult, firstResultUnknown)
    assert.equal(harness.toasts.at(-1), rejected.error)
    if (firstResultUnknown) {
      assert.equal(harness.readDraft().pendingMediaReceipts.length, 1)
      harness.controls.cloud = () => original
      await form.onSubmit()
      assert.equal(harness.readDraft(), null)
      assert.equal(form.data.saved, true)
      assert.equal(harness.toasts.includes('已保存'), false)
    }
  }
})

test('edit transport retries require a baseline and replay the identical payload', async () => {
  const harness = scenario()
  const fields = { coupleId: 'space', momentId: 'record', content: '修改后' }
  for (const action of ['updateMoment', 'updateMomentFields']) {
    harness.controls.cloud = transportFailure
    await assert.rejects(() => harness.callOurs(action, fields), /network unavailable/)
    assert.equal(actions(harness.calls).filter(value => value === action).length, 1)
  }
  let tries = 0
  harness.controls.cloud = () => ++tries === 1 ? transportFailure() : { ok: true, data: { id: 'record' } }
  const baseline = { fields: { content: '原文字' } }
  const payload = { ...fields, baseline }
  assert.deepEqual(await harness.updateMoment(fields.momentId, { content: fields.content }, baseline), { id: 'record' })
  assert.deepEqual(harness.calls.slice(-2), Array.from({ length: 2 }, () => ['compareAndUpdateMomentFields', payload]))
  harness.controls.cloud = () => ({ ok: false, error: '未知 action: compareAndUpdateMomentFields' })
  const start = harness.calls.length
  await assert.rejects(() => harness.updateMoment(fields.momentId, { content: fields.content }, baseline), /未知 action/)
  assert.deepEqual(actions(harness.calls.slice(start)), ['compareAndUpdateMomentFields'])
})

test('#53 reviewed edit versions survive a process restart and protect the next save', async () => {
  const first = scenario()
  const id = 'record'
  const conflict = { ok: false, error: '回忆的同一字段已在别处修改，请重新打开后核对草稿' }
  const original = { id, authorRole: 'A', content: '原正文', tag: 'daily', editVersions: { content: 'v1' } }
  const reviewed = { ...original, content: '另一端的正文', editVersions: { content: 'v2' } }
  let moment = original
  const readMoment = () => ({ ok: true, data: moment })
  first.controls.cloud = action => action === 'getMoment' ? readMoment() : conflict
  const form = await first.open({ id })
  content(form, '保留的草稿')
  await form.onSubmit()
  assert.equal(form.data.editConflict, true)
  assert.deepEqual(first.readDraft(id).editVersions, { content: 'v1' })

  moment = reviewed
  const review = form.onSubmit()
  await new Promise(resolve => setImmediate(resolve))
  first.modals.at(-1).success({ confirm: true })
  await review
  await first.waitForDraft(id)
  const restarted = first.restart()
  assert.deepEqual(restarted.readDraft(id).editVersions, { content: 'v2' })
  assert.equal(restarted.readDraft(id).editBase.content, reviewed.content)

  moment = { ...reviewed, editVersions: { content: 'v4' } }
  restarted.controls.cloud = action => action === 'getMoment' ? readMoment() : { ok: true, data: { id } }
  const opening = restarted.open({ id })
  await new Promise(resolve => setImmediate(resolve))
  assert.match(restarted.modals.at(-1)?.title || '', /核对正文/)
  assert.equal(restarted.calls.some(([action]) => action === 'compareAndUpdateMomentFields'), false)
  restarted.modals.at(-1).success({ confirm: true })
  const restored = await opening
  assert.equal(restored.data.content, '保留的草稿')
  await restored.onSubmit()
  const write = restarted.calls.find(([action]) => action === 'compareAndUpdateMomentFields')?.[1]
  assert.equal(write?.content, '保留的草稿')
  assert.equal(write.baseline.fields.content, reviewed.content)
  assert.deepEqual(write.baseline.versions, { content: 'v4' })
})

test('late stop saves only the original draft and never updates the unloaded page', async () => {
  for (const outcome of ['unchanged', 'same request edited', 'new request', 'new account']) {
    const harness = scenario()
    const form = await harness.open()
    content(form, '录音草稿')
    form.onToggleRecord()
    harness.authorizations.at(-1).success()
    harness.controls.started()
    form.onToggleRecord()
    form.onHide()
    form.onUnload()
    assert.equal(harness.controls.stops, 1)
    await harness.waitForDraft()
    if (outcome === 'same request edited' || outcome === 'new request') {
      const reopened = await harness.open()
      assert.equal(reopened.requestId, form.requestId)
      if (outcome === 'new request') reopened.requestId = 'new_publish_request'
      content(reopened, '更新后的草稿')
      await Promise.resolve()
      await harness.waitForDraft()
    } else if (outcome === 'new account') {
      harness.session.openid = 'another-author'
    }
    harness.files.add('/voice.mp3')
    harness.controls.stopped({ tempFilePath: '/voice.mp3', duration: 2100 })
    await Promise.resolve()
    await harness.waitForDraft()
    assert.equal(form.data.voice, null)
    if (outcome === 'new account') harness.session.openid = 'author'
    const restored = await harness.open()
    if (outcome === 'unchanged') {
      assert.equal(restored.requestId, form.requestId)
      assert.equal(restored.data.content, '录音草稿')
      assert.equal(restored.data.voice.duration, 2)
      assert.match(restored.data.voice.path, /^\/data\/ours-draft-.*\.mp3$/)
    } else {
      assert.equal(restored.data.voice, null, outcome)
      assert.equal(restored.data.content, outcome === 'new account' ? '录音草稿' : '更新后的草稿')
    }
  }
})

test('a reopened page keeps a late recording through its next draft save and publish', async () => {
  const harness = scenario()
  const original = await harness.open()
  content(original, '附录音的草稿')
  original.onToggleRecord()
  harness.authorizations.at(-1).success()
  harness.controls.started()
  original.onHide()
  original.onUnload()

  const reopened = await harness.open()
  assert.equal(reopened.requestId, original.requestId)
  assert.equal(reopened.data.voice, null)
  harness.files.add('/voice.mp3')
  harness.controls.stopped({ tempFilePath: '/voice.mp3', duration: 2100 })
  await new Promise(resolve => setImmediate(resolve))
  const { voice } = harness.readDraft()
  assert.equal(voice?.duration, 2)
  assert.ok(harness.files.has(voice.path))
  assert.equal(original.data.voice, null)
  const shownVoice = reopened.data.voice

  content(reopened, '重开后修改的正文')
  reopened.onHide()
  reopened.onUnload()
  const restored = await harness.open()
  assert.equal(restored.requestId, original.requestId)
  assert.equal(restored.data.content, '重开后修改的正文')
  assert.deepEqual(restored.data.voice, voice, 'saving the reopened form must preserve the already-persisted recording')
  assert.ok(harness.files.has(voice.path))
  assert.deepEqual(shownVoice, voice)
  harness.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload) : absent
  await restored.onSubmit()
  assert.equal(harness.uploads[0].filePath, voice.path)
  const publish = harness.calls.find(([action]) => action === 'addMoment')?.[1]
  assert.deepEqual(publish?.voices, [{ fileID: harness.uploads[0].fileID, duration: 2 }])
  assert.equal(harness.readDraft(), null)
})

test('interleaved publish and edit drafts keep independent fields across callbacks and reopening', async () => {
  const harness = scenario()
  const id = 'record'
  const original = { id, authorRole: 'A', content: '原正文', tag: 'daily', momentDate: '2026-01-01' }
  let moment = original
  harness.controls.cloud = action => action === 'getMoment' ? { ok: true, data: moment } : absent
  harness.files.add('/old-long.jpg')
  harness.files.add('/new-long.jpg')
  harness.files.add('/voice.mp3')
  const pickTag = (form, key) => form.onPickTag({ currentTarget: { dataset: { key } } })
  const pickPhoto = async (form, path) => {
    await form.onPickAlbum()
    harness.mediaPicks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: path, width: 600, height: 3600 }] })
    await form.draftSaveQueue
  }

  const publishing = await harness.open()
  content(publishing, '发布草稿')
  await pickPhoto(publishing, '/old-long.jpg')
  const oldPhoto = harness.readDraft().images[0]
  await publishing.onToggleRecord()
  harness.authorizations.at(-1).success()
  harness.controls.started()
  publishing.onHide()
  publishing.onUnload()

  const editing = await harness.open({ id })
  content(editing, '只和远端正文冲突')
  pickTag(editing, 'travel')
  editing.onHide()
  editing.onUnload()
  moment = { ...original, content: '远端正文' }
  const opening = harness.open({ id })
  await new Promise(resolve => setImmediate(resolve))
  harness.controls.stopped({ tempFilePath: '/voice.mp3', duration: 2100 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(harness.readDraft().voice.duration, 2)
  assert.equal(harness.readDraft(id).voice, null)
  assert.equal(harness.readDraft(id).content, '只和远端正文冲突')
  harness.modals.at(-1).success({ confirm: false, cancel: true })
  const editRestored = await opening
  assert.equal(editRestored.data.content, '远端正文')
  assert.equal(editRestored.data.tagSelected, 'travel', 'choosing current text must preserve the independent draft tag')
  await harness.waitForDraft(id)
  assert.equal(harness.readDraft(id).content, '远端正文')
  assert.equal(harness.readDraft(id).tagSelected, 'travel')
  assert.equal(harness.readDraft(id).editBase.content, '远端正文')
  content(editRestored, '重开后快速输入')
  editRestored.onPickMomentDate({ detail: { value: '2026-01-02' } })
  editRestored.onUnload()

  const publishRestored = await harness.open()
  assert.equal(publishRestored.requestId, publishing.requestId)
  publishRestored.onRemoveImage({ currentTarget: { dataset: { index: 0, src: publishRestored.data.images[0] } } })
  content(publishRestored, '替换长图时输入的正文')
  pickTag(publishRestored, 'food')
  await pickPhoto(publishRestored, '/new-long.jpg')
  publishRestored.onUnload()
  await harness.waitForDraft()
  const publishSaved = harness.readDraft()
  assert.equal(publishSaved.content, '替换长图时输入的正文')
  assert.equal(publishSaved.tagSelected, 'food')
  assert.equal(publishSaved.images.length, 1)
  assert.notEqual(publishSaved.images[0], oldPhoto)
  assert.ok(!harness.files.has(oldPhoto))
  assert.equal(publishSaved.voice.duration, 2)

  const editAgain = await harness.open({ id })
  assert.equal(editAgain.data.content, '重开后快速输入')
  assert.equal(editAgain.data.momentDate, '2026-01-02')
  assert.equal(editAgain.data.tagSelected, 'travel')
  assert.equal(editAgain.data.voice, null)
})

for (const originalCommitted of [true, false]) {
  test(`cancel in flight, reopen twice, then reconcile with ${originalCommitted ? 'the original commit' : 'a fresh commit'}`, async () => {
    const harness = scenario()
    const original = await harness.open()
    content(original, '弱网下的图文草稿')
    original.setData({ images: ['/image.jpg'] })
    let finishUpload
    let aborts = 0
    harness.controls.upload = ({ success, fileID }) => {
      finishUpload = () => success({ fileID })
      return { abort: () => { aborts++ } }
    }
    const cancelled = original.onSubmit()
    await original.onSubmit()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(harness.uploads.length, 1)
    const beforeCancel = harness.readDraft()
    tapComposeUploadCancel(original)
    original.onHide()
    original.onUnload()
    const reopening = harness.open()
    let opened = false
    void reopening.then(() => { opened = true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(opened, false)
    assert.equal(aborts, 1)
    finishUpload()
    await cancelled
    const reopened = await reopening
    assert.deepEqual(harness.readDraft(), beforeCancel)
    assert.equal(reopened.requestId, original.requestId)
    assert.deepEqual(actions(harness.calls), ['getPublishedMoment', 'validateMoment'])
    assert.deepEqual(harness.releases[0], { ids: [harness.uploads[0].fileID], used: [] })

    delete harness.controls.upload
    let previous
    harness.controls.cloud = (action, payload) => {
      if (action !== 'addMoment') return absent
      previous ||= saved(payload, 'original-id')
      return transportFailure()
    }
    await reopened.onSubmit()
    const attempts = harness.calls.filter(([action]) => action === 'addMoment')
    assert.equal(attempts.length, 2)
    assert.deepEqual(attempts[0], attempts[1])
    assert.equal(attempts[0][1].requestId, original.requestId)
    const pending = harness.readDraft()
    assert.equal(pending.pendingResult, true)
    assert.deepEqual(JSON.parse(pending.pendingMediaReceipts[0])[0], previous.data.images)
    assert.equal(pending.images[0], beforeCancel.images[0])
    assert.ok(harness.files.has(pending.images[0]))
    reopened.onUnload()
    const confirmation = await harness.open()
    assert.equal(confirmation.requestId, original.requestId)
    assert.equal(confirmation.data.pendingResult, true)

    const start = harness.calls.length
    let lookups = 0
    harness.controls.cloud = (action, payload) => {
      if (action === 'getPublishedMoment') {
        assert.equal(payload.requestId, original.requestId)
        if (++lookups === 1) return transportFailure()
        return originalCommitted ? previous : absent
      }
      if (action === 'addMoment') {
        assert.equal(payload.requestId, original.requestId)
        return saved(payload, 'fresh-id')
      }
      return absent
    }
    await confirmation.onSubmit()
    assert.deepEqual(actions(harness.calls.slice(start)), ['getPublishedMoment', 'getPublishedMoment'])
    if (!originalCommitted) await retryMissingResult(harness, confirmation)
    assert.deepEqual(actions(harness.calls.slice(start)), [
      'getPublishedMoment', 'getPublishedMoment', ...(originalCommitted ? [] : ['getPublishedMoment', 'validateMoment', 'addMoment']),
    ])
    assert.equal(harness.uploads.length, originalCommitted ? 2 : 3)
    assert.equal(confirmation.data.saved, true)
    assert.equal(harness.readDraft(), null)
    assert.equal(harness.toasts.includes('已保存'), false)
  })
}

test('a new space can reopen its own draft while a cancelled album upload settles in the original space', async () => {
  const harness = scenario()
  const markup = fs.readFileSync(path.join(root, 'pages/compose/compose.wxml'), 'utf8')
  const [, pickAlbum] = markup.match(/<button[^>]*class="media-bar__btn"[^>]*bindtap="(onPickAlbum)"/)
  const original = await harness.open({ recapMonth: '2024-02' })
  content(original, '二月相册补记')
  await original[pickAlbum]()
  harness.mediaPicks[0].success({ tempFiles: [{ fileType: 'image', tempFilePath: '/image.jpg' }] })
  let finishUpload
  let aborts = 0
  harness.controls.upload = ({ success, fileID }) => {
    if (finishUpload) {
      success({ fileID })
      return
    }
    finishUpload = () => success({ fileID })
    return { abort: () => { aborts++ } }
  }
  const submission = original.onSubmit()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(harness.uploads.length, 1)
  const originalDraft = harness.readDraft()
  assert.equal(originalDraft.momentDate, '2024-02-01')
  assert.equal(originalDraft.images.length, 1)
  tapComposeUploadCancel(original)
  assert.equal(aborts, 1)
  original.onHide()
  original.onUnload()

  harness.session.coupleId = 'another-space'
  harness.session.openid = 'another-author'
  const other = await harness.open()
  assert.equal(other.data.content, '')
  content(other, '另一个空间的草稿')
  await other[pickAlbum]()
  harness.mediaPicks[1].success({ tempFiles: [{ fileType: 'image', tempFilePath: '/image.jpg' }] })
  await other.draftSaveQueue
  const otherDraft = harness.readDraft()
  assert.notEqual(otherDraft.requestId, originalDraft.requestId)
  const callsBeforeRetry = harness.calls.length
  try {
    await Promise.race([
      other.onSubmit(),
      new Promise(resolve => setImmediate(resolve)),
    ])
    assert.equal(harness.calls.length, callsBeforeRetry, 'must not start a second publish while the first upload is settling')
    assert.equal(harness.uploads.length, 1)
    assert.deepEqual(harness.readDraft(), otherDraft)
    assert.equal(other.data.posting, false)
    assert.equal(harness.toasts.at(-1), '上一条回忆仍在结束保存，请稍后重试')
    assert.equal(aborts, 1)
  } finally {
    finishUpload()
    await submission
  }
  assert.deepEqual(actions(harness.calls), ['getPublishedMoment', 'validateMoment'])
  assert.deepEqual(harness.releases[0], { ids: [harness.uploads[0].fileID], used: [] })

  delete harness.controls.upload
  harness.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload) : absent
  await other.onSubmit()
  assert.equal(other.data.saved, true)
  assert.equal(harness.readDraft(), null)
  assert.deepEqual(harness.calls.filter(([action]) => action === 'addMoment').map(([, { coupleId, requestId }]) =>
    [coupleId, requestId]), [['another-space', otherDraft.requestId]])

  harness.session.coupleId = 'space'
  harness.session.openid = 'author'
  const reopened = await harness.restart().open({ recapMonth: '2024-03' })
  assert.equal(reopened.data.recapDraftMonth, '2024-02')
  await reopened.onContinueDraft()
  assert.equal(reopened.requestId, originalDraft.requestId)
  assert.equal(reopened.data.content, originalDraft.content)
  assert.equal(reopened.data.momentDate, originalDraft.momentDate)
  assert.deepEqual([...reopened.data.images], [...originalDraft.images])
})

test('lookup, validation, and upload transport failures retain uncertainty; a genuine original receipt still completes', async () => {
  const harness = scenario()
  const { form, prior } = await uncertainPublish(harness)
  const failures = [
    ['getPublishedMoment', transportFailure],
    ['getPublishedMoment', () => ({ ok: true })],
    ['validateMoment', transportFailure],
    ['validateMoment', () => ({ ok: false, error: '内容审核服务暂时不可用，请稍后再试' })],
    ['upload', transportFailure],
  ]
  for (const [failingAction, failure] of failures) {
    harness.controls.cloud = action => action === failingAction ? failure() : absent
    harness.controls.uploadFailure = failingAction === 'upload'
    const start = harness.calls.length
    await form.onSubmit()
    if (failingAction !== 'getPublishedMoment') await retryMissingResult(harness, form)
    assert.equal(form.data.pendingResult, true)
    assert.equal(harness.readDraft().pendingResult, true)
    assert.equal(actions(harness.calls.slice(start)).includes('addMoment'), false)
  }
  const start = harness.calls.length
  harness.controls.cloud = () => prior
  await form.onSubmit()
  assert.deepEqual(actions(harness.calls.slice(start)), ['getPublishedMoment'])
  assert.equal(harness.readDraft(), null)
  assert.equal(form.data.saved, true)
  assert.equal(harness.toasts.includes('已保存'), false)
})

test('stale authorize success cannot start recording after hide and show or consume a new tap', async () => {
  const harness = scenario()
  const form = await harness.open()
  form.onToggleRecord()
  form.onHide()
  form.onShow()
  form.onToggleRecord()
  harness.authorizations[0].success()
  assert.equal(harness.controls.starts, 0)
  assert.equal(harness.authorizations.length, 2)
  assert.equal(form.data.recordPending, true)
  harness.authorizations[1].success()
  assert.equal(harness.controls.starts, 1)
  harness.controls.started()
  form.onHide()
  assert.equal(harness.controls.stops, 1)
  harness.controls.stopped({ tempFilePath: '/voice.mp3', duration: 2000 })
  assert.equal(form.data.voice.duration, 2)
})

test('stale permission failures never open a modal and an old modal cannot open settings', async () => {
  const harness = scenario()
  const form = await harness.open()
  form.onToggleRecord()
  form.onHide()
  harness.authorizations[0].fail(new Error('denied'))
  assert.equal(harness.modals.length, 0)
  form.onShow()
  form.onToggleRecord()
  harness.authorizations[1].fail(new Error('denied'))
  form.onHide()
  form.onShow()
  form.onToggleRecord()
  harness.modals[0].success({ confirm: true })
  assert.equal(harness.settings.length, 0)
  assert.equal(form.data.recordPending, true)
})

test('#30 recorder setup is lazy, retryable, and isolated from image and text publishing', async () => {
  const h = scenario()
  h.controls.recorderFailure = true
  const form = await h.open()
  assert.equal(h.controls.recorderGets, 0)
  form.onToggleRecord()
  assert.equal(h.controls.recorderGets, 0, 'initialization waits for microphone authorization')
  h.authorizations.at(-1).success()
  assert.equal(form.data.recordPending, false)
  assert.equal(form.data.recording, false)
  assert.equal(h.controls.recorderGets, 1)
  assert.match(h.toasts.at(-1), /录音启动失败/)
  h.controls.recorderFailure = false
  h.controls.listenerFailure = true
  form.onToggleRecord()
  h.authorizations.at(-1).success()
  assert.equal(form.data.recordPending, false)
  assert.equal(h.controls.recorderGets, 2)
  content(form, '图片和文字')
  form.onPickAlbum()
  h.mediaPicks[0].success({ tempFiles: [{ fileType: 'image', tempFilePath: '/image.jpg' }] })
  h.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload) : absent
  await form.onSubmit()
  assert.equal(h.calls.find(([action]) => action === 'addMoment')[1].content, '图片和文字')
  assert.equal(h.uploads.length, 1)
  h.controls.listenerFailure = false
  const next = await h.open()
  assert.equal(h.controls.recorderGets, 2)
  next.onToggleRecord()
  h.authorizations.at(-1).success()
  assert.equal(h.controls.recorderGets, 3)
  assert.equal(h.controls.starts, 1)
})

test('#32 native settings resumes the same recording tap once for every callback order', async () => {
  for (const order of ['no hide', 'callback before show', 'callback after show']) {
    const h = scenario()
    const form = await h.open()
    form.onToggleRecord()
    h.authorizations[0].fail(new Error('denied'))
    const modal = h.modals[0]
    modal.success({ confirm: true })
    modal.success({ confirm: true })
    assert.equal(h.settings.length, 1)
    const setting = h.settings[0]
    const granted = { authSetting: { 'scope.record': true } }
    if (order !== 'no hide') form.onHide()
    if (order === 'callback after show') form.onShow()
    setting.success(granted)
    setting.success(granted)
    if (order === 'callback before show') {
      assert.equal(h.controls.starts, 0)
      assert.equal(form.data.recordPending, true)
      form.onShow()
    }
    form.onShow()
    setting.success(granted)
    assert.equal(h.controls.starts, 1, order)
    assert.equal(h.authorizations.length, 1, 'a second tap is unnecessary')
  }
})

test('#32 a denied, switched, or unloaded native settings flow does not start recording', async () => {
  for (const ending of ['denied', 'failed', 'switch account', 'unload']) {
    const h = scenario()
    const form = await h.open()
    form.onToggleRecord()
    h.authorizations[0].fail(new Error('denied'))
    h.modals[0].success({ confirm: true })
    form.onHide()
    if (ending === 'switch account') h.session.openid = 'other-author'
    if (ending === 'unload') form.onUnload()
    const setting = h.settings[0]
    if (ending === 'failed') setting.fail(new Error('unavailable'))
    else setting.success({ authSetting: { 'scope.record': ending !== 'denied' } })
    if (ending !== 'unload') {
      form.onShow()
      assert.equal(form.data.recordPending, false)
    }
    assert.equal(h.controls.starts, 0, ending)
  }
})

test('a native stop exception leaves the recording control available for a retry', async () => {
  const h = scenario()
  const form = await h.open()
  form.onToggleRecord()
  h.authorizations[0].success()
  h.controls.started()
  h.controls.stopFailure = true
  await form.onToggleRecord()
  assert.equal(form.data.recording, true)
  assert.equal(form.data.recordPending, false)
  assert.equal(h.toasts.at(-1), '暂时无法结束录音，请重试')
  h.controls.stopFailure = false
  await form.onToggleRecord()
  assert.equal(h.controls.stops, 2)
  h.controls.stopped({ tempFilePath: '/voice.mp3', duration: 2000 })
  assert.equal(form.data.recordPending, false)
  assert.equal(form.data.voice.duration, 2)
})

test('a failed automatic stop after hiding can be retried on return', async () => {
  const h = scenario()
  const form = await h.open()
  form.onToggleRecord()
  h.authorizations[0].success()
  form.onHide()
  h.controls.stopFailure = true
  h.controls.started()
  assert.equal(h.controls.stops, 1)
  assert.deepEqual(h.toasts, [])
  await form.onShow()
  h.controls.stopFailure = false
  await form.onToggleRecord()
  assert.equal(h.controls.stops, 2)
  h.controls.stopped({ tempFilePath: '/voice.mp3', duration: 2000 })
  assert.equal(form.data.recording, false)
  assert.equal(form.data.voice.duration, 2)
})

test('a stop callback after a session change clears recording controls and drops the old audio', async () => {
  const h = scenario()
  const form = await h.open()
  form.onToggleRecord()
  h.authorizations[0].success()
  h.controls.started()
  form.onToggleRecord()
  assert.equal(form.data.recordPending, true)
  const openid = h.session.openid
  h.session.openid = 'another-member'
  h.controls.stopped({ tempFilePath: '/voice.mp3', duration: 2000 })
  assert.equal(form.data.recording, false)
  assert.equal(form.data.recordPending, false)
  assert.equal(form.data.voice, null)
  assert.equal(h.readDraft(), null)
  h.session.openid = openid
  form.onToggleRecord()
  h.authorizations[1].success()
  assert.equal(h.controls.starts, 2)
})

test('hide preserves ownership after RecorderManager.start has been requested', async () => {
  const harness = scenario()
  const form = await harness.open()
  form.onToggleRecord()
  harness.authorizations[0].success()
  assert.equal(harness.controls.starts, 1)
  form.onHide()
  assert.equal(form.data.recordPending, true)
  harness.controls.started()
  assert.equal(harness.controls.stops, 1)
  harness.controls.stopped({ tempFilePath: '/voice.mp3', duration: 2000 })
  assert.equal(form.data.recordPending, false)
  assert.equal(form.data.voice.duration, 2)
  form.onShow()
  form.onToggleRecord()
  const replacement = harness.authorizations.at(-1)
  assert.equal(harness.authorizations.length, 2)
  form.onHide()
  form.onShow()
  replacement.success()
  assert.equal(harness.controls.starts, 1)
  assert.equal(form.data.recordPending, false)
})

test('cancellation, settings denial or failure, and unload end only the corresponding permission flow', async () => {
  const harness = scenario()
  const form = await harness.open()
  for (const completion of ['cancel', 'modal-failure', 'denied', 'settings-failure']) {
    form.onToggleRecord()
    harness.authorizations.at(-1).fail(new Error('denied'))
    const modal = harness.modals.at(-1)
    if (completion === 'cancel') modal.success({ confirm: false })
    else if (completion === 'modal-failure') modal.fail()
    else {
      modal.success({ confirm: true })
      const setting = harness.settings.at(-1)
      if (completion === 'denied') setting.success({ authSetting: {} })
      else setting.fail()
    }
    assert.equal(form.data.recordPending, false)
    assert.equal(harness.controls.starts, 0)
  }
  form.onToggleRecord()
  const stale = harness.authorizations.at(-1)
  const modalCount = harness.modals.length
  form.onUnload()
  stale.fail(new Error('denied'))
  assert.equal(harness.modals.length, modalCount)
  const reopened = await harness.open()
  reopened.onToggleRecord()
  harness.authorizations.at(-1).success()
  assert.equal(harness.controls.starts, 1)
})

const composeRoute = 'pages/compose/compose'
let renderCompose

function compiledComposeAction(page, action, source, binding = 'bindtap') {
  renderCompose ??= compileTemplates([composeRoute]).get(composeRoute)
  const nodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : []
  return nodes(renderCompose(page.data)).find(candidate => candidate.attr?.[binding] === action &&
    (source === undefined || (candidate.attr['data-source'] ?? 'original') === source))
}

function tapComposeUploadCancel(page) {
  const node = compiledComposeAction(page, 'onCancelUpload')
  assert.ok(node)
  page[node.attr.bindtap]({ currentTarget: { dataset: { attempt: node.attr['data-attempt'] } } })
}

test('round 181: returning to photo upload shows current progress, then a background failure can be retried', async () => {
  const h = scenario()
  h.files.add('/second.jpg')
  const form = await h.open()
  content(form, 'two photos through background and retry')
  await form.onPickAlbum()
  h.mediaPicks.at(-1).success({ tempFiles: ['/image.jpg', '/second.jpg'].map(tempFilePath => ({ fileType: 'image', tempFilePath })) })
  await form.draftSaveQueue
  const [firstPhoto, secondPhoto] = h.readDraft().images
  const requestId = h.readDraft().requestId
  const attempts = []
  h.controls.upload = ({ fileID, success, fail }) => {
    const attempt = {
      filePath: h.uploads.at(-1).filePath,
      succeed: () => success({ fileID }),
      fail: () => fail(new Error('offline')),
    }
    attempts.push(attempt)
    return { onProgressUpdate: callback => { attempt.report = progress => callback({ progress }) } }
  }
  h.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload) : absent
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const text = node => typeof node === 'string' ? node : node.children.map(text).join('')
  const rendered = () => text(renderCompose(form.data))
  const submit = () => form[compiledComposeAction(form, 'onSubmit').attr.bindtap]()
  const pending = submit()
  await flush()
  const first = attempts.find(attempt => attempt.filePath === firstPhoto)
  const second = attempts.find(attempt => attempt.filePath === secondPhoto)
  first.report(80)
  second.report(80)
  const beforeHide = form.data.uploadProgress
  form.onHide()
  first.succeed()
  await flush()
  second.report(95)
  await form.onShow()
  const afterShow = form.data.uploadProgress
  const returnedText = rendered()
  assert.ok(compiledComposeAction(form, 'onCancelUpload'), 'upload remains cancellable when returning')

  form.onHide()
  const toastCount = h.toasts.length
  second.fail()
  await flush()
  attempts.at(-1).fail()
  await flush()
  attempts.at(-1).fail()
  await pending
  assert.equal(h.toasts.length, toastCount)
  await form.onShow()
  assert.match(rendered(), /上传图片失败 · 第 2 个文件，请重试/)
  assert.equal(h.readDraft().requestId, requestId)
  assert.equal(h.calls.filter(([action]) => action === 'addMoment').length, 0)
  assert.notEqual(compiledComposeAction(form, 'onSubmit').attr.disabled, true)

  const retry = submit()
  await flush()
  assert.deepEqual(attempts.map(attempt => attempt.filePath), [firstPhoto, secondPhoto, secondPhoto, secondPhoto, secondPhoto])
  const retriedText = rendered()
  attempts.at(-1).succeed()
  await retry
  assert.equal(form.data.saved, true)
  assert.equal(h.calls.filter(([action]) => action === 'addMoment').length, 1)
  assert.ok(afterShow > beforeHide, `visible progress after returning: ${beforeHide}% → ${afterShow}%`)
  assert.ok(returnedText.includes('上传图片 · 已完成 1/2'))
  assert.ok(returnedText.includes(`${afterShow}%`))
  assert.ok(retriedText.includes('上传图片 · 已完成 1/2'), 'retry counts the reused photo as complete')
})

test('round 100: a delayed retry tap after hiding cannot start a publish lookup', async () => {
  const h = scenario()
  const { form, prior, requestId } = await uncertainPublish(h)
  const retry = compiledComposeAction(form, 'onSubmit').attr.bindtap
  await form.draftSaveQueue
  form.onHide()
  await form.draftSaveQueue
  const start = h.calls.length
  h.controls.cloud = () => prior

  await form[retry]()
  assert.deepEqual(actions(h.calls.slice(start)), [])
  assert.equal(h.readDraft().requestId, requestId)
  assert.equal(h.readDraft().pendingResult, true)

  await form.onShow()
  await form[compiledComposeAction(form, 'onSubmit').attr.bindtap]()
  assert.deepEqual(actions(h.calls.slice(start)), ['getPublishedMoment'])
  assert.equal(form.data.saved, true)
  assert.equal(h.readDraft(), null)
})

test('round 100: a weak-network retry failure while hidden stays in the compose footer', async () => {
  const h = scenario()
  const { form, prior, requestId } = await uncertainPublish(h)
  let started, fail
  const lookupStarted = new Promise(resolve => { started = resolve })
  const lookup = new Promise((resolve, reject) => { fail = reject })
  h.controls.cloud = action => {
    assert.equal(action, 'getPublishedMoment')
    started()
    return lookup
  }
  const retry = compiledComposeAction(form, 'onSubmit').attr.bindtap
  const pending = form[retry]()
  await lookupStarted
  form.onHide()
  const toastCount = h.toasts.length
  fail(new Error('network unavailable'))
  await pending

  assert.equal(h.toasts.length, toastCount)
  assert.equal(form.data.posting, false)
  assert.equal(form.data.pendingResult, true)
  assert.equal(h.readDraft().requestId, requestId)
  assert.equal(h.readDraft().pendingResult, true)
  await form.onShow()
  const text = node => typeof node === 'string' ? node : node.children.map(text).join('')
  assert.ok(form.data.uploadFailure)
  assert.ok(text(renderCompose(form.data)).includes(form.data.uploadFailure))

  h.controls.cloud = () => prior
  const start = h.calls.length
  await form[compiledComposeAction(form, 'onSubmit').attr.bindtap]()
  assert.deepEqual(actions(h.calls.slice(start)), ['getPublishedMoment'])
  assert.equal(form.data.saved, true)
  assert.equal(h.readDraft(), null)
})

const importLegacyAction = 'onImportLegacyDraft'
const legacyDraftKey = 'OURS_COMPOSE_DRAFT'
const authorDraftKey = 'OURS_DRAFT_V2_space_A_new'
const partnerDraftKey = 'OURS_DRAFT_V2_space_B_new'
const legacyDraft = { content: '合成旧稿文字', tag: 'travel' }
const partnerIdentity = { openid: 'partner', role: 'B' }
const authorIdentity = { openid: 'author', role: 'A' }

const chosenPlace = { name: '合成公园', address: '测试路 1 号', latitude: 0, longitude: 120 }

const syncFields = [
  ['tag', 'tagSelected', 'onPickTag', 'bindtap'],
  ['content', 'content', 'onContentInput', 'bindinput', '合成的迟到正文'],
  ['date', 'momentDate', 'onPickMomentDate', 'bindchange', '2026-02-02'],
  ['date correction', 'momentDate', 'onUseAllowedMomentDate', 'bindtap'],
  ['clear location', 'locationFull', 'onClearLocation', 'bindtap'],
  ['content focus', 'textareaFocused', 'onContentFocusChange', 'bindfocus'],
]

async function openSyncField(t, [name, field, action, binding, value]) {
  const h = scenario()
  const form = await h.open()
  t.after(async () => {
    if (!form.unloaded) form.onUnload()
    await form.draftSaveQueue.catch(() => {})
  })
  renderCompose ??= compileTemplates([composeRoute]).get(composeRoute)
  const nodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : []
  const control = (event, handler, predicate = () => true) => {
    const node = nodes(renderCompose(form.data)).find(({ attr }) => attr?.[event] === handler && predicate(attr))
    assert.ok(node, `compiled ${event}=${handler}`)
    return node.attr
  }
  form[control('bindinput', 'onContentInput').bindinput]({ detail: { value: '已保存的合成正文' } })
  if (name === 'date correction') {
    form[control('bindchange', 'onPickMomentDate').bindchange]({ detail: { value: '2020-01-02' } })
    Object.assign(h.session.couple, { id: 'space', startDate: '2021-01-01' })
    await form.onShow()
    assert.ok(form.data.momentDateError)
  }
  if (name === 'clear location') {
    h.controls.onChooseLocation = options => options.success(chosenPlace)
    form[control('bindtap', 'onPickLocation').bindtap]()
    assert.deepEqual(structuredClone(form.data.locationFull), chosenPlace)
  }
  const attributes = control(binding, action, attr => name !== 'tag' || attr['data-key'] !== form.data.tagSelected)
  const expected = name === 'tag' ? attributes['data-key'] : name === 'date correction' ? form.data.minMomentDate :
    name === 'clear location' ? null : name === 'content focus' ? true : value
  const dispatch = () => form[attributes[binding]]({
    type: binding.slice(4), currentTarget: { dataset: {
      key: attributes['data-key'], locationRevision: attributes['data-location-revision'],
    } }, detail: { value },
  })
  await form.saveDraft()
  await form.draftSaveQueue
  return { h, form, dispatch, expected, field, current: () => structuredClone(form.data[field]) }
}

for (const entry of syncFields) {
  const [name] = entry
  test(`round 20 sync form: ${name} works on the active form`, async t => {
    const { h, form, dispatch, expected, field, current } = await openSyncField(t, entry)
    assert.notDeepEqual(current(), expected)
    dispatch()
    assert.deepEqual(current(), expected)
    form.onUnload()
    await form.draftSaveQueue
    if (name !== 'content focus') assert.deepEqual(structuredClone(h.readDraft()[field]), expected)
  })

  for (const boundary of ['switch account', 'switch space', 'hide', 'unload']) {
    test(`round 20 sync form: ${name} is inert after ${boundary}`, async t => {
      const { h, form, dispatch, field, current } = await openSyncField(t, entry)
      const before = current()
      const saved = structuredClone(h.readDraft())
      if (boundary === 'switch account') h.controls.changeSession({ openid: 'other-author' })
      if (boundary === 'switch space') h.controls.changeSession({ coupleId: 'other-space' })
      if (boundary === 'hide') form.onHide()
      if (boundary === 'unload') form.onUnload()
      await form.draftSaveQueue
      const timer = form.draftTimer
      const writes = []
      h.controls.onStorageWrite = key => writes.push(key)
      let thrown = false
      try { dispatch() } catch { thrown = true }
      const changed = Number(JSON.stringify(current()) !== JSON.stringify(before))
      const rescheduled = Number(form.draftTimer !== timer)
      const immediateWrites = writes.length
      if (boundary === 'switch account') h.controls.changeSession(authorIdentity)
      if (boundary === 'switch space') h.controls.changeSession({ coupleId: 'space' })
      if (boundary === 'hide') await form.onShow()
      if (!form.unloaded) form.onUnload()
      await form.draftSaveQueue
      const persisted = name === 'content focus' ? 0 :
        Number(JSON.stringify(h.readDraft()[field]) !== JSON.stringify(saved[field]))
      const foreignWrites = writes.filter(key => key !== authorDraftKey).length
      const observed = { changed, rescheduled, immediateWrites, persisted, foreignWrites, thrown: Number(thrown) }
      t.diagnostic(JSON.stringify(observed))
      assert.deepEqual(observed, { changed: 0, rescheduled: 0, immediateWrites: 0, persisted: 0, foreignWrites: 0, thrown: 0 })
    })
  }
}

const mediaDraftPath = '/data/ours-draft-round21-media'
const [mediaA, mediaB, mediaC] = ['a.jpg', 'b.jpg', 'c.jpg'].map(file => `${mediaDraftPath}/${file}`)
const mediaDraft = {
  images: [mediaA, mediaB, mediaC],
  livePhotos: [{ id: 'live', cover: `${mediaDraftPath}/live.jpg`, video: `${mediaDraftPath}/live.mp4`, duration: 2 }],
  video: `${mediaDraftPath}/video.mp4`, videoCover: `${mediaDraftPath}/poster.jpg`,
  voice: { path: `${mediaDraftPath}/voice.mp3`, duration: 3 },
}
const mediaRemovals = [
  ['image forward', 'catchtap', 'onStepImage', { index: 1, step: -1 }, { images: [mediaB, mediaA, mediaC] }, 0],
  ['image backward', 'catchtap', 'onStepImage', { index: 1, step: 1 }, { images: [mediaA, mediaC, mediaB] }, 0],
  ['image removal', 'catchtap', 'onRemoveImage', { index: 1 }, { images: [mediaA, mediaC] }, 1],
  ['live removal', 'bindtap', 'onRemoveLivePhoto', { id: 'live' }, { livePhotos: [] }, 2],
  ['video removal', 'bindtap', 'onRemoveVideo', {}, { video: '', videoCover: '' }, 2],
  ['voice removal', 'bindtap', 'onRemoveVoice', {}, { voice: null }, 1],
]

function captureMediaAction(form, [, binding, action, target], { optional = false } = {}) {
  renderCompose ??= compileTemplates([composeRoute]).get(composeRoute)
  const nodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : []
  const control = nodes(renderCompose(form.data)).find(({ attr }) => attr?.[binding] === action &&
    Object.entries(target).every(([name, value]) => String(attr[`data-${name}`]) === String(value)))
  if (optional && !control) return undefined
  assert.ok(control, `compiled ${binding}=${action} ${JSON.stringify(target)}`)
  const dataset = Object.fromEntries(Object.entries(control.attr).filter(([name]) => name.startsWith('data-'))
    .map(([name, value]) => [name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
  return event => form[control.attr[binding]]({
    type: binding.replace(/^(bind|catch)/, ''), currentTarget: { dataset }, ...event,
  })
}

function captureDraftPreviewClose(page, edit) {
  return captureMediaAction(page, ['', edit ? 'bindtap' : 'bind:close', 'onCloseDraftPreview', { edit }])
}

function openPhotoTools(form) {
  assert.equal(form.data.photoToolsOpen, false)
  captureMediaAction(form, ['photos', 'bindtap', 'onTogglePhotoTools', {}])()
  assert.equal(form.data.photoToolsOpen, true)
}

function mediaState(data) {
  return Object.fromEntries(Object.keys(mediaDraft).map(key => [key, structuredClone(data[key])]))
}

async function openMediaDraft(t) {
  const h = scenario()
  for (const path of [mediaA, mediaB, mediaC, mediaDraft.video, mediaDraft.videoCover,
    mediaDraft.voice.path, mediaDraft.livePhotos[0].cover, mediaDraft.livePhotos[0].video]) h.files.add(path)
  await h.saveDraft({ requestId: 'round21-media', content: '合成媒体草稿', tagSelected: 'daily',
    location: '', locationFull: null, momentDate: '2026-02-01', ...mediaDraft })
  const form = await h.open()
  assert.deepEqual(mediaState(form.data), mediaDraft)
  openPhotoTools(form)
  t.after(async () => {
    if (!form.unloaded) form.onUnload()
    await form.draftSaveQueue
  })
  return { h, form }
}

test('第208轮 发布照片显示当前顺序并随已保存的重排更新', async t => {
  const { h, form } = await openMediaDraft(t)
  renderCompose ??= compileTemplates([composeRoute]).get(composeRoute)
  const nodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : []
  const photoOrder = () => nodes(renderCompose(form.data))
    .filter(({ attr }) => attr?.class?.split(/\s+/).includes('grid__cell') && !attr.class.includes('grid__cell--add'))
    .map(cell => [cell.children[0].attr.src,
      nodes(cell).find(({ attr }) => attr?.class === 'grid__photo-position')?.children.join('')])
  const before = photoOrder()
  captureMediaAction(form, mediaRemovals[0])()
  assert.deepEqual(Array.from(form.data.images), [mediaB, mediaA, mediaC])
  form.onHide()
  await form.draftSaveQueue
  assert.deepEqual(Array.from(h.readDraft().images), [mediaB, mediaA, mediaC])
  await form.onShow()
  const after = photoOrder()
  const countMarkers = order => order.filter(([, label]) => label).length
  t.diagnostic(`visible position markers before and after the move: ${countMarkers(before)}, ${countMarkers(after)}`)
  assert.deepEqual(before, [[mediaA, '封面'], [mediaB, '第 2 张'], [mediaC, '第 3 张']])
  assert.deepEqual(after, [[mediaB, '封面'], [mediaA, '第 2 张'], [mediaC, '第 3 张']])
})

async function observeStaleMediaAction(t, h, form, dispatch, resume) {
  await form.draftSaveQueue
  const before = mediaState(form.data)
  const remaining = form.data.mediaRemaining
  const timer = form.draftTimer
  const writes = []
  h.controls.onStorageWrite = key => writes.push(key)
  let thrown = 0
  try { dispatch() } catch { thrown = 1 }
  const changed = Number(JSON.stringify(mediaState(form.data)) !== JSON.stringify(before))
  const quotaChanged = Number(form.data.mediaRemaining !== remaining)
  const rescheduled = Number(form.draftTimer !== timer)
  const immediateWrites = writes.length
  await resume?.()
  if (!form.unloaded) form.onUnload()
  await form.draftSaveQueue
  const persisted = Number(JSON.stringify(mediaState(h.readDraft())) !== JSON.stringify(before))
  const foreignWrites = writes.filter(key => key !== authorDraftKey).length
  const observed = { changed, quotaChanged, rescheduled, immediateWrites, persisted, foreignWrites, thrown }
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(observed, { changed: 0, quotaChanged: 0, rescheduled: 0, immediateWrites: 0,
    persisted: 0, foreignWrites: 0, thrown: 0 })
}

for (const entry of mediaRemovals) {
  const [name, , , , changes, releasedSlots] = entry
  test(`round 21 media: ${name} persists on the active form`, async t => {
    const { h, form } = await openMediaDraft(t)
    const remaining = form.data.mediaRemaining
    const expected = { ...mediaDraft, ...changes }
    captureMediaAction(form, entry)()
    assert.deepEqual(mediaState(form.data), expected)
    assert.equal(form.data.mediaRemaining, remaining + releasedSlots)
    assert.ok(form.draftTimer)
    form.onUnload()
    await form.draftSaveQueue
    assert.deepEqual(mediaState(h.readDraft()), expected)
    const reopened = await h.restart().open()
    try {
      assert.deepEqual(mediaState(reopened.data), expected)
      assert.equal(reopened.data.mediaRemaining, remaining + releasedSlots)
    } finally {
      reopened.onUnload()
      await reopened.draftSaveQueue
    }
  })

  for (const boundary of ['switch account', 'switch space', 'hide', 'unload']) {
    test(`round 21 media: ${name} is inert after ${boundary}`, async t => {
      const { h, form } = await openMediaDraft(t)
      const dispatch = captureMediaAction(form, entry)
      if (boundary === 'switch account') h.controls.changeSession({ openid: 'other-author', role: 'B' })
      if (boundary === 'switch space') h.controls.changeSession({ coupleId: 'other-space' })
      if (boundary === 'hide') form.onHide()
      if (boundary === 'unload') form.onUnload()
      await observeStaleMediaAction(t, h, form, dispatch, async () => {
        if (boundary === 'switch account') h.controls.changeSession(authorIdentity)
        if (boundary === 'switch space') h.controls.changeSession({ coupleId: 'space' })
        if (boundary === 'hide') await form.onShow()
      })
    })
  }
}

for (const entry of mediaRemovals.slice(0, 3)) {
  test(`round 21 media: ${entry[0]} ignores a queued tap after the image at its index changes`, async t => {
    const { h, form } = await openMediaDraft(t)
    const dispatch = captureMediaAction(form, entry)
    captureMediaAction(form, mediaRemovals[0])()
    assert.deepEqual([...form.data.images], [mediaB, mediaA, mediaC])
    await form.saveDraft()
    await observeStaleMediaAction(t, h, form, dispatch)
  })
}

const imageTouchStartBinding = ['image', 'bindtouchstart', 'onImageTouchStart', { index: 0 }]

async function openImageDrag(t) {
  const { h, form } = await openMediaDraft(t)
  const press = captureMediaAction(form, ['image', 'bindlongpress', 'onLongPressImage', { index: 0 }])
  const move = captureMediaAction(form, ['grid', 'bindtouchmove', 'onImageTouchMove', {}])
  const end = captureMediaAction(form, ['grid', 'bindtouchend', 'onImageTouchEnd', {}])
  const cancel = captureMediaAction(form, ['grid', 'bindtouchcancel', 'onImageTouchEnd', {}])
  const longPress = (touches = [imageTouch(0, 35)], changedTouches = touches) => press({ touches, changedTouches })
  const start = (touches = [imageTouch(0, 35)], changedTouches = touches) =>
    captureMediaAction(form, imageTouchStartBinding)({ touches, changedTouches })
  return { h, form, longPress, start,
    press(touches, changedTouches) {
      start(touches, changedTouches)
      longPress(touches, changedTouches)
    },
    move: (touches = [imageTouch(0, 265)], changed = touches) => move({ touches, changedTouches: changed }),
    end: (touches = [], changed = [imageTouch(0, 265)]) => end({ touches, changedTouches: changed }),
    cancel: (touches = [], changed = [imageTouch(0, 265)]) => cancel({ touches, changedTouches: changed }),
  }
}

function captureImageGesture(form, index = 0, options) {
  const start = captureMediaAction(form, [...imageTouchStartBinding.slice(0, 3), { index }], options)
  const press = captureMediaAction(form, ['image', 'bindlongpress', 'onLongPressImage', { index }])
  return {
    start: (touches = [imageTouch(0, 35)], changedTouches = touches) => start?.({ touches, changedTouches }),
    press: (event = {}) => press({ detail: { x: 35 + index * 105, y: 55 }, ...event }),
  }
}

const imageGridRect = { left: 10, top: 30, width: 312 }
const imageTouch = (identifier, x) => ({ identifier, clientX: x, clientY: 55, pageX: x, pageY: 55 })

test('WeChat image drag: compiled image binds touchstart', async t => {
  const { form } = await openMediaDraft(t)
  captureMediaAction(form, imageTouchStartBinding)
})

test('WeChat image drag: Tap-shaped longpress activates and reorders the touched image', async t => {
  const drag = await openImageDrag(t)
  // The binding test covers a missing touchstart. Here the failure comes from the gesture outcome.
  const image = captureImageGesture(drag.form, 0, { optional: true })
  image.start()
  image.press()
  drag.h.controls.gridMeasurements[0]?.(imageGridRect)
  assert.equal(drag.form.data.draggingImageIndex, 0, 'Tap-shaped longpress should activate drag at image index 0')
  drag.move()
  drag.end()
  await observeTouchDrag(t, drag, { index: -1, vibrations: 1, images: movedDragOrder })
})

for (const terminal of ['end', 'cancel']) {
  test(`WeChat image drag: owner ${terminal} before longpress clears the candidate`, async t => {
    const drag = await openImageDrag(t)
    const image = captureImageGesture(drag.form)
    const owner = imageTouch(0, 35)
    const other = imageTouch(1, 140)
    image.start([owner])
    drag[terminal]([other], [owner])
    await observeStaleDrag(t, drag, () => {
      image.press()
      image.press({ touches: [other], changedTouches: [owner] })
    })
  })
}

test('WeChat image drag: a second finger cannot claim the candidate before longpress', async t => {
  const drag = await openImageDrag(t)
  const ownerImage = captureImageGesture(drag.form)
  const otherImage = captureImageGesture(drag.form, 1)
  const owner = imageTouch(0, 35)
  const other = imageTouch(1, 140)
  ownerImage.start([owner])
  otherImage.start([owner, other], [other])
  otherImage.press()
  otherImage.press({ touches: [owner, other], changedTouches: [other] })
  ownerImage.press({ touches: [owner, other], changedTouches: [other] })
  ownerImage.press({ touches: [owner, other] })
  assert.equal(drag.h.controls.gridMeasurements.length, 0, 'a second-finger longpress must not start measurement')
  drag.end([owner], [other])
  ownerImage.press()
  drag.h.controls.gridMeasurements[0](imageGridRect)
  drag.move()
  await observeTouchDrag(t, drag, { index: 2, vibrations: 1, images: movedDragOrder })
})
const dragBoundaries = {
  'A → B → A': ({ h }) => {
    h.controls.changeSession(partnerIdentity)
    h.controls.changeSession(authorIdentity)
  },
  'switch space': ({ h }) => h.controls.changeSession({ coupleId: 'other-space' }),
  hide: ({ form }) => form.onHide(),
  unload: ({ form }) => form.onUnload(),
  touchend: ({ end }) => end(),
  touchcancel: ({ cancel }) => cancel(),
}

async function observeStaleDrag(t, { h, form, move }, dispatch) {
  await form.draftSaveQueue
  const before = [...form.data.images]
  const timer = form.draftTimer
  const { dragVibrations, gridMeasurements } = h.controls
  const queryCount = gridMeasurements.length
  const writes = []
  h.controls.onStorageWrite = key => writes.push(key)
  dispatch()
  const queries = gridMeasurements.length - queryCount
  if (queries) gridMeasurements.at(-1)(imageGridRect)
  move()
  const observed = {
    queries, vibrations: h.controls.dragVibrations - dragVibrations,
    marked: Number(!form.unloaded && form.data.draggingImageIndex !== -1),
    reordered: Number(JSON.stringify(form.data.images) !== JSON.stringify(before)),
    rescheduled: Number(form.draftTimer !== timer),
    foreignWrites: 0, persisted: 0,
  }
  if (h.session.coupleId !== 'space' || h.session.openid !== 'author') {
    await Promise.resolve()
    h.controls.changeSession({ coupleId: 'space', ...authorIdentity })
  }
  if (!form.unloaded) form.onUnload()
  await form.draftSaveQueue
  observed.foreignWrites = writes.filter(key => key !== authorDraftKey).length
  observed.persisted = Number(JSON.stringify(h.readDraft().images) !== JSON.stringify(before))
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(observed, { queries: 0, vibrations: 0, marked: 0, reordered: 0, rescheduled: 0,
    foreignWrites: 0, persisted: 0 })
}

for (const [boundary, invalidate] of Object.entries(dragBoundaries)) {
  for (const phase of ['measurement', 'active drag']) {
    test(`round 22 drag: ${phase} is inert after ${boundary}`, async t => {
      const drag = await openImageDrag(t)
      drag.press()
      assert.equal(drag.h.controls.gridMeasurements.length, 1)
      const complete = () => drag.h.controls.gridMeasurements[0](imageGridRect)
      if (phase === 'active drag') {
        complete()
        assert.equal(drag.form.data.draggingImageIndex, 0)
        assert.equal(drag.h.controls.dragVibrations, 1)
      }
      invalidate(drag)
      await observeStaleDrag(t, drag, phase === 'measurement' ? complete : () => {})
    })
  }
}

for (const [name, invalidate] of Object.entries({
  'switch account': ({ h }) => h.controls.changeSession(partnerIdentity),
  'switch space': dragBoundaries['switch space'], hide: dragBoundaries.hide, unload: dragBoundaries.unload,
  'another image moves into its index': ({ form }) => captureMediaAction(form, mediaRemovals[0])(),
})) {
  test(`round 22 drag: queued long press is inert after ${name}`, async t => {
    const drag = await openImageDrag(t)
    drag.start()
    invalidate(drag)
    await observeStaleDrag(t, drag, drag.longPress)
  })
}

for (const [name, invalidate] of Object.entries({
  'A → B → A': dragBoundaries['A → B → A'],
  'hide and show': async ({ form }) => { form.onHide(); await form.onShow() },
  unload: dragBoundaries.unload,
  'image replacement at its original index': ({ form }) => form.setData({ images: [mediaB, mediaA, mediaC] }),
})) {
  test(`WeChat image drag: Tap-shaped longpress is inert after candidate ${name}`, async t => {
    const drag = await openImageDrag(t)
    const image = captureImageGesture(drag.form)
    image.start()
    await invalidate(drag)
    await observeStaleDrag(t, drag, () => image.press())
  })
}

for (const entry of mediaRemovals.slice(1, 3)) {
  test(`round 22 drag: ${entry[0]} invalidates a pending measurement with the same source at index zero`, async t => {
    const drag = await openImageDrag(t)
    drag.press()
    assert.equal(drag.h.controls.gridMeasurements.length, 1)
    captureMediaAction(drag.form, entry)()
    assert.deepEqual([...drag.form.data.images], entry[4].images)
    assert.equal(drag.form.data.images[0], mediaA)
    await observeStaleDrag(t, drag, () => drag.h.controls.gridMeasurements[0](imageGridRect))
  })
}

for (const terminal of ['end', 'cancel']) {
  test(`round 22 drag: current drag reorders and saves after ${terminal}`, async t => {
    const { h, form, press, move, [terminal]: finish } = await openImageDrag(t)
    press()
    assert.equal(h.controls.gridMeasurements.length, 1)
    h.controls.gridMeasurements[0](imageGridRect)
    assert.equal(form.data.draggingImageIndex, 0)
    assert.equal(h.controls.dragVibrations, 1)
    move()
    const expected = [mediaB, mediaC, mediaA]
    assert.deepEqual([...form.data.images], expected)
    assert.equal(form.data.draggingImageIndex, 2)
    assert.ok(form.draftTimer)
    finish()
    assert.equal(form.data.draggingImageIndex, -1)
    await Promise.resolve()
    await form.draftSaveQueue
    assert.deepEqual([...h.readDraft().images], expected)
    const reopened = await h.restart().open()
    try {
      assert.deepEqual([...reopened.data.images], expected)
    } finally {
      reopened.onUnload()
      await reopened.draftSaveQueue
    }
  })
}

const initialDragOrder = [mediaA, mediaB, mediaC]
const movedDragOrder = [mediaB, mediaC, mediaA]

async function observeTouchDrag(t, { h, form }, expected) {
  const observed = {
    index: form.data.draggingImageIndex,
    vibrations: h.controls.dragVibrations,
    queries: h.controls.gridMeasurements.length,
    scheduled: Boolean(form.draftTimer),
    images: [...form.data.images],
  }
  await form.saveDraft()
  observed.draft = [...h.readDraft().images]
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(observed, { queries: 1, scheduled: expected.images === movedDragOrder,
    ...expected, draft: expected.images })
}

for (const ownerFirst of [true, false]) {
  test(`round 22 touch owner: follows the changed owner when touches are ${ownerFirst ? 'owner first' : 'owner last'}`, async t => {
    const drag = await openImageDrag(t)
    const start = imageTouch(0, 35)
    const other = imageTouch(1, 35)
    drag.press([other, start], [start])
    drag.h.controls.gridMeasurements[0](imageGridRect)
    const moved = imageTouch(0, 265)
    drag.move(ownerFirst ? [moved, other] : [other, moved], [moved])
    await observeTouchDrag(t, drag, { index: 2, vibrations: 1, images: movedDragOrder })
  })
}

for (const ownerFirst of [true, false]) {
  test(`round 22 touch owner: ignores a second-finger move when touches are ${ownerFirst ? 'owner first' : 'owner last'}`, async t => {
    const drag = await openImageDrag(t)
    drag.press()
    drag.h.controls.gridMeasurements[0](imageGridRect)
    const other = imageTouch(1, 265)
    // The owner's last position can differ from the position used before measurement finished.
    const owner = imageTouch(0, ownerFirst ? 265 : 35)
    drag.move(ownerFirst ? [owner, other] : [other, owner], [other])
    await observeTouchDrag(t, drag, { index: 0, vibrations: 1, images: initialDragOrder })
  })
}

for (const terminal of ['end', 'cancel']) {
  for (const phase of ['pending measurement', 'active drag']) {
    test(`round 22 touch owner: another finger's ${terminal} preserves the ${phase}`, async t => {
      const drag = await openImageDrag(t)
      drag.press()
      const complete = () => drag.h.controls.gridMeasurements[0](imageGridRect)
      if (phase === 'active drag') complete()
      drag[terminal]([imageTouch(0, 35)], [imageTouch(1, 265)])
      if (phase === 'pending measurement') complete()
      drag.move()
      await observeTouchDrag(t, drag, { index: 2, vibrations: 1, images: movedDragOrder })
    })

    test(`round 22 touch owner: owner's ${terminal} clears the ${phase} and allows another finger to drag`, async t => {
      const drag = await openImageDrag(t)
      const { h, form } = drag
      drag.press()
      const complete = () => h.controls.gridMeasurements[0](imageGridRect)
      if (phase === 'active drag') complete()
      const next = imageTouch(1, 35)
      drag[terminal]([next], [imageTouch(0, 35)])
      assert.equal(form.data.draggingImageIndex, -1)
      drag.move()
      drag.press([next], [next])
      if (phase === 'pending measurement') {
        complete()
        assert.equal(form.data.draggingImageIndex, -1)
        assert.equal(h.controls.dragVibrations, 0)
      }
      h.controls.gridMeasurements[1](imageGridRect)
      drag.move([imageTouch(1, 265)])
      drag[terminal]([], [imageTouch(1, 265)])
      await observeTouchDrag(t, drag, { queries: 2, index: -1,
        vibrations: phase === 'active drag' ? 2 : 1, images: movedDragOrder })
    })
  }
}

test('round 22 touch owner: a second long press cannot replace a pending drag', async t => {
  const drag = await openImageDrag(t)
  const owner = imageTouch(0, 35)
  const other = imageTouch(1, 35)
  drag.press([owner], [owner])
  drag.longPress([owner, other], [other])
  drag.h.controls.gridMeasurements[0](imageGridRect)
  drag.move([imageTouch(0, 265), other], [imageTouch(0, 265)])
  await observeTouchDrag(t, drag, { index: 2, vibrations: 1, images: movedDragOrder })
})

test('round 22 touch owner: single finger events still work with empty changedTouches', async t => {
  const drag = await openImageDrag(t)
  drag.press([imageTouch(0, 35)], [])
  drag.h.controls.gridMeasurements[0](imageGridRect)
  drag.move([imageTouch(0, 265)], [])
  drag.end([], [])
  await observeTouchDrag(t, drag, { index: -1, vibrations: 1, images: movedDragOrder })
})

const otherPlace = { name: '合成书店', address: '测试路 2 号', latitude: 30, longitude: 0 }
const locationDenied = { errMsg: 'chooseLocation:fail auth deny' }
const locationCancelled = { errMsg: 'chooseLocation:fail cancel' }
const locationFailure = { errMsg: 'chooseLocation:fail unavailable' }

async function openLocationPicker(t) {
  const h = scenario()
  const form = await h.open()
  t.after(() => { if (!form.unloaded) form.onUnload() })
  const picks = []
  h.controls.onChooseLocation = options => picks.push(options)
  const tap = (action = 'onPickLocation') => {
    const row = compiledComposeAction(form, action)
    assert.ok(row, `expected compiled ${action} control`)
    if (action === 'onPickLocation') assert.ok(composeTreeNodes(row).some(node => node.tag === 'wx-ui-icon' && node.attr?.name === 'pin'))
    else assert.equal(row.attr.ariaLabel, '移除地点')
    return form[row.attr.bindtap]({ currentTarget: { dataset: { locationRevision: row.attr['data-location-revision'] } } })
  }
  return { h, form, picks, tap }
}

test('round 19 location: repeated taps open one picker, and late callbacks cannot unlock the retry', async t => {
  const { h, picks, tap } = await openLocationPicker(t)
  tap()
  tap()
  assert.equal(picks.length, 1)
  picks[0].fail(locationCancelled)
  tap()
  picks[0].fail(locationDenied)
  picks[0].success(chosenPlace)
  tap()
  assert.equal(picks.length, 2)
  assert.equal(h.modals.length, 0)
  assert.deepEqual(h.toasts, [])
})

for (const callbackFirst of [true, false]) {
  test(`round 19 location: valid fill ${callbackFirst ? 'before' : 'after'} onShow survives reopening`, async t => {
    const { h, form, picks, tap } = await openLocationPicker(t)
    content(form, '地点草稿正文')
    tap()
    form.onHide()
    if (callbackFirst) picks[0].success(chosenPlace)
    await form.onShow()
    if (!callbackFirst) picks[0].success(chosenPlace)
    assert.deepEqual(structuredClone(form.data.locationFull), chosenPlace)
    assert.equal(form.data.location, chosenPlace.name)
    await form.saveDraft()
    assert.deepEqual(h.readDraft().locationFull, chosenPlace)
    assert.equal(h.readDraft().content, '地点草稿正文')
    tap()
    assert.deepEqual([picks[1].latitude, picks[1].longitude], [0, 120])
    picks[1].fail(locationCancelled)
    assert.deepEqual(structuredClone(form.data.locationFull), chosenPlace)
    assert.deepEqual(h.toasts, [])
  })
}

test('round 19 location: once filled, duplicate callbacks cannot replace the place or show a permission prompt', async t => {
  const { h, form, picks, tap } = await openLocationPicker(t)
  tap()
  picks[0].success(chosenPlace)
  picks[0].success(otherPlace)
  picks[0].fail(locationDenied)
  await form.saveDraft()
  assert.deepEqual({ place: h.readDraft().locationFull, modals: h.modals.length }, { place: chosenPlace, modals: 0 })
})

test('round 19 location: synchronous picker throw is reported and permits immediate retry', async t => {
  const { h, form, picks, tap } = await openLocationPicker(t)
  const pick = h.controls.onChooseLocation
  h.controls.onChooseLocation = options => {
    pick(options)
    throw new Error('native picker unavailable')
  }
  assert.doesNotThrow(() => tap())
  assert.deepEqual(h.toasts, ['地点选择失败，请重试'])
  h.controls.onChooseLocation = pick
  tap()
  assert.equal(picks.length, 2)
  picks[1].success(chosenPlace)
  assert.deepEqual(structuredClone(form.data.locationFull), chosenPlace)
})

test('round 19 location: duplicated native failure shows one toast and never fills the form', async t => {
  const { h, form, picks, tap } = await openLocationPicker(t)
  tap()
  picks[0].fail(locationFailure)
  picks[0].fail(locationFailure)
  picks[0].success(otherPlace)
  assert.deepEqual({ toasts: h.toasts, place: form.data.locationFull }, { toasts: ['地点选择失败，请重试'], place: null })
  tap()
  assert.equal(picks.length, 2)
})

test('round 19 location: one permission prompt owns the pick until it is answered', async t => {
  const { h, picks, tap } = await openLocationPicker(t)
  tap()
  picks[0].fail(locationDenied)
  picks[0].fail(locationDenied)
  tap()
  assert.deepEqual([picks.length, h.modals.length], [1, 1])
})

test('round 19 location: duplicate permission confirmation and settings failure each act once', async t => {
  const { h, form, picks, tap } = await openLocationPicker(t)
  tap()
  picks[0].fail(locationDenied)
  const prompt = h.modals[0]
  assert.equal(prompt.title, '需要位置权限')
  prompt.success({ confirm: true })
  prompt.success({ confirm: true })
  assert.equal(h.settings.length, 1)
  const setting = h.settings[0]
  setting.fail()
  setting.fail()
  assert.deepEqual(h.toasts, ['无法打开设置，请手动前往设置'])
  tap()
  assert.equal(picks.length, 2)
  picks[1].success(chosenPlace)
  assert.deepEqual(structuredClone(form.data.locationFull), chosenPlace)
})

test('round 19 location: dismissing the permission prompt releases it and consumes its confirmation', async t => {
  const { h, picks, tap } = await openLocationPicker(t)
  tap()
  picks[0].fail(locationDenied)
  h.modals[0].success({ confirm: false })
  h.modals[0].success({ confirm: true })
  assert.equal(h.settings.length, 0)
  tap()
  assert.equal(picks.length, 2)
})

for (const step of ['onShowModal', 'onOpenSetting']) {
  test(`round 19 location: synchronous ${step} throw permits retry`, async t => {
    const { h, picks, tap } = await openLocationPicker(t)
    h.controls[step] = () => { throw new Error('native permission UI unavailable') }
    tap()
    assert.doesNotThrow(() => {
      picks[0].fail(locationDenied)
      if (step === 'onOpenSetting') h.modals[0].success({ confirm: true })
    })
    delete h.controls[step]
    tap()
    assert.equal(picks.length, 2)
  })
}

test('round 19 location: valid settings return allows manual selection even before the settings callback', async t => {
  const { h, form, picks, tap } = await openLocationPicker(t)
  tap()
  form.onHide()
  picks[0].fail(locationDenied)
  await form.onShow()
  h.modals[0].success({ confirm: true })
  form.onHide()
  await form.onShow()
  tap()
  h.settings[0].fail()
  assert.deepEqual(h.toasts, [])
  picks[1].success(chosenPlace)
  assert.deepEqual(structuredClone(form.data.locationFull), chosenPlace)
})

for (const boundary of ['switch account', 'switch back', 'switch space', 'unload', 'clear']) {
  test(`round 19 location: obsolete picker after ${boundary} has no side effects`, async t => {
    const { h, form, picks, tap } = await openLocationPicker(t)
    if (boundary === 'clear') {
      tap()
      picks[0].success(chosenPlace)
    }
    tap()
    const stale = picks.at(-1)
    if (boundary === 'switch account' || boundary === 'switch back') h.controls.changeSession(partnerIdentity)
    if (boundary === 'switch back') h.controls.changeSession(authorIdentity)
    if (boundary === 'switch space') h.controls.changeSession({ coupleId: 'other-space' })
    if (boundary === 'unload') form.onUnload()
    if (boundary === 'clear') tap('onClearLocation')
    stale.success(otherPlace)
    stale.fail(locationDenied)
    assert.equal(form.data.locationFull, null)
    assert.equal(h.modals.length, 0)
    assert.deepEqual(h.toasts, [])
    if (boundary === 'switch back' || boundary === 'clear') {
      tap()
      assert.notEqual(picks.at(-1), stale)
    }
  })
}

for (const boundary of ['switch back', 'hide and return', 'unload']) {
  test(`round 19 location: obsolete permission confirmation after ${boundary} cannot open settings`, async t => {
    const { h, form, picks, tap } = await openLocationPicker(t)
    tap()
    picks[0].fail(locationDenied)
    if (boundary === 'switch back') {
      h.controls.changeSession(partnerIdentity)
      h.controls.changeSession(authorIdentity)
    }
    if (boundary === 'hide and return') {
      form.onHide()
      await form.onShow()
    }
    if (boundary === 'unload') form.onUnload()
    h.modals[0].success({ confirm: true })
    assert.equal(h.settings.length, 0)
    if (boundary !== 'unload') {
      tap()
      assert.equal(picks.length, 2)
    }
  })
}

async function openRecording(t) {
  const h = scenario()
  const form = await h.open()
  const button = () => compiledComposeAction(form, 'onToggleRecord')
  const tap = () => {
    const target = button()
    assert.equal(target?.tag, 'wx-button')
    assert.equal(Boolean(target.attr.disabled), false, 'compiled recording button must be enabled')
    return form[target.attr.bindtap]()
  }
  const switchBack = () => {
    h.controls.changeSession(partnerIdentity)
    h.controls.changeSession(authorIdentity)
  }
  const observe = label => {
    const state = {
      starts: h.controls.starts, stops: h.controls.stops, modals: h.modals.length, settings: h.settings.length,
      toasts: h.toasts.length, pending: form.data.recordPending, recording: form.data.recording,
      voice: form.data.voice?.path ?? null, candidate: form.data.voiceCandidate?.path ?? null,
      disabled: Boolean(button()?.attr.disabled),
    }
    t.diagnostic(`${label}: ${JSON.stringify(state)}`)
    return state
  }
  const assertState = (label, expected = {}) => assert.deepEqual(observe(label), {
    starts: 0, stops: 0, modals: 0, settings: 0, toasts: 0, pending: false, recording: false,
    voice: null, candidate: null, disabled: false, ...expected,
  })
  return { h, form, tap, switchBack, assertState, observe }
}

const recordGranted = { authSetting: { 'scope.record': true } }
const recordDenied = new Error('denied')
const oldRecording = { tempFilePath: '/old-voice.mp3', duration: 2000 }

for (const callback of ['authorize success', 'authorize fail', 'modal confirm', 'modal fail']) {
  test(`round 16 recording: ${callback} after A → B → A`, async t => {
    const { h, tap, switchBack, assertState } = await openRecording(t)
    await tap()
    const authorization = h.authorizations[0]
    const modalOpened = callback.startsWith('modal')
    if (modalOpened) authorization.fail(recordDenied)
    const complete = {
      'authorize success': () => authorization.success(),
      'authorize fail': () => authorization.fail(recordDenied),
      'modal confirm': () => h.modals[0].success({ confirm: true }),
      'modal fail': () => h.modals[0].fail(),
    }[callback]
    switchBack()
    complete()
    const expected = { modals: Number(modalOpened) }
    assertState('old callback', expected)
    assert.equal(h.controls.recorderGets, 0)
    await tap()
    assert.equal(h.authorizations.length, 2)
    complete()
    assertState('old callback while retry waits', { ...expected, pending: true, disabled: true })
    h.authorizations[1].success()
    h.controls.started()
    assertState('fresh recording', { ...expected, starts: 1, recording: true })
  })
}

for (const order of ['no hide', 'callback before show', 'callback after show']) {
  for (const switched of [false, true]) {
    test(`round 16 recording: settings ${order}, ${switched ? 'A → B → A' : 'stable session'}`, async t => {
      const { h, form, tap, switchBack, assertState } = await openRecording(t)
      await tap()
      h.authorizations[0].fail(recordDenied)
      h.modals[0].success({ confirm: true })
      const setting = h.settings[0]
      const expected = { modals: 1, settings: 1 }
      if (order !== 'no hide') form.onHide()
      if (switched) switchBack()
      if (order === 'callback after show') {
        await form.onShow()
        assertState('show before settings callback', switched ? expected : { ...expected, pending: true, disabled: true })
        if (switched) await tap()
      }
      setting.success(recordGranted)
      if (order === 'callback before show') {
        assertState('settings callback while hidden', { ...expected, pending: true, disabled: true })
        await form.onShow()
      }
      setting.success(recordGranted)
      if (!switched) {
        assert.equal(h.authorizations.length, 1)
        assertState('settings resumed original tap', { ...expected, starts: 1, pending: true, disabled: true })
        return
      }
      if (order !== 'callback after show') {
        assertState('old settings callback', expected)
        await tap()
      }
      assertState('old settings callback while retry waits', { ...expected, pending: true, disabled: true })
      assert.equal(h.authorizations.length, 2)
      h.authorizations[1].success()
      assertState('retry starts once', { ...expected, starts: 1, pending: true, disabled: true })
    })
  }
}

test('round 16 recording: session changes again after returning from settings and during a retry', async t => {
  const { h, form, tap, switchBack, assertState } = await openRecording(t)
  await tap()
  h.authorizations[0].fail(recordDenied)
  h.modals[0].success({ confirm: true })
  const expected = { modals: 1, settings: 1 }
  form.onHide()
  await form.onShow()
  switchBack()
  h.settings[0].fail(recordDenied)
  assertState('old settings failure releases its attempt', expected)
  await tap()
  switchBack()
  h.authorizations[1].success()
  assertState('second stale attempt releases its lock', expected)
  await tap()
  h.authorizations[2].success()
  h.controls.started()
  await tap()
  h.controls.stopped({ tempFilePath: '/fresh-voice.mp3', duration: 2000 })
  assertState('fresh tap records', { ...expected, starts: 1, stops: 1, voice: '/fresh-voice.mp3' })
})

for (const boundary of ['before start', 'while recording', 'after stop request', 'after unload', 'before native error']) {
  test(`round 16 recording: RecorderManager callback after A → B → A ${boundary}`, async t => {
    const { h, form, tap, switchBack, assertState, observe } = await openRecording(t)
    h.files.add(oldRecording.tempFilePath)
    await tap()
    h.authorizations[0].success()
    const waitingForStart = boundary === 'before start' || boundary === 'before native error'
    if (!waitingForStart) h.controls.started()
    if (boundary === 'after stop request') await tap()
    if (boundary === 'after unload') form.onUnload()
    switchBack()
    if (boundary === 'before start') {
      h.controls.started()
      assertState('stale start requests stop without starting a timer', {
        starts: 1, stops: 1, pending: true, recording: true, disabled: true,
      })
      assert.equal(form.recordTimer, 0)
    }
    if (boundary === 'before native error') h.controls.failed(new Error('recorder unavailable'))
    else h.controls.stopped(oldRecording)
    if (boundary === 'after unload') {
      await h.waitForDraft()
      observe('old stop after unloading')
      assert.equal(h.readDraft()?.voice ?? null, null)
      return
    }
    const stops = Number(boundary === 'before start' || boundary === 'after stop request')
    assertState('old recording settles without audio or a prompt', { starts: 1, stops })
    await h.waitForDraft()
    assert.equal(h.readDraft()?.voice ?? null, null)
    await tap()
    h.authorizations[1].success()
    h.controls.started()
    await tap()
    h.controls.stopped({ tempFilePath: '/fresh-voice.mp3', duration: 2000 })
    assertState('fresh recording replaces no old audio', { starts: 2, stops: stops + 1, voice: '/fresh-voice.mp3' })
  })
}

test('round 16 recording: an unloaded recording cannot commit after the account changes during media copy', async t => {
  const { h, form, tap, switchBack } = await openRecording(t)
  h.files.add(oldRecording.tempFilePath)
  content(form, '保留已保存的合成正文')
  await tap()
  h.authorizations[0].success()
  h.controls.started()
  form.onUnload()
  await h.waitForDraft()
  let copy
  h.controls.copyDraftMedia = complete => { copy = complete }
  const writes = []
  h.controls.onStorageWrite = key => writes.push(key)
  h.controls.stopped(oldRecording)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(typeof copy, 'function', 'late recording reached media copy')
  switchBack()
  copy()
  await h.waitForDraft()
  const draft = h.readDraft()
  t.diagnostic(`late copy after session changed: ${JSON.stringify({ writes: writes.length, voice: draft.voice?.duration ?? null })}`)
  assert.equal(draft.content, '保留已保存的合成正文')
  assert.equal(draft.voice, null)
  assert.deepEqual(writes, [])
  assert.deepEqual([...h.files].filter(file => file.startsWith('/data/')), [])
})

test('round 16 recording: automatic stop of a stale start can be retried if native stop throws', async t => {
  const { h, tap, switchBack, assertState } = await openRecording(t)
  await tap()
  h.authorizations[0].success()
  switchBack()
  h.controls.stopFailure = true
  h.controls.started()
  assertState('failed automatic stop leaves the stop control enabled', { starts: 1, stops: 1, recording: true, toasts: 1 })
  h.controls.stopFailure = false
  await tap()
  assert.equal(h.authorizations.length, 1)
  h.controls.stopped(oldRecording)
  assertState('retried stop drops the stale audio', { starts: 1, stops: 2, toasts: 1 })
  await tap()
  h.authorizations[1].success()
  assertState('fresh attempt starts after the old stop', { starts: 2, stops: 2, toasts: 1, pending: true, disabled: true })
})

async function openVoicePreview({ cloud = false, candidate = false, temporaryCandidate = false, mixed = false, editing = false } = {}) {
  const h = scenario(undefined, Date, { realCloudUrls: true })
  const file = cloud ? 'cloud://synthetic-original' : '/data/ours-draft-voice-preview/original.mp3'
  const replacement = temporaryCandidate ? '/tmp/synthetic-candidate.mp3' : '/data/ours-draft-voice-preview/candidate.mp3'
  h.files.add(file)
  h.files.add(replacement)
  if (temporaryCandidate) h.controls.copyDraftMedia = () => { throw new Error('synthetic copy unavailable') }
  const images = mixed ? ['/data/ours-draft-voice-preview/photo.jpg'] : []
  for (const image of images) h.files.add(image)
  const original = editing ? {
    id: 'voice-preview-edit', authorRole: 'A', content: '合成语音回忆', tag: 'daily', momentDate: '2026-02-01',
    images: ['cloud://synthetic-photo'], voices: [{ fileID: 'cloud://first-synthetic-voice', duration: 5 }, { fileID: file, duration: 3 }],
    editVersions: { content: 'v1', voices: 'v1' },
  } : null
  if (original) {
    h.controls.cloud = (action, payload) => {
      if (action === 'getMoment') return { ok: true, data: original }
      if (action === 'compareAndUpdateMomentFields') return saved({ ...original, ...payload }, original.id)
      return absent
    }
  } else {
    await h.saveDraft({
      requestId: 'voice-preview', content: mixed ? '合成语音长稿\n'.repeat(35).trim() : '合成语音草稿',
      tagSelected: 'daily', images, video: '', videoCover: '',
      livePhotos: [], location: '', locationFull: null, momentDate: '2026-02-01', voice: { path: file, duration: 3 },
      ...(candidate && { voiceCandidate: { path: replacement, duration: 4 } }),
    })
  }
  const form = await h.open(original ? { id: original.id } : {})
  assert.equal(form.data.voice.path, original?.voices[0].fileID ?? file)
  assert.equal(form.data.voiceCandidate?.path, candidate ? replacement : undefined)
  h.toasts.length = 0
  const audio = [], plays = [], links = []
  h.controls.createAudio = () => {
    const handlers = {}
    const context = {
      seeks: [], seek(seconds) { this.seeks.push(seconds) },
      handlers, stops: 0, pauses: 0, destroys: 0, playing: false,
      onPlay: callback => { handlers.play = callback },
      onPause: callback => { handlers.pause = callback },
      onStop: callback => { handlers.stop = callback },
      onEnded: callback => { handlers.ended = callback },
      onError: callback => { handlers.error = callback },
      startPlaying() { this.playing = true; handlers.play() },
      play() {
        plays.push(this.src)
        if (!h.controls.deferAudioPlay && !h.controls.audioInterrupted) this.startPlaying()
      },
      pause() { this.pauses++; this.playing = false; handlers.pause() },
      nativeStop() { this.playing = false; handlers.stop?.() },
      stop() { this.stops++; this.nativeStop() },
      destroy() { this.destroys++ },
    }
    audio.push(context)
    return context
  }
  const signed = 'https://example.invalid/synthetic-voice.mp3'
  const reply = url => ({ fileList: url ? [{ fileID: file, status: 0, tempFileURL: url }] : [] })
  h.controls.getTempFileURL = ({ fileList }) => {
    assert.deepEqual(Array.from(fileList), [file])
    links.push(file)
    return h.controls.linkResponse ?? Promise.resolve(reply(signed))
  }
  const holdLink = () => {
    let resolve
    h.controls.linkResponse = new Promise(done => { resolve = done })
    return url => {
      h.controls.linkResponse = undefined
      resolve(reply(url))
    }
  }
  const button = (source = 'original') => {
    const first = compiledComposeAction(form, 'onToggleVoicePreview', source)
    const nodes = node => typeof node === 'string' ? [] : [node, ...node.children.flatMap(nodes)]
    const target = original ? nodes(renderCompose(form.data)).find(node =>
      node.attr?.bindtap === 'onToggleVoicePreview' && node.attr['data-attachment-id'] === file) : first
    assert.ok(target, `missing compiled ${source} preview`)
    return target
  }
  const label = source => button(source).attr.ariaLabel
  const tap = source => {
    const { attr } = button(source)
    return form[attr.bindtap]({ currentTarget: { dataset: {
      source: attr['data-source'], voiceIndex: attr['data-voice-index'], attachmentRevision: attr['data-attachment-revision'],
      attachmentId: attr['data-attachment-id'],
    } } })
  }
  const switchBack = () => {
    h.controls.changeSession(partnerIdentity)
    h.controls.changeSession(authorIdentity)
  }
  return { h, form, file, replacement, signed, audio, plays, links, reply, holdLink, label, tap, switchBack }
}

test('第261轮 混合附件长稿可从摘要直接试听并暂停原语音', async t => {
  const s = await openVoicePreview({ mixed: true })
  const { h, form, file, plays, audio } = s
  assert.equal(s.label(), '试听')
  const control = () => compiledComposeAction(form, 'onToggleVoicePreview')
  assert.equal(compiledComposeAction(form, 'onToggleSummaryVoicePreview'), undefined)
  const tap = node => form[node.attr.bindtap]({ currentTarget: { dataset: { source: node.attr['data-source'] } } })
  const before = h.calls.length
  t.diagnostic(`35 行正文和图片、语音，附件摘要能直接试听 ${Number(!!control())}/1`)
  assert.ok(control())
  const initialText = form.data.content
  await tap(control())
  assert.deepEqual(plays, [file])
  assert.equal(control().attr.ariaLabel, '暂停')
  assert.equal(s.label(), '暂停')
  await tap(control())
  assert.equal(audio[0].pauses, 1)
  assert.match(control().attr.ariaLabel, /试听/)
  assert.equal(form.data.content, initialText)
  assert.equal(h.calls.length, before)
  assert.deepEqual(h.navigations, [])
  const old = control()
  form.onHide()
  await tap(old)
  assert.deepEqual(plays, [file])
})

for (const url of ['signed', 'empty']) {
  test(`round 18 voice: old cloud ${url} response after A → B → A`, async t => {
    const s = await openVoicePreview({ cloud: true })
    const finish = s.holdLink()
    const pending = s.tap()
    assert.equal(s.label(), '加载中…')
    assert.equal(s.links.length, 1)
    s.switchBack()
    finish(url === 'signed' ? s.signed : '')
    await pending
    const observed = { contexts: s.audio.length, plays: s.plays, toasts: s.h.toasts, label: s.label() }
    t.diagnostic(JSON.stringify(observed))
    assert.deepEqual(observed, { contexts: 0, plays: [], toasts: [], label: '试听' })
    await s.tap()
    assert.equal(s.links.length, 2)
    assert.deepEqual(s.plays, [s.signed])
    assert.equal(s.label(), '暂停')
  })
}

test('round 18 voice: old local result after A → B → A', async t => {
  const s = await openVoicePreview({ candidate: true })
  const pending = s.tap('candidate')
  assert.equal(s.label('candidate'), '加载中…')
  s.switchBack()
  await pending
  const observed = { contexts: s.audio.length, plays: s.plays, toasts: s.h.toasts, label: s.label('candidate') }
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(observed, { contexts: 0, plays: [], toasts: [], label: '试听新录音' })
  await s.tap('candidate')
  assert.deepEqual(s.plays, [s.replacement])
})

test('round 18 voice: old playback error after A → B → A retires its own context silently', async t => {
  const s = await openVoicePreview()
  await s.tap()
  assert.equal(s.label(), '暂停')
  s.switchBack()
  s.audio[0].handlers.error()
  const observed = { plays: s.plays.length, stops: s.audio[0].stops, destroys: s.audio[0].destroys,
    toasts: s.h.toasts, label: s.label() }
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(observed, { plays: 1, stops: 1, destroys: 1, toasts: [], label: '试听' })
  await s.tap()
  assert.equal(s.audio.length, 2)
  assert.equal(s.label(), '暂停')
})

test('round 18 voice: a new tap after A → B → A starts fresh and old audio callbacks leave it playing', async t => {
  const s = await openVoicePreview()
  await s.tap()
  const old = s.audio[0]
  s.switchBack()
  await s.tap()
  for (const callback of Object.values(old.handlers)) callback()
  const observed = { contexts: s.audio.length, plays: s.plays.length, oldStops: old.stops, oldDestroys: old.destroys,
    newStops: s.audio[1]?.stops, newDestroys: s.audio[1]?.destroys, toasts: s.h.toasts, label: s.label() }
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(observed, { contexts: 2, plays: 2, oldStops: 1, oldDestroys: 1, newStops: 0, newDestroys: 0,
    toasts: [], label: '暂停' })
})

test('round 18 voice: an old cloud response cannot clear a newer cloud preview', async () => {
  const s = await openVoicePreview({ cloud: true })
  const finish = s.holdLink()
  const pending = s.tap()
  s.switchBack()
  s.h.controls.linkResponse = undefined
  await s.tap()
  finish(s.signed)
  await pending
  assert.equal(s.links.length, 2)
  assert.deepEqual(s.plays, [s.signed])
  assert.equal(s.audio.length, 1)
  assert.equal(s.audio[0].stops, 0)
  assert.deepEqual(s.h.toasts, [])
  assert.equal(s.label(), '暂停')
})

test('round 18 voice: original and candidate can pause, resume and switch without old callbacks stopping the new recording', async () => {
  const s = await openVoicePreview({ candidate: true })
  const seek = (source, path, seconds) => s.form.onSeekVoicePreview({ currentTarget: { dataset: { source, path } }, detail: { seconds } })
  seek('original', s.file, 1.5)
  assert.equal(s.plays.length, 0)
  await s.tap()
  assert.deepEqual(s.audio[0].seeks, [1.5])
  assert.equal(s.label(), '暂停')
  await s.tap()
  assert.equal(s.label(), '试听原录音')
  seek('original', s.file, 2)
  assert.deepEqual(s.audio[0].seeks, [1.5])
  await s.tap()
  assert.deepEqual(s.audio[0].seeks, [1.5, 2])
  await s.tap('candidate')
  seek('candidate', s.file, 1)
  seek('candidate', s.replacement, 2.5)
  assert.deepEqual(s.audio[1].seeks, [2.5])
  for (const callback of Object.values(s.audio[0].handlers)) callback()
  assert.deepEqual(s.plays, [s.file, s.file, s.replacement])
  assert.equal(s.audio[0].destroys, 1)
  assert.equal(s.audio[1].stops, 0)
  assert.equal(s.label(), '试听原录音')
  assert.equal(s.label('candidate'), '暂停')
  assert.deepEqual(s.h.toasts, [])
  s.audio[1].handlers.ended()
  assert.equal(s.label('candidate'), '试听新录音')
})

test('第342轮 混合草稿从摘要重试失效云录音，可暂停并继续编辑保存', async t => {
  const s = await openVoicePreview({ cloud: true, mixed: true })
  const { h, form, file, signed, audio, plays, links } = s
  const fresh = `${signed}?fresh=1`
  const summary = () => compiledComposeAction(form, 'onToggleVoicePreview')
  const tapSummary = () => form[summary().attr.bindtap]()
  assert.ok(summary())
  assert.equal(await h.cloudUrls.resolveCloudUrl(file), signed)
  h.controls.linkResponse = Promise.resolve(s.reply(fresh))
  h.controls.deferAudioPlay = true
  await tapSummary()
  assert.deepEqual(links, [file], 'first tap reuses the actual cached URL')
  assert.deepEqual(plays, [signed])
  assert.equal(summary().attr.ariaLabel, '加载中…')
  audio[0].handlers.error()
  audio[0].handlers.error()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(plays, [signed], 'the failure does not replay')
  assert.deepEqual(links, [file], 'the failure does not sign automatically')
  assert.equal(audio[0].destroys, 1)
  assert.deepEqual(h.toasts, ['语音播放失败，请重试'])
  assert.match(summary().attr.ariaLabel, /试听/)

  h.controls.deferAudioPlay = false
  await tapSummary()
  t.diagnostic(`用户重试后共取链 ${links.length} 次，播放器收到新链接 ${Number(plays.at(-1) === fresh)}/1`)
  assert.deepEqual(plays, [signed, fresh])
  assert.deepEqual(links, [file, file])
  assert.equal(summary().attr.ariaLabel, '暂停')
  await s.tap()
  assert.equal(audio[1].pauses, 1)
  assert.match(summary().attr.ariaLabel, /试听/)
  await tapSummary()
  assert.deepEqual(plays, [signed, fresh, fresh])
  assert.equal(audio.length, 2, 'pause and resume keep the same player')
  assert.equal(links.length, 2)
  await tapSummary()

  const draft = h.readDraft()
  const input = compiledComposeAction(form, 'onContentInput', undefined, 'bindinput')
  const edited = `${form.data.content}\n继续编辑`
  form[input.attr.bindinput]({ detail: { value: edited } })
  form.onHide()
  await form.draftSaveQueue
  const retained = h.readDraft()
  assert.equal(retained.content, edited)
  assert.deepEqual(retained.voice, draft.voice)
  assert.deepEqual(retained.images, draft.images)
  assert.deepEqual(plays, [signed, fresh, fresh])
  assert.deepEqual(h.navigations, [])
})

test('第342轮 编辑回忆时第二段录音原行重试，继续保存正文和两段录音', async () => {
  const s = await openVoicePreview({ cloud: true, editing: true })
  const { h, form, file, signed, audio, plays, links } = s
  const fresh = `${signed}?editor=1`
  assert.equal(await h.cloudUrls.resolveCloudUrl(file), signed)
  h.controls.linkResponse = Promise.resolve(s.reply(fresh))
  await s.tap()
  assert.deepEqual(links, [file])
  assert.deepEqual(plays, [signed])
  for (const attachmentId of ['stale', file]) form.onSeekVoicePreview({ currentTarget: { dataset: {
    voiceIndex: 1, attachmentId, attachmentRevision: form.data.attachmentEditRevision,
  } }, detail: { seconds: 1.25 } })
  assert.deepEqual(audio[0].seeks, [1.25])
  await s.tap()
  assert.equal(audio[0].pauses, 1)
  audio[0].handlers.error()
  assert.deepEqual(plays, [signed])
  assert.deepEqual(links, [file])
  assert.deepEqual(h.toasts, ['语音播放失败，请重试'])
  await s.tap()
  assert.deepEqual(plays, [signed, fresh])
  assert.deepEqual(links, [file, file])
  audio[0].handlers.error()
  assert.equal(audio[1].playing, true)
  assert.equal(h.cloudUrls.peekCachedUrl(file), fresh)
  assert.equal(h.toasts.length, 1)
  await s.tap()
  assert.equal(audio[1].pauses, 1)

  const voices = structuredClone(form.data.editVoices)
  assert.equal(voices[1].fileID, file)
  const edited = '试听确认后修改正文'
  round254Input(form, edited)
  const save = compiledComposeAction(form, 'onSubmit')
  assert.equal(save.attr.disabled, false)
  await form[save.attr.bindtap]()
  const updates = h.calls.filter(([action]) => action === 'compareAndUpdateMomentFields')
  assert.equal(updates.length, 1)
  assert.equal(updates[0][1].content, edited)
  assert.equal(Object.hasOwn(updates[0][1], 'voices'), false, 'unchanged voices are not rewritten')
  assert.deepEqual(structuredClone(form.data.editVoices), voices)
  assert.equal(h.uploads.length, 0)
  assert.equal(form.data.saved, true)
  assert.deepEqual(plays, [signed, fresh])
})

test('第450轮 编辑两段录音时，顶部试听只显示第 1 段的状态，仍可保存返回', async t => {
  const s = await openVoicePreview({ cloud: true, editing: true })
  const { h, form, audio, plays, signed } = s
  const firstFile = form.data.editVoices[0].fileID
  const firstUrl = 'https://example.invalid/first-voice.mp3'
  const readSecondLink = h.controls.getTempFileURL
  h.controls.getTempFileURL = options => Array.from(options.fileList)[0] === firstFile
    ? Promise.resolve({ fileList: [{ fileID: firstFile, status: 0, tempFileURL: firstUrl }] }) : readSecondLink(options)
  const firstControl = () => composeTreeNodes(renderCompose(form.data)).find(node =>
    node.attr?.bindtap === 'onToggleVoicePreview' && node.attr['data-attachment-id'] === firstFile)
  const label = () => firstControl().attr.ariaLabel.split('第 ')[0]
  const tapSummary = () => captureMediaAction(form, ['', 'bindtap', 'onToggleVoicePreview', { 'attachment-id': firstFile }])({
    currentTarget: { dataset: { voiceIndex: 0, attachmentId: firstFile, attachmentRevision: form.data.attachmentEditRevision } },
  })
  const initial = label()
  const finishSecond = s.holdLink()
  const second = s.tap()
  const loadingSecond = label()
  finishSecond(signed)
  await second
  const playingSecond = label()
  h.controls.deferAudioPlay = true
  const first = tapSummary()
  const loadingFirst = label()
  await first
  audio[1].startPlaying()
  const playingFirst = label()
  await tapSummary()
  const pausedFirst = label()
  const labels = { initial, loadingSecond, playingSecond, loadingFirst, playingFirst, pausedFirst }
  t.diagnostic(JSON.stringify(labels))
  assert.deepEqual(plays, [signed, firstUrl])
  assert.equal(audio[0].destroys, 1)
  assert.equal(audio[1].pauses, 1)
  assert.equal(h.calls.length, 1, '试听只使用媒体签链，不读取或写入回忆')

  const previous = { route: 'pages/moment-detail/moment-detail' }
  h.controls.pages = [previous, form]
  h.controls.onNavigateBack = () => h.controls.pages.pop()
  round254Input(form, '保留两段录音，更新正文')
  await form[compiledComposeAction(form, 'onSubmit').attr.bindtap]()
  const updates = h.calls.filter(([action]) => action === 'compareAndUpdateMomentFields')
  assert.equal(updates.length, 1)
  assert.equal(updates[0][1].content, '保留两段录音，更新正文')
  assert.equal(Object.hasOwn(updates[0][1], 'voices'), false)
  assert.equal(form.data.saved, true)
  await round194Tap(form, 'onReturnAfterSave')()
  assert.deepEqual(h.navigations, ['back'])
  assert.equal(h.controls.pages.at(-1), previous)
  assert.deepEqual(labels, {
    initial: '试听', loadingSecond: '试听',
    playingSecond: '试听', loadingFirst: '取消加载',
    playingFirst: '暂停', pausedFirst: '试听',
  })
})

for (const boundary of ['newer URL', 'new session']) {
  test(`第342轮 ${boundary}: 旧播放器错误保留当前缓存`, async () => {
    const s = await openVoicePreview({ cloud: true })
    const { h, file, signed, plays, audio, links } = s
    await s.tap()
    const sameSession = boundary === 'newer URL'
    const current = sameSession ? `${signed}?concurrent=1` : signed
    if (sameSession) h.cloudUrls.invalidateCachedUrl(file)
    else s.switchBack()
    h.controls.linkResponse = Promise.resolve(s.reply(current))
    assert.equal(await h.cloudUrls.resolveCloudUrl(file), current)
    audio[0].handlers.error()
    assert.equal(audio[0].destroys, 1)
    assert.equal(h.cloudUrls.peekCachedUrl(file), current)
    assert.deepEqual(plays, [signed])
    await s.tap()
    assert.deepEqual(plays, [signed, current])
    assert.deepEqual(links, [file, file])
    assert.deepEqual(h.toasts, sameSession ? ['语音播放失败，请重试'] : [])
  })
}

test('第342轮 本地新录音报错后手动重试，保留云端原录音缓存', async () => {
  const s = await openVoicePreview({ cloud: true, candidate: true })
  const { h, file, signed, replacement, plays, audio, links } = s
  assert.equal(await h.cloudUrls.resolveCloudUrl(file), signed)
  await s.tap('candidate')
  audio[0].handlers.error()
  assert.deepEqual(plays, [replacement])
  assert.deepEqual(h.toasts, ['语音播放失败，请重试'])
  assert.equal(s.label('candidate'), '试听新录音')
  assert.equal(h.cloudUrls.peekCachedUrl(file), signed)
  await s.tap('candidate')
  await s.tap()
  assert.deepEqual(plays, [replacement, replacement, signed])
  assert.deepEqual(links, [file])
  assert.equal(h.readDraft().voice.path, file)
  assert.equal(h.readDraft().voiceCandidate.path, replacement)
})

test('round 18 voice: current missing link and playback error each give one toast and allow retry', async () => {
  const s = await openVoicePreview({ cloud: true })
  s.h.controls.linkResponse = Promise.resolve(s.reply(''))
  await s.tap()
  assert.equal(s.audio.length, 0)
  assert.equal(s.label(), '试听')
  assert.deepEqual(s.h.toasts, ['语音播放失败，请重试'])
  s.h.controls.linkResponse = undefined
  await s.tap()
  s.audio[0].handlers.error()
  assert.equal(s.audio[0].destroys, 1)
  assert.equal(s.label(), '试听')
  assert.deepEqual(s.h.toasts, ['语音播放失败，请重试', '语音播放失败，请重试'])
  await s.tap()
  assert.deepEqual(s.plays, [s.signed, s.signed])
  assert.equal(s.label(), '暂停')
})

for (const boundary of ['hide', 'unload']) {
  test(`round 18 voice: ${boundary} invalidates both pending links and queued audio errors`, async () => {
    const s = await openVoicePreview({ cloud: true, candidate: true })
    await s.tap('candidate')
    const old = s.audio[0]
    const finish = s.holdLink()
    const pending = s.tap()
    s.form[boundary === 'hide' ? 'onHide' : 'onUnload']()
    if (boundary === 'hide') await s.form.onShow()
    finish(s.signed)
    await pending
    old.handlers.error()
    assert.deepEqual(s.plays, [s.replacement])
    assert.deepEqual(s.h.toasts, [])
    assert.equal(old.destroys, 1)
    assert.equal(s.label(), '试听原录音')
    if (boundary === 'hide') {
      await s.tap()
      assert.deepEqual(s.plays, [s.replacement, s.signed])
      assert.equal(s.label(), '暂停')
    }
  })
}

for (const [source, waitingForPlay, readyLabel] of [
  ['original', false, '试听原录音'],
  ['candidate', true, '试听新录音'],
]) {
  test(`round 185 voice: native stop restores the ${source} preview in one tap`, async t => {
    const s = await openVoicePreview({ candidate: true })
    let draftWrites = 0
    s.h.controls.onStorageWrite = () => draftWrites++
    s.h.controls.deferAudioPlay = waitingForPlay
    await s.tap(source)
    assert.equal(s.label(source), waitingForPlay ? '加载中…' : '暂停')
    const old = s.audio[0]
    const before = s.plays.length
    old.nativeStop()
    const labelAfterStop = s.label(source)
    assert.equal(old.playing, false)
    s.h.controls.deferAudioPlay = false
    await s.tap(source)
    const observed = { labelAfterStop, playsFromNextTap: s.plays.length - before,
      labelAfterTap: s.label(source), pauses: old.pauses, destroyed: old.destroys, draftWrites, toasts: s.h.toasts }
    t.diagnostic(JSON.stringify(observed))
    assert.deepEqual(observed, { labelAfterStop: readyLabel, playsFromNextTap: 1, labelAfterTap: '暂停',
      pauses: 0, destroyed: 1, draftWrites: 0, toasts: [] })
    assert.equal(s.plays.at(-1), source === 'original' ? s.file : s.replacement)
    assert.equal(s.audio.at(-1).playing, true)
  })
}

test('round 185 voice: system interruption while visible resets the candidate without autoplay or draft writes', async t => {
  const s = await openVoicePreview({ candidate: true })
  let draftWrites = 0
  s.h.controls.onStorageWrite = () => draftWrites++
  await s.tap('candidate')
  assert.equal(s.label('candidate'), '暂停')
  // System interruption may precede any player-specific callback or page hide.
  const old = s.audio[0]
  old.playing = false
  s.h.controls.interruptAudio()
  const observed = { label: s.label('candidate'), plays: s.plays.length, destroyed: old.destroys,
    listening: s.h.controls.audioInterruptionListeners.size, draftWrites, toasts: s.h.toasts }
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(observed, { label: '试听新录音', plays: 1, destroyed: 1, listening: 0, draftWrites: 0, toasts: [] })
  assert.equal(s.h.readDraft().voice.path, s.file)
  assert.equal(s.h.readDraft().voiceCandidate.path, s.replacement)
  s.h.controls.audioInterrupted = false
  await s.tap('candidate')
  assert.deepEqual(s.plays, [s.replacement, s.replacement])
  assert.equal(s.label('candidate'), '暂停')

  assert.equal(s.h.controls.audioInterruptionListeners.size, 1)
  const [fromBeforeHide] = s.h.controls.audioInterruptionListeners
  s.form.onHide()
  assert.equal(s.h.controls.audioInterruptionListeners.size, 0)
  await s.form.onShow()
  await s.tap()
  fromBeforeHide()
  assert.equal(s.h.controls.audioInterruptionListeners.size, 1)
  assert.equal(s.label(), '暂停')
  assert.equal(s.audio.at(-1).playing, true)
  assert.equal(s.audio.at(-1).destroys, 0)
})

test('round 185 voice: a system interruption cancels playback still waiting for a signed URL', async t => {
  const s = await openVoicePreview({ cloud: true })
  const finish = s.holdLink()
  const pending = s.tap()
  assert.equal(s.label(), '加载中…')
  s.h.controls.interruptAudio()
  const labelOnInterrupt = s.label()
  finish(s.signed)
  await pending
  const observed = { labelOnInterrupt, labelAfterLink: s.label(), plays: s.plays.length, toasts: s.h.toasts }
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(observed, { labelOnInterrupt: '试听', labelAfterLink: '试听', plays: 0, toasts: [] })
  s.h.controls.audioInterrupted = false
  await s.tap()
  assert.deepEqual(s.plays, [s.signed])
  assert.equal(s.label(), '暂停')
})

test('round 185 voice: after returning, old player callbacks cannot stop a new audition or change the draft choice', async () => {
  const s = await openVoicePreview({ candidate: true, temporaryCandidate: true })
  await s.tap()
  const [old] = s.audio
  s.form.onHide()
  await s.form.draftSaveQueue
  assert.equal(s.h.controls.audioInterruptionListeners.size, 0)
  await s.form.onShow()
  assert.equal(s.label(), '试听原录音')
  assert.equal(s.label('candidate'), '试听新录音')
  assert.equal(s.h.readDraft().voiceCandidate.path, s.replacement)
  assert.equal(s.h.readDraft().temporaryMedia, true)
  await s.tap('candidate')
  old.nativeStop()
  old.handlers.error()
  assert.equal(s.label('candidate'), '暂停')
  assert.equal(s.audio.at(-1).playing, true)
  assert.equal(s.audio.at(-1).destroys, 0)

  const input = compiledComposeAction(s.form, 'onContentInput', undefined, 'bindinput')
  assert.ok(input, 'compiled draft text input')
  const updated = '返前台后继续编辑的合成正文'
  s.form[input.attr.bindinput]({ detail: { value: updated } })
  const replace = compiledComposeAction(s.form, 'onConfirmVoiceCandidate')
  assert.equal(replace?.children.join(''), '替换原录音')
  delete s.h.controls.copyDraftMedia
  s.form[replace.attr.bindtap]()
  await s.form.draftSaveQueue
  const saved = s.h.readDraft()
  assert.equal(saved.requestId, 'voice-preview')
  assert.equal(saved.content, updated)
  assert.match(saved.voice.path, /^\/data\/ours-draft-voice-preview\/.+\.mp3$/)
  assert.notEqual(saved.voice.path, s.file)
  assert.equal(saved.voice.duration, 4)
  assert.ok(s.h.files.has(saved.voice.path))
  assert.equal(saved.temporaryMedia, false)
  assert.equal(saved.voiceCandidate, null)
  assert.equal(s.label(), '试听')
  await s.tap()
  s.form.onUnload()
  assert.equal(s.h.controls.audioInterruptionListeners.size, 0)
  assert.equal(s.h.uploads.length, 0)
  assert.deepEqual(s.h.calls, [])
  assert.deepEqual(s.h.toasts, [])
})

const composeMediaEntries = [
  { label: 'album', action: 'onPickAlbum', path: '/image.jpg', fileType: 'image', failure: '没能选到媒体' },
  { label: 'video', action: 'onPickAlbum', path: '/video.mp4', fileType: 'video', failure: '没能选到媒体' },
  { label: 'live', action: 'onPickLivePhoto', path: '/video.mp4', fileType: 'video', failure: '没能选到媒体' },
]
const chooseMediaFailure = { errMsg: 'chooseMedia:fail unavailable' }

async function openComposeMedia(entry) {
  const h = scenario()
  const form = await h.open()
  const button = () => compiledComposeAction(form, entry.action)
  const tap = async (confirm = true) => {
    const target = button()
    assert.equal(target?.tag, 'wx-button')
    assert.equal(Boolean(target.attr.disabled), false)
    const modalCount = h.modals.length
    await form[target.attr.bindtap]()
    if (confirm && h.modals.length > modalCount) {
      assert.equal(h.modals.at(-1).title, '添加实况')
      h.modals.at(-1).success({ confirm: true })
    }
  }
  const result = { tempFiles: [{ tempFilePath: entry.path, fileType: entry.fileType }] }
  if (entry.label === 'live') {
    h.files.add('/cover.jpg')
    Object.assign(result.tempFiles[0], { thumbTempFilePath: '/cover.jpg', duration: 3 })
  }
  const attachments = () => Array.from(form.data.images).concat(form.data.video || [],
    Array.from(form.data.livePhotos, photo => photo.video))
  const switchBack = () => {
    h.controls.changeSession(partnerIdentity)
    h.controls.changeSession(authorIdentity)
  }
  const assertPending = pending => {
    assert.equal(form.data.mediaPickerPending, pending)
    assert.equal(Boolean(button()?.attr.disabled), pending)
  }
  return { h, form, tap, result, attachments, switchBack, assertPending }
}

for (const entry of composeMediaEntries) {
  for (const outcome of ['success', 'fail']) {
    test(`round 17 media: ${entry.label} ${outcome} after A → B → A`, async t => {
      const { h, tap, result, attachments, switchBack, assertPending } = await openComposeMedia(entry)
      await tap()
      const old = h.mediaPicks[0]
      assertPending(true)
      switchBack()
      old[outcome](outcome === 'success' ? result : chooseMediaFailure)
      await h.waitForDraft()
      const observed = { attachments: attachments(), draftWrites: h.storage.size, toasts: h.toasts }
      t.diagnostic(JSON.stringify(observed))
      assert.deepEqual(observed, { attachments: [], draftWrites: 0, toasts: [] })
      assertPending(false)
      await tap()
      assert.equal(h.mediaPicks.length, 2)
      old[outcome](outcome === 'success' ? result : chooseMediaFailure)
      assertPending(true)
      h.mediaPicks[1].success(result)
      assert.deepEqual(attachments(), [entry.path])
      assertPending(false)
    })
  }

  for (const callbackFirst of [true, false]) {
    test(`round 17 media: ${entry.label} native result ${callbackFirst ? 'before' : 'after'} onShow`, async () => {
      const { h, form, tap, result, attachments, assertPending } = await openComposeMedia(entry)
      await tap()
      assertPending(true)
      form.onHide()
      if (!callbackFirst) {
        await form.onShow()
        assertPending(true)
      }
      h.mediaPicks[0].success(result)
      if (callbackFirst) await form.onShow()
      assert.deepEqual(attachments(), [entry.path])
      assertPending(false)
      await h.waitForDraft()
      assert.ok(h.readDraft(), 'same-session native result persists to the draft')
    })
  }

  test(`round 17 media: ${entry.label} cancels silently and retries after failure`, async () => {
    const { h, form, tap, result, attachments, assertPending } = await openComposeMedia(entry)
    await tap()
    form.onHide()
    h.mediaPicks[0].fail({ errMsg: 'chooseMedia:fail cancel' })
    await form.onShow()
    assertPending(false)
    assert.deepEqual(h.toasts, [])
    await tap()
    h.mediaPicks[1].fail(chooseMediaFailure)
    assertPending(false)
    assert.deepEqual(h.toasts, [entry.failure])
    await tap()
    h.mediaPicks[2].success(result)
    assert.deepEqual(attachments(), [entry.path])
  })

  test(`round 17 media: ${entry.label} synchronous native failure releases the picker`, async t => {
    const { h, form, tap, result, attachments, assertPending } = await openComposeMedia(entry)
    h.controls.chooseMediaError = new Error('native picker unavailable')
    const escaped = await tap().then(() => false, () => true)
    t.diagnostic(JSON.stringify({ escaped, pending: form.data.mediaPickerPending, toasts: h.toasts }))
    assert.deepEqual({ escaped, pending: form.data.mediaPickerPending, toasts: h.toasts }, {
      escaped: false, pending: false, toasts: [entry.failure],
    })
    assertPending(false)
    h.controls.chooseMediaError = null
    await tap()
    h.mediaPicks[0].fail(chooseMediaFailure)
    assertPending(true)
    h.mediaPicks[1].success(result)
    assert.deepEqual(attachments(), [entry.path])
  })
}

const liveMediaEntry = composeMediaEntries[2]

for (const boundary of ['A → B → A', 'hide and show']) {
  test(`round 17 media: live instructions confirmation after ${boundary}`, async t => {
    const { h, form, tap, result, attachments, switchBack, assertPending } = await openComposeMedia(liveMediaEntry)
    await tap(false)
    if (boundary === 'A → B → A') switchBack()
    else {
      form.onHide()
      await form.onShow()
    }
    h.modals[0].success({ confirm: true })
    t.diagnostic(JSON.stringify({ pickers: h.mediaPicks.length, toasts: h.toasts.length }))
    assert.equal(h.mediaPicks.length, 0)
    assert.deepEqual(h.toasts, [])
    assertPending(false)
    await tap()
    h.mediaPicks[0].success(result)
    assert.deepEqual(attachments(), [liveMediaEntry.path])
  })
}

test('round 17 media: live instructions cancellation and invalid video allow retry', async () => {
  const { h, tap, result, attachments, assertPending } = await openComposeMedia(liveMediaEntry)
  await tap(false)
  h.modals[0].success({ cancel: true })
  assert.equal(h.mediaPicks.length, 0)
  assertPending(false)
  await tap()
  h.mediaPicks[0].success({ tempFiles: [{ tempFilePath: '/video.mp4', fileType: 'video' }] })
  assert.equal(h.modals.at(-1).title, '无法添加实况')
  assertPending(false)
  await tap()
  h.mediaPicks[1].success(result)
  assert.deepEqual(attachments(), [liveMediaEntry.path])
})

test('round 17 media: a stale invalid live result does not open the error instructions', async t => {
  const { h, tap, switchBack, assertPending } = await openComposeMedia(liveMediaEntry)
  await tap()
  switchBack()
  h.mediaPicks[0].success({ tempFiles: [{ tempFilePath: '/video.mp4', fileType: 'video' }] })
  t.diagnostic(`modal titles: ${h.modals.map(modal => modal.title).join(', ')}`)
  assert.deepEqual(h.modals.map(modal => modal.title), ['添加实况'])
  assertPending(false)
})

for (const [index, phase] of ['A → B → A then quota success', 'A → B → A then quota failure', 'hide during quota', 'current quota failure', 'current quota success'].entries()) {
  const entry = composeMediaEntries[index % composeMediaEntries.length]
  test(`round 17 media: ${entry.label} ${phase}`, async () => {
    const { h, form, tap, switchBack, assertPending } = await openComposeMedia(entry)
    h.session.couple.quota = { maxMediaPerMoment: 0 }
    let finish, fail
    h.controls.syncSession = () => new Promise((resolve, reject) => { finish = resolve; fail = reject })
    const picking = tap()
    assert.equal(form.data.mediaQuotaChecking, true)
    assert.equal(h.mediaPicks.length, 0)
    if (phase.startsWith('A')) switchBack()
    if (phase.startsWith('hide')) form.onHide()
    h.session.couple.quota.maxMediaPerMoment = 4
    if (phase.endsWith('failure')) fail(new Error('quota unavailable'))
    else finish()
    await picking
    h.controls.syncSession = null
    if (phase.startsWith('hide')) await form.onShow()
    assert.equal(form.data.mediaQuotaChecking, false)
    const accepted = phase === 'current quota success'
    assert.deepEqual(h.toasts, phase === 'current quota failure' ? ['暂时无法检查媒体名额，请重试'] : [])
    assert.equal(h.modals.length, 0)
    assert.equal(h.mediaPicks.length, Number(accepted))
    assertPending(accepted)
    if (!accepted) {
      await tap()
      assert.equal(h.mediaPicks.length, 1)
      assertPending(true)
    }
  })
}

async function openLegacyImport(t) {
  const h = scenario()
  h.storage.set(legacyDraftKey, legacyDraft)
  h.session.couple.memberB = { nickname: 'Partner', avatarUrl: '' }
  const form = await h.open()
  const writes = [], removals = []
  h.controls.onStorageWrite = key => writes.push(key)
  h.controls.onStorageRemove = key => removals.push(key)
  const button = (page = form) => compiledComposeAction(page, importLegacyAction)
  const tap = (page = form) => {
    const target = button(page)
    assert.ok(target?.children.includes('导入旧版草稿'), 'missing compiled legacy import button')
    return page[target.attr.bindtap]({ currentTarget: { dataset: {} } })
  }
  const observe = (stage, page = form) => {
    const counts = {
      modals: h.modals.length, writes: writes.length, removals: removals.length, toasts: h.toasts.length,
      fills: Number(page.data.content === legacyDraft.content), legacy: Number(h.storage.has(legacyDraftKey)),
      author: Number(h.storage.has(authorDraftKey)), partner: Number(h.storage.has(partnerDraftKey)),
    }
    t.diagnostic(`${stage}: ${JSON.stringify(counts)}`)
    return counts
  }
  const assertPreserved = (stage, expected = {}, page = form) => {
    assert.deepEqual(observe(stage, page), {
      modals: 1, writes: 0, removals: 0, toasts: 0, fills: 0, legacy: 1, author: 0, partner: 0, ...expected,
    })
    assert.deepEqual(h.storage.get(legacyDraftKey), legacyDraft)
    assert.equal(page.data.content, '')
    assert.ok(button(page))
  }
  const assertImported = (stage, key, { modals = 1, toasts = 1, page = form } = {}) => {
    assert.deepEqual(observe(stage, page), {
      modals, writes: 1, removals: 1, toasts, fills: 1, legacy: 0,
      author: Number(key === authorDraftKey), partner: Number(key === partnerDraftKey),
    })
    assert.deepEqual(writes, [key])
    assert.deepEqual(removals, [legacyDraftKey])
    assert.equal(h.storage.get(key).requestId, page.requestId)
    assert.equal(h.storage.get(key).content, legacyDraft.content)
    assert.equal(page.data.tagSelected, legacyDraft.tag)
    assert.equal(h.storage.get(key).tagSelected, legacyDraft.tag)
    assert.equal(button(page), undefined)
  }
  return { h, form, tap, assertPreserved, assertImported }
}

test('legacy import button: a delayed confirmation after A → B → A requires a fresh tap', async t => {
  const { h, tap, assertPreserved, assertImported } = await openLegacyImport(t)
  const pending = tap()
  h.controls.changeSession(partnerIdentity)
  h.controls.changeSession(authorIdentity)
  h.modals[0].success({ confirm: true })
  await pending
  assertPreserved('late A confirmation')
  const retry = tap()
  h.modals[1].success({ confirm: true })
  await retry
  assertImported('fresh A confirmation', authorDraftKey, { modals: 2 })
})

test('legacy import button: repeated taps and confirmation migrate exactly once', async t => {
  const { h, tap, assertImported } = await openLegacyImport(t)
  const pending = tap()
  await tap()
  assert.equal(h.modals.length, 1)
  h.modals[0].success({ confirm: true })
  h.modals[0].success({ confirm: true })
  await pending
  assertImported('current confirmation', authorDraftKey)
})

test('legacy import button: cancellation and modal failure leave the source available', async t => {
  const { h, tap, assertPreserved } = await openLegacyImport(t)
  const cancelling = tap()
  h.modals[0].success({ confirm: false, cancel: true })
  await cancelling
  assertPreserved('cancelled')
  const failing = tap()
  h.modals[1].fail({ errMsg: 'showModal:fail' })
  await failing
  assertPreserved('modal failure', { modals: 2 })
})

test('legacy import button: failed storage preserves the source and can be retried', async t => {
  const { h, tap, assertPreserved, assertImported } = await openLegacyImport(t)
  h.controls.rejectDraftWrite = true
  const failing = tap()
  h.modals[0].success({ confirm: true })
  await failing
  assertPreserved('storage failure', { toasts: 1 })
  assert.deepEqual(h.toasts, ['暂时无法导入旧稿'])
  h.controls.rejectDraftWrite = false
  const retry = tap()
  h.modals[1].success({ confirm: true })
  await retry
  assertImported('storage retry', authorDraftKey, { modals: 2, toasts: 2 })
})

for (const lifecycle of ['hidden', 'shown again', 'unloaded']) {
  test(`legacy import button: late confirmation is ignored when ${lifecycle}`, async t => {
    const { h, form, tap, assertPreserved } = await openLegacyImport(t)
    const pending = tap()
    if (lifecycle === 'unloaded') form.onUnload()
    else {
      form.onHide()
      if (lifecycle === 'shown again') await form.onShow()
    }
    h.modals[0].success({ confirm: true })
    await pending
    assertPreserved(lifecycle)
  })
}

test('legacy import button: after switching to B only a fresh confirmation on the current page imports', async t => {
  const { h, tap, assertPreserved, assertImported } = await openLegacyImport(t)
  const pending = tap()
  h.controls.changeSession(partnerIdentity)
  h.modals[0].success({ confirm: true })
  await pending
  assertPreserved('late A confirmation while B is current')
  await tap()
  assertPreserved('stale page tapped under B')
  const page = await h.open()
  const fresh = tap(page)
  h.modals[1].success({ confirm: true })
  await fresh
  assertImported('fresh B confirmation', partnerDraftKey, { modals: 2, page })
})

test('legacy import button: a target draft saved while the modal is open is preserved', async t => {
  const { h, form, tap, assertPreserved } = await openLegacyImport(t)
  const pending = tap()
  const target = { requestId: 'other-draft', content: '确认期间新保存的目标稿' }
  h.storage.set(authorDraftKey, target)
  h.modals[0].success({ confirm: true })
  await pending
  assertPreserved('target appeared', { author: 1, toasts: 1 })
  assert.deepEqual(h.storage.get(authorDraftKey), target)
  assert.deepEqual(h.toasts, ['暂时无法导入旧稿'])
  assert.notEqual(form.requestId, target.requestId)
})

async function publishReceipt({ media = false, deleted = false } = {}) {
  const h = scenario()
  const form = await h.open()
  const requestId = form.requestId
  const published = { id: 'published/10 & original', authorRole: 'A', content: '原发布文字', tag: 'daily',
    images: media ? ['cloud://original'] : [], location: null, momentDate: form.data.momentDate }
  h.controls.cloud = (action, payload) => {
    if (action === 'getPublishedMoment' && deleted) return { ok: false, error: '这条回忆已发布，后来被删除', creationDeleted: true }
    if (action === 'getPublishedMoment' || action === 'getMoment') return { ok: true, data: published }
    if (action === 'compareAndUpdateMomentFields') return saved(payload, published.id)
    return absent
  }
  const node = (action, page = form) => compiledComposeAction(page, action)
  // Dispatch through the compiled binding even during a pending rendered update to exercise stale taps.
  const tap = (action, page = form) => {
    const target = node(action, page)
    assert.ok(target, `missing compiled action ${action}`)
    return page[target.attr.bindtap]({ currentTarget: { dataset: { recovery: target.attr['data-recovery'] } } })
  }
  content(form, '本机修正文字')
  if (media) {
    await tap('onPickAlbum')
    h.mediaPicks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: '/image.jpg' }] })
  }
  await tap('onSubmit')
  const momentId = deleted ? '' : published.id
  assert.equal(form.data.existingMomentId, momentId)
  assert.equal(form.data.publishDeleted, deleted)
  assert.equal(form.data.correctionMediaPending, media && !deleted)
  assert.equal(h.calls.find(([action]) => action === 'getPublishedMoment')[1].requestId, requestId)
  const draft = structuredClone(h.readDraft())
  assert.equal(draft.requestId, requestId)
  assert.equal(draft.existingMomentId || '', momentId)
  h.toasts.length = 0
  const assertDraft = () => assert.deepEqual(structuredClone(h.readDraft()), draft)
  const requests = []
  h.controls.onNavigateTo = options => requests.push(options)
  return { h, form, requestId, published, draft, assertDraft, requests, node, tap }
}

const viewPublished = 'onViewPublishedMoment'
const correctPublished = 'onApplyPublishCorrection'
const stackFull = { errMsg: 'navigateTo:fail webview count limit exceed' }

test('第463批 待纠正的发布回执重新显示后只响应当前查看与修正按钮', async t => {
  const s = await publishReceipt()
  t.after(() => s.form.onUnload())
  const staleView = round194Tap(s.form, viewPublished)
  const staleCorrection = round194Tap(s.form, correctPublished)
  s.form.onHide()
  await s.form.onShow()

  await staleView()
  s.requests.at(-1)?.fail?.(stackFull)
  const correction = staleCorrection()
  s.h.modals.at(-1)?.success({ cancel: true })
  await correction
  t.diagnostic(`旧回执查看导航 ${s.requests.length} 次，修正弹窗 ${s.h.modals.length} 次`)
  assert.equal(s.requests.length, 0)
  assert.equal(s.h.modals.length, 0)

  await round194Tap(s.form, viewPublished)()
  s.requests[0].fail(stackFull)
  const cancelled = round194Tap(s.form, correctPublished)()
  s.h.modals.at(-1).success({ cancel: true })
  await cancelled
  assert.equal(s.requests.length, 1)
  const retry = round194Tap(s.form, correctPublished)()
  s.h.modals.at(-1).success({ confirm: true })
  await retry
  const target = new URL(s.requests[1].url, 'https://app.test')
  assert.equal(target.searchParams.get('id'), s.published.id)
  assert.equal(target.searchParams.get('correction'), s.requestId)
  s.assertDraft()
  assert.equal(s.h.calls.filter(([action]) => action === 'getPublishedMoment').length, 1)
})

for (const [action, deleted] of [
  ['onStartFromPublishDraft', false],
  ['onStartFromPublishDraft', true],
  ['onDiscardPublishCorrection', false],
  [exitBinding, true],
]) {
  test(`第464批 ${action}（删除回执 ${deleted}）仅接受返页后的当前按钮`, async t => {
    const s = await publishReceipt({ media: true, deleted })
    const { form, h } = s
    t.after(() => form.onUnload())
    const capture = () => {
      if (action !== exitBinding) return round194Tap(form, action)
      const control = compiledComposeAction(form, exitBinding)
      assert.ok(control)
      return () => chooseComposeExit(form, control, discardDraft)
    }
    const stale = capture()
    assert.ok(stale)
    form.onHide()
    await form.onShow()

    const restored = structuredClone(h.readDraft())
    const cloudCalls = h.calls.length
    const queued = stale()
    h.modals.at(-1)?.success({ cancel: true })
    await queued
    t.diagnostic(`返页后旧按钮弹窗 ${h.modals.length} 次`)
    assert.equal(h.modals.length, 0)
    assert.deepEqual(structuredClone(h.readDraft()), restored)

    const fresh = () => capture()()
    const cancelled = fresh()
    await round194Flush()
    h.modals[0].success({ cancel: true })
    await cancelled
    assert.deepEqual(structuredClone(h.readDraft()), restored)
    const confirmed = fresh()
    await round194Flush()
    h.modals[1].success({ confirm: true })
    await confirmed
    assert.equal(h.modals.length, 2)
    assert.equal(h.calls.length, cloudCalls)
    if (action === 'onStartFromPublishDraft') {
      const draft = h.readDraft()
      assert.notEqual(draft.requestId, s.requestId)
      assert.equal(draft.content, s.draft.content)
      assert.equal(draft.images.length, s.draft.images.length)
      assert.notEqual(draft.images[0], s.draft.images[0])
      assert.ok(h.files.has(draft.images[0]))
      assert.equal(draft.existingMomentId, '')
      assert.equal(draft.publishDeleted, false)
      assert.equal(h.calls.filter(([name]) => name === 'addMoment').length, 0)
    } else {
      assert.equal(h.readDraft(), null)
      assert.equal(h.navigations.at(-1), 'back')
    }
  })
}

for (const action of [viewPublished, correctPublished]) {
  const label = action === viewPublished ? 'view' : 'correct'
  const open = async s => {
    const opening = s.tap(action)
    if (action === correctPublished) s.h.modals.at(-1).success({ confirm: true })
    await opening
  }

  test(`round 10 receipt ${label}: rapid taps issue one native navigation`, async () => {
    const s = await publishReceipt()
    if (action === viewPublished) {
      s.tap(action)
      s.tap(action)
    } else {
      const first = s.tap(action)
      const second = s.tap(action)
      for (const modal of s.h.modals) modal.success({ confirm: true })
      await Promise.all([first, second])
    }
    assert.equal(s.requests.length, 1, 'native navigations after double tap')
    assert.equal(s.h.modals.length, action === correctPublished ? 1 : 0)
    s.assertDraft()
  })

  test(`round 10 receipt ${label}: native success and complete keep both actions locked through the transition`, async () => {
    const s = await publishReceipt()
    await open(s)
    s.requests[0].success?.({})
    s.requests[0].complete?.({})
    s.tap(viewPublished)
    const secondCorrection = s.tap(correctPublished)
    s.h.modals.at(-1)?.success({ confirm: true })
    await secondCorrection
    assert.deepEqual({ navigations: s.requests.length, prompts: s.h.modals.length },
      { navigations: 1, prompts: action === correctPublished ? 1 : 0 }, 'navigation and confirmation before the source hides')
    s.assertDraft()
  })

  test(`round 10 receipt ${label}: both rendered actions are disabled only while opening`, async () => {
    const s = await publishReceipt()
    const opening = s.tap(action)
    const disabled = () => [viewPublished, correctPublished].map(binding => Boolean(s.node(binding).attr.disabled))
    assert.deepEqual(disabled(), [true, true])
    for (const binding of [viewPublished, correctPublished]) assert.equal(s.node(binding).tag, 'wx-button')
    s.h.modals.at(-1)?.success({ confirm: true })
    await opening
    assert.deepEqual(disabled(), [true, true])
    s.requests[0].fail?.(stackFull)
    assert.deepEqual(disabled(), [false, false])
  })

  test(`round 432 receipt ${label}: a result-less completion releases both actions`, async () => {
    const s = await publishReceipt()
    const title = action === viewPublished ? '无法打开回忆，请重试' : '无法打开编辑页，请重试'
    await open(s)
    const first = s.requests[0]
    first.complete?.({})
    const feedback = [...s.h.toasts]
    await open(s)
    console.log(`第432轮 ${label} 无结果提示 ${feedback.length}/1，原路重试 ${s.requests.length - 1}/1`)
    assert.deepEqual(feedback, [title])
    assert.equal(s.requests.length, 2)
    assert.equal(s.requests[1].url, first.url)
    first.complete?.({})
    assert.equal(s.node(action).attr.disabled, true)
    s.assertDraft()
  })

  for (const mode of ['native failure', 'synchronous throw']) {
    test(`round 10 receipt ${label}: ${mode} shows one prompt and allows immediate retry`, async () => {
      const s = await publishReceipt()
      const title = action === viewPublished ? '无法打开回忆，请重试' : '无法打开编辑页，请重试'
      if (mode === 'synchronous throw') {
        s.h.controls.onNavigateTo = options => {
          s.requests.push(options)
          throw new Error('native navigation unavailable')
        }
      }
      let escaped = false
      try { await open(s) } catch { escaped = true }
      if (mode === 'native failure') s.requests[0].fail?.(stackFull)
      const feedback = { escaped, toasts: [...s.h.toasts] }
      s.h.controls.onNavigateTo = options => s.requests.push(options)
      await open(s)
      assert.equal(s.requests.length, 2, 'native navigations after retry')
      assert.deepEqual(feedback, { escaped: false, toasts: [title] })
      assert.equal(s.requests[0].url, s.requests[1].url)
      s.assertDraft()
    })
  }

  for (const leave of ['hide', 'unload', 'switch account', 'switch space', 'switch back']) {
    test(`round 10 receipt ${label}: late failure after ${leave} stays silent`, async () => {
      const s = await publishReceipt()
      await open(s)
      if (leave === 'hide') s.form.onHide()
      if (leave === 'unload') s.form.onUnload()
      if (leave === 'switch account' || leave === 'switch back') s.h.controls.changeSession({ openid: 'other-author' })
      if (leave === 'switch space') s.h.controls.changeSession({ coupleId: 'other-space' })
      if (leave === 'switch back') s.h.controls.changeSession({ openid: 'author' })
      const retryBeforeFailure = leave === 'switch back' && action === correctPublished
      if (retryBeforeFailure) {
        await s.form.onShow()
        await open(s)
      }
      s.requests[0].fail?.(stackFull)
      assert.equal(s.h.toasts.length, 0, 'late failure toasts')
      if (retryBeforeFailure) {
        assert.equal(s.requests.length, 2)
        assert.equal(s.node(action).attr.disabled, true)
      }
      if (leave === 'switch account' || leave === 'switch space') {
        await s.tap(viewPublished)
        await s.tap(correctPublished)
        assert.equal(s.requests.length, 1)
        assert.equal(s.h.modals.length, action === correctPublished ? 1 : 0)
      } else {
        s.assertDraft()
      }
    })
  }

  test(`round 10 receipt ${label}: return permits retry before the old callback, which cannot unlock the retry`, async () => {
    const s = await publishReceipt()
    await open(s)
    s.form.onHide()
    await s.form.onShow()
    await open(s)
    assert.equal(s.requests.length, 2, 'native navigations immediately after return')
    s.requests[0].success?.({})
    s.requests[0].fail?.(stackFull)
    s.requests[0].complete?.({})
    s.tap(viewPublished)
    const correctionWhileOpening = s.tap(correctPublished)
    s.h.modals.at(-1)?.success({ confirm: true })
    await correctionWhileOpening
    assert.equal(s.requests.length, 2, 'native navigations after stale callbacks and more taps')
    assert.equal(s.h.toasts.length, 0)
    s.assertDraft()
  })
}

test('round 10 receipt correct: a modal confirmation that outlives hide and return cannot open a child', async () => {
  const s = await publishReceipt()
  const old = s.tap(correctPublished)
  s.form.onHide()
  await s.form.onShow()
  const current = s.tap(correctPublished)
  s.h.modals[0].success({ confirm: true })
  await old
  assert.equal(s.requests.length, 0, 'native navigations from old confirmation')
  s.h.modals[1].success({ confirm: true })
  await current
  assert.equal(s.requests.length, 1)
  assert.equal(s.h.toasts.length, 0)
})

test('round 10 receipt correct: a dismissed or failed modal allows viewing the original', async () => {
  const s = await publishReceipt()
  for (const finish of [modal => modal.success({ confirm: false }), modal => modal.fail()]) {
    const opening = s.tap(correctPublished)
    finish(s.h.modals.at(-1))
    await opening
    assert.equal(s.requests.length, 0)
  }
  s.tap(viewPublished)
  const url = new URL(s.requests[0].url, 'https://ours.test')
  assert.equal(url.pathname, '/pages/moment-detail/moment-detail')
  assert.deepEqual(Object.fromEntries(url.searchParams), { id: s.published.id })
  s.assertDraft()
})

test('round 10 receipt correct: a synchronous modal error allows retry', async () => {
  const s = await publishReceipt()
  // Fail in the native modal stub without adding a pending confirmation.
  const originalPush = s.h.modals.push
  s.h.modals.push = () => { throw new Error('native modal unavailable') }
  let escaped = false
  try { await s.tap(correctPublished) } catch { escaped = true }
  s.h.modals.push = originalPush
  assert.equal(escaped, false)
  assert.deepEqual(s.h.toasts, ['无法打开编辑页，请重试'])
  const retry = s.tap(correctPublished)
  s.h.modals[0].success({ confirm: true })
  await retry
  assert.equal(s.requests.length, 1)
  s.assertDraft()
})

for (const completion of ['same session', 'switched back', 'failed navigation', 'source unloaded']) {
  test(`round 10 receipt correct: saved event preserves ownership and real source state (${completion})`, async () => {
    const s = await publishReceipt()
    const opening = s.tap(correctPublished)
    s.h.modals[0].success({ confirm: true })
    await opening
    const navigation = s.requests[0]
    const route = new URL(navigation.url, 'https://ours.test')
    const options = Object.fromEntries(route.searchParams)
    assert.equal(route.pathname, '/pages/compose/compose')
    assert.deepEqual(options, { id: s.published.id, correction: s.requestId })
    const receive = navigation.events.publishCorrectionSaved
    if (completion === 'failed navigation') navigation.fail?.(stackFull)
    else s.form.onHide()
    if (completion === 'source unloaded') s.form.onUnload()
    if (completion === 'switched back') {
      s.h.controls.changeSession({ openid: 'other-author' })
      s.h.controls.changeSession({ openid: 'author' })
    }
    if (completion !== 'same session') {
      receive(s.requestId)
      assert.equal(s.form.data.saved, false)
      s.assertDraft()
      return
    }
    // The child can load before the parent's native success callback arrives.
    const edit = await s.h.open(options)
    edit.getOpenerEventChannel = () => ({ emit: (name, value) => navigation.events[name](value) })
    receive('another-draft')
    assert.equal(s.form.data.saved, false)
    assert.equal(edit.data.content, s.draft.content)
    await s.tap('onSubmit', edit)
    assert.equal(edit.data.saved, true)
    assert.equal(s.h.readDraft(), null)
    assert.equal(s.h.calls.filter(([action]) => action === 'addMoment').length, 0)
    assert.equal(s.h.calls.find(([action]) => action === 'compareAndUpdateMomentFields')[1].momentId, s.published.id)
    await s.form.onShow()
    assert.equal(s.form.data.saved, true)
    assert.equal(s.node(viewPublished), undefined)
    assert.equal(s.node(correctPublished), undefined)
    assert.ok(s.node('onReturnAfterSave'))
    s.form.onUnload()
    assert.equal(s.h.readDraft(), null)
  })
}

for (const action of ['onStartFromPublishDraft', 'onDiscardPublishCorrection', exitBinding]) {
  test(`round 10 receipt ${action}: a competing receipt action waits until navigation fails`, async () => {
    const s = await publishReceipt({ media: true })
    s.tap(viewPublished)
    const tap = () => action === exitBinding ? chooseComposeExit(s.form, s.node(action)) : s.tap(action)
    const competing = tap()
    const competingPrompts = s.h.modals.length
    s.h.modals.at(-1)?.success({ confirm: false })
    await competing
    assert.deepEqual({ prompts: competingPrompts, navigations: s.h.navigations.length },
      { prompts: 0, navigations: 1 }, 'competing receipt actions')
    const disabledAttribute = action === exitBinding ? 'disabled' : 'ariaDisabled'
    assert.equal(s.node(action).attr[disabledAttribute], true)
    s.requests[0].fail?.(stackFull)
    assert.equal(s.node(action).attr[disabledAttribute], false)
    const next = tap()
    s.h.modals.at(-1)?.success({ confirm: true })
    await next
    if (action === 'onStartFromPublishDraft') {
      assert.notEqual(s.h.readDraft().requestId, s.requestId)
      assert.equal(s.h.readDraft().existingMomentId, '')
      assert.equal(s.h.readDraft().content, s.draft.content)
      assert.equal(s.h.readDraft().images.length, 1)
    } else if (action === 'onDiscardPublishCorrection') {
      assert.equal(s.h.readDraft(), null)
      assert.equal(s.form.data.draftDiscarded, true)
      assert.equal(s.h.navigations.at(-1), 'back')
    } else {
      assert.equal(s.h.navigations.at(-1), 'back')
      s.assertDraft()
    }
  })
}

const startFromReceipt = 'onStartFromPublishDraft'
const switchReceiptAccount = h => h.controls.changeSession({ openid: 'other-author', role: 'B' })
const restoreReceiptAccount = h => h.controls.changeSession({ openid: 'author', role: 'A' })

for (const deleted of [false, true]) {
  const label = deleted ? 'deleted receipt' : 'published receipt'
  for (const [transition, leave] of Object.entries({
    'same-space account switch': async ({ h }) => switchReceiptAccount(h),
    'same-space account switch and back': async ({ h }) => {
      switchReceiptAccount(h)
      restoreReceiptAccount(h)
    },
    'page hide': async ({ form }) => form.onHide(),
    'page hide and return': async ({ form }) => {
      form.onHide()
      await form.onShow()
    },
    'page unload': async ({ form }) => form.onUnload(),
  })) {
    test(`round 13 ${label}: old confirmation after ${transition} preserves the receipt`, async () => {
      const s = await publishReceipt({ media: true, deleted })
      const { h, form } = s
      const writes = []
      h.controls.onStorageWrite = (key, value) => writes.push(value)
      const pending = s.tap(startFromReceipt)
      assert.equal(h.modals.length, 1)
      await leave(s)
      h.modals[0].success({ confirm: true })
      await pending
      if (h.session.openid !== 'author') {
        await s.tap(startFromReceipt)
        assert.equal(h.modals.length, 1, 'another account cannot open the old receipt confirmation')
        restoreReceiptAccount(h)
      }
      assert.deepEqual({ pageRequestId: form.requestId, pageMomentId: form.data.existingMomentId,
        diskRequestId: h.readDraft()?.requestId, diskMomentId: h.readDraft()?.existingMomentId || '', writes: writes.length },
      { pageRequestId: s.requestId, pageMomentId: s.draft.existingMomentId || '',
        diskRequestId: s.requestId, diskMomentId: s.draft.existingMomentId || '', writes: 0 },
      'old confirmation must leave the original request and memory association intact')
      s.assertDraft()
      assert.equal(form.data.publishDeleted, deleted)
      assert.equal(h.toasts.length, 0)
      if (!form.unloaded && !form.pageHidden) {
        const retry = s.tap(startFromReceipt)
        assert.equal(h.modals.length, 2)
        h.modals[1].success({ confirm: false })
        await retry
        s.assertDraft()
      }
    })
  }

  test(`round 13 ${label}: cancel and native failure preserve the draft, then rapid taps convert once`, async () => {
    const s = await publishReceipt({ media: true, deleted })
    const { h, form } = s
    const writes = []
    const cloudCalls = h.calls.length
    h.controls.onStorageWrite = (key, value) => writes.push(value.requestId)
    for (const finish of [modal => modal.success({ confirm: false }), modal => modal.fail()]) {
      const pending = s.tap(startFromReceipt)
      finish(h.modals.at(-1))
      await pending
      s.assertDraft()
    }
    assert.equal(writes.length, 0)
    const pending = s.tap(startFromReceipt)
    const duplicate = s.tap(startFromReceipt)
    assert.equal(h.modals.length, 3)
    const modal = h.modals.at(-1)
    modal.success({ confirm: true })
    modal.success({ confirm: true })
    await Promise.all([pending, duplicate])
    const draft = h.readDraft()
    assert.notEqual(draft.requestId, s.requestId)
    assert.deepEqual(writes, [draft.requestId])
    assert.equal(form.requestId, draft.requestId)
    assert.equal(form.data.existingMomentId, '')
    assert.equal(draft.existingMomentId, '')
    assert.equal(draft.publishDeleted, false)
    assert.equal(draft.content, s.draft.content)
    assert.equal(draft.images.length, 1)
    assert.ok(h.files.has(draft.images[0]))
    assert.equal(h.calls.length, cloudCalls)
    assert.deepEqual(h.toasts, ['已恢复上次草稿'])
    assert.equal(s.node(startFromReceipt), undefined)
  })
}

for (const transition of ['account switch and back', 'hide and return', 'unload']) {
  test(`round 13 published receipt: ${transition} while copying attachments preserves disk state`, async () => {
    const s = await publishReceipt({ media: true })
    const { h, form } = s
    const writes = []
    const copies = []
    const originalFiles = [...h.files]
    h.controls.onStorageWrite = (key, value) => writes.push(value.requestId)
    h.controls.copyDraftMedia = complete => copies.push(complete)
    const pending = s.tap(startFromReceipt)
    h.modals[0].success({ confirm: true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(copies.length, 1, 'conversion must be waiting for its attachment copy')
    if (transition === 'account switch and back') {
      switchReceiptAccount(h)
      restoreReceiptAccount(h)
    } else if (transition === 'unload') {
      form.onUnload()
    } else {
      form.onHide()
      await form.onShow()
    }
    copies[0]()
    await pending
    assert.equal(writes.length, 0, 'draft replacements after leaving the original operation')
    s.assertDraft()
    assert.deepEqual([...h.files], originalFiles)
    assert.equal(form.requestId, s.requestId)
    assert.equal(form.data.existingMomentId, s.published.id)
    assert.equal(h.toasts.length, 0)
  })
}

function round194Tap(page, action) {
  const node = compiledComposeAction(page, action)
  if (!node) return undefined
  return () => page[node.attr.bindtap]({ currentTarget: { dataset: { recovery: node.attr['data-recovery'], attempt: node.attr['data-attempt'] } } })
}

const round194Continue = 'onContinueAfterPublish'
const round194Flush = () => new Promise(resolve => setImmediate(resolve))

async function round194Recover(date) {
  const first = scenario()
  const { prior, requestId } = await uncertainPublish(first, 'image', date)
  const h = first.restart()
  const page = await h.open()
  assert.equal(page.requestId, requestId)
  assert.equal(page.data.pendingResult, true)
  let resolveLookup
  h.controls.cloud = (action, payload) => {
    assert.equal(action, 'getPublishedMoment')
    assert.equal(payload.requestId, requestId)
    return new Promise(resolve => { resolveLookup = resolve })
  }
  const confirming = round194Tap(page, 'onSubmit')()
  await round194Flush()
  assert.ok(resolveLookup, 'the restored request has reached its lookup')
  assert.equal(round194Tap(page, round194Continue), undefined)
  return { h, page, requestId, async confirm({ background = false } = {}) {
    if (background) page.onHide()
    resolveLookup(prior)
    await confirming
    if (background) await page.onShow()
    await round194Flush()
    assert.deepEqual(actions(h.calls), ['getPublishedMoment'])
    assert.deepEqual(h.uploads, [])
  } }
}

for (const action of [viewPublished, correctPublished]) {
  test(`第194轮 发布回执 ${action} 仅 complete 失败可重试，旧回调不能解锁新导航`, async t => {
    const s = await publishReceipt({ media: true })
    const open = async () => {
      const pending = s.tap(action)
      if (action === correctPublished) s.h.modals.at(-1)?.success({ confirm: true })
      await pending
    }
    await open()
    assert.equal(s.requests.length, 1)
    s.requests[0].complete?.(stackFull)
    t.diagnostic(`仅 complete：锁=${Number(s.node(action).attr.disabled)}，反馈=${s.h.toasts.length}`)
    assert.equal(s.node(action).attr.disabled, false)
    assert.deepEqual(s.h.toasts, [action === viewPublished ? '无法打开回忆，请重试' : '无法打开编辑页，请重试'])
    await open()
    assert.equal(s.requests.length, 2)
    s.requests[0].fail?.(stackFull)
    s.requests[0].complete?.(stackFull)
    assert.equal(s.node(action).attr.disabled, true)
    assert.equal(s.h.toasts.length, 1)
    assert.equal(s.requests[1].url, s.requests[0].url)
    s.requests[1].success?.({ errMsg: 'navigateTo:ok' })
    s.requests[1].complete?.({ errMsg: 'navigateTo:ok' })
    assert.equal(s.node(action).attr.disabled, true)
    s.assertDraft()
    assert.equal(s.h.calls.filter(([name]) => name === 'addMoment').length, 0)
  })
}

for (const background of [false, true]) {
  test(`第194轮 丢失的回执${background ? '在后台迟到' : '在前台取回'}后一步继续，不重发原稿`, async t => {
    const { h, page, requestId, confirm } = await round194Recover()
    await confirm({ background })
    const next = round194Tap(page, round194Continue)
    const staleReturn = round194Tap(page, 'onReturnAfterSave')
    t.diagnostic(`匹配回查=${h.calls.length}，自动跳转=${h.navigations.length}，继续入口=${Number(!!next)}`)
    assert.deepEqual({ auto: h.navigations.length, continue: Number(!!next), return: Number(!!staleReturn) },
      { auto: 0, continue: 1, return: 1 })
    assert.match(visibleComposeText(page), /回忆已保存[\s\S]*继续记录/)
    assert.equal(h.readDraft(), null)
    await Promise.all([next(), next()])
    assert.notEqual(page.requestId, requestId)
    assert.equal(page.data.saved, false)
    assert.equal(page.data.content, '')
    assert.equal(page.data.images.length, 0)
    assert.equal(page.data.pendingResult, false)
    assert.equal(page.data.canPost, false)
    assert.equal(h.readDraft(), null)
    assert.deepEqual(h.modals, [])
    assert.deepEqual(actions(h.calls), ['getPublishedMoment'])
    assert.deepEqual(h.navigations, [])

    const nextId = page.requestId
    content(page, '第二条合成回忆')
    h.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload, 'second-synthetic') : absent
    await round194Tap(page, 'onSubmit')()
    const added = h.calls.filter(([name]) => name === 'addMoment').map(([, payload]) => payload)
    assert.deepEqual(added.map(({ requestId, content, images }) => ({ requestId, content, images })),
      [{ requestId: nextId, content: '第二条合成回忆', images: [] }])
    await round194Flush()
    assert.deepEqual(h.navigations, [], 'the next receipt also waits for an explicit choice')
    assert.ok(round194Tap(page, round194Continue), 'continuation is not limited to two records')
    await next()
    assert.equal(page.data.saved, true, 'a tap queued from the first receipt cannot skip the next result')
    await staleReturn()
    assert.deepEqual(h.navigations, [], 'an old return tap cannot leave the next receipt')
    await round194Tap(page, 'onReturnAfterSave')()
    assert.deepEqual(h.navigations, ['/pages/moments/moments'])
    assert.equal(h.calls.filter(([name]) => name === 'addMoment').length, 1)
  })
}

const viewSavedPublish = 'onViewSavedPublish'

test('第439轮 已发布后返回列表只收到空完成回执时可原位重试', async () => {
  const { h, page, confirm } = await round194Recover()
  await confirm()
  const attempts = []
  h.controls.nativeSwitchTab = options => { attempts.push(options) }
  const returnButton = () => compiledComposeAction(page, 'onReturnAfterSave')
  const back = () => round194Tap(page, 'onReturnAfterSave')()
  const first = back()
  assert.equal(returnButton().attr.disabled, true)
  attempts[0].complete({})
  await round194Flush()
  assert.match(visibleComposeText(page), /回忆已保存，返回失败/)
  assert.equal(returnButton().attr.disabled, false)
  await first

  const second = back()
  await back()
  attempts[0].fail({ errMsg: 'switchTab:fail late' })
  assert.equal(returnButton().attr.disabled, true)
  assert.equal(attempts.length, 2)
  attempts[1].complete({ errMsg: 'switchTab:ok' })
  await second
  assert.equal(returnButton().attr.disabled, true, 'the successful transition keeps its lock until hide')
  assert.deepEqual(h.navigations, ['/pages/moments/moments', '/pages/moments/moments'])
  assert.deepEqual(actions(h.calls), ['getPublishedMoment'], 'return retries never re-publish the saved entry')
  page.onHide()
})

test('第462批 编辑保存返回失败后只接受当前回执的回忆列表按钮', async t => {
  const h = scenario()
  const original = { id: 'saved-edit', authorRole: 'A', content: '旧正文', images: [], videos: [], momentDate: '2024-02-27' }
  h.controls.cloud = (action, payload) => {
    if (action === 'getMoment') return { ok: true, data: original }
    if (action === 'compareAndUpdateMomentFields') return saved(payload, original.id)
    return absent
  }
  h.controls.onNavigateBack = () => { throw new Error('合成返回失败') }
  const page = await h.open({ id: original.id })
  t.after(() => page.onUnload())
  round254Input(page, '合成编辑后的正文')
  await round194Tap(page, 'onSubmit')()
  await round194Tap(page, 'onReturnAfterSave')()
  assert.equal(page.data.returnFailed, true)
  const action = 'onOpenMomentsAfterSave'
  const stale = round194Tap(page, action)
  page.onHide()
  await page.onShow()
  const requests = []
  h.controls.nativeSwitchTab = options => { requests.push(options); options.complete({}) }
  await stale()
  t.diagnostic(`回到编辑回执后旧按钮导航 ${requests.length} 次`)
  assert.equal(requests.length, 0)
  await round194Tap(page, action)()
  assert.equal(page.data.returnFailed, true)
  h.controls.nativeSwitchTab = options => { requests.push(options); options.success() }
  await round194Tap(page, action)()
  assert.deepEqual(requests.map(({ url }) => url), ['/pages/moments/moments', '/pages/moments/moments'])
  assert.equal(h.calls.filter(([name]) => name === 'compareAndUpdateMomentFields').length, 1)
})

for (const [fromTab, returnLabel] of [[undefined, '返回纪念日'], ['home', '返回首页'], ['moments', '返回回忆'], ['profile', '返回我们']]) {
test(`第418轮 当天补记已保存后可查看这条回忆，再${returnLabel}`, async t => {
  const h = scenario()
  h.controls.verifiedDraftSession = true
  Object.assign(h.session.couple, { id: 'space', startDate: '2020-01-01' })
  const savedDates = []
  const { token } = h.prepareAnniversaryDateDraft({
    date: '2025-12-01', isCurrent: () => true, onSaved: date => savedDates.push(date),
  })
  const page = await h.open({ anniversaryDateDraft: token, fromTab })
  content(page, '纪念日当天的合成补记')
  h.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload, 'day/new') : absent
  h.controls.onNavigateTo = options => options.success({ errMsg: 'navigateTo:ok' })
  const submit = round194Tap(page, 'onSubmit')
  assert.ok(submit, visibleComposeText(page))
  await submit()
  await round194Flush()
  const view = round194Tap(page, viewSavedPublish)
  t.diagnostic(`回执查看入口=${Number(!!view)}，自动返回=${h.navigations.length}`)
  assert.deepEqual(h.navigations, [])
  assert.ok(view)
  assert.equal(round194Tap(page, round194Continue), undefined)
  await view()
  page.onHide()
  await page.onShow()
  assert.equal(compiledComposeAction(page, 'onReturnAfterSave').children.join('').trim(), returnLabel)
  await round194Tap(page, 'onReturnAfterSave')()
  assert.deepEqual(h.navigations, ['/pages/moment-detail/moment-detail?id=day%2Fnew', 'back'])
  assert.deepEqual(savedDates, ['2025-12-01'])
  assert.equal(h.calls.filter(([action]) => action === 'addMoment').length, 1)
})
}

test('第422轮 整月补记的查看和返回失败均可重试，回执不重复写入或读取', async t => {
  const h = scenario()
  const page = await h.open({ recapMonth: '2024-02' })
  const prefetches = []
  const sessionReads = []
  h.controls.onFeedPrefetch = () => prefetches.push('timeline')
  h.controls.syncSession = () => { sessionReads.push('session'); return h.session }
  const requests = []
  h.controls.onNavigateTo = options => requests.push(options)
  h.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload, 'month/new') : absent
  content(page, '整月补记的合成回忆')
  await round194Tap(page, 'onSubmit')()
  await round194Flush()
  const view = () => compiledComposeAction(page, viewSavedPublish)
  const back = () => round194Tap(page, 'onReturnAfterSave')
  const expectedUrl = '/pages/moment-detail/moment-detail?id=month%2Fnew'
  const publishCalls = ['getPublishedMoment', 'validateMoment', 'addMoment']
  t.diagnostic(`查看入口=${Number(!!view())}，自动回程=${h.navigations.length}，发布调用=${actions(h.calls).join(',')}，发布预取=${prefetches.length}`)
  assert.deepEqual(h.navigations, [])
  assert.deepEqual(actions(h.calls), publishCalls)
  assert.equal(view()?.tag, 'wx-button')
  assert.equal(round194Tap(page, round194Continue), undefined)
  const open = round194Tap(page, viewSavedPublish)
  await open()
  await open()
  await back()()
  assert.deepEqual(h.navigations, [expectedUrl])
  assert.equal(view().attr.disabled, true)
  requests[0].complete({ errMsg: 'navigateTo:fail synthetic stack limit' })
  assert.equal(h.toasts.at(-1), '无法打开回忆，请重试')
  assert.equal(view().attr.disabled, false)
  await open()
  requests[1].success({ errMsg: 'navigateTo:ok' })
  const staleBack = back()
  page.onHide()
  await page.onShow()
  await staleBack()
  assert.deepEqual(h.navigations, [expectedUrl, expectedUrl])
  assert.equal(view().attr.disabled, false)
  const recap = { route: 'pages/moments/moments', data: { viewMode: 'recap' } }
  h.controls.pages = [recap, page]
  h.controls.onNavigateBack = () => { throw new Error('synthetic back failure') }
  h.controls.onSwitchTab = () => { throw new Error('synthetic tab failure') }
  await back()()
  assert.match(visibleComposeText(page), /回忆已保存，返回失败[\s\S]*重试返回/)
  assert.equal(view().attr.disabled, false)
  h.controls.onNavigateBack = () => {
    page.onHide()
    h.controls.pages.pop()
    page.onUnload()
  }
  await back()()
  assert.equal(h.controls.pages.at(-1), recap)
  assert.deepEqual(h.navigations, [expectedUrl, expectedUrl, 'back', '/pages/moments/moments', 'back'])
  assert.deepEqual(actions(h.calls), publishCalls)
  assert.deepEqual(prefetches, [])
  assert.deepEqual(sessionReads, [])
  assert.equal(h.readDraft(), null)
})

async function publishInBackground(h, page) {
  content(page, '后台保存的合成回忆')
  let finishPublish
  h.controls.cloud = (action, payload) => action === 'addMoment'
    ? new Promise(resolve => { finishPublish = () => resolve(saved(payload, 'synthetic first/1')) })
    : absent
  const publishing = round194Tap(page, 'onSubmit')()
  await round194Flush()
  assert.ok(finishPublish, 'normal publish is awaiting its write response')
  page.onHide()
  finishPublish()
  await publishing
  await page.onShow()
}

function pickReceiptDate(page, date) {
  const picker = compiledComposeAction(page, 'onPickMomentDate', undefined, 'bindchange')
  page[picker.attr.bindchange]({ detail: { value: date } })
}

function measureReceiptStorage(h) {
  const counts = { reads: 0, writes: 0, removals: 0, themeReads: 0 }
  h.controls.beforeStorageRead = key => {
    if (key === 'OURS_THEME_ID') counts.themeReads++
    else counts.reads++
  }
  h.controls.onStorageWrite = () => { counts.writes++ }
  h.controls.onStorageRemove = () => { counts.removals++ }
  return counts
}

for (const recovering of [false, true]) {
  test(`第289轮 发布成功面板显示回忆日期（${recovering ? '补确认' : '后台保存'}）`, async t => {
    const date = recovering ? '2024-02-29' : '2024-02-28'
    const recovered = recovering ? await round194Recover(date) : undefined
    const h = recovered?.h ?? scenario()
    const page = recovered?.page ?? await h.open()
    const storage = measureReceiptStorage(h)
    if (recovered) await recovered.confirm({ background: true })
    else {
      pickReceiptDate(page, date)
      await publishInBackground(h, page)
    }
    const calls = actions(h.calls)
    const text = visibleComposeText(page)
    const shown = text.includes(`回忆日期 · ${date}`)
    t.diagnostic(JSON.stringify({ shown, calls, storage, uploads: h.uploads.length, navigations: h.navigations.length }))
    assert.match(text, /回忆已保存/)
    assert.ok(compiledComposeAction(page, viewSavedPublish))
    assert.deepEqual(calls, recovering ? ['getPublishedMoment'] : ['getPublishedMoment', 'validateMoment', 'addMoment'])
    assert.equal(h.uploads.length, 0)
    assert.equal(h.navigations.length, 0)
    const { themeReads, ...receiptStorage } = storage
    assert.equal(themeReads, 1)
    assert.deepEqual(receiptStorage, recovering ? { reads: 2, writes: 0, removals: 1 } : { reads: 5, writes: 2, removals: 1 })
    assert.equal(shown, true)
    await round194Tap(page, round194Continue)()
    assert.equal(page.data.saved, false)
    assert.equal(visibleComposeText(page).includes(`回忆日期 · ${date}`), false)
  })
}

test('第257轮 正常发布在后台完成后，一步打开准确回忆并可继续记录', async t => {
  const h = scenario()
  const page = await h.open()
  await publishInBackground(h, page)
  assert.match(visibleComposeText(page), /回忆已保存[\s\S]*继续记录/)
  assert.equal(h.readDraft(), null)
  assert.deepEqual(h.navigations, [])
  const node = compiledComposeAction(page, viewSavedPublish)
  t.diagnostic(`保存成功回执直达入口=${Number(!!node)}，旧路径需返回列表再选择该条`)
  assert.equal(node?.children.join('').trim(), '查看这条回忆')
  const firstView = round194Tap(page, viewSavedPublish)
  const requests = []
  h.controls.onNavigateTo = options => requests.push(options)
  await firstView()
  await firstView()
  await round194Tap(page, 'onReturnAfterSave')()
  await round194Tap(page, round194Continue)()
  assert.equal(requests.length, 1)
  assert.deepEqual(h.navigations, ['/pages/moment-detail/moment-detail?id=synthetic%20first%2F1'])
  assert.equal(page.data.saved, true)
  requests[0].success({ errMsg: 'navigateTo:ok' })
  await firstView()
  assert.equal(requests.length, 1, 'success keeps the lock until the page hides')
  page.onHide()
  await page.onShow()
  assert.equal(compiledComposeAction(page, viewSavedPublish).attr.disabled, false)
  await firstView()
  assert.equal(requests.length, 1, 'the previous visible receipt tap is stale')
  await round194Tap(page, round194Continue)()
  assert.equal(compiledComposeAction(page, viewSavedPublish), undefined)
  content(page, '继续发布的第二条合成回忆')
  h.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload, 'synthetic-second') : absent
  await round194Tap(page, 'onSubmit')()
  await firstView()
  assert.equal(requests.length, 1, 'a queued tap from the first receipt cannot open the second')
  await round194Tap(page, viewSavedPublish)()
  assert.deepEqual(h.navigations, [
    '/pages/moment-detail/moment-detail?id=synthetic%20first%2F1',
    '/pages/moment-detail/moment-detail?id=synthetic-second',
  ])
  assert.equal(h.calls.filter(([action]) => action === 'addMoment').length, 2)
  assert.notEqual(h.calls.filter(([action]) => action === 'addMoment')[0][1].requestId,
    h.calls.filter(([action]) => action === 'addMoment')[1][1].requestId)
  assert.deepEqual(h.uploads, [])
  assert.equal(h.readDraft(), null)
  t.diagnostic('两条记录各一次正常写入、各一步直达；重复及过期点击新增导航 0 次')
})

test('第257轮 确认回执打开详情失败可重试，旧回调不能解除新导航', async t => {
  const { h, page, confirm } = await round194Recover()
  await confirm()
  const open = round194Tap(page, viewSavedPublish)
  t.diagnostic(`补确认成功回执直达入口=${Number(!!open)}`)
  assert.ok(open)
  const requests = []
  h.controls.onNavigateTo = options => requests.push(options)
  await open()
  assert.equal(requests.length, 1)
  requests[0].complete(stackFull)
  assert.equal(compiledComposeAction(page, viewSavedPublish).attr.disabled, false)
  assert.equal(h.toasts.at(-1), '无法打开回忆，请重试')
  await open()
  requests[0].fail(stackFull)
  assert.equal(compiledComposeAction(page, viewSavedPublish).attr.disabled, true)
  assert.equal(requests.length, 2)
  assert.equal(requests[1].url, requests[0].url)
  assert.equal(h.toasts.filter(title => title === '无法打开回忆，请重试').length, 1)
  assert.deepEqual(actions(h.calls), ['getPublishedMoment'])
  assert.equal(h.readDraft(), null)
})

function visibleComposeText(page) {
  const text = node => typeof node === 'string' ? node : node.children.map(text).join('')
  return text(renderCompose(page.data))
}

test('第194轮 继续记录保留确认后另存的草稿，离页前的旧点击不接管它', async t => {
  const { h, page, confirm } = await round194Recover()
  const confirmedDraft = h.readDraft()
  await confirm({ background: true })
  const stale = round194Tap(page, round194Continue)
  const newerDraft = { ...confirmedDraft, requestId: 'next-synthetic-draft', content: '另一页新建的合成草稿',
    images: [], pendingResult: false, pendingMediaReceipts: [] }
  await h.saveDraft(newerDraft)
  const disk = structuredClone(h.readDraft())
  page.onHide()
  await page.onShow()
  t.diagnostic(`继续入口=${Number(!!stale)}，保留的草稿=${h.readDraft().requestId}`)
  assert.ok(stale)
  await stale()
  assert.equal(page.data.saved, true)
  const next = round194Tap(page, round194Continue)
  assert.ok(next)
  await next()
  assert.equal(page.data.saved, false)
  assert.equal(page.requestId, newerDraft.requestId)
  assert.equal(page.data.content, newerDraft.content)
  assert.deepEqual(structuredClone(h.readDraft()), disk)
  assert.deepEqual(actions(h.calls), ['getPublishedMoment'])
  assert.deepEqual(h.modals, [])
  assert.deepEqual(h.navigations, [])
})

test('第194轮 等回执时同编号已另存，仍显示已保存并继续较新草稿', async t => {
  const { h, page, requestId, confirm } = await round194Recover()
  await h.saveDraft({ ...h.readDraft(), content: '回查期间另存的合成草稿' })
  const newer = structuredClone(h.readDraft())
  await confirm()
  const next = round194Tap(page, round194Continue)
  t.diagnostic(`迟到回执已确认=${Number(page.data.saved)}，继续入口=${Number(!!next)}`)
  assert.equal(page.data.saved, true)
  assert.ok(next)
  await next()
  assert.equal(page.requestId, requestId)
  assert.equal(page.data.content, newer.content)
  assert.deepEqual(structuredClone(h.readDraft()), newer)
  assert.deepEqual(actions(h.calls), ['getPublishedMoment'])
  assert.deepEqual(h.navigations, [])
})

test('第194轮 已确认旧稿清理失败时不恢复成可续写的原稿，重试只清本机', async t => {
  const { h, page, confirm } = await round194Recover()
  h.controls.beforeStorageRemove = () => { throw new Error('synthetic removal failure') }
  await confirm({ background: true })
  const original = structuredClone(h.readDraft())
  const next = round194Tap(page, round194Continue)
  t.diagnostic(`清理失败时继续入口=${Number(!!next)}，原稿待确认=${Number(h.readDraft().pendingResult)}`)
  assert.ok(next)
  await next()
  assert.equal(page.data.saved, true)
  assert.equal(page.data.content, original.content)
  assert.deepEqual(structuredClone(h.readDraft()), original)
  assert.match(visibleComposeText(page), /回忆已保存/)
  assert.equal(h.toasts.at(-1), '暂时无法继续记录，请重试')
  h.controls.beforeStorageRemove = undefined
  await round194Tap(page, round194Continue)()
  assert.equal(page.data.saved, false)
  assert.equal(h.readDraft(), null)
  assert.deepEqual(actions(h.calls), ['getPublishedMoment'])
})

test('第194轮 连续发布确认时结束仍在播放的旧语音，迟到错误不污染下一稿', async t => {
  const { h, page, confirm } = await round194Recover()
  await confirm({ background: true })
  await round194Tap(page, round194Continue)?.()
  assert.equal(page.data.saved, false)
  const audio = { stopped: 0, destroyed: 0 }
  h.controls.createAudio = () => ({
    onPlay: callback => { audio.played = callback }, onPause() {}, onStop() {}, onEnded() {},
    onError: callback => { audio.failed = callback }, play: () => audio.played(),
    stop: () => { audio.stopped++ }, destroy: () => { audio.destroyed++ },
  })
  page.setData({ voice: { path: 'cloud://synthetic-previous-voice', duration: 5 }, canPost: true })
  await round194Tap(page, 'onToggleVoicePreview')()
  assert.equal(page.data.voicePlaying, true)
  h.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload, 'second-synthetic') : absent
  await round194Tap(page, 'onSubmit')()
  assert.equal(page.data.saved, true)
  t.diagnostic(`确认后旧语音播放=${Number(page.data.voicePlaying)}，释放播放器=${audio.destroyed}`)
  assert.deepEqual([page.data.voicePlaying, audio.stopped, audio.destroyed], [false, 1, 1])
  await round194Tap(page, round194Continue)()
  const notices = [...h.toasts]
  audio.failed()
  assert.deepEqual(h.toasts, notices)
  assert.equal(page.data.voice, null)
  assert.equal(page.data.voicePlaying, false)
  assert.equal(h.calls.filter(([name]) => name === 'addMoment').length, 1)
})

test('第194轮 继续记录等候在途草稿期间互斥返回，切后台后旧操作不接管', async () => {
  const { h, page, confirm } = await round194Recover()
  const original = h.readDraft()
  await confirm({ background: true })
  let copy
  h.controls.copyDraftMedia = complete => { copy = complete }
  const writing = h.saveDraft({ ...original, content: '在途的新草稿', requestId: 'in-flight-draft',
    pendingResult: false, pendingMediaReceipts: [], images: ['/image.jpg'] })
  assert.ok(copy)
  const returning = round194Tap(page, 'onReturnAfterSave')
  const next = round194Tap(page, round194Continue)
  const pending = next()
  assert.equal(compiledComposeAction(page, 'onReturnAfterSave').attr.disabled, true)
  assert.match(visibleComposeText(page), /正在检查草稿/)
  await returning()
  assert.deepEqual(h.navigations, [])
  page.onHide()
  await page.onShow()
  copy()
  await Promise.all([writing, pending])
  assert.equal(page.data.saved, true)
  assert.equal(h.readDraft().requestId, 'in-flight-draft')
  await next()
  assert.equal(page.data.saved, true)
  await round194Tap(page, round194Continue)()
  assert.equal(page.data.content, '在途的新草稿')
  assert.equal(page.requestId, 'in-flight-draft')
  assert.deepEqual(actions(h.calls), ['getPublishedMoment'])
})

function composeFooterNodes(page) {
  renderCompose ??= compileTemplates([composeRoute]).get(composeRoute)
  const nodes = node => typeof node === 'string' ? [] : [node, ...node.children.flatMap(nodes)]
  const footer = nodes(renderCompose(page.data)).find(node => node.attr?.class?.split(' ').includes('compose-footer'))
  return footer ? nodes(footer) : []
}

function editorDates(page) {
  const picker = editorDatePicker(page)
  return picker && /回忆日期 · \d{4}-\d{2}-\d{2}/.test(composeNodeText(picker)) ? [picker.attr.value] : []
}

function editorDatePicker(page) {
  const picker = compiledComposeAction(page, 'onPickMomentDate', undefined, 'bindchange')
  return picker?.attr['data-area'] === 'editor' && !picker.attr.disabled ? picker : undefined
}

function dispatchDate(page, control, value) {
  const dataset = Object.fromEntries(Object.entries(control.attr)
    .filter(([key]) => key.startsWith('data-')).map(([key, value]) => [key.slice(5), value]))
  return page[control.attr.bindchange]({ currentTarget: { dataset }, detail: { value } })
}

test('第247轮及第291轮 长草稿可在保存区添加地点并更换同名地点', async t => {
  const { h, form, picks } = await openLocationPicker(t)
  const body = Array.from({ length: 35 }, (_, index) => `合成散步正文第 ${index + 1} 行`).join('\n')
  const north = { ...chosenPlace, name: '合成公园', address: '测试北路 1 号' }
  const south = { ...north, address: '测试南路 2 号', latitude: 31 }
  const footerPlace = () => compiledComposeAction(form, 'onPickLocation')
  const textOf = node => typeof node === 'string' ? node : node.children.map(textOf).join('')
  content(form, body)
  t.diagnostic(`第291轮：长稿保存区首次添加地点入口 ${Number(Boolean(footerPlace()))}`)
  assert.ok(footerPlace(), '长稿保存区可以首次添加地点')
  assert.match(textOf(footerPlace()), /选择地点/)
  form[footerPlace().attr.bindtap]()
  picks[0].fail(locationCancelled)
  assert.equal(form.data.locationFull, null)
  assert.equal(form.data.content, body)
  form[footerPlace().attr.bindtap]()
  picks[1].success(north)
  assert.ok(footerPlace(), '保存区应能直接核对地点地址')
  assert.match(textOf(footerPlace()), /合成公园.*测试北路 1 号/)
  const calls = h.calls.length
  const changeFromFooter = () => form[footerPlace().attr.bindtap]()
  changeFromFooter()
  assert.equal(footerPlace().attr.ariaDisabled, true)
  picks[2].fail(locationCancelled)
  assert.match(textOf(footerPlace()), /测试北路 1 号/)
  changeFromFooter()
  picks[3].success(south)
  assert.match(textOf(footerPlace()), /合成公园.*测试南路 2 号/)
  assert.doesNotMatch(textOf(footerPlace()), /测试北路/)
  assert.equal(form.data.content, body)
  assert.equal(h.calls.length, calls)
  assert.deepEqual(h.navigations, [])
  form.onHide()
  await form.draftSaveQueue
  assert.equal(h.readDraft().locationFull.address, south.address)
  assert.equal(h.readDraft().content, body)
})

for (const [label, options] of [['普通写作', {}], ['月回顾补记', { recapMonth: '2024-02' }]]) {
  test(`第244轮 ${label}长稿直接从保存区改日期，取消和选定均不发布`, async t => {
    const h = scenario()
    const page = await h.open(options)
    const headerPicker = () => compiledComposeAction(page, 'onPickMomentDate', undefined, 'bindchange')
    if (!options.recapMonth) page[headerPicker().attr.bindchange]({ detail: { value: '2024-02-27' } })
    const body = Array.from({ length: 35 }, (_, index) => `补记正文第 ${index + 1} 行`).join('\n')
    const input = compiledComposeAction(page, 'onContentInput', undefined, 'bindinput')
    page[input.attr.bindinput]({ detail: { value: body } })
    const previous = page.data.momentDate
    const footer = editorDatePicker(page)
    t.diagnostic(`行数=35，保存区显示日期=${editorDates(page).join(',')}，保存区原生日期入口=${Number(!!footer)}，上方原生日期入口=${Number(!!headerPicker())}`)
    assert.deepEqual(editorDates(page), [previous])
    assert.ok(footer, 'checking the date at the save area should allow changing it there')
    assert.equal(footer.attr.bindtap, undefined)
    assert.notEqual(footer.attr.disabled, true)
    assert.equal(composeFooterNodes(page).some(node => node.tag === 'wx-picker'), false)
    assert.equal(footer.attr.mode, 'date')
    assert.equal(footer.attr.value, previous)
    const callsBefore = h.calls.length
    page[footer.attr.bindcancel]()
    assert.equal(page.data.momentDate, previous)
    const next = previous === '2024-02-29' ? '2024-02-28' : '2024-02-29'
    page[footer.attr.bindchange]({ detail: { value: next } })
    assert.deepEqual(editorDates(page), [next])
    assert.equal(editorDatePicker(page).attr.value, next)
    assert.equal(headerPicker().attr.value, next)
    assert.equal(page.data.content, body)
    assert.equal(h.calls.length, callsBefore)
    assert.deepEqual(h.navigations, [])
    assert.equal(page.data.posting, false)
    assert.equal(page.data.saved, false)
    page.onHide()
    await page.draftSaveQueue
    assert.equal(h.readDraft().momentDate, next)
    assert.equal(h.readDraft().content, body)
    t.diagnostic(`保存区直接改为 ${next}，本机草稿保留 35 行，额外云调用=0，导航=0`)
  })
}

test('第298轮 默认今天的 35 行图文新稿可从顶部日期补记昨天', async t => {
  const today = '2026-02-03'
  const yesterday = '2026-02-02'
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [Clock.now()])) }
    static now() { return Date.parse(`${today}T04:00:00Z`) }
  }
  const h = scenario(undefined, Clock)
  Object.assign(h.session.couple, { startDate: '2026-01-01' })
  const page = await h.open()
  round254Input(page, round254Body)
  await page.onPickAlbum()
  h.mediaPicks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: '/image.jpg' }] })
  await page.saveDraft()
  const before = structuredClone(h.readDraft())
  const photos = structuredClone(page.data.images)
  const calls = h.calls.length
  const footer = editorDatePicker(page)
  const header = compiledComposeAction(page, 'onPickMomentDate', undefined, 'bindchange')
  t.diagnostic(`默认日期 ${page.data.momentDate}，35 行正文、${page.data.images.length} 张照片；顶部日期入口 ${Number(!!footer)}`)
  assert.equal(page.data.momentDate, today)
  assert.ok(footer, '顶部元信息条可打开日期选择')
  assert.match(composeNodeText(footer), /回忆日期 · 今天/)
  assert.notEqual(footer.attr.disabled, true)
  for (const key of ['mode', 'value', 'start', 'end', 'bindchange', 'bindcancel']) {
    assert.equal(footer.attr[key], header.attr[key], key)
  }
  assert.equal(footer.attr.value, today)
  page[footer.attr.bindcancel]()
  assert.equal(page.data.momentDate, today)
  assert.equal(page.draftTimer, 0, '取消不安排草稿写入')
  assert.deepEqual(structuredClone(h.readDraft()), before)

  const select = value => page[footer.attr.bindchange]({ detail: { value } })
  for (const value of ['2025-12-31', '2026-02-04', '2026-02-30']) select(value)
  assert.equal(page.data.momentDate, today)
  assert.equal(page.draftTimer, 0, '拒绝的日期不安排草稿写入')
  assert.equal(h.toasts.filter(title => /日期不在可选范围/.test(title)).length, 3)
  for (const state of [{ pendingResult: true }, { posting: true }, { existingMomentId: 'published' }, { draftExitNavigating: true }]) {
    page.setData(state)
    assert.equal(editorDatePicker(page), undefined, JSON.stringify(state))
    select(yesterday)
    assert.equal(page.data.momentDate, today)
    page.setData({ pendingResult: false, posting: false, existingMomentId: '', draftExitNavigating: false })
  }

  select(yesterday)
  assert.deepEqual(editorDates(page), [yesterday])
  assert.equal(compiledComposeAction(page, 'onPickMomentDate', undefined, 'bindchange').attr.value, yesterday)
  assert.equal(page.data.content, round254Body)
  assert.deepEqual(structuredClone(page.data.images), photos)
  assert.equal(h.calls.length, calls)
  assert.deepEqual(h.pageScrolls, [])
  assert.deepEqual(h.navigations, [])
  await page.saveDraft()
  assert.deepEqual(structuredClone(h.readDraft()), { ...before, momentDate: yesterday })

  h.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload) : absent
  assert.equal(compiledComposeAction(page, 'onSubmit').attr.disabled, false)
  await round194Tap(page, 'onSubmit')()
  await round194Flush()
  const writes = h.calls.filter(([action]) => action === 'addMoment').map(([, payload]) => payload)
  assert.deepEqual(writes.map(({ momentDate, content, images }) => ({ momentDate, content, count: images.length })),
    [{ momentDate: yesterday, content: round254Body, count: 1 }])
  assert.deepEqual(h.navigations, ['/pages/moments/moments'])
  assert.equal(h.readDraft(), null)
  t.diagnostic('保存区选昨天无需回顶部，取消及选定阶段云请求、滚动和导航均为 0；发布与自动返回各 1 次')
})

test('空白新稿日期可直接选上周，并沿原保存路径发布', async () => {
  const h = scenario(undefined, class extends Date {
    constructor(...args) { super(...(args.length ? args : ['2026-02-03T12:00:00+08:00'])) }
    static now() { return Date.parse('2026-02-03T12:00:00+08:00') }
  })
  const page = await h.open()
  const picker = editorDatePicker(page)
  assert.equal(picker.attr.mode, 'date')
  assert.match(composeNodeText(picker), /回忆日期 · 今天/)
  assert.equal(composeTreeNodes(renderCompose(page.data)).filter(node => node.tag === 'wx-picker').length, 1)
  dispatchDate(page, picker, '2026-01-27')
  assert.equal(page.data.momentDate, '2026-01-27')
  assert.equal(editorDatePicker(page).attr.value, '2026-01-27')
  assert.equal(compiledComposeAction(page, 'onSubmit').attr.disabled, true)
  assert.deepEqual(h.calls, [])
  content(page, '上周的回忆')
  h.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload) : absent
  await round194Tap(page, 'onSubmit')()
  assert.deepEqual(h.calls.filter(([action]) => action === 'addMoment').map(([, payload]) => payload.momentDate), ['2026-01-27'])
})

test('第244轮 跨月继续旧稿前，保存区日期入口和迟到回调均受草稿保护', async () => {
  const h = scenario()
  const original = await h.open({ recapMonth: '2024-02' })
  content(original, '需要保留的旧稿')
  original.onHide()
  await original.draftSaveQueue
  const draft = h.readDraft()
  assert.ok(draft)

  const restarted = h.restart()
  const page = await restarted.open({ recapMonth: '2024-03' })
  assert.equal(page.data.recapDraftMonth, '2024-02')
  assert.equal(editorDatePicker(page), undefined)
  assert.equal(compiledComposeAction(page, 'onSubmit'), undefined)
  const stale = editorDatePicker(original)
  assert.ok(stale)
  const defaultDate = page.data.momentDate
  page[stale.attr.bindchange]({ detail: { value: '2024-03-02' } })
  assert.equal(page.data.momentDate, defaultDate)
  assert.deepEqual(structuredClone(restarted.readDraft()), structuredClone(draft))

  const resume = compiledComposeAction(page, 'onContinueDraft')
  await page[resume.attr.bindtap]({ currentTarget: { dataset: { recovery: resume.attr['data-recovery'] } } })
  assert.equal(page.requestId, draft.requestId)
  assert.equal(page.data.content, draft.content)
  assert.equal(editorDatePicker(page).attr.value, draft.momentDate)
  assert.equal(restarted.calls.some(([action]) => action === 'addMoment'), false)
})

test('第232轮 长文补记在保存区核对入档日期，正常发布仍自动返回', async t => {
  const h = scenario()
  const page = await h.open()
  const body = Array.from({ length: 35 }, (_, index) => `长文补记第 ${index + 1} 行`).join('\n')
  const input = compiledComposeAction(page, 'onContentInput', undefined, 'bindinput')
  page[input.attr.bindinput]({ detail: { value: body } })
  const today = editorDatePicker(page)
  const picker = compiledComposeAction(page, 'onPickMomentDate', undefined, 'bindchange')
  const select = value => page[picker.attr.bindchange]({ detail: { value } })
  select('2024-02-27')
  const first = editorDates(page)
  select('2024-02-29')
  const updated = editorDates(page)
  let postingDates
  h.controls.cloud = (action, payload) => {
    if (action !== 'addMoment') return absent
    postingDates = editorDates(page)
    return saved(payload)
  }
  assert.equal(compiledComposeAction(page, 'onSubmit').attr.disabled, false)
  await round194Tap(page, 'onSubmit')()
  await round194Flush()
  const writes = h.calls.filter(([action]) => action === 'addMoment').map(([, payload]) => payload)
  const continueEntries = Number(!!round194Tap(page, 'onContinueAfterPublish'))
  t.diagnostic(`保存区日期：今天=${Number(!!today)}，初选=${first.join(',') || '无'}，再改=${updated.join(',') || '无'}，写入中=${postingDates?.length}；创建=${writes.length}，自动回程=${h.navigations.length}，继续入口=${continueEntries}`)
  assert.deepEqual(writes.map(({ momentDate, content }) => ({ momentDate, content })), [{ momentDate: '2024-02-29', content: body }])
  assert.deepEqual(h.navigations, ['/pages/moments/moments'])
  assert.equal(h.readDraft(), null)
  assert.equal(page.data.saved, true)
  assert.equal(continueEntries, 0)
  assert.equal(h.controls.returnDelay, 500)
  assert.ok(today, '可补记过去日期的普通新稿能从顶部元信息条改日期')
  assert.deepEqual(postingDates, [])
  assert.deepEqual(first, ['2024-02-27'])
  assert.deepEqual(updated, ['2024-02-29'])
})

function editorTagLabels(page) {
  renderCompose ??= compileTemplates([composeRoute]).get(composeRoute)
  const tags = composeTreeNodes(renderCompose(page.data)).find(node => node.attr?.id === 'compose-tags')
  if (!tags) return []
  const options = composeTreeNodes(tags).filter(node => node.attr?.bindtap === 'onPickTag')
  const selected = options.find(node => composeTreeNodes(node).some(child => child.tag === 'wx-ui-icon' && child.attr?.name === 'check'))
  return ['标签 · ' + (selected ? composeNodeText(selected).trim() : '无标签')]
}

function round254Input(page, body) {
  const input = compiledComposeAction(page, 'onContentInput', undefined, 'bindinput')
  page[input.attr.bindinput]({ detail: { value: body } })
}

const round254Body = Array.from({ length: 35 }, (_, index) => `合成回忆正文第 ${index + 1} 行`).join('\n')

test('第254轮 长稿默认无标签，新增标签可草稿落盘并原路发布', async t => {
  const h = scenario()
  const page = await h.open()
  assert.deepEqual(editorTagLabels(page), ['标签 · 无标签'])
  round254Input(page, round254Body)
  const nodes = node => typeof node === 'string' ? [] : [node, ...node.children.flatMap(nodes)]
  const chip = key => nodes(renderCompose(page.data)).find(node => node.attr?.bindtap === 'onPickTag' && node.attr['data-key'] === key)
  const initial = editorTagLabels(page)
  assert.equal(composeFooterNodes(page).some(node => node.attr?.bindtap === 'onPickTag'), false)
  assert.equal(composeNodeText(chip('daily')).trim(), '日常')
  const beforeSelection = h.calls.length
  const updated = []
  for (const [key, label] of [['travel', '旅行'], ['food', '美食']]) {
    const target = chip(key)
    assert.equal(target.attr.disabled, false)
    page[target.attr.bindtap]({ currentTarget: { dataset: { key: target.attr['data-key'] } } })
    assert.equal(composeNodeText(chip(key)).trim(), label)
    assert.ok(nodes(chip(key)).some(node => node.tag === 'wx-ui-icon' && node.attr?.name === 'check'))
    updated.push(editorTagLabels(page))
  }
  assert.equal(page.data.content, round254Body)
  assert.equal(h.calls.length, beforeSelection)
  assert.deepEqual(h.navigations, [])
  assert.deepEqual(h.pageScrolls, [], '直接选标签需要先手动定位，标签事件本身不会滚动页面')
  page.onHide()
  await page.draftSaveQueue
  assert.equal(h.readDraft().tagSelected, 'food')
  assert.equal(h.readDraft().content, round254Body)
  await page.onShow()
  let postingLabels
  h.controls.cloud = (action, payload) => {
    if (action !== 'addMoment') return absent
    postingLabels = editorTagLabels(page)
    return saved(payload)
  }
  assert.equal(compiledComposeAction(page, 'onSubmit').attr.disabled, false)
  await round194Tap(page, 'onSubmit')()
  await round194Flush()
  assert.deepEqual(actions(h.calls.slice(beforeSelection)), ['getPublishedMoment', 'validateMoment', 'addMoment'])
  const [, payload] = h.calls.find(([action]) => action === 'addMoment')
  assert.equal(payload.tag, 'food')
  assert.equal(payload.content, round254Body)
  assert.deepEqual(h.navigations, ['/pages/moments/moments'])
  assert.equal(h.readDraft(), null)
  assert.deepEqual(postingLabels, ['标签 · 美食'])
  assert.deepEqual(editorTagLabels(page), [])
  t.diagnostic(`35 行长稿，保存区标签：默认=${initial.join() || '未显示'}，改选=${updated.map(labels => labels.join() || '未显示').join(' → ')}；改选请求和导航均为 0，创建和自动返回均为 1`)
  assert.deepEqual([initial, ...updated], [['标签 · 无标签'], ['标签 · 旅行'], ['标签 · 美食']])
})

test('第254轮 编辑无标签旧回忆时可在保存区确认，保存正文不补写标签', async t => {
  const h = scenario()
  const original = { id: 'old-untagged', authorRole: 'A', content: '旧正文', images: [], videos: [], momentDate: '2024-02-27' }
  h.controls.cloud = (action, payload) => {
    if (action === 'getMoment') return { ok: true, data: original }
    if (action === 'compareAndUpdateMomentFields') return saved(payload, original.id)
    return absent
  }
  const page = await h.open({ id: original.id })
  assert.equal(page.data.tagSelected, '')
  round254Input(page, round254Body)
  const labels = editorTagLabels(page)
  assert.equal(compiledComposeAction(page, 'onSubmit').attr.disabled, false)
  await round194Tap(page, 'onSubmit')()
  await round194Flush()
  assert.deepEqual(actions(h.calls), ['getMoment', 'compareAndUpdateMomentFields'])
  const [, payload] = h.calls.at(-1)
  assert.equal(payload.content, round254Body)
  assert.equal(Object.hasOwn(payload, 'tag'), false)
  assert.equal(page.data.saved, true)
  assert.deepEqual(h.navigations, ['back'])
  t.diagnostic(`35 行编辑稿，保存区标签=${labels.join() || '未显示'}；更新正文 1 次，未写入 tag，自动返回 1 次`)
  assert.deepEqual(labels, ['标签 · 无标签'])
})

test('第254轮 特殊状态保留原保存动作并隐藏标签摘要', async () => {
  const h = scenario()
  const page = await h.open()
  round254Input(page, round254Body)
  for (const [state, action, label, disabled] of [
    [{ pendingResult: true }, 'onSubmit', '查询保存结果', false],
    [{ posting: true }, 'onSubmit', '保存中…', true],
    [{ editConflict: true }, 'onSubmit', '核对草稿', false],
    [{ mediaPickerPending: true }, 'onSubmit', '等待相册或相机返回…', true],
    [{ momentDateError: '日期已不可用' }, 'onSubmit', '保存', true],
    [{ publishCorrection: true }, 'onSubmit', '保存', false],
    [{ uploadFailure: '保存失败' }, 'onSubmit', '保存', false],
    [{ missingDraftMedia: true }, 'onSubmit', '保存', false],
    [{ recording: true }, 'onSubmit', '保存', true],
    [{ draftExitNavigating: true }, 'onSubmit', '保存', true],
    [{ existingMomentId: 'published' }, 'onApplyPublishCorrection', '修正已发布回忆', false],
    [{ publishDeleted: true }, 'onStartFromPublishDraft', '用草稿开始新稿', undefined],
    [{ draftReadFailed: true }, 'onRetryDraft', '重新读取', false],
  ]) {
    const rendered = { data: { ...page.data, ...state } }
    assert.equal(compiledComposeAction(rendered, 'onViewTags'), undefined, JSON.stringify(state))
    const target = compiledComposeAction(rendered, action)
    assert.ok(target, action)
    assert.equal(target.children.join('').trim(), label)
    assert.equal(target.attr.disabled, disabled)
  }
})

test('第266轮 无标签旧回忆定位后放弃改选，原编辑草稿和保存关联保留', async t => {
  const h = scenario()
  const original = { id: 'old-untagged', authorRole: 'A', content: '旧正文', images: [], videos: [],
    momentDate: '2024-02-27', editVersions: { content: 'v1' } }
  h.controls.cloud = (action, payload) => {
    if (action === 'getMoment') return { ok: true, data: original }
    if (action === 'compareAndUpdateMomentFields') return saved(payload, original.id)
    return absent
  }
  const page = await h.open({ id: original.id })
  round254Input(page, round254Body)
  page.onHide()
  await page.draftSaveQueue
  await page.onShow()
  const before = h.readDraft(original.id)
  assert.equal(before.content, round254Body)
  assert.equal(before.tagSelected, '')
  assert.deepEqual(before.editVersions, original.editVersions)
  assert.deepEqual(editorTagLabels(page), ['标签 · 无标签'])
  assert.equal(compiledComposeAction(page, 'onViewTags'), undefined)
  assert.deepEqual(h.pageScrolls, [])
  assert.deepEqual(h.readDraft(original.id), before)
  assert.deepEqual(editorTagLabels(page), ['标签 · 无标签'])
  assert.deepEqual(actions(h.calls), ['getMoment'])
  assert.deepEqual(h.modals, [])
  assert.deepEqual(h.navigations, [])

  await round194Tap(page, 'onSubmit')()
  assert.deepEqual(actions(h.calls), ['getMoment', 'compareAndUpdateMomentFields'])
  const [, payload] = h.calls.at(-1)
  assert.equal(payload.momentId, original.id)
  assert.equal(payload.content, round254Body)
  assert.equal(Object.hasOwn(payload, 'tag'), false)
  assert.equal(payload.baseline.fields.tag, '')
  assert.deepEqual(payload.baseline.versions, original.editVersions)
  assert.equal(h.readDraft(original.id), null)
  assert.deepEqual(h.navigations, ['back'])
  t.diagnostic('定位后不选择：无标签和原编辑草稿保持；按原回忆 ID 与版本比较保存 1 次，载荷无 tag，返回 1 次')
})

test('第266轮 待确认、关联发布和冲突保留原动作，旧入口受原选标签边界保护', async () => {
  const h = scenario()
  const page = await h.open()
  round254Input(page, round254Body)
  const nodes = node => typeof node === 'string' ? [] : [node, ...node.children.flatMap(nodes)]
  const originalChip = nodes(renderCompose(page.data)).find(node =>
    node.attr?.bindtap === 'onPickTag' && node.attr['data-key'] === 'travel')
  const pick = () => page[originalChip.attr.bindtap]({
    currentTarget: { dataset: { key: originalChip.attr['data-key'] } },
  })
  const initial = structuredClone(page.data)
  for (const state of [{ pendingResult: true }, { existingMomentId: 'published' }, { posting: true }, { draftExitNavigating: true }]) {
    page.setData({ ...initial, ...state })
    assert.equal(compiledComposeAction(page, 'onViewTags'), undefined)
    assert.equal(compiledComposeAction(page, 'onPickTag').attr.disabled, true)
    const locked = structuredClone(page.data)
    pick()
    assert.deepEqual(page.data, locked)
  }
  page.setData({ ...initial, editConflict: true })
  assert.equal(compiledComposeAction(page, 'onViewTags'), undefined)
  assert.equal(compiledComposeAction(page, 'onPickTag').attr.disabled, false)
  assert.equal(compiledComposeAction(page, 'onSubmit').children.join('').trim(), '核对草稿')
  pick()
  assert.equal(page.data.tagSelected, 'travel')
  assert.equal(page.data.editConflict, true)
  assert.equal(page.data.content, round254Body)
  assert.deepEqual(h.pageScrolls, [])
  assert.deepEqual(h.calls, [])
  assert.deepEqual(h.navigations, [])
  assert.deepEqual(h.modals, [])
})

test('长图文保持正文与实际照片，编辑页没有重复定位入口', async () => {
  const h = scenario()
  const page = await h.open()
  round254Input(page, round254Body)
  h.files.add('/image.jpg')
  await round194Tap(page, 'onPickAlbum')()
  h.mediaPicks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: '/image.jpg' }] })
  assert.equal(compiledComposeAction(page, 'onViewDraftContent'), undefined)
  assert.equal(compiledComposeAction(page, 'onViewDraftAttachments'), undefined)
  assert.equal(compiledComposeAction(page, 'onContentInput', undefined, 'bindinput').attr.value, round254Body)
  page.onHide()
  await page.draftSaveQueue
  assert.equal(h.readDraft().content, round254Body)
  assert.equal(h.readDraft().images.length, 1)
  assert.deepEqual(h.pageScrolls, [])
})

const round350Date = '2024-02-29'
const round350Photos = ['a.jpg', 'b.jpg', 'c.jpg'].map(file => `/data/ours-draft-round350-preview/${file}`)
const composeTreeNodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(composeTreeNodes)] : []
const composeNodeText = node => typeof node === 'string' ? node : node.children.map(composeNodeText).join('')

async function openRound350Draft() {
  const h = scenario()
  for (const photo of round350Photos) h.files.add(photo)
  await h.saveDraft({ requestId: 'round350-preview', content: round254Body, tagSelected: 'daily',
    momentDate: round350Date, location: '', locationFull: null, images: round350Photos,
    livePhotos: [], video: '', videoCover: '', voice: null })
  const page = await h.open()
  await round194Flush()
  await page.draftSaveQueue
  return { h, page }
}

function observeRound350Draft(h, page) {
  const cloudBefore = h.calls.length
  const uploadsBefore = h.uploads.length
  const navigationsBefore = h.navigations.length
  const scrollsBefore = h.pageScrolls.length
  let draftWrites = 0
  h.controls.onStorageWrite = () => draftWrites++
  h.controls.onStorageRemove = () => draftWrites++
  return async () => {
    await round194Flush()
    await page.draftSaveQueue
    return {
      jumps: h.pageScrolls.length - scrollsBefore,
      navigations: h.navigations.length - navigationsBefore,
      cloudCalls: h.calls.length - cloudBefore,
      uploads: h.uploads.length - uploadsBefore,
      draftWrites,
    }
  }
}

test('第350轮 成稿核对基线：日期标签在保存区，正文和封面各定位一次', async t => {
  const { h, page } = await openRound350Draft()
  const before = h.readDraft()
  const measure = observeRound350Draft(h, page)
  assert.deepEqual(editorDates(page), [round350Date])
  assert.deepEqual(editorTagLabels(page), ['标签 · 日常'])
  assert.equal(h.pageScrolls.length, 0)

  const editor = composeTreeNodes(renderCompose(page.data))
  const body = editor.find(node => node.tag === 'wx-textarea')
  const cover = editor.find(node => node.tag === 'wx-image' && node.attr.src === round350Photos[0])
  assert.equal(body.attr.value, round254Body)
  assert.ok(cover)
  assert.equal(compiledComposeAction(page, 'onViewDraftAttachments'), undefined)
  assert.equal(compiledComposeAction(page, 'onViewDraftContent'), undefined)
  assert.deepEqual(Array.from(page.data.images), round350Photos)
  assert.deepEqual(h.readDraft(), before)
  const observed = await measure()
  t.diagnostic(`35 行正文、3 张照片，日期 0／正文 1／标签 0／封面 1：${JSON.stringify(observed)}`)
  assert.deepEqual(observed, round350ReadOnly)
})

test('第380轮 长稿在成稿预览原位更换封面并发布', async t => {
  const { h, page } = await openRound350Draft()
  const requestId = page.requestId
  const tap = (action, dataset = {}) => captureMediaAction(page, ['', 'bindtap', action, dataset])
  const openCover = () => tap('onToggleDraftCoverPicker')()
  tap('onOpenDraftPreview')()
  const available = !!compiledComposeAction(page, 'onToggleDraftCoverPicker')
  if (!available) {
    captureDraftPreviewClose(page)()
    tap('onViewDraftAttachments', { attachment: 'first' })()
  }
  t.diagnostic(`成稿预览原位换封面入口=${Number(available)}，跨区滚动=${h.pageScrolls.length}`)
  assert.equal(available, true)
  const measure = observeRound350Draft(h, page)
  openCover()
  const choose = () => tap('onChooseDraftCover', { index: 2, src: round350Photos[2] })
  const priorChoice = choose()
  openCover()
  assert.deepEqual(await measure(), round350ReadOnly)
  assert.ok(round350Preview(page))
  assert.equal(compiledComposeAction(page, 'onChooseDraftCover'), undefined)
  openCover()
  priorChoice()
  assert.deepEqual(Array.from(page.data.images), round350Photos)
  const options = composeTreeNodes(round350Preview(page)).filter(node => node.attr?.bindtap === 'onChooseDraftCover')
  assert.deepEqual(options.map(node => composeTreeNodes(node).find(child => child.tag === 'wx-image')?.attr.src), round350Photos.slice(1))
  choose()()
  const order = [round350Photos[2], ...round350Photos.slice(0, 2)]
  assert.deepEqual(Array.from(page.data.images), order)
  assertRound350Preview(page, { date: round350Date, body: round254Body, tag: '日常', cover: order[0] })
  assert.deepEqual(h.pageScrolls, [])
  assert.deepEqual(h.calls, [])
  assert.deepEqual(h.uploads, [])
  page.onHide()
  await page.draftSaveQueue
  await page.onShow()
  assert.equal(h.readDraft().requestId, requestId)
  assert.equal(h.readDraft().content, round254Body)
  assert.deepEqual(h.readDraft().images, order)
  h.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload) : absent
  await round194Tap(page, 'onSubmit')()
  const creates = h.calls.filter(([action]) => action === 'addMoment')
  assert.equal(creates.length, 1)
  assert.equal(creates[0][1].requestId, requestId)
  assert.equal(creates[0][1].content, round254Body)
  assert.deepEqual(creates[0][1].images, order.map(src => h.uploads.find(upload => upload.filePath === src)?.fileID))
  assert.deepEqual(h.navigations, ['/pages/moments/moments'])
})

test('第415轮 长稿改完后可以接着核对正文，收起后从头预览', async () => {
  const { h, page } = await openRound350Draft()
  const node = (action, binding = 'bindtap') => compiledComposeAction(page, action, undefined, binding)
  const tap = (action, dataset = {}) => captureMediaAction(page, ['', 'bindtap', action, dataset])()
  const input = (binding, action) => captureMediaAction(page, ['', binding, action, {}])
  const body = () => composeTreeNodes(round350Preview(page)).find(node => node.attr?.bindscroll === 'onDraftPreviewScroll')
  const scrollTop = () => body().attr.scrollTop
  const open = () => tap('onOpenDraftPreview')
  const firstEdit = round254Body.indexOf('合成回忆正文第 18 行')
  const edit = value => {
    input('bindfocus', 'onContentFocusChange')()
    input('bindinput', 'onContentInput')({ detail: { value, cursor: firstEdit } })
    assert.equal(page.data.textareaFocused, true)
    assert.ok(node('onOpenDraftPreview'), '打字聚焦时已可看到预览入口')
    assert.equal(node('onContentInput', 'bindinput').attr.holdKeyboard, false)
    input('bindblur', 'onContentFocusChange')()
  }

  edit(round254Body)
  assert.equal(composeNodeText(node('onOpenDraftPreview')), '预览成稿')
  open()
  assert.equal(Number(scrollTop() ?? 0), 0)
  const scroll = input('bindscroll', 'onDraftPreviewScroll')
  scroll({ detail: { scrollTop: 360 } })
  tap('onCloseDraftPreview', { edit: true })
  assert.equal(node('onContentInput', 'bindinput').attr.cursor, firstEdit)
  const fixed = round254Body.replace('合成回忆正文第 18 行', '补正回忆正文第 18 行')
  edit(fixed)
  await round194Flush()
  await page.draftSaveQueue
  const measure = observeRound350Draft(h, page)
  assert.equal(composeNodeText(node('onOpenDraftPreview')), '继续核对正文')
  open()
  assert.equal(scrollTop(), 360)
  assert.equal(composeNodeText(body()), fixed)

  scroll({ detail: { scrollTop: 720 } })
  tap('onCloseDraftPreview', { edit: true })
  open()
  assert.equal(scrollTop(), 360, '上次预览迟到的滚动回调不改位置')
  captureDraftPreviewClose(page)()
  assert.equal(composeNodeText(node('onOpenDraftPreview')), '预览成稿')
  open()
  assert.equal(scrollTop(), 0)
  assert.deepEqual(await measure(), round350ReadOnly)
})

test('第452轮 重开同一篇成稿后，上次的退出和换封面按钮不能打断当前核对', async t => {
  const { h, page } = await openRound350Draft()
  const tap = (action, target = {}) => captureMediaAction(page, ['', 'bindtap', action, target])
  const open = () => tap('onOpenDraftPreview')()
  const close = edit => captureDraftPreviewClose(page, edit)
  const toggleCover = () => tap('onToggleDraftCoverPicker')
  const measure = observeRound350Draft(h, page)
  const staleResults = []

  open()
  const staleActions = [close(undefined), close(true), toggleCover()]
  close(undefined)()
  for (const stale of staleActions) {
    open()
    const scroll = captureMediaAction(page, ['', 'bindscroll', 'onDraftPreviewScroll', {}])
    scroll({ detail: { scrollTop: 360 } })
    const priorJumps = h.pageScrolls.length
    stale()
    staleResults.push({ closed: !round350Preview(page), cover: !!page.data.draftCoverPicker, jumps: h.pageScrolls.length - priorJumps })
    if (round350Preview(page)) close(undefined)()
  }

  t.diagnostic(`旧收起、旧回到编辑、旧更换封面：${JSON.stringify(staleResults)}`)
  assert.deepEqual(staleResults, Array.from({ length: 3 }, () => ({ closed: false, cover: false, jumps: 0 })))
  assert.deepEqual(await measure(), round350ReadOnly)

  open()
  const scroll = captureMediaAction(page, ['', 'bindscroll', 'onDraftPreviewScroll', {}])
  scroll({ detail: { scrollTop: 360 } })
  const edit = close(true)
  const cover = toggleCover()
  const pickDate = captureMediaAction(page, ['', 'bindchange', 'onPickMomentDate', { area: 'preview' }])
  pickDate({ detail: { value: '2024-02-28' } })
  cover()
  assert.ok(page.data.draftCoverPicker, '同次成稿内改日期后仍可用当前换封面按钮')
  toggleCover()()
  const resumedScroll = captureMediaAction(page, ['', 'bindscroll', 'onDraftPreviewScroll', {}])
  resumedScroll({ detail: { scrollTop: 360 } })
  const setData = page.setData
  let oldRenderComplete
  page.setData = function(values, rendered) {
    setData.call(this, values)
    oldRenderComplete = rendered
  }
  edit()
  page.setData = setData
  assert.equal(round350Preview(page), undefined)
  assert.equal(page.data.draftPreviewResumeTop, 360)
  assert.equal(composeNodeText(compiledComposeAction(page, 'onOpenDraftPreview')), '继续核对正文')
  open()
  assert.equal(page.data.draftPreviewScrollTop, 360)
  assert.equal(page.data.momentDate, '2024-02-28')
  assert.equal(page.data.content, round254Body)
  assert.deepEqual(Array.from(page.data.images), round350Photos)
  close(undefined)()
  assert.equal(round350Preview(page), undefined)
  oldRenderComplete()
  assert.equal(h.pageScrolls.length, 0, '新成稿已打开并关闭时，上一次的异步定位失效')
  open()
  close(true)()
  assert.deepEqual(h.pageScrolls.map(scroll => scroll.selector), ['#compose-draft-content'])
})

test('第385轮 从成稿回到长稿上次编辑位置，上传失败后保留改动并可重试', async t => {
  const { h, page } = await openRound350Draft()
  const requestId = page.requestId
  const tap = (action, dataset = {}) => captureMediaAction(page, ['', 'bindtap', action, dataset])
  const event = binding => captureMediaAction(page, ['', binding, binding === 'bindinput' ? 'onContentInput' : 'onContentFocusChange', {}])
  const textarea = () => compiledComposeAction(page, 'onContentInput', undefined, 'bindinput').attr
  const start = round254Body.indexOf('合成回忆正文第 18 行')
  const insert = (body, offset, text) => body.slice(0, offset) + text + body.slice(offset)
  const initial = insert(round254Body, start, '☕ ')
  const cursor = start + '☕ '.length
  event('bindfocus')()
  event('bindinput')({ detail: { value: initial, cursor } })
  event('bindblur')({ detail: { value: initial } })
  await round194Flush()
  await page.draftSaveQueue
  const measure = observeRound350Draft(h, page)

  tap('onOpenDraftPreview')()
  assertRound350Preview(page, { date: round350Date, body: initial, tag: '日常', cover: round350Photos[0] })
  captureDraftPreviewClose(page)()
  assert.equal(textarea().focus, false, '收起预览不唤起键盘')
  tap('onOpenDraftPreview')()
  tap('onCloseDraftPreview', { edit: true })()
  const position = { focus: textarea().focus, cursor: textarea().cursor }
  t.diagnostic(`上次编辑位置 ${cursor}，回到编辑编译属性 ${JSON.stringify(position)}，额外正文点按 ${Number(!position.focus)}，页面定位 ${h.pageScrolls.length}`)
  assert.equal(round350Preview(page), undefined)
  assert.deepEqual(position, { focus: true, cursor })
  assert.equal(textarea().value, initial)
  assert.deepEqual(await measure(), round350ReadOnly)
  event('bindfocus')()
  const finalBody = insert(initial, cursor, '补上从车站走回家的细节。')
  event('bindinput')({ detail: { value: finalBody, cursor: cursor + '补上从车站走回家的细节。'.length } })
  event('bindblur')({ detail: { value: finalBody } })
  let uploadAvailable = false
  h.controls.upload = ({ fileID, success, fail }) => {
    if (uploadAvailable) success({ fileID })
    else fail(new Error('offline'))
  }
  h.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload) : absent
  await tap('onSubmit')()
  assert.match(page.data.uploadFailure, /上传图片失败/)
  assert.equal(textarea().value, finalBody)
  assert.equal(textarea().focus, false)
  assert.equal(h.readDraft().requestId, requestId)
  assert.equal(h.readDraft().content, finalBody)
  assert.deepEqual(h.readDraft().images, round350Photos)
  assert.deepEqual(h.navigations, [])
  uploadAvailable = true
  await tap('onSubmit')()
  const creates = h.calls.filter(([action]) => action === 'addMoment')
  assert.equal(creates.length, 1)
  assert.equal(creates[0][1].requestId, requestId)
  assert.equal(creates[0][1].content, finalBody)
  assert.deepEqual(h.navigations, ['/pages/moments/moments'])
})

test('T1 B1 成稿确认上传失败后可预览原图并进入整理移除照片', async t => {
  const { h, page } = await openRound350Draft()
  t.after(() => page.onUnload())
  const control = (binding, action, dataset = {}, options) => captureMediaAction(page, ['', binding, action, dataset], options)
  const previews = []
  h.controls.previewImage = options => { previews.push(options.current); options.success() }
  h.controls.uploadFailure = true
  h.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload) : absent
  control('bindtap', 'onOpenDraftPreview')()
  await control('bindtap', 'onSubmitDraftPreview')()

  assert.equal(round350Preview(page), undefined)
  assert.match(page.data.uploadFailure, /上传图片失败/)
  assert.equal(page.data.content, round254Body)
  assert.equal(h.readDraft().content, round254Body)
  assert.equal(h.calls.filter(([action]) => action === 'addMoment').length, 0)
  await control('bindtap', 'onPreviewDraftImage', { index: 0 })()
  openPhotoTools(page)
  const remove = control('catchtap', 'onRemoveImage', { index: 1 }, { optional: true })
  t.diagnostic(`可删除=${Number(!!remove)}，原生预览=${previews.length}，成稿状态=${Number(page.data.draftPreviewOpen)}`)
  assert.deepEqual(previews, [round350Photos[0]])
  assert.ok(remove)
  remove()
  await page.draftSaveQueue
  assert.deepEqual(h.readDraft().images, round350Photos)
  await h.expirePhotoRemoval(page)
  assert.deepEqual(h.readDraft().images, [round350Photos[0], round350Photos[2]])
  assert.equal(h.readDraft().content, round254Body)
})

test('T1 B3 普通追加占满名额后，重进仍可明确用新添加的照片补齐', async t => {
  const h = scenario()
  h.session.couple.quota = { maxMediaPerMoment: 3 }
  const original = '/data/ours-draft-t1-b3/original.jpg'
  h.files.add(original)
  await h.saveDraft({ requestId: 't1-b3', content: '合成失效草稿', tagSelected: 'daily', momentDate: round350Date,
    location: '', locationFull: null, images: [original, '/tmp/t1-expired.jpg'], livePhotos: [], video: '', videoCover: '', voice: null })
  const page = await h.open()
  t.after(() => { if (!page.unloaded) page.onUnload() })
  assert.equal(page.data.missingAttachments.photo, 1)
  const add = ['/tmp/t1-new-a.jpg', '/tmp/t1-new-b.jpg']
  for (const file of add) h.files.add(file)
  await captureMediaAction(page, ['', 'bindtap', 'onPickAlbum', {}])()
  h.mediaPicks.at(-1).success({ tempFiles: add.map(tempFilePath => ({ fileType: 'image', tempFilePath })) })
  await page.draftSaveQueue
  assert.equal(page.data.mediaRemaining, 0)
  assert.equal(h.readDraft().missingAttachments.photo, 1)
  t.diagnostic('普通追加并保存：剩余名额=0，缺件=1')
  const expected = h.readDraft().images
  assert.equal(expected.length, 3)
  assert.deepEqual(h.readDraft().photosForRepair, expected.slice(1))
  page.onUnload()
  await page.draftSaveQueue
  for (const file of add) h.files.delete(file)
  const restarted = h.restart()
  restarted.session.couple.quota = { maxMediaPerMoment: 3 }
  const resumed = await restarted.open()
  t.after(() => resumed.onUnload())
  const repair = captureMediaAction(resumed, ['', 'bindtap', 'onUseAddedPhotosForRepair', {}])
  await repair()
  t.diagnostic(`剩余名额=${resumed.data.mediaRemaining}，照片=${resumed.data.images.length}，缺件=${resumed.data.missingAttachments.photo || 0}`)
  assert.equal(resumed.data.missingDraftMedia, false)
  assert.deepEqual(restarted.readDraft().images, expected)
  assert.equal(restarted.readDraft().missingAttachments, undefined)
  assert.equal(restarted.readDraft().photosForRepair, undefined)
  const final = await restarted.restart().open()
  t.after(() => final.onUnload())
  assert.equal(final.data.missingDraftMedia, false)
  assert.deepEqual([...final.data.images], expected)
  assert.equal(restarted.mediaPicks.length, 0)
})

test('T1 B3 新图只够补一部分时，续写不会把同一张再计为补图', async t => {
  const h = scenario()
  await h.saveDraft({ requestId: 't1-b3-partial', content: '合成草稿', tagSelected: 'daily', momentDate: round350Date,
    location: '', locationFull: null, images: ['/tmp/t1-lost-a.jpg', '/tmp/t1-lost-b.jpg'], livePhotos: [], video: '', videoCover: '', voice: null })
  const page = await h.open()
  t.after(() => { if (!page.unloaded) page.onUnload() })
  const tap = (form, action, options) => captureMediaAction(form, ['', 'bindtap', action, {}], options)
  const pick = async (runtime, form, src) => {
    runtime.files.add(src)
    await tap(form, 'onPickAlbum')()
    runtime.mediaPicks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: src }] })
    await form.draftSaveQueue
  }
  await pick(h, page, '/tmp/t1-partial-a.jpg')
  await tap(page, 'onUseAddedPhotosForRepair')()
  assert.equal(h.readDraft().missingAttachments.photo, 1)
  assert.equal(h.readDraft().photosForRepair, undefined)
  page.onUnload()
  await page.draftSaveQueue
  const restarted = h.restart()
  const resumed = await restarted.open()
  t.after(() => resumed.onUnload())
  assert.equal(resumed.data.missingAttachments.photo, 1)
  assert.equal(tap(resumed, 'onUseAddedPhotosForRepair', { optional: true }), undefined)
  await pick(restarted, resumed, '/tmp/t1-partial-b.jpg')
  await tap(resumed, 'onUseAddedPhotosForRepair')()
  assert.equal(restarted.readDraft().missingMedia, false)
  assert.equal(restarted.readDraft().images.length, 2)
})

test('T1 V4 同页照片临时路径回收后直接用持久副本预览及重进', async t => {
  const h = scenario()
  const page = await h.open()
  t.after(() => { if (!page.unloaded) page.onUnload() })
  const temporary = '/tmp/t1-v4.jpg'
  h.files.add(temporary)
  captureMediaAction(page, ['', 'bindtap', 'onPickAlbum', {}])()
  h.mediaPicks.at(-1).success({ tempFiles: [{ fileType: 'image', tempFilePath: temporary }] })
  await page.draftSaveQueue
  const [copy] = h.readDraft().images
  assert.ok(copy.startsWith('/data/ours-draft-'))
  assert.ok(h.files.has(copy))
  assert.equal(page.data.images[0], temporary)
  h.files.delete(temporary)
  const previews = []
  h.controls.previewImage = options => { previews.push(options.current); options.success() }
  await captureMediaAction(page, ['', 'bindtap', 'onPreviewDraftImage', { index: 0 }])()
  t.diagnostic(`临时文件存在=${Number(h.files.has(temporary))}，副本存在=${Number(h.files.has(copy))}，预览用副本=${Number(previews[0] === copy)}`)
  assert.deepEqual(previews, [copy])
  page.onUnload()
  await page.draftSaveQueue
  const reopened = await h.restart().open()
  t.after(() => reopened.onUnload())
  assert.equal(reopened.data.images[0], copy)
  assert.equal(reopened.data.missingDraftMedia, false)
})

test('T1 O7 成稿核对地点及四类附件后准确回到对应控件', async t => {
  const h = scenario()
  const requestId = 't1-o7'
  const [photo, video, liveCover, liveVideo, voice] = ['photo.jpg', 'video.mp4', 'live.jpg', 'live.mp4', 'voice.mp3']
    .map(file => `/data/ours-draft-${requestId}/${file}`)
  for (const file of [photo, video, liveCover, liveVideo, voice]) h.files.add(file)
  await h.saveDraft({ requestId, content: '合成成稿', tagSelected: 'daily', momentDate: round350Date,
    location: '合成地点', locationFull: { name: '合成地点', address: '合成地址', latitude: 30, longitude: 120 },
    images: [photo], video, videoCover: '', livePhotos: [{ id: 'fixture-live', cover: liveCover, video: liveVideo, duration: 3 }],
    voice: { path: voice, duration: 9 } })
  const page = await h.open()
  t.after(() => page.onUnload())
  const tap = (action, dataset = {}) => captureMediaAction(page, ['', 'bindtap', action, dataset])
  const labels = { location: /合成地点.*合成地址/, photos: /1 张照片/, live: /1 张实况/, video: /1 段视频/, voice: /9 秒/ }
  let oldJump
  for (const [attachment, label] of Object.entries(labels)) {
    tap('onOpenDraftPreview')()
    const control = composeTreeNodes(round350Preview(page)).find(node => node.attr?.['data-attachment'] === attachment)
    assert.match(composeNodeText(control), label)
    const before = h.pageScrolls.length
    oldJump?.()
    assert.equal(h.pageScrolls.length, before, '旧预览的跳转不影响本次成稿')
    oldJump = tap('onViewDraftAttachments', { attachment, preview: page.data.draftPreviewRevision })
    oldJump()
    assert.equal(round350Preview(page), undefined)
    assert.equal(h.pageScrolls.at(-1)?.selector, `#compose-draft-${attachment}`)
    assert.equal(h.pageScrolls.length, before + 1)
  }
  assert.equal(h.calls.length, 0)
  t.diagnostic(`定位顺序 ${h.pageScrolls.map(({ selector }) => selector).join(' → ')}`)
})

test('第385轮 关闭成稿后重开回到正文，旧换封面事件不会改图序', async t => {
  const { h, page } = await openRound350Draft()
  const tap = (action, dataset = {}) => captureMediaAction(page, ['', 'bindtap', action, dataset])
  const choose = () => tap('onChooseDraftCover', { index: 2, src: round350Photos[2] })
  const measure = observeRound350Draft(h, page)
  tap('onOpenDraftPreview')()
  tap('onToggleDraftCoverPicker')()
  const oldChoice = choose()
  captureDraftPreviewClose(page)()
  tap('onOpenDraftPreview')()
  const staleOptions = composeTreeNodes(round350Preview(page)).filter(node => node.attr?.bindtap === 'onChooseDraftCover').length
  oldChoice()
  const changed = page.data.images[0] !== round350Photos[0]
  t.diagnostic(`重开仍展示的旧封面选项 ${staleOptions}，迟到事件改封面 ${Number(changed)}`)
  assert.equal(staleOptions, 0)
  assert.equal(changed, false)
  assertRound350Preview(page, { date: round350Date, body: round254Body, tag: '日常', cover: round350Photos[0] })
  assert.deepEqual(await measure(), round350ReadOnly)
  tap('onToggleDraftCoverPicker')()
  oldChoice()
  assert.deepEqual(Array.from(page.data.images), round350Photos)
  choose()()
  assert.deepEqual(Array.from(page.data.images), [round350Photos[2], ...round350Photos.slice(0, 2)])
})

function round350Preview(page) {
  renderCompose ??= compileTemplates([composeRoute]).get(composeRoute)
  const tree = composeTreeNodes(renderCompose(page.data))
  const panel = tree.find(node => node.attr?.class?.split(' ').includes('compose-draft-preview'))
  if (!panel) return undefined
  const root = tree.find(node => node.attr?.class?.split(' ').includes('page'))
  const sheet = root?.children.at(-1)
  assert.equal(sheet?.attr?.title, '预览成稿', '草稿预览抽屉是 .page 的最后一个直接子级')
  assert.ok(sheet.children.includes(panel))
  return panel
}

function assertRound350Preview(page, { date, body, tag, cover }) {
  const panel = round350Preview(page)
  assert.ok(panel, '预览抽屉已展开')
  const nodes = composeTreeNodes(panel)
  const summary = nodes.find(node => node.attr?.class === 'compose-draft-preview__summary')
  const summaryText = composeNodeText(summary)
  assert.ok(summaryText.includes(date))
  if (tag === '无标签') assert.doesNotMatch(summaryText, /无标签|#/)
  else {
    const tagStamp = composeTreeNodes(summary).find(node => node.attr?.class === 'compose-draft-preview__stamp')
    assert.ok(tagStamp)
    assert.equal(composeNodeText(tagStamp), tag)
  }
  const previewBody = nodes.find(node => node.attr?.bindscroll === 'onDraftPreviewScroll')
  if (body) {
    assert.equal(previewBody?.attr.scrollY, true)
    assert.equal(composeNodeText(previewBody), body)
  } else {
    assert.equal(previewBody, undefined)
    assert.doesNotMatch(composeNodeText(panel), /无正文/)
  }
  const coverSection = nodes.find(node => node.attr?.class === 'compose-draft-preview__cover')
  assert.equal(!!coverSection, !!cover)
  if (cover) {
    const coverNodes = composeTreeNodes(coverSection).filter(node => node.tag === 'wx-image')
    assert.deepEqual(coverNodes.map(node => node.attr.src), [cover])
  }
  const photoStrip = nodes.find(node => node.attr?.class === 'compose-draft-preview__photos')
  if (page.data.images.length > 1) {
    assert.equal(photoStrip?.attr.scrollX, true)
    assert.deepEqual(composeTreeNodes(photoStrip).filter(node => node.tag === 'wx-image').map(node => node.attr.src),
      Array.from(page.data.images.slice(1)))
  } else assert.equal(photoStrip, undefined)
  const coverAction = page.data.images.length > 1 ? ['更换封面'] : []
  const submitLabel = page.data.editing ? '保存修改' : '存下这一页'
  assert.deepEqual(nodes.filter(node => node.tag === 'wx-button' && node.attr?.bindtap !== 'onViewDraftAttachments').map(composeNodeText),
    [...coverAction, '继续编辑', submitLabel])
  assert.equal(nodes.some(node => ['wx-textarea', 'wx-video'].includes(node.tag)), false)
  const datePicker = nodes.find(node => node.tag === 'wx-picker')
  if (page.data.minMomentDate < page.data.maxMomentDate) {
    assert.equal(datePicker?.attr.bindchange, 'onPickMomentDate')
    assert.equal(datePicker.attr.value, date)
  } else assert.equal(datePicker, undefined)
  assert.equal(compiledComposeAction(page, 'onSubmit'), undefined)
}

test('第393轮 长图文在成稿内核对并改日期，继续发布后返回', async t => {
  const { h, page } = await openRound350Draft()
  const tap = (action, target = {}) => captureMediaAction(page, ['', 'bindtap', action, target])()
  const pick = (binding, options) => captureMediaAction(page,
    ['', binding, binding === 'bindchange' ? 'onPickMomentDate' : 'onCancelMomentDate', { area: 'preview' }], options)
  tap('onOpenDraftPreview')
  const old = pick('bindchange', { optional: true })
  const actionsToPicker = old ? 1 : 2
  if (!old) captureDraftPreviewClose(page)()
  t.diagnostic(`从成稿到日期选择器需要 ${actionsToPicker} 次操作`)
  assert.equal(actionsToPicker, 1)
  const before = observeRound350Draft(h, page)
  pick('bindcancel')()
  assert.equal(page.data.momentDate, round350Date)
  old({ detail: { value: '2999-01-01' } })
  assert.equal(page.data.momentDate, round350Date)
  assert.match(JSON.stringify(h.toasts.at(-1)), /日期不在可选范围/)
  assert.deepEqual(await before(), round350ReadOnly)
  captureDraftPreviewClose(page)()
  tap('onOpenDraftPreview')
  old({ detail: { value: '2024-02-26' } })
  assert.equal(page.data.momentDate, round350Date, '旧预览选择回执不进入重开的预览')
  const selected = '2024-02-28'
  pick('bindchange')({ detail: { value: selected } })
  assert.ok(composeTreeNodes(round350Preview(page)).some(node => composeNodeText(node) === `${selected} ›`))
  assert.equal(page.data.content, round254Body)
  assert.deepEqual(Array.from(page.data.images), round350Photos)
  assert.equal(h.calls.length, 0)
  assert.equal(h.pageScrolls.length, 0)
  const requestId = page.requestId
  captureDraftPreviewClose(page)()
  page.onHide()
  await page.draftSaveQueue
  await page.onShow()
  assert.equal(h.readDraft().momentDate, selected)
  assert.equal(h.readDraft().requestId, requestId)
  h.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload) : absent
  await tap('onSubmit')
  const creates = h.calls.filter(([action]) => action === 'addMoment')
  assert.equal(creates.length, 1)
  assert.equal(creates[0][1].momentDate, selected)
  assert.equal(creates[0][1].requestId, requestId)
  assert.deepEqual(h.navigations, ['/pages/moments/moments'])
})

test('第469批 在成稿里核对日期后直接发布，旧确认按钮不提交', async t => {
  const { h, page } = await openRound350Draft()
  t.after(() => { if (!page.unloaded) page.onUnload() })
  const control = (action, dataset = {}, options) => captureMediaAction(page, ['', 'bindtap', action, dataset], options)
  const previewSubmit = () => control('onSubmitDraftPreview', {}, { optional: true })
  const writes = () => h.calls.filter(([action]) => action === 'addMoment')
  const oldFooterSubmit = control('onSubmit')
  const close = () => captureDraftPreviewClose(page)()
  const open = () => control('onOpenDraftPreview')()
  h.controls.cloud = (action, payload) => action === 'addMoment' ? saved(payload) : absent

  open()
  const beforeReopen = previewSubmit()
  close()
  open()
  const beforeDateChange = previewSubmit()
  const pickDate = captureMediaAction(page, ['', 'bindchange', 'onPickMomentDate', { area: 'preview' }])
  pickDate({ detail: { value: '2024-02-28' } })
  await beforeReopen?.()
  await beforeDateChange?.()
  await oldFooterSubmit()
  t.diagnostic(`旧成稿及保存区事件产生的发布写入=${writes().length}`)
  assert.equal(writes().length, 0)

  const confirm = previewSubmit()
  if (confirm) await Promise.all([confirm(), confirm()])
  else {
    close()
    await control('onSubmit')()
  }
  t.diagnostic(`成稿确认到发布点按=${confirm ? 1 : 2}，发布写入=${writes().length}，页面跳转=${h.navigations.length}`)
  assert.equal(writes().length, 1)
  assert.equal(writes()[0][1].momentDate, '2024-02-28')
  assert.equal(writes()[0][1].content, round254Body)
  assert.equal(writes()[0][1].requestId, 'round350-preview')
  assert.equal(h.uploads.length, round350Photos.length)
  assert.ok(confirm, '核对日期和照片后可在成稿内一次确认')
})

test('第469批 首页以无标签新稿两次选照片、改日期发布并从首页打开原文', async t => {
  const h = scenario(undefined, Date, { realCloudUrls: true })
  h.controls.makeCloudFileId = cloudPath => `cloud://fixture/${cloudPath}`
  h.controls.getTempFileURL = ({ fileList, success }) => success?.({ fileList: fileList.map(fileID => ({ fileID, tempFileURL: fileID })) })
  h.session.couple.startDate = '2020-01-01'
  const homeRoute = 'pages/home/home'
  const detailRoute = 'pages/moment-detail/moment-detail'
  const render = compileTemplates([homeRoute, composeRoute, detailRoute])
  const home = h.mount(homeRoute)
  const body = '合成日常：晚饭后散步，补两张照片。'
  const date = '2024-11-23'
  const id = 'round469-daily'
  let published
  h.controls.cloud = (action, payload) => {
    if (action === 'addMoment') {
      published = { ...payload, id, createdAt: Date.now(), authorRole: 'A', authorOpenid: h.session.openid }
      return { ok: true, data: published }
    }
    if (action === 'listMoments') return { ok: true, data: { items: published ? [published] : [], recentPreviewOrder: 'published' } }
    if (action === 'getMomentDetail' && payload.momentId === id) {
      return { ok: true, data: { moment: published, comments: { items: [], nextCursor: null },
        likes: { count: 0, likedByA: false, likedByB: false },
        neighbors: { prevId: null, nextId: null, index: 1, total: 1 } } }
    }
    return absent
  }
  h.controls.onNavigateTo = options => {
    options.success?.({})
    options.complete?.({ errMsg: 'navigateTo:ok' })
  }
  const dispatch = (page, binding, action, detail, match = () => true) => {
    const node = composeTreeNodes(render.get(page.route)(page.data)).find(candidate => candidate.attr?.[binding] === action && match(candidate.attr))
    assert.ok(node, `${page.route}: ${action}`)
    const dataset = Object.fromEntries(Object.entries(node.attr).filter(([key]) => key.startsWith('data-'))
      .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
    return page[action]({ currentTarget: { dataset }, detail })
  }
  h.controls.pages = [home]
  t.after(() => home.onUnload())
  await home.onLoad({})
  await home.onShow()
  assert.equal(home.data.recentLoaded, true, '首次加载确认为空后显示首稿入口')
  dispatch(home, 'bind:action', 'onTapCompose', undefined, attrs => attrs.actionText === '记第一条回忆')
  assert.equal(h.navigations.at(-1), `/${composeRoute}`)
  home.onHide()
  const page = await h.open()
  h.controls.pages.push(page)
  t.after(() => { if (!page.unloaded) page.onUnload() })
  dispatch(page, 'bindinput', 'onContentInput', { value: body })
  for (const photo of ['/daily-first.jpg', '/daily-extra.png']) {
    h.files.add(photo)
    dispatch(page, 'bindtap', 'onPickAlbum', undefined)
    const picker = h.mediaPicks.at(-1)
    const result = { errMsg: 'chooseMedia:ok', tempFiles: [{ fileType: 'image', tempFilePath: photo }] }
    picker.success(result)
    picker.complete(result)
    await page.draftSaveQueue
  }
  dispatch(page, 'bindtap', 'onOpenDraftPreview')
  dispatch(page, 'bindchange', 'onPickMomentDate', { value: date }, attr => attr['data-area'] === 'preview')
  assert.ok(composeNodeText(round350Preview(page)).includes(date))
  assert.equal(page.data.images.length, 2)
  const direct = !!compiledComposeAction(page, 'onSubmitDraftPreview')
  if (direct) await dispatch(page, 'bindtap', 'onSubmitDraftPreview')
  else {
    dispatch(page, 'bind:close', 'onCloseDraftPreview')
    await dispatch(page, 'bindtap', 'onSubmit')
  }
  assert.equal(h.calls.filter(([action]) => action === 'addMoment').length, 1)
  assert.equal(published.content, body)
  assert.equal(published.momentDate, date)
  assert.equal(published.tag, '')
  assert.deepEqual(Array.from(published.images), h.uploads.map(upload => upload.fileID))
  assert.equal(h.readDraft(), null)
  assert.equal(h.navigations.at(-1), '/pages/moments/moments')
  page.onHide()
  page.onUnload()
  h.controls.pages.pop()
  await home.onShow()
  assert.equal(home.data.recent[0]?.id, id)
  assert.equal(home.data.recent[0].date, date)
  assert.equal(home.data.recent[0].mediaTag, '2图')
  dispatch(home, 'catchtap', 'onTapMoment', undefined, attr => attr['data-id'] === id)
  assert.equal(h.navigations.at(-1), `/${detailRoute}?id=${id}`)
  home.onHide()
  const detail = h.mount(detailRoute)
  h.controls.pages.push(detail)
  await detail.onLoad({ id })
  await detail.onShow()
  assert.equal(detail.data.loadError, '', JSON.stringify(h.calls.map(([action]) => action)))
  assert.equal(detail.data.item?.content, body)
  assert.ok(composeNodeText(render.get(detailRoute)(detail.data)).includes(body))
  t.diagnostic(`成稿确认到发布点按=${direct ? 1 : 2}，首页卡片到原文点按=1，导向=${h.navigations.join(' → ')}`)
})

test('第469批 打开成稿后跳过旧保存区快捷日期事件', async t => {
  const { h, page } = await openRound350Draft()
  t.after(() => { if (!page.unloaded) page.onUnload() })
  const tap = action => captureMediaAction(page, ['', 'bindtap', action, {}])
  const editor = editorDatePicker(page)
  tap('onOpenDraftPreview')()
  dispatchDate(page, editor, page.data.maxMomentDate)
  const dateChanges = Number(page.data.momentDate !== round350Date)
  t.diagnostic(`旧保存区入口造成的日期变化=${dateChanges}`)
  assert.equal(dateChanges, 0)
  assert.equal(h.calls.length, 0)
  captureDraftPreviewClose(page)()
  dispatchDate(page, editorDatePicker(page), page.data.maxMomentDate)
  assert.equal(page.data.momentDate, page.data.maxMomentDate)
})

test('第393轮 保存区选择器的旧回执不会覆盖刚用快捷入口确定的日期', async t => {
  const { h, page } = await openRound350Draft()
  const footer = editorDatePicker(page)
  assert.ok(footer)
  const dispatch = (control, value) => page[control.attr.bindchange]({ detail: { value }, currentTarget: {
    dataset: Object.fromEntries(Object.entries(control.attr).filter(([key]) => key.startsWith('data-'))
      .map(([key, entry]) => [key.slice(5), entry])),
  } })
  dispatchDate(page, footer, page.data.maxMomentDate)
  const today = page.data.maxMomentDate
  assert.equal(page.data.momentDate, today)
  dispatch(footer, '2024-02-27')
  t.diagnostic(`旧选择器覆盖新日期=${Number(page.data.momentDate !== today)}`)
  assert.equal(page.data.momentDate, today)
  dispatch(editorDatePicker(page), '2024-02-28')
  assert.equal(page.data.momentDate, '2024-02-28')
  page.onHide()
  await page.draftSaveQueue
  assert.equal(h.readDraft().momentDate, '2024-02-28')
  assert.equal(h.readDraft().content, round254Body)
  assert.equal(h.calls.length, 0)
})

const round350ReadOnly = { jumps: 0, navigations: 0, cloudCalls: 0, uploads: 0, draftWrites: 0 }

test('第350轮 同一长图文成稿在保存区核对四项，收起及回编辑后重开无写入', async t => {
  const { h, page } = await openRound350Draft()
  const before = h.readDraft()
  const initial = structuredClone(page.data)
  const requestId = page.requestId
  const open = () => captureMediaAction(page, ['', 'bindtap', 'onOpenDraftPreview', {}])()
  const close = edit => captureDraftPreviewClose(page, edit)()
  const checkInitial = () => assertRound350Preview(page, {
    date: round350Date, body: round254Body, tag: '日常', cover: round350Photos[0],
  })

  const measureReview = observeRound350Draft(h, page)
  open()
  checkInitial()
  const review = await measureReview()
  assert.deepEqual(review, round350ReadOnly)
  t.diagnostic(`同一 35 行正文、3 张照片，日期 0／正文 0／标签 0／封面 0：${JSON.stringify(review)}`)

  const measureClose = observeRound350Draft(h, page)
  close(undefined)
  assert.equal(round350Preview(page), undefined)
  assert.deepEqual(structuredClone({ ...page.data, datePickerRevision: initial.datePickerRevision,
    draftPreviewRevision: initial.draftPreviewRevision }), initial)
  assert.ok(compiledComposeAction(page, 'onSubmit'), '收起后回到原保存区')
  const collapse = await measureClose()
  assert.deepEqual(collapse, round350ReadOnly)

  const measureReturn = observeRound350Draft(h, page)
  open()
  checkInitial()
  close(true)
  assert.equal(round350Preview(page), undefined)
  assert.deepEqual(structuredClone({ ...page.data, datePickerRevision: initial.datePickerRevision,
    draftPreviewRevision: initial.draftPreviewRevision }), initial)
  const returning = await measureReturn()
  assert.deepEqual(returning, { ...round350ReadOnly, jumps: 1 })
  assert.deepEqual(h.pageScrolls.map(scroll => scroll.selector), ['#compose-draft-content'])
  assert.equal(compiledComposeAction(page, 'onContentInput', undefined, 'bindinput').attr.focus, false)
  assert.deepEqual(h.readDraft(), before)
  assert.equal(page.requestId, requestId)
  assert.deepEqual(Array.from(page.data.images), round350Photos)
  t.diagnostic(`收起：${JSON.stringify(collapse)}；回编辑：${JSON.stringify(returning)}`)

  const measureEdits = observeRound350Draft(h, page)
  const editedBody = `${round254Body}\n回到编辑后补记的第 36 行`
  round254Input(page, editedBody)
  captureMediaAction(page, ['', 'bindchange', 'onPickMomentDate', {}])({ detail: { value: '2024-02-28' } })
  captureMediaAction(page, ['', 'bindtap', 'onPickTag', { key: 'travel' }])()
  openPhotoTools(page)
  captureMediaAction(page, ['', 'catchtap', 'onSetImageCover', { index: 2, src: round350Photos[2] }])()
  const editedOrder = [round350Photos[2], ...round350Photos.slice(0, 2)]
  const edits = await measureEdits()
  assert.ok(edits.draftWrites > 0, '主动编辑仍走既有草稿保存')
  assert.deepEqual({ ...edits, draftWrites: 0 }, round350ReadOnly)
  const edited = h.readDraft()
  assert.equal(edited.content, editedBody)
  assert.equal(edited.momentDate, '2024-02-28')
  assert.equal(edited.tagSelected, 'travel')
  assert.deepEqual(edited.images, editedOrder)
  assert.equal(edited.requestId, requestId)

  const measureReopen = observeRound350Draft(h, page)
  open()
  assertRound350Preview(page, { date: '2024-02-28', body: editedBody, tag: '旅行', cover: editedOrder[0] })
  close(undefined)
  assert.deepEqual(Array.from(page.data.images), editedOrder)
  assert.deepEqual(h.readDraft(), edited)
  assert.equal(page.requestId, requestId)
  const reopen = await measureReopen()
  assert.deepEqual(reopen, round350ReadOnly)
  t.diagnostic(`主动编辑：${JSON.stringify(edits)}；更新后重开收起：${JSON.stringify(reopen)}`)
})

test('第350轮 原回忆可预览无标签或无封面，空白新稿和待确认草稿不开放成稿预览', async () => {
  const h = scenario()
  const fresh = await h.open()
  assert.equal(compiledComposeAction(fresh, 'onOpenDraftPreview'), undefined)

  const original = { id: 'round350-existing', authorRole: 'A', content: '原回忆正文', images: [], videos: [], momentDate: round350Date }
  h.controls.cloud = action => action === 'getMoment' ? { ok: true, data: original } : absent
  const page = await h.open({ id: original.id })
  const open = captureMediaAction(page, ['', 'bindtap', 'onOpenDraftPreview', {}])
  const measure = observeRound350Draft(h, page)
  open()
  assertRound350Preview(page, { date: round350Date, body: original.content, tag: '无标签' })
  captureDraftPreviewClose(page)()
  assert.ok(compiledComposeAction(page, 'onSubmit'))
  for (const state of [{ pendingResult: true }, { posting: true }, { editConflict: true }, { draftExitNavigating: true }]) {
    const initial = structuredClone(page.data)
    page.setData(state)
    assert.equal(compiledComposeAction(page, 'onOpenDraftPreview'), undefined)
    open()
    assert.equal(page.data.draftPreviewOpen, false)
    page.setData(initial)
  }
  assert.deepEqual(await measure(), round350ReadOnly)
})

test('第350轮 无正文的成稿预览沿用照片、实况、视频的封面顺序', async () => {
  for (const [images, livePhotos, cover] of [
    [mediaDraft.images, mediaDraft.livePhotos, mediaDraft.images[0]],
    [[], mediaDraft.livePhotos, mediaDraft.livePhotos[0].cover],
    [[], [], mediaDraft.videoCover],
  ]) {
    const h = scenario()
    for (const file of [...images, ...livePhotos.flatMap(item => [item.cover, item.video]), mediaDraft.video, mediaDraft.videoCover]) {
      h.files.add(file)
    }
    await h.saveDraft({ requestId: 'round21-media', content: '', tagSelected: 'daily', momentDate: round350Date,
      location: '', locationFull: null, ...mediaDraft, images, livePhotos, voice: null })
    const page = await h.open()
    const before = h.readDraft()
    const measure = observeRound350Draft(h, page)
    captureMediaAction(page, ['', 'bindtap', 'onOpenDraftPreview', {}])()
    assertRound350Preview(page, { date: round350Date, body: '', tag: '日常', cover })
    captureDraftPreviewClose(page)()
    assert.deepEqual(await measure(), round350ReadOnly)
    assert.deepEqual(h.readDraft(), before)
  }
})

for (const [label, rawBody, publishedBody] of [
  ['首尾空白', '\n　合成回忆\n  保留行内缩进\n\t', '合成回忆\n  保留行内缩进'],
  ['纯空白', '\n　\t ', ''],
]) {
  test(`第373轮 成稿按保存口径显示正文（${label}），回编辑保留原文`, async () => {
    const { h, page } = await openRound350Draft()
    round254Input(page, rawBody)
    page.onHide()
    await page.draftSaveQueue
    await page.onShow()
    const before = h.readDraft()
    assert.equal(before.content, rawBody)
    const measure = observeRound350Draft(h, page)

    captureMediaAction(page, ['', 'bindtap', 'onOpenDraftPreview', {}])()
    assertRound350Preview(page, {
      date: round350Date, body: publishedBody, tag: '日常', cover: round350Photos[0],
    })
    captureMediaAction(page, ['', 'bindtap', 'onCloseDraftPreview', { edit: true }])()
    assert.equal(round350Preview(page), undefined)
    assert.deepEqual(h.pageScrolls.map(scroll => scroll.selector), ['#compose-draft-content'])
    assert.equal(compiledComposeAction(page, 'onContentInput', undefined, 'bindinput').attr.value, rawBody)
    assert.deepEqual(h.readDraft(), before)
    assert.deepEqual(await measure(), { ...round350ReadOnly, jumps: 1 })
  })
}

test('日期行保留原日期，在待确认、保存中和单日范围时锁定选择', async () => {
  const h = scenario()
  const page = await h.open()
  const picker = editorDatePicker(page)
  assert.ok(picker)
  for (const state of [{ pendingResult: true }, { posting: true }, { existingMomentId: 'known' },
    { draftExitNavigating: true }, { minMomentDate: page.data.maxMomentDate }]) {
    const rendered = { data: { ...page.data, ...state } }
    assert.equal(editorDatePicker(rendered), undefined, JSON.stringify(state))
    assert.equal(compiledComposeAction(rendered, 'onPickMomentDate', undefined, 'bindchange').attr.disabled, true)
  }
})

for (const [usageVersion, loseReply] of [[4, false], [4, true], [3, false], [3, true]]) test(`T3:B1 author appends a photo and keeps ID/comments (${loseReply ? 'lost reply and restart' : 'normal reply'}, usage v${usageVersion})`, async () => {
  const { loadCloud, post } = require('./verify-map-boundaries.cjs')
  const detailRoute = 'pages/moment-detail/moment-detail', composeRoute = 'pages/compose/compose'
  const render = compileTemplates([detailRoute, composeRoute])
  const nodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : []
  const binding = (page, handler) => nodes(render.get(page.route)(page.data)).find(node => node.attr?.bindtap === handler)
  const tap = (page, handler, dataset = {}) => {
    const target = binding(page, handler)
    assert.ok(target, handler)
    const { 'data-moment-id': momentId, 'data-moment-revision': momentRevision } = target.attr
    return page[target.attr.bindtap]({ currentTarget: { dataset: { momentId, momentRevision, ...dataset } } })
  }
  const originalPhoto = 'cloud://fixture/moments/space/images/old.jpg'
  const momentId = 'original-moment'
  const records = [post(momentId, 31, 121, { authorRole: 'A', content: '原回忆正文', images: [originalPhoto], imagePreviews: [], mediaBytes: 100, mediaItems: 1 })]
  const comments = [{ _id: 'existing-comment', coupleId: 'space', momentId, content: '保留原评论', authorRole: 'B', createdAt: 40 }]
  const measured = []
  const cloud = loadCloud(records, comments, {
    usageVersion, usage: { momentCount: 1, mediaItems: 1, storageBytes: 100 },
    sign: async ({ fileList }) => ({ fileList: fileList.map(fileID => ({ fileID, tempFileURL: fileID })) }),
    measureFile: url => { measured.push(url); return url === originalPhoto ? 100 : 17 },
  })
  const h = scenario(undefined, Date, { realCloudUrls: true })
  h.session.openid = 'owner'
  h.session.couple.startDate = '2020-01-01'
  h.controls.cloud = async (action, payload) => {
    const result = await cloud.invoke(action, payload)
    if (loseReply && action === 'compareAndUpdateMomentFields' && result.ok) throw new Error('合成编辑回包丢失')
    return result
  }
  h.controls.makeCloudFileId = path => `cloud://fixture/${path}`
  h.controls.getTempFileURL = ({ fileList, success }) => success?.({ fileList: fileList.map(fileID => ({ fileID, tempFileURL: fileID })) })
  const detail = h.mount(detailRoute)
  h.controls.pages = [detail]
  await detail.onLoad({ id: momentId })
  await detail.onShow()
  assert.equal(binding(detail, 'onTapEdit'), undefined)
  tap(detail, 'onToggleMore')
  tap(detail, 'onTapEdit', { momentId })
  const navigation = new URL(h.navigations.at(-1), 'https://fixture.test')
  assert.equal(navigation.pathname, `/${composeRoute}`)
  detail.onHide()
  const form = await h.open(Object.fromEntries(navigation.searchParams))
  assert.deepEqual([...form.data.images], [originalPhoto])
  await tap(form, 'onAppendPhotos')
  const pick = h.mediaPicks.at(-1)
  assert.deepEqual([...pick.mediaType], ['image'])
  pick.success({ tempFiles: [{ fileType: 'image', tempFilePath: '/image.jpg' }] })
  await form.draftSaveQueue
  assert.equal(h.readDraft(momentId).editImages[0], originalPhoto)
  assert.match(h.readDraft(momentId).editImages[1], /^\/data\/ours-draft-/)
  await tap(form, 'onSubmit')
  if (loseReply) {
    assert.equal(form.data.saved, false)
    const local = h.readDraft(momentId).editImages[1]
    form.onUnload()
    await form.draftSaveQueue
    h.files.delete(local)
    h.files.delete('/image.jpg')
    const restarted = h.restart()
    restarted.session.openid = 'owner'
    restarted.session.couple.startDate = '2020-01-01'
    restarted.controls.cloud = (action, payload) => cloud.invoke(action, payload)
    const recovered = await restarted.open({ id: momentId })
    assert.deepEqual([...recovered.data.images], [originalPhoto, h.uploads[0].fileID])
    assert.equal(recovered.data.missingDraftMedia, false)
    await tap(recovered, 'onSubmit')
    assert.equal(recovered.data.saved, true, recovered.data.uploadFailure)
    assert.equal(restarted.uploads.length, 0)
    assert.equal(restarted.calls.filter(([action]) => action === 'compareAndUpdateMomentFields').length, 0)
  } else assert.equal(form.data.saved, true, form.data.uploadFailure)
  assert.equal(records.length, 1)
  assert.equal(records[0]._id, momentId)
  assert.deepEqual(records[0].images, [originalPhoto, h.uploads[0].fileID])
  if (usageVersion === 4) {
    assert.deepEqual(measured, [h.uploads[0].fileID], 'known old media does not have to be re-measured for an append')
  } else {
    assert.deepEqual(measured, [originalPhoto, h.uploads[0].fileID], 'v3 迁移时旧图与新增图应各探测一次')
  }
  assert.equal(records[0].mediaBytes, 117)
  assert.equal(records[0].mediaItems, 2)
  assert.deepEqual((await cloud.call('listComments', { momentId })).map(({ id, content }) => [id, content]),
    [['existing-comment', '保留原评论']])
  assert.equal(h.calls.filter(([action]) => action === 'addMoment').length, 0)
  const oldSource = require('node:child_process').execFileSync('git', ['show',
    `${process.env.OURS_PREVIOUS_CLOUD_REF || '9f75610'}:cloudfunctions/ours/index.js`], { encoding: 'utf8' })
  const old = loadCloud([post(momentId, 31, 121, { authorRole: 'A', images: [originalPhoto] })], [], { sourceText: oldSource })
  const response = await old.invoke('compareAndUpdateMomentFields', { momentId, images: records[0].images,
    baseline: { fields: { images: [originalPhoto] } } })
  assert.equal(response.ok, false, 'older cloud must not silently claim it appended the file')
  detail.onUnload()
})

for (const mode of ['video-middle', 'video-first', 'voice-summary']) test(`Q1 legacy media ${mode}: detail opens compiled compose`, async t => {
  const { loadCloud, post } = require('./verify-map-boundaries.cjs')
  const detailRoute = 'pages/moment-detail/moment-detail'
  const render = compileTemplates([detailRoute, composeRoute])
  const tree = page => composeTreeNodes(render.get(page.route)(page.data))
  const find = (page, handler, predicate = () => true) => tree(page).find(node => node.attr?.bindtap === handler && predicate(node.attr))
  const fire = (page, node) => {
    assert.ok(node)
    const dataset = Object.fromEntries(Object.entries(node.attr).filter(([key]) => key.startsWith('data-'))
      .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, char) => char.toUpperCase()), value]))
    return page[node.attr.bindtap]({ currentTarget: { dataset } })
  }
  const prefix = 'cloud://fixture/moments/space/'
  const videos = [1, 2, 3].map(n => `${prefix}videos/legacy-${n}.mp4`)
  const videoCover = `${prefix}images/legacy-cover.jpg`
  const voices = [5, 13].map(duration => ({ fileID: `${prefix}voices/legacy-${duration}.mp3`, duration }))
  const momentId = 'q1-legacy-media'
  const records = [post(momentId, 31, 121, { authorRole: 'A', content: '原回忆正文', images: [],
    videos, videoCover, voices, mediaBytes: 102, mediaItems: 6, editVersions: { videoMedia: 'video-v0' } })]
  const sign = ({ fileList }) => ({ fileList: fileList.map(fileID => ({ fileID, status: 0, tempFileURL: fileID })) })
  const cloud = loadCloud(records, [], { sign: async options => sign(options), measureFile: () => 17 })
  const connect = h => {
    h.session.openid = 'owner'
    h.session.couple.startDate = '2020-01-01'
    h.controls.getTempFileURL = async options => sign(options)
    h.controls.cloud = (action, payload) => cloud.invoke(action, payload)
    return h
  }
  const h = connect(scenario(undefined, Date, { realCloudUrls: true }))
  const detail = h.mount(detailRoute)
  h.controls.pages = [detail]
  t.after(() => detail.onUnload())
  await detail.onLoad({ id: momentId })
  await detail.onShow()
  await fire(detail, find(detail, 'onToggleMore'))
  await fire(detail, find(detail, 'onTapEdit'))
  const url = new URL(h.navigations.at(-1), 'https://fixture.test')
  assert.equal(url.pathname, `/${composeRoute}`)
  detail.onHide()
  const form = await h.open(Object.fromEntries(url.searchParams))
  const players = page => tree(page).filter(node => node.tag === 'wx-video')
  assert.deepEqual(players(form).map(node => node.attr.src), videos)
  assert.equal(players(form)[0].attr.poster, videoCover)
  assert.equal(find(form, 'onPickVideo'), undefined)
  if (mode === 'voice-summary') {
    await fire(form, find(form, 'onOpenDraftPreview'))
    const summary = find(form, 'onViewDraftAttachments', attr => attr['data-attachment'] === 'voice')
    assert.equal(composeNodeText(summary), '2 段录音 · 18 秒 ›')
    await fire(form, summary)
    assert.equal(h.pageScrolls.at(-1).selector, '#compose-draft-voice')
    for (const [index, { fileID }] of voices.entries()) {
      await fire(form, find(form, 'onToggleVoicePreview', attr => Number(attr['data-voice-index']) === index))
      assert.equal(h.controls.playedAudio, fileID)
      assert.equal(form.data.voicePreviewIndex, index)
    }
    await fire(form, find(form, 'onSubmit'))
    assert.equal(form.data.saved, true)
    assert.equal(h.calls.some(([action]) => action.startsWith('compareAnd')), false)
    assert.deepEqual(records[0].videos, videos)
    assert.deepEqual(records[0].voices, voices)
    form.onUnload()
    return
  }
  const index = mode === 'video-first' ? 0 : 1
  const control = find(form, 'onRemoveEditVideo', attr => Number(attr['data-index']) === index)
  assert.match(composeNodeText(control), new RegExp(`移除第 ${index + 1} 段视频`))
  const cancel = fire(form, control)
  h.modals.at(-1).success({ confirm: false })
  await cancel
  assert.deepEqual(players(form).map(node => node.attr.src), videos)
  assert.equal(h.readDraft(momentId), null)
  const remove = fire(form, control)
  h.modals.at(-1).success({ confirm: true })
  await remove
  await fire(form, control)
  const remaining = videos.filter((_, i) => i !== index)
  const cover = index === 0 ? '' : videoCover
  assert.deepEqual(players(form).map(node => node.attr.src), remaining)
  assert.equal(players(form)[0].attr.poster || '', cover)
  assert.deepEqual(records[0].videos, videos)
  await form.saveDraft(true)
  await form.draftSaveQueue
  assert.deepEqual(structuredClone(h.readDraft(momentId).editVideo), { videos: remaining, videoCover: cover })
  form.onUnload()
  await form.draftSaveQueue
  const restarted = connect(h.restart())
  const reopened = await restarted.open({ id: momentId })
  assert.deepEqual(players(reopened).map(node => node.attr.src), remaining)
  await fire(reopened, find(reopened, 'onSubmit'))
  assert.equal(reopened.data.saved, true, reopened.data.uploadFailure)
  const compare = restarted.calls.find(([action]) => action === 'compareAndUpdateMomentFields')[1]
  assert.deepEqual(structuredClone(compare.baseline.fields.videoMedia), { videos, videoCover })
  assert.deepEqual(structuredClone(compare.videoMedia), { videos: remaining, videoCover: cover })
  assert.deepEqual(records[0].videos, remaining)
  assert.equal(records[0].videoCover, cover)
  assert.deepEqual(records[0].voices, voices)
  assert.equal(restarted.uploads.length, 0)
  reopened.onUnload()
})

for (const mode of ['live', 'voice', 'voice-only', 'old-cloud', 'conflict', 'lost-reply', 'partial-reply']) test(`record-attachments ${mode}: compiled edit preserves original record and other attachments`, async () => {
  const { loadCloud, post } = require('./verify-map-boundaries.cjs')
  const detailRoute = 'pages/moment-detail/moment-detail', composeRoute = 'pages/compose/compose'
  const render = compileTemplates([detailRoute, composeRoute])
  const nodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : []
  const binding = (page, handler, index) => nodes(render.get(page.route)(page.data)).find(node =>
    node.attr?.bindtap === handler && (index === undefined || Number(node.attr['data-index']) === index))
  const fire = (page, node) => {
    assert.ok(node)
    const dataset = Object.fromEntries(Object.entries(node.attr).filter(([key]) => key.startsWith('data-'))
      .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, char) => char.toUpperCase()), value]))
    return page[node.attr.bindtap]({ currentTarget: { dataset } })
  }
  const prefix = 'cloud://fixture/moments/space/'
  const photo = prefix + 'images/photo.jpg'
  const live = n => ({ cover: prefix + `images/live-${n}.jpg`, video: prefix + `videos/live-${n}.mp4`, duration: n + 1 })
  const voice = n => ({ fileID: prefix + `voices/voice-${n}.mp3`, duration: n + 4 })
  const momentId = 'record-removals', caption = '保留原文'
  const voiceOnly = mode === 'voice-only'
  const photos = voiceOnly ? [] : [photo]
  const first = voiceOnly ? [] : [live(1), live(2)]
  const voices = [voice(1), voice(2)]
  const records = [post(momentId, 31, 121, { authorRole: 'A', content: caption, images: photos,
    livePhotos: first, voices, mediaBytes: 120, mediaItems: voiceOnly ? 2 : 7, editVersions: { livePhotos: 'l0', voices: 'v0' } })]
  const comments = [{ _id: 'retained-comment', coupleId: 'space', momentId, content: '保留评论', authorRole: 'B', createdAt: 1 }]
  const cloud = loadCloud(records, comments, {
    sign: async ({ fileList }) => ({ fileList: fileList.map(fileID => ({ fileID, tempFileURL: fileID })) }),
    measureFile: () => 17,
  })
  const action = 'compareAndRemoveMomentAttachments'
  const omitAction = fs.readFileSync(path.join(root, '../cloudfunctions/ours/index.js'), 'utf8')
    .replace(/      case 'compareAndRemoveMomentAttachments':[^]*?        break\r?\n/, '')
  const oldRecords = [structuredClone(records[0])]
  const old = mode === 'old-cloud' ? loadCloud(oldRecords, comments, { sourceText: omitAction }) : null
  const h = scenario(undefined, Date, { realCloudUrls: true })
  const connect = (runtime, service = cloud, reply = '') => {
    runtime.session.openid = 'owner'
    runtime.session.couple.startDate = '2020-01-01'
    runtime.controls.getTempFileURL = ({ fileList, success }) => success?.({ fileList: fileList.map(fileID => ({ fileID, tempFileURL: fileID })) })
    runtime.controls.cloud = async (name, payload) => {
      const result = await service.invoke(name, payload)
      if (reply === 'lost-reply' && name === action && result.ok) throw new Error('编辑回包丢失')
      if (reply === 'partial-reply' && name === action && result.ok) {
        const { voices, ...partial } = result.data
        return { ...result, data: partial }
      }
      return result
    }
  }
  connect(h, old || cloud, mode)
  const detail = h.mount(detailRoute)
  h.controls.pages = [detail]
  await detail.onLoad({ id: momentId })
  await detail.onShow()
  assert.equal(binding(detail, 'onTapEdit'), undefined)
  await fire(detail, binding(detail, 'onToggleMore'))
  await fire(detail, binding(detail, 'onTapEdit'))
  const url = new URL(h.navigations.at(-1), 'https://fixture.test')
  assert.equal(url.pathname, `/${composeRoute}`)
  detail.onHide()
  const form = await h.open(Object.fromEntries(url.searchParams))
  const checkAttachments = (photos, livePhotos, expectedVoices) => {
    const frame = nodes(render.get(composeRoute)(form.data))
    assert.equal(frame.some(node => node.attr?.bindtap === 'onViewDraftAttachments'), false)
    assert.equal(frame.filter(node => node.tag === 'wx-image' && node.attr.class !== 'compose-live-fallback').length, photos)
    assert.equal(frame.filter(node => node.tag === 'wx-live-photo').length, livePhotos)
    assert.equal(frame.filter(node => node.attr?.class === 'compose-live-fallback').length, livePhotos)
    const target = frame.find(node => node.attr?.id === 'compose-draft-voice')
    assert.deepEqual(nodes(target).filter(node => node.attr?.bindtap === 'onToggleVoicePreview')
      .map(node => node.attr['data-attachment-id']), expectedVoices.map(item => item.fileID))
  }
  checkAttachments(voiceOnly ? 0 : 1, voiceOnly ? 0 : 2, voices)
  const isVoice = ['voice', 'voice-only', 'lost-reply', 'partial-reply'].includes(mode)
  const handler = isVoice ? 'onRemoveEditVoice' : 'onRemoveEditLivePhoto'
  const clicked = binding(form, handler, 1)
  const cancelled = fire(form, clicked)
  h.modals.at(-1).success({ confirm: false })
  await cancelled
  assert.equal(form.data.livePhotos.length, first.length)
  assert.equal(form.data.editVoices.length, 2)
  assert.equal(h.calls.filter(([name]) => name === action).length, 0)
  assert.equal(h.readDraft(momentId), null)
  const confirmed = fire(form, clicked)
  h.modals.at(-1).success({ confirm: true })
  await confirmed
  const draftBeforeSend = () => h.readDraft(momentId)
  assert.equal(form.data.livePhotos.length, isVoice ? first.length : 1)
  assert.equal(form.data.editVoices.length, isVoice ? 1 : 2)
  checkAttachments(voiceOnly ? 0 : 1, voiceOnly ? 0 : isVoice ? 2 : 1, isVoice ? [voices[0]] : voices)
  await fire(form, clicked) // a queued event for the removed row does not remove any other attachment
  if (mode === 'conflict') {
    records[0].livePhotos = [...first, live(3)]
    records[0].editVersions.livePhotos = 'other-end'
  }
  await fire(form, binding(form, 'onSubmit'))
  const writes = h.calls.filter(([name]) => name === action)
  assert.equal(writes[0][1].momentId, momentId)
  const { livePhotos, voices: sentVoices, baseline } = writes[0][1]
  const normalized = value => structuredClone(value)
  assert.deepEqual(normalized(isVoice ? sentVoices : livePhotos), (isVoice ? voices : first).slice(0, 1))
  assert.equal(baseline.versions[isVoice ? 'voices' : 'livePhotos'], isVoice ? 'v0' : 'l0')
  assert.equal(isVoice ? livePhotos : sentVoices, undefined)
  assert.equal(h.calls.some(([name]) => ['addMoment', 'updateMomentFields', 'compareAndUpdateMomentFields'].includes(name)), false)
  if (mode === 'old-cloud') {
    assert.match(form.data.uploadFailure, /暂不支持.*草稿已保留/)
    assert.deepEqual(oldRecords[0].livePhotos, first)
    const retained = draftBeforeSend()
    assert.deepEqual(structuredClone(retained.editBase.editLivePhotos), first)
    assert.deepEqual(structuredClone(retained.editLivePhotos), [first[0]])
    assert.deepEqual(structuredClone(retained.livePhotos), [{ ...first[0], id: 'existing-0' }])
    assert.deepEqual(structuredClone(retained.voice), { path: voices[0].fileID, duration: voices[0].duration })
    const reopened = h.restart()
    connect(reopened)
    const restored = await reopened.open({ id: momentId })
    assert.equal(restored.data.livePhotos.length, 1)
    await fire(restored, binding(restored, 'onSubmit'))
    assert.equal(restored.data.saved, true, restored.data.uploadFailure)
  } else if (mode === 'conflict') {
    assert.equal(form.data.editConflict, true)
    assert.equal(form.data.saved, false)
    assert.ok(draftBeforeSend())
    assert.deepEqual(records[0].livePhotos, [...first, live(3)])
    const inspect = fire(form, binding(form, 'onSubmit'))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(h.modals.at(-1).title, '核对实况照片')
    h.modals.at(-1).success({ confirm: true })
    await inspect
    assert.deepEqual([...form.data.livePhotos.map(x => x.video)], [first[0].video, live(3).video])
    await fire(form, binding(form, 'onSubmit'))
    assert.equal(form.data.saved, true, form.data.uploadFailure)
  } else if (mode === 'lost-reply' || mode === 'partial-reply') {
    assert.equal(form.data.saved, false)
    assert.equal(writes.length, mode === 'lost-reply' ? 2 : 1)
    if (mode === 'partial-reply') assert.match(form.data.uploadFailure, /附件移除结果未确认/)
    assert.ok(draftBeforeSend())
    const reopened = h.restart()
    connect(reopened)
    const restored = await reopened.open({ id: momentId })
    assert.equal(restored.data.editVoices.length, 1)
    await fire(restored, binding(restored, 'onSubmit'))
    assert.equal(restored.data.saved, true, restored.data.uploadFailure)
    assert.equal(reopened.calls.filter(([name]) => name === action).length, 0)
    assert.equal(reopened.readDraft(momentId), null)
  } else {
    assert.equal(form.data.saved, true, form.data.uploadFailure)
    assert.equal(draftBeforeSend(), null)
  }
  const saved = await cloud.call('getMoment', { momentId })
  assert.equal(saved.id, momentId)
  assert.deepEqual(saved.images, photos)
  assert.deepEqual(saved.livePhotos, mode === 'conflict' ? [first[0], live(3)] : isVoice ? first : [first[0]])
  assert.deepEqual(saved.voices, isVoice ? [voices[0]] : voices)
  assert.deepEqual((await cloud.call('listComments', { momentId })).map(x => x.id), ['retained-comment'])
  assert.equal(h.uploads.length, 0)
  detail.onUnload()
})
