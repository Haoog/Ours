const assert = require('assert')
const fs = require('fs')
const vm = require('vm')
const ts = require('../node_modules/typescript')

function compile(path, context) {
  const source = ts.transpileModule(fs.readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText
  vm.runInNewContext(source, context)
}
const live = {}
compile('miniprogram/pages/compose/live-photo-util.ts', { exports: live })

function tapUploadCancel(page) {
  page.onCancelUpload({ currentTarget: { dataset: { attempt: page.data.uploadAttempt } } })
}

async function main() {
  let page, picker, modal, failSave = false, addCalls = 0
  const saved = [], toasts = []
  const session = { status: 'ready', coupleId: 'space', role: 'A', openid: 'user' }
  const wx = {
    chooseMedia: options => { picker = options },
    showModal: options => { modal = options },
    showToast: options => { toasts.push(options.title) },
    switchTab() {},
  }
  const modules = {
    './live-photo-util': live,
    '../../services/store': { getCouple: () => ({ quota: { maxMediaPerMoment: 12, maxMediaItems: 100 }, usage: { mediaItems: 0 } }),
    },
    './compose-store': { addMoment: async () => { addCalls++ },
    },
    '../../services/session': {
      getSession: () => session, syncSession: async () => session,
      captureCoupleWriteSession: () => ({ getCurrent: () => session }),
    },
    '../../services/compose-draft': {
      observeComposeDraftSession: () => () => {},
      listAdditionalComposeDrafts: () => [],
      waitForComposeDraftSave: async () => {},
      readComposeDraft: () => null,
      async saveComposeDraft(draft) {
        if (failSave) throw new Error('磁盘已满')
        saved.push(draft)
        return { draft, missingMedia: false, temporaryMedia: false, isCurrent: () => true }
      },
      clearComposeDraft() {},
    },
    './compose-draft-writer': {
      newPublishId: () => 'test',
      async saveComposeDraft(draft) {
        if (failSave) throw new Error('磁盘已满')
        saved.push(draft)
        return { draft, missingMedia: false, temporaryMedia: false, isCurrent: () => true }
      },
      clearComposeDraft() {},
      hasLegacyComposeDraft: () => false,
      hasUnavailableComposeDraftMedia: () => false,
      importLegacyComposeDraft: () => null,
      captureLateComposeVoice() {},
      protectComposePublishRequest: () => () => {},
      queueUnchangedComposeDraftRemoval: () => {},
      recoverComposeDraftPhoto: (_id, source) => source,
    },
    '../../services/date': { todayKey: () => '2026-01-01' },
    '../../services/theme': { getThemeStyle: () => '' },
  }
  const fallback = new Proxy({}, { get: () => () => undefined })
  compile('miniprogram/pages/compose/compose.ts', {
    exports: {}, require: id => modules[id] || fallback, Page: value => { page = value }, wx,
    console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, Date, Math, Number, Error,
  })
  function fresh() {
    page.data = { ...page.data, content: '', images: [], livePhotos: [], video: '', videoCover: '', voice: null, editing: false,
      pendingResult: false, publishCorrection: false, existingMomentId: '', saved: false, returning: false, returnFailed: false,
      missingDraftMedia: false, draftSaveStatus: '' }
    page.clearReturnTimer()
    page.requestId = 'test'; page.editId = ''; page.skipDraftSaveOnUnload = false; page.draftIdentity = { ...session }
    page.restoredDraftRequestId = ''
    page.pageHidden = false; page.pendingMediaReceipts = []; page.trustedUploadReceipts = []
    page.draftSaveQueue = Promise.resolve()
    page.setData = values => Object.assign(page.data, values)
    saved.length = 0; toasts.length = 0; picker = null; modal = null; failSave = false; addCalls = 0
    page.data.posting = false; page.data.canPost = true; page.data.uploadProgress = 0
  }
  const video = (duration, thumb = '/cover.jpg') => ({ fileType: 'video', tempFilePath: '/movie.mp4', thumbTempFilePath: thumb, duration })
  for (const duration of [0, 3, 4.5, 4.6, 120]) {
    fresh(); page.onPickVideo(); picker.success({ tempFiles: [video(duration)] })
    assert.equal(page.data.video, '/movie.mp4'); assert.equal(page.data.livePhotos.length, 0)
    assert.equal(page.data.mediaRemaining, 10); assert.equal(page.data.canPost, true)
    await page.draftSaveQueue; assert.equal(saved.at(-1).video, '/movie.mp4')
  }
  fresh(); page.onPickAlbum(); picker.success({ tempFiles: [{ fileType: 'image', tempFilePath: '/photo.jpg' }, video(3), video(90)] })
  assert.equal(page.data.images.length, 1); assert.equal(page.data.video, '/movie.mp4'); assert.equal(page.data.livePhotos.length, 0)
  assert.equal(page.data.mediaRemaining, 9); await page.draftSaveQueue; assert.equal(saved.at(-1).images[0], '/photo.jpg')
  page.onPickAlbum()
  assert.deepEqual(Array.from(picker.mediaType), ['image'], 'An existing video leaves only photos available in the album')
  picker.fail({ errMsg: 'chooseMedia:fail cancel' })
  page.onRemoveVideo({ currentTarget: { dataset: { src: page.data.video } } })
  page.onPickAlbum()
  assert.deepEqual(Array.from(picker.mediaType), ['image', 'video'])
  picker.fail({ errMsg: 'chooseMedia:fail cancel' })
  await page.draftSaveQueue
  fresh(); page.onPickLivePhoto(); assert.match(modal.content, /整段视频.*循环播放.*普通视频/); modal.success({ confirm: true })
  assert.deepEqual(Array.from(picker.mediaType), ['video'])
  assert.equal(live.canUseAsLivePhoto({ ...video(3), fileType: 'image' }), false, 'an explicit image type beats a video-looking suffix')
  assert.equal(live.canUseAsLivePhoto({ ...video(3), fileType: undefined }), true, 'older picker results can use a video suffix')
  picker.success({ tempFiles: [video(120)] })
  assert.equal(page.data.livePhotos[0].duration, 120, 'the explicit picker keeps the whole selected compatible video')
  assert.equal(page.data.livePhotos.length, 1); assert.equal(page.data.video, ''); assert.equal(page.data.canPost, true)
  assert.equal(page.data.mediaRemaining, 10); await page.draftSaveQueue; assert.equal(saved.at(-1).livePhotos[0].video, '/movie.mp4')
  fresh(); page.onPickLivePhoto(); modal.success({ confirm: true }); picker.success({ tempFiles: [{ fileType: 'image', tempFilePath: '/photo.jpg' }] })
  assert.equal(page.data.livePhotos.length, 0); assert.match(modal.title, /无法/)
  fresh(); page.onPickLivePhoto(); modal.success({ confirm: true }); picker.success({ tempFiles: [video(3, '')] })
  assert.equal(page.data.livePhotos.length, 0); assert.match(modal.content, /缩略图/)
  fresh(); page.data.images = Array.from({ length: 11 }, (_, i) => String(i)); page.onPickLivePhoto(); assert.equal(picker, null)
  fresh(); page.applyMediaFiles([video(3, '')]); assert.equal(page.data.video, '/movie.mp4'); assert.equal(page.data.mediaRemaining, 11)
  await page.draftSaveQueue; assert.equal(saved.at(-1).video, '/movie.mp4')
  fresh(); page.data.images = Array.from({ length: 11 }, (_, i) => String(i)); page.onPickVideo(); assert.ok(picker)
  picker.success({ tempFiles: [video(3, '')] }); assert.equal(page.data.video, '/movie.mp4'); assert.equal(page.data.mediaRemaining, 0); await page.draftSaveQueue
  fresh(); page.data.images = Array.from({ length: 11 }, (_, i) => String(i)); page.onPickVideo()
  picker.success({ tempFiles: [video(3)] }); assert.equal(page.data.video, ''); assert.match(toasts.at(-1), /两个媒体名额/)
  fresh(); page.onPickVideo(); page.data.images = Array.from({ length: 11 }, (_, i) => String(i))
  picker.success({ tempFiles: [video(3)] }); assert.equal(page.data.video, ''); assert.match(toasts.at(-1), /两个媒体名额/)
  fresh()
  page.onPickVideo()
  page.data.video = '/other.mp4'
  page.data.videoCover = '/other-cover.jpg'
  picker.success({ tempFiles: [video(3)] })
  await page.draftSaveQueue
  assert.equal(page.data.video, '/other.mp4')
  assert.equal(page.data.videoCover, '/other-cover.jpg')
  assert.equal(saved.length, 0, 'A stale picker must not save a draft after the video changes')
  assert.deepEqual(toasts, [], 'An ignored picker result should stay silent')

  fresh()
  page.data.images = Array.from({ length: 12 }, (_, i) => String(i))
  await page.onPickVideo()
  await page.draftSaveQueue
  assert.equal(page.data.video, '')
  assert.equal(page.data.mediaRemaining, 0)
  assert.equal(picker, null)
  assert.deepEqual(toasts, ['媒体名额已满'])
  assert.equal(saved.length, 0)
  fresh()
  const composeTemplate = fs.readFileSync('miniprogram/pages/compose/compose.wxml', 'utf8')
  assert.match(composeTemplate, /<view\b[^>]*\bwx:if="\{\{draftSaveStatus === 'failed'\}\}"[^>]*>草稿未能保存<\/view>/)
  page.data.content = '写盘失败后仍可重试'
  failSave = true
  await assert.rejects(page.saveDraft(), /磁盘已满/)
  assert.equal(page.data.draftSaveStatus, 'failed')
  assert.equal(saved.length, 0)
  assert.deepEqual(toasts, [])

  const failedSubmit = page.onSubmit()
  assert.equal(page.data.draftSaveStatus, 'saving')
  await failedSubmit
  assert.equal(page.data.draftSaveStatus, 'failed')
  assert.equal(addCalls, 0)
  assert.equal(saved.length, 0)
  assert.equal(page.data.content, '写盘失败后仍可重试')
  assert.deepEqual(toasts, ['磁盘已满'])

  failSave = false
  await page.onSubmit()
  assert.equal(addCalls, 1)
  assert.equal(saved.at(-1).content, '写盘失败后仍可重试')
  assert.equal(saved.at(-1).pendingResult, false)
  assert.equal(page.data.draftSaveStatus, 'saved')
  let current = { status: 'ready', coupleId: 'A', role: 'A', openid: 'alice' }, copy
  const storage = new Map([['OURS_DRAFT_V2_B_B_new', { content: 'B原有草稿' }]])
  const draftService = {}
  const fileSystem = {
    mkdirSync() {}, accessSync() {}, rmdirSync() {},
    copyFile(options) { copy = options },
    getFileInfo(options) { options.success({ size: 10 }) },
  }
  Object.assign(wx, {
    env: { USER_DATA_PATH: '/data' },
    getFileSystemManager: () => fileSystem,
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: key => storage.delete(key),
  })
  const draftSession = {
    requireSession: () => current,
    getSession: () => current,
    coupleId: () => current.coupleId,
    getVerifiedReadySession: () => current.status === 'ready' ? current : null,
    captureCoupleWriteSession: () => {
      const { coupleId, role, openid } = current
      return { coupleId, role, getCurrent: () => current.status === 'ready' && current.coupleId === coupleId &&
        current.role === role && current.openid === openid ? current : null }
    },
  }
  compile('miniprogram/services/compose-draft.ts', {
    exports: draftService,
    require: id => id === './session' ? draftSession : { todayKey: () => '2026-01-01' },
    wx,
    Promise, Date, Math, Map, Error,
  })
  const draftWriter = {}
  compile('miniprogram/pages/compose/compose-draft-writer.ts', {
    exports: draftWriter,
    require: id => ({
      '../../services/date': { todayKey: () => '2026-01-01' },
      '../../services/compose-draft': draftService,
    })[id],
    wx,
    Promise, Date, Math, Map, Set, Error,
  })
  Object.assign(draftService, draftWriter)
  for (const changed of [{ coupleId: 'B', role: 'B', openid: 'bob' }, { coupleId: 'A', role: 'A', openid: 'other' }, { coupleId: 'A', role: 'B', openid: 'alice' }]) {
    current = { status: 'ready', coupleId: 'A', role: 'A', openid: 'alice' }
    const pending = draftService.saveComposeDraft({ requestId: Math.random().toString(), images: ['/photo.jpg'], video: '', videoCover: '', livePhotos: [], voice: null })
    current = changed; copy.success()
    await assert.rejects(pending, /切换/)
    assert.equal(storage.has('OURS_DRAFT_V2_A_A_new'), false)
    assert.equal(storage.get('OURS_DRAFT_V2_B_B_new').content, 'B原有草稿')
  }
  current = session
  const cloudApi = {}, store = {}, pool = {}
  const calls = [], uploads = []
  let createResult
  let published = null
  wx.cloud = {
    callFunction: async ({ data: { action, payload } }) => {
      calls.push({ action, payload })
      if (action === 'addMoment') return createResult(payload)
      if (action === 'registerUploadIntent') return { result: { ok: true, data: { cloudPath: payload.cloudPath } } }
      return { result: { ok: true, data: action === 'getPublishedMoment' ? published : null } }
    },
    uploadFile(options) {
      const upload = { options, progress: null }
      uploads.push(upload)
      return {
        abort: () => options.fail(new Error('aborted')),
        onProgressUpdate: callback => { upload.progress = callback },
      }
    },
  }
  const nextTurn = () => new Promise(resolve => setImmediate(resolve))
  compile('miniprogram/services/cloud-api.ts', {
    exports: cloudApi, wx, setTimeout: (callback, ms) => setTimeout(callback, ms === 400 ? 0 : ms), clearTimeout, Error,
  })
  compile('miniprogram/utils/async-pool.ts', { exports: pool })
  const storeModules = {
    './cloud-api': cloudApi,
    '../utils/async-pool': pool,
    './session': draftSession,
  }
  const mediaUpload = {}
  compile('miniprogram/services/media-upload.ts', { exports: mediaUpload, wx })
  compile('miniprogram/pages/compose/compose-store.ts', {
    exports: store, wx, Error, setTimeout: setImmediate,
    require: id => ({
      '../../services/cloud-api': storeModules['./cloud-api'],
      '../../services/session': storeModules['./session'],
      '../../services/store': modules['../../services/store'],
      '../../services/media-upload': mediaUpload,
      '../../utils/async-pool': pool,
    })[id] || fallback,
  })
  Object.assign(modules['./compose-store'], store)
  Object.assign(modules['../../services/compose-draft'], draftService)
  Object.assign(modules['./compose-draft-writer'], draftWriter)
  const storedDraft = () => draftService.readComposeDraft()
  const created = () => calls.filter(call => call.action === 'addMoment')
  const createSuccess = payload => ({ result: { ok: true, data: { id: 'saved', ...payload } } })
  const editContent = value => {
    page.onContentInput({ detail: { value } })
    clearTimeout(page.draftTimer)
  }

  fresh()
  page.data.content = '原草稿'
  page.data.images = ['/photo.jpg']
  copy = null
  const cancelled = page.onSubmit()
  await nextTurn()
  assert.equal(copy.srcPath, '/photo.jpg')
  tapUploadCancel(page)
  copy.success()
  await nextTurn()
  assert.equal(uploads.length, 0, '取消后完成草稿复制不能触发上传')
  await cancelled
  assert.equal(calls.length, 0, '取消的提交不能发出发布请求')
  assert.equal(page.data.posting, false)
  assert.equal(storedDraft().content, '原草稿')
  assert.match(storedDraft().images[0], /^\/data\/ours-draft-test\//)
  const verifiedCopy = storedDraft().images[0]
  fileSystem.accessSync = file => assert.notEqual(file, '/photo.jpg', 'original temporary file expired')
  editContent('手动重试')
  createResult = createSuccess
  const retried = page.onSubmit()
  await nextTurn()
  assert.equal(uploads.length, 1)
  assert.equal(uploads[0].options.filePath, verifiedCopy, '#22 upload uses the verified draft copy')
  uploads[0].options.success({ fileID: 'cloud://test/photo' })
  await retried
  assert.equal(created().length, 1)
  assert.equal(created()[0].payload.requestId, 'test')
  assert.equal(created()[0].payload.content, '手动重试')
  assert.equal(storedDraft(), null)

  fresh()
  page.requestId = 'voice'
  page.data.voice = { path: '/voice.mp3', duration: 4 }
  uploads.length = 0
  calls.length = 0
  const failedVoice = page.onSubmit()
  await nextTurn()
  assert.equal(copy.srcPath, '/voice.mp3')
  copy.success()
  for (let attempt = 0; attempt < 3; attempt++) {
    await nextTurn()
    const upload = uploads[attempt]
    upload.progress({ progress: 100 })
    assert.ok(page.data.uploadProgress >= 98, '必须复现语音上传的虚高进度')
    assert.equal(page.data.canCancelUpload, true)
    upload.options.fail(new Error('语音上传失败'))
    if (attempt < 2) await nextTurn()
  }
  await failedVoice
  assert.equal(created().length, 0)
  assert.equal(page.data.pendingResult, false)
  assert.equal(storedDraft().pendingResult, false)
  editContent('语音失败后仍可编辑')
  assert.equal(page.data.content, '语音失败后仍可编辑')
  assert.ok(toasts.includes('上传语音失败 · 第 1 个文件，请重试'))

  page.onRemoveVoice({ currentTarget: { dataset: { path: page.data.voice.path } } })
  clearTimeout(page.draftTimer)
  createResult = () => ({ result: { ok: false, error: '发布被拒绝' } })
  await page.onSubmit()
  assert.equal(created().length, 1)
  assert.equal(page.data.pendingResult, false)
  assert.ok(toasts.includes('发布被拒绝'))

  createResult = payload => {
    published = createSuccess(payload).result.data
    throw new Error('创建响应丢失')
  }
  const unconfirmed = page.onSubmit()
  await nextTurn()
  assert.equal(page.data.canCancelUpload, false)
  tapUploadCancel(page)
  assert.ok(!toasts.includes('正在取消…'))
  await unconfirmed
  assert.equal(created().length, 3, '创建请求按原有策略重试一次')
  assert.ok(created().every(call => call.payload.requestId === 'voice'))
  assert.equal(page.data.pendingResult, true)
  assert.equal(storedDraft().pendingResult, true)
  editContent('锁定期间不能编辑')
  assert.equal(page.data.content, '语音失败后仍可编辑')
  fresh()
  await page.restoreDraft()
  assert.equal(page.data.pendingResult, true)
  assert.equal(page.requestId, 'voice')
  await page.onSubmit()
  assert.equal(created().length, 3, '确认已有记录时不得再次创建')
  assert.equal(storedDraft(), null)
  console.log('PASS #22: 发布上传使用已校验草稿副本')

  fresh()
  page.requestId = 'copy-failure'
  page.data.content = '本地复制受限时的新文字'
  page.data.images = ['/photo.jpg']
  const existingFiles = new Set(['/photo.jpg'])
  fileSystem.accessSync = file => assert.ok(existingFiles.has(file))
  fileSystem.copyFile = options => options.fail(new Error('draft directory full'))
  calls.length = 0
  uploads.length = 0
  published = null
  createResult = payload => {
    const draft = storedDraft()
    assert.equal(draft.requestId, 'copy-failure')
    assert.equal(draft.content, page.data.content)
    assert.equal(draft.pendingResult, true, 'the outgoing receipt must be protected before create')
    assert.equal(draft.pendingMediaReceipts, undefined)
    assert.equal(draft.trustedUploadReceipts.length, 1)
    assert.deepEqual(JSON.parse(draft.trustedUploadReceipts[0])[0], [payload.images[0]])
    published = createSuccess(payload).result.data
    throw new Error('create response lost')
  }
  const resultLost = page.onSubmit()
  await nextTurn()
  assert.equal(uploads.length, 1)
  assert.equal(uploads[0].options.filePath, '/photo.jpg', 'a readable original remains eligible for upload')
  assert.equal(storedDraft().pendingResult, false, 'copy fallback itself is not a sent request')
  uploads[0].options.success({ fileID: 'cloud://test/fallback' })
  await resultLost
  assert.equal(created().length, 2)
  assert.ok(created().every(({ payload }) => payload.images[0] === 'cloud://test/fallback'))
  existingFiles.delete('/photo.jpg')
  fresh()
  await page.restoreDraft()
  assert.equal(page.data.pendingResult, true)
  assert.equal(page.data.missingDraftMedia, true)
  const callsBeforeConfirmation = calls.length
  await page.onSubmit()
  assert.deepEqual(calls.slice(callsBeforeConfirmation).map(({ action }) => action), ['getPublishedMoment'])
  assert.equal(uploads.length, 1, 'reopening confirms the existing record without another upload')
  assert.equal(storedDraft(), null)

  fresh()
  page.requestId = 'rejected-fallback'
  page.data.content = '发布被明确拒绝时保留草稿'
  page.data.images = ['/photo.jpg']
  existingFiles.add('/photo.jpg')
  published = null
  calls.length = 0
  uploads.length = 0
  createResult = () => {
    assert.equal(storedDraft().pendingResult, true)
    assert.equal(storedDraft().trustedUploadReceipts.length, 1)
    return { result: { ok: false, error: '发布被拒绝' } }
  }
  const rejectedFallback = page.onSubmit()
  await nextTurn()
  assert.equal(uploads.length, 1)
  uploads[0].options.success({ fileID: 'cloud://test/rejected-fallback' })
  await rejectedFallback
  assert.equal(created().length, 1)
  assert.equal(storedDraft().pendingResult, false)
  assert.equal(storedDraft().trustedUploadReceipts.length, 0)
  assert.equal(storedDraft().images[0], '/photo.jpg')
  assert.equal(toasts.at(-1), '发布被拒绝')
  existingFiles.delete('/photo.jpg')

  fresh()
  page.requestId = 'unreadable-original'
  page.data.content = '原素材已失效时仍保留文字'
  page.data.images = ['/photo.jpg']
  published = null
  calls.length = 0
  uploads.length = 0
  await page.onSubmit()
  assert.equal(calls.length, 0)
  assert.equal(uploads.length, 0)
  assert.equal(storedDraft().content, page.data.content)
  assert.equal(storedDraft().pendingResult, false)
  assert.equal(page.data.missingDraftMedia, true)
  assert.equal(page.data.images.length, 0, 'a newly detected missing image is removed from the current page')
  fresh()
  await page.restoreDraft()
  await page.onSubmit()
  assert.equal(calls.length, 0, 'reopening a filtered draft cannot silently publish without its media')
  page.onSkipMissingDraftMedia()
  assert.equal(page.data.missingDraftMedia, true, 'opening the dialog does not acknowledge the loss')
  modal.success({ confirm: true })
  await page.draftSaveQueue
  assert.equal(storedDraft().missingMedia, false)
  assert.equal(calls.length, 0, 'confirming the skip only saves the draft')
  createResult = createSuccess
  await page.onSubmit()
  assert.equal(created().length, 1)
  assert.deepEqual(Array.from(created()[0].payload.images), [])
  console.log('PASS #23: 原素材回退、发出前持久化请求保护、失效素材阻止发布及重开确认')

  for (const cancelDuring of ['metadata', 'compression']) {
    fresh()
    page.requestId = `cancel-${cancelDuring}`
    page.data.video = '/movie.mp4'
    existingFiles.add('/movie.mp4')
    fileSystem.copyFile = options => { existingFiles.add(options.destPath); options.success() }
    calls.length = 0
    uploads.length = 0
    let metadata, compression
    wx.getVideoInfo = options => { metadata = options }
    wx.compressVideo = options => { compression = options }
    const cancelling = page.onSubmit()
    await nextTurn()
    assert.ok(metadata, 'the actual submit reached video metadata')
    assert.match(metadata.src, /^\/data\/ours-draft-cancel-/)
    if (cancelDuring === 'compression') {
      metadata.success({ width: 1280, height: 720, bitrate: 1500, fps: 30 })
      await nextTurn()
      assert.ok(compression)
    }
    const actionsBeforeCancel = calls.map(({ action }) => action)
    tapUploadCancel(page)
    if (cancelDuring === 'metadata') metadata.success({ width: 1280, height: 720 })
    else compression.success({ tempFilePath: '/compressed.mp4' })
    await cancelling
    if (cancelDuring === 'metadata') assert.equal(compression, undefined)
    assert.deepEqual(calls.map(({ action }) => action), actionsBeforeCancel, 'no further validation or create after cancellation')
    assert.equal(uploads.length, 0)
    assert.equal(page.data.pendingResult, false)
    assert.ok(toasts.includes('已取消上传'))
  }
  console.log('PASS #25: 取消后到达的视频信息与压缩回调均不推进发布')
  console.log('视频、实况与发布草稿行为回归通过')
}
main().catch(error => { console.error(error); process.exitCode = 1 })
