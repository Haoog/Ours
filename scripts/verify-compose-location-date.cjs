const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')
const { chooseComposeExit, exitBinding, mockComposeExitSheets } = require('./compose-exit-fixture.cjs')

function compile(path) {
  const { outputText } = ts.transpileModule(fs.readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  })
  return new vm.Script(outputText, { filename: path })
}

const compose = compile('miniprogram/pages/compose/compose.ts')
const date = compile('miniprogram/services/date.ts')
const momentTime = compile('miniprogram/utils/moment-time.ts')
const tagExports = {}
compile('miniprogram/utils/tags.ts').runInNewContext({ exports: tagExports })
const livePhotoExports = {}
compile('miniprogram/pages/compose/live-photo-util.ts').runInNewContext({ exports: livePhotoExports })
const location = { name: '公园', address: '路口', latitude: 0, longitude: 120 }
const replacement = { name: '车站', address: '站前路', latitude: 30, longitude: 0 }
const legacy = { content: '旧正文', momentDate: '2024-02-29', tag: 'daily', authorRole: 'A', location,
  images: ['cloud://fixture/photo.gif'], videos: ['cloud://fixture/video.mp4'] }

async function open({ edit = true, now = '2026-11-20T12:00:00Z', tz = 'Asia/Shanghai', startDate = '2026-01-01', draft = null,
  existing = legacy, mediaItems = 0, dateRejection, onChooseLocation, recapMonth, trackDraftStorage = false,
  onSaveDraft } = {}) {
  process.env.TZ = tz
  let time = Date.parse(now)
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [time])) }
    static now() { return time }
  }
  const dateExports = {}, momentTimeExports = {}
  date.runInNewContext({ exports: dateExports, Date: Clock })
  momentTime.runInNewContext({ exports: momentTimeExports, Date: Clock, require: () => dateExports })
  let page, departed = false
  const picks = [], modals = [], toasts = [], settings = [], edits = [], posts = []
  const draftExit = [], draftReads = [], draftClears = [], draftSaveCalls = []
  let storedDraft = draft
  const measures = [], vibrations = [], mediaPicks = [], quotaRefreshes = [], authorizations = []
  let sessionGeneration = 0
  const couple = { startDate, quota: { maxMediaItems: 20 }, usage: { mediaItems } }
  const persistAttempt = () => {
    if (dateRejection) throw Object.assign(new Error(dateRejection), { business: true })
  }
  const session = { status: 'ready', role: 'A', coupleId: 'test-space', openid: 'test-author' }
  const modules = {
    '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
    '../../services/page-boot': { ensureCloudReadyState: async () => 'ready' },
    '../../services/session': {
      getSession: () => session,
      captureCoupleWriteSession() {
        const generation = sessionGeneration
        return { getCurrent: () => generation === sessionGeneration ? session : null }
      },
      syncSession(force) {
        assert.equal(force, true)
        return new Promise((resolve, reject) => quotaRefreshes.push({
          resolve(newUsage, newStartDate = couple.startDate) {
            couple.usage.mediaItems = newUsage
            couple.startDate = newStartDate
            resolve(session)
          }, reject,
        }))
      },
    },
    '../../services/store': {
      getIdentity: () => session, getCouple: () => couple, getMoment: async () => existing,
    },
    './compose-store': {
      async updateMoment(id, patch) { edits.push([id, structuredClone(patch)]); persistAttempt() },
      async addMoment(input) { posts.push(structuredClone(input)); persistAttempt() },
    },
    '../../services/compose-draft': {
      newPublishId: () => 'request-id',
      listAdditionalComposeDrafts: () => [],
      observeComposeDraftSession: () => () => {},
      readComposeDraft() { draftReads.push(1); return storedDraft },
      waitForComposeDraftSave: async () => {}, hasUnavailableComposeDraftMedia: () => false,
      async saveComposeDraft(snapshot, _editId, _replaceRequest, _replaceUnread, { skipUnchangedWrite } = {}) {
        draftSaveCalls.push(1)
        await onSaveDraft?.(snapshot)
        const saved = structuredClone(snapshot)
        if (!trackDraftStorage || !skipUnchangedWrite || JSON.stringify(saved) !== JSON.stringify(storedDraft)) {
          draftExit.push(['save', saved])
        }
        if (trackDraftStorage) {
          storedDraft = saved
          return { draft: saved, isCurrent: () => storedDraft === saved }
        }
      },
      async queueUnchangedComposeDraftRemoval() { return false },
      clearComposeDraft(requestId) {
        if (!trackDraftStorage || storedDraft?.requestId !== requestId) return
        draftClears.push(requestId)
        storedDraft = null
        return true
      },
    },
    './compose-draft-writer': {
      newPublishId: () => 'request-id',
      hasUnavailableComposeDraftMedia: () => false,
      hasLegacyComposeDraft: () => false,
      importLegacyComposeDraft: () => null,
      captureLateComposeVoice() {},
      protectComposePublishRequest: () => () => {},
      recoverComposeDraftPhoto: (_id, source) => source,
      async saveComposeDraft(snapshot, _editId, _replaceRequest, _replaceUnread, { skipUnchangedWrite } = {}) {
        draftSaveCalls.push(1)
        await onSaveDraft?.(snapshot)
        const saved = structuredClone(snapshot)
        if (!trackDraftStorage || !skipUnchangedWrite || JSON.stringify(saved) !== JSON.stringify(storedDraft)) {
          draftExit.push(['save', saved])
        }
        if (trackDraftStorage) {
          storedDraft = saved
          return { draft: saved, isCurrent: () => storedDraft === saved }
        }
      },
      async queueUnchangedComposeDraftRemoval() { return false },
      clearComposeDraft(requestId) {
        if (!trackDraftStorage || storedDraft?.requestId !== requestId) return
        draftClears.push(requestId)
        storedDraft = null
        return true
      },
    },
    '../../services/date': dateExports,
    '../../utils/moment-time': momentTimeExports,
    './live-photo-util': livePhotoExports,
    '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
    '../../services/moments-list-state': { markMomentsListStale() {} },
    '../../services/moments-feed-cache': { feedCacheKey() {}, prefetchMomentsFeed() {} },
    '../../utils/tags': tagExports,
  }
  const wx = {
    getSystemInfoSync: () => ({ platform: 'ios', windowWidth: 375 }), setNavigationBarTitle() {},
    async navigateBack() { draftExit.push(['back']) },
    chooseMedia: options => mediaPicks.push(options), authorize: options => authorizations.push(options),
    createSelectorQuery: () => ({
      select() { return this }, boundingClientRect(callback) { measures.push(callback); return this }, exec() {},
    }),
    vibrateShort: options => vibrations.push(options),
    chooseLocation(options) {
      picks.push(options)
      onChooseLocation?.(options)
    },
    showModal: options => modals.push(options),
    openSetting: options => settings.push(options), showToast: options => toasts.push(options.title),
  }
  const timers = new Map()
  let nextTimer = 0
  compose.runInNewContext({
    Page: definition => { page = { ...definition, data: structuredClone(definition.data) } },
    require: name => modules[name] || {}, exports: {}, Date: Clock, Error,
    setTimeout(callback, delay) { timers.set(++nextTimer, { callback, delay }); return nextTimer },
    clearTimeout: timer => timers.delete(timer), console: { warn() {} }, wx,
  })
  mockComposeExitSheets(page, wx)
  page.setData = values => {
    assert.equal(departed, false, 'a native callback must not update an unloaded compose page')
    Object.assign(page.data, values)
  }
  await page.onLoad(edit ? { id: 'record' } : recapMonth ? { recapMonth } : {})
  page.onShow()
  return { page, picks, modals, toasts, settings, edits, posts, dateExports, momentTimeExports, timers,
    measures, vibrations, mediaPicks, quotaRefreshes, authorizations, draftExit, draftReads, draftClears, draftSaveCalls,
    readStoredDraft: () => storedDraft,
    switchAccount(openid) { session.openid = openid; sessionGeneration++ },
    unload() { page.onUnload(); departed = true }, advance: value => { time = Date.parse(value) } }
}

const pickDate = (page, value) => page.onPickMomentDate({ detail: { value } })
const denied = { errMsg: 'chooseLocation:fail auth deny' }
const cancelled = { errMsg: 'chooseLocation:fail cancel' }
const pickerFailure = { errMsg: 'chooseLocation:fail network error' }
const pickerSuccess = { errMsg: 'chooseLocation:ok' }
const pickerFailureToast = '地点选择失败，请重试'
const westward = { tz: 'America/Los_Angeles', now: '2026-11-20T16:05:00Z' }

let renderCompose
const nodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : []
const text = node => typeof node === 'string' ? node : node.children.map(text).join('')
function renderedNodes(page) {
  if (!renderCompose) {
    const devTools = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
    const bundled = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }[process.platform]
    const compiler = process.env.WXML_COMPILER || (fs.existsSync(devTools) ? devTools :
      require.resolve(`miniprogram-compiler/bin/${bundled}`))
    const template = 'pages/compose/compose.wxml'
    const view = vm.createContext({ window: {}, console })
    vm.runInContext(execFileSync(compiler, ['-d', '-cc', '0', template], { cwd: 'miniprogram', encoding: 'utf8' }), view)
    renderCompose = view.$gwx(template)
  }
  return nodes(renderCompose(page.data))
}
function control(page, binding, event = 'bindtap') {
  const node = renderedNodes(page).find(({ attr }) => attr?.[event] === binding)
  assert.ok(node, `missing compose binding ${binding}`)
  return node
}
function tapNode(page, { attr }) {
  assert.ok(!attr.disabled, `${attr.bindtap} is disabled`)
  const dataset = Object.fromEntries(Object.entries(attr).filter(([key]) => key.startsWith('data-'))
    .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
  return page[attr.bindtap]({ currentTarget: { dataset } })
}
const tap = (page, binding) => binding === exitBinding
  ? chooseComposeExit(page, control(page, binding)) : tapNode(page, control(page, binding))
const centerOf = ({ latitude, longitude }) => [latitude, longitude]

async function checkCompleteOnlyLocationFailure(beforeShow) {
  const { page, picks, modals, toasts, edits } = await open()
  page.onPickLocation()
  page.onHide()
  const first = picks[0]
  if (beforeShow) first.complete?.(pickerFailure)
  page.onShow()
  if (!beforeShow) {
    page.onPickLocation()
    assert.equal(picks.length, 1, 'returning without a result must leave the picker locked')
    first.complete?.(pickerFailure)
  }
  page.onPickLocation()
  assert.deepEqual([picks.length, toasts.length], [2, 1], 'expected two opens and one failure toast after retry')
  assert.deepEqual(toasts, [pickerFailureToast])

  first.complete(pickerFailure)
  first.fail(denied)
  first.success(replacement)
  page.onPickLocation()
  assert.equal(picks.length, 2, 'an old callback must not unlock the retry')
  assert.deepEqual(page.data.locationFull, location)
  assert.deepEqual(toasts, [pickerFailureToast])
  assert.equal(modals.length, 0)

  picks[1].complete(pickerSuccess)
  page.onPickLocation()
  assert.equal(picks.length, 2, 'a successful complete must leave the result to success')
  picks[1].success(replacement)
  assert.equal(page.data.location, replacement.name)
  await page.onSubmit()
  assert.deepEqual(edits, [['record', { location: replacement }]])
}

const round197Draft = {
  requestId: 'older-draft', content: '合成旧稿正文', tagSelected: 'travel', momentDate: '2026-09-28',
  location: location.name, locationFull: location, images: [], video: '', videoCover: '', livePhotos: [], voice: null,
  pendingResult: false,
}
const draftFields = draft => [draft?.requestId, draft?.momentDate, draft?.content, draft?.tagSelected, draft?.locationFull]
const viewText = page => text(renderedNodes(page)[0])
const dateControl = page => control(page, 'onPickMomentDate', 'bindchange').attr
const refreshLimits = async (h, startDate) => {
  const shown = h.page.onShow()
  h.quotaRefreshes.at(-1).resolve(0, startDate)
  await shown
}
function round197Actions(h) {
  let actions = 1 // From the October recap into compose.
  const perform = fn => { actions++; return fn() }
  return {
    tap: binding => {
      if (binding === exitBinding) actions++ // Select an action after opening the native sheet.
      return perform(() => tap(h.page, binding))
    },
    perform,
    count(label) {
      const result = { actions, map: h.picks.length, refresh: h.quotaRefreshes.length, draftReads: h.draftReads.length,
        draftWrites: h.draftExit.filter(([event]) => event === 'save').length, draftClears: h.draftClears.length,
        memoryWrites: h.posts.length + h.edits.length }
      console.log(`MEASURE: round 197 ${label} ${JSON.stringify({ ...result, draftSaveCalls: h.draftSaveCalls.length })}`)
      return result
    },
  }
}
const openOctoberRecap = (options = {}) => open({ edit: false, recapMonth: '2026-10', draft: round197Draft,
  trackDraftStorage: true, now: '2026-10-31T15:59:00Z', tz: 'America/Los_Angeles', ...options })

const cases = {
  async 'round375 已保存回执拒绝迟到的选择和移除地点事件'() {
    const h = await open({ edit: false, draft: round197Draft, trackDraftStorage: true })
    const { page, picks, posts, draftSaveCalls, unload } = h
    try {
      const pick = control(page, 'onPickLocation')
      const clear = control(page, 'onClearLocation')
      await tap(page, 'onSubmit')
      assert.equal(page.data.saved, true)
      assert.equal(posts.length, 1)
      assert.deepEqual(posts[0].location, location)
      assert.ok(!renderedNodes(page).some(node => ['onPickLocation', 'onClearLocation'].includes(node.attr?.bindtap)))
      const reads = picks.length
      const revision = page.data.locationRevision
      const saves = draftSaveCalls.length
      tapNode(page, pick)
      tapNode(page, clear)
      console.log(`  发布后旧地点事件新增地图 ${picks.length - reads}，地点版本变化 ${page.data.locationRevision - revision}`)
      assert.deepEqual([picks.length - reads, page.data.locationRevision - revision], [0, 0])
      assert.deepEqual(page.data.locationFull, location)
      assert.equal(draftSaveCalls.length, saves)
      assert.equal(posts.length, 1)
      assert.equal(h.readStoredDraft(), null)
    } finally {
      unload()
    }
  },
  async 'round 197: cross-month cancellation preserves the old draft and new draft starts on a valid date'() {
    const h = await openOctoberRecap()
    const { page, modals, advance, readStoredDraft } = h
    const actions = round197Actions(h)
    assert.match(viewText(page), /旧稿的回忆日期是 2026-09-28.*本次补记的默认日期是 2026-10-31/)
    page.onHide()
    advance('2026-10-31T16:01:00Z')
    await refreshLimits(h, '2026-10-15')
    const cancelledNew = actions.tap('onStartNewDraft')
    actions.perform(() => modals.at(-1).success({ confirm: false }))
    await cancelledNew
    assert.deepEqual(draftFields(readStoredDraft()), draftFields(round197Draft))
    assert.match(viewText(page), /本次补记的默认日期是 2026-10-31/)
    const continuing = actions.tap('onStartNewDraft')
    actions.perform(() => modals.at(-1).success({ confirm: true }))
    await continuing
    const count = actions.count('cancel then confirm October draft (valid default)')
    assert.deepEqual(count, { actions: 5, map: 0, refresh: 1, draftReads: 2, draftWrites: 0, draftClears: 0, memoryWrites: 0 })
    assert.equal(dateControl(page).value, '2026-10-31')
    assert.equal(dateControl(page).end, '2026-11-01')
    assert.equal(page.data.content, '')
    assert.equal(page.data.locationFull, null)
  },
  async 'round 197: the historic recap default moves to the first valid date before starting a new draft'() {
    const h = await open({ edit: false, recapMonth: '2026-10', draft: round197Draft, trackDraftStorage: true })
    const { page, modals } = h
    const actions = round197Actions(h)
    assert.match(viewText(page), /本次补记的默认日期是 2026-10-01/)
    page.onHide()
    await refreshLimits(h, '2026-10-15')
    const afterRefresh = viewText(page)
    const continuing = actions.tap('onStartNewDraft')
    actions.perform(() => modals.at(-1).success({ confirm: true }))
    await continuing
    actions.count('start October draft after lower bound moves')
    assert.match(afterRefresh, /本次补记的默认日期是 2026-10-15/)
    assert.equal(page.data.momentDate, '2026-10-15', 'the actual draft date must match the date advertised by the picker')
    assert.equal(dateControl(page).value, '2026-10-15')
    assert.equal(page.data.momentDateError, '')
    assert.deepEqual(h.draftClears, [])
    assert.deepEqual(draftFields(h.readStoredDraft()), draftFields(round197Draft))
  },
  async 'round 197: a late start-date refresh removes an unavailable recap choice without clearing the old draft'() {
    const h = await openOctoberRecap()
    const { page, modals } = h
    const actions = round197Actions(h)
    page.onHide()
    // The foreground request is in flight while the confirmation is open.
    const shown = page.onShow()
    const start = actions.tap('onStartNewDraft')
    actions.perform(() => modals.at(-1).success({ confirm: true }))
    await new Promise(resolve => setImmediate(resolve))
    h.quotaRefreshes.at(-1).resolve(0, '2026-11-01')
    await Promise.all([shown, start])
    const count = actions.count('confirm after October becomes unavailable')
    assert.deepEqual(count, { actions: 3, map: 0, refresh: 1, draftReads: 1, draftWrites: 0, draftClears: 0, memoryWrites: 0 })
    assert.equal(control(page, 'onStartNewDraft').attr.disabled, true)
    assert.match(viewText(page), /本月已不在可选日期范围内/)
    assert.deepEqual(draftFields(h.readStoredDraft()), draftFields(round197Draft))
    await actions.tap('onContinueDraft')
    assert.equal(page.data.momentDate, round197Draft.momentDate)
    assert.match(viewText(page), /回忆日期早于/)
    assert.deepEqual(page.data.locationFull, location)
  },
  ...Object.fromEntries(['before show', 'after show'].map(order => [
    `round 197: retained draft gets the native map result ${order} across midnight`, async () => {
      const h = await openOctoberRecap()
      const { page, picks, advance, readStoredDraft, draftExit } = h
      const actions = round197Actions(h)
      await actions.tap('onContinueDraft')
      assert.deepEqual(draftFields(readStoredDraft()), draftFields(round197Draft))
      actions.tap('onPickLocation')
      const pendingLabel = text(control(page, 'onPickLocation'))
      const placeAfterOpen = structuredClone(page.data.locationFull)
      page.onHide()
      await page.draftSaveQueue
      const before = draftExit.length
      advance('2026-10-31T16:01:00Z')
      const accept = () => actions.perform(() => { picks[0].success(replacement); picks[0].complete(pickerSuccess) })
      if (order === 'before show') {
        accept()
        await page.draftSaveQueue
      }
      const savedBeforeShow = draftFields(readStoredDraft())
      await refreshLimits(h)
      const pendingDisabled = control(page, 'onSubmit').attr.disabled
      if (order === 'after show') accept()
      await actions.tap(exitBinding)
      const reopened = draftFields(readStoredDraft())
      const count = actions.count(`${order} map success then save and exit; current location: ${savedBeforeShow.at(-1)?.name}; busy: ${Number(pendingDisabled)}`)
      assert.deepEqual(placeAfterOpen, location)
      assert.equal(page.data.momentDate, round197Draft.momentDate)
      assert.equal(dateControl(page).end, '2026-11-01')
      assert.deepEqual(reopened, draftFields({ ...round197Draft, locationFull: replacement }))
      if (order === 'before show') assert.deepEqual(savedBeforeShow, reopened, 'hidden result must not depend on the debounce running')
      assert.equal(draftExit.slice(before).filter(([event]) => event === 'save').length, 1)
      assert.equal(draftExit.at(-1)[0], 'back')
      assert.deepEqual(count, { actions: 6, map: 1, refresh: 1, draftReads: 2, draftWrites: 1, draftClears: 0, memoryWrites: 0 })
      assert.match(pendingLabel, /公园.*路口.*正在选择/)
      assert.equal(pendingDisabled, order === 'after show')
    },
  ])),
  async 'round 197: retry after a failed hidden map save writes the selected place once'() {
    let failures = 0
    const h = await openOctoberRecap({ onSaveDraft(snapshot) {
      if (snapshot.locationFull?.name !== replacement.name || failures) return
      failures++
      throw new Error('synthetic local store failure')
    } })
    const { page, picks } = h
    const actions = round197Actions(h)
    await actions.tap('onContinueDraft')
    actions.tap('onPickLocation')
    page.onHide()
    await page.draftSaveQueue
    actions.perform(() => picks[0].success(replacement))
    await page.draftSaveQueue.catch(() => {})
    await refreshLimits(h)
    const failedView = viewText(page)
    const storedBeforeExit = structuredClone(h.readStoredDraft())
    await actions.tap(exitBinding)
    // The old implementation first attempts to write during exit. Retry it once for the measured comparison.
    if (h.draftExit.at(-1)?.[0] !== 'back') await actions.tap(exitBinding)
    const count = actions.count('save and exit after a single local write error')
    assert.match(failedView, /草稿未能保存/)
    assert.deepEqual(draftFields(storedBeforeExit), draftFields(round197Draft))
    assert.deepEqual(draftFields(h.readStoredDraft()), draftFields({ ...round197Draft, locationFull: replacement }))
    assert.equal(h.draftExit.at(-1)[0], 'back')
    assert.deepEqual(count, { actions: 6, map: 1, refresh: 1, draftReads: 2, draftWrites: 1, draftClears: 0, memoryWrites: 0 })
  },
  async 'round 197: native map cancellation and confirming the same place leave the draft unchanged'() {
    const h = await openOctoberRecap()
    const { page, picks, advance } = h
    const actions = round197Actions(h)
    await actions.tap('onContinueDraft')
    const toastsBefore = h.toasts.length
    actions.tap('onPickLocation')
    page.onHide()
    await page.draftSaveQueue
    advance('2026-10-31T16:01:00Z')
    actions.perform(() => picks[0].complete(cancelled))
    await refreshLimits(h)
    assert.match(text(control(page, 'onPickLocation')), /公园.*路口/)
    assert.equal(control(page, 'onSubmit').attr.disabled, false)
    actions.tap('onPickLocation')
    actions.perform(() => picks[1].success(location))
    page.onHide()
    await page.draftSaveQueue
    const count = actions.count('cancel map then confirm unchanged place')
    assert.deepEqual(count, { actions: 6, map: 2, refresh: 1, draftReads: 2, draftWrites: 0, draftClears: 0, memoryWrites: 0 })
    assert.deepEqual(draftFields(h.readStoredDraft()), draftFields(round197Draft))
    assert.equal(h.toasts.length, toastsBefore)
  },
  async 'round 197: native date cancellation at midnight refreshes the picker without writing the draft'() {
    const saved = { ...round197Draft, momentDate: '2026-10-31' }
    const h = await open({ edit: false, recapMonth: '2026-10', draft: saved, trackDraftStorage: true,
      now: '2026-10-31T15:59:00Z', tz: 'Asia/Tokyo' })
    const { page, advance } = h
    const actions = round197Actions(h)
    const picker = actions.perform(() => dateControl(page))
    assert.match(viewText(page), /回忆日期 · 今天/)
    advance('2026-10-31T16:01:00Z')
    actions.perform(() => page[picker.bindcancel]?.({ type: 'cancel' }))
    const afterCancel = viewText(page)
    const endAfterCancel = dateControl(page).end
    const unchanged = actions.perform(() => dateControl(page))
    actions.perform(() => page[unchanged.bindchange]({ detail: { value: saved.momentDate } }))
    page.onHide()
    await page.draftSaveQueue
    const count = actions.count('cancel native date then confirm unchanged date')
    assert.match(afterCancel, /回忆日期 · 2026-10-31/)
    assert.equal(endAfterCancel, '2026-11-01')
    assert.equal(page.data.momentDate, saved.momentDate)
    assert.deepEqual(draftFields(h.readStoredDraft()), draftFields(saved))
    assert.deepEqual(count, { actions: 5, map: 0, refresh: 0, draftReads: 1, draftWrites: 0, draftClears: 0, memoryWrites: 0 })
  },
  async 'round 197: a native date result from old bounds does not replace a valid date or other fields'() {
    const saved = { ...round197Draft, momentDate: '2026-10-28' }
    const h = await open({ edit: false, recapMonth: '2026-10', draft: saved, trackDraftStorage: true })
    const { page } = h
    const actions = round197Actions(h)
    const picker = actions.perform(() => dateControl(page))
    page.onHide()
    await refreshLimits(h, '2026-10-15')
    actions.perform(() => page[picker.bindchange]({ detail: { value: '2026-10-10' } }))
    const afterStale = page.data.momentDate
    for (const value of [[2026, 11, 1], '2026-11-31', '2026-11-21']) {
      page[picker.bindchange]({ detail: { value } })
    }
    const afterMalformed = page.data.momentDate
    const next = actions.perform(() => dateControl(page))
    actions.perform(() => page[next.bindchange]({ detail: { value: '2026-11-01' } }))
    await actions.tap(exitBinding)
    const count = actions.count('stale date then choose a valid cross-month date and exit')
    assert.equal(afterStale, saved.momentDate)
    assert.equal(afterMalformed, saved.momentDate)
    assert.ok(h.toasts.some(title => /日期.*重新选择/.test(title)))
    assert.deepEqual(draftFields(h.readStoredDraft()), draftFields({ ...saved, momentDate: '2026-11-01' }))
    assert.deepEqual(count, { actions: 7, map: 0, refresh: 1, draftReads: 1, draftWrites: 1, draftClears: 0, memoryWrites: 0 })
  },
  async 'round 188 location: a complete-only permission prompt failure releases the picker'() {
    const { page, picks, modals, settings, edits } = await open()
    tap(page, 'onPickLocation')
    picks[0].fail(denied)
    tap(page, 'onPickLocation')
    assert.equal(picks.length, 1, 'the open permission prompt prevents another picker')
    const failed = modals[0]
    failed.complete?.({ errMsg: 'showModal:fail native dialog unavailable' })
    tap(page, 'onPickLocation')
    assert.equal(picks.length, 2, 'the location row opens a new picker after the failed permission prompt')
    failed.fail()
    failed.success({ confirm: true })
    assert.equal(settings.length, 0)
    tap(page, 'onPickLocation')
    assert.equal(picks.length, 2, 'old prompt callbacks cannot unlock the new picker')
    page.onHide()
    page.onShow()
    picks[1].success(replacement)
    await tap(page, 'onSubmit')
    assert.deepEqual(edits, [['record', { location: replacement }]])
  },
  async '第451轮 位置权限弹窗或设置页收到空完成后可重新选择'() {
    const { page, picks, modals, settings, toasts } = await open()
    const pick = () => tapNode(page, control(page, 'onPickLocation'))
    pick()
    picks[0].fail(denied)
    modals[0].complete({})
    pick()
    assert.equal(picks.length, 2, '空完成应释放权限弹窗的选地等待')
    modals[0].success({ confirm: true })
    assert.equal(settings.length, 0, '上一弹窗的确认不应打开设置')
    picks[1].fail(denied)
    modals[1].success({ confirm: true })
    settings[0].complete({})
    assert.deepEqual(toasts, ['无法打开设置，请手动前往设置'])
    settings[0].fail()
    assert.equal(toasts.length, 1)
    pick()
    assert.equal(picks.length, 3)
    picks[2].success(replacement)
    assert.deepEqual(structuredClone(page.data.locationFull), replacement)
  },
  async 'round 188 location: successful permission complete leaves confirmation to success'() {
    const { page, picks, modals, settings, edits, quotaRefreshes } = await open()
    tap(page, 'onPickLocation')
    picks[0].fail(denied)
    modals[0].complete?.({ errMsg: 'showModal:ok' })
    tap(page, 'onPickLocation')
    assert.equal(picks.length, 1)
    modals[0].success({ confirm: true })
    modals[0].success({ confirm: true })
    assert.equal(settings.length, 1)
    page.onHide()
    const shown = page.onShow()
    quotaRefreshes.at(-1).resolve(0)
    await shown
    tap(page, 'onPickLocation')
    assert.deepEqual(centerOf(picks[1]), centerOf(location))
    picks[1].success(replacement)
    await tap(page, 'onSubmit')
    assert.deepEqual(edits, [['record', { location: replacement }]])
  },
  async 'round 188 location: settings complete-only failure reports once and allows a new pick'() {
    const { page, picks, modals, settings, toasts } = await open()
    tap(page, 'onPickLocation')
    picks[0].fail(denied)
    modals[0].success({ confirm: true })
    const first = settings[0]
    const failure = { errMsg: 'openSetting:fail native settings unavailable' }
    first.complete?.(failure)
    assert.deepEqual(toasts, ['无法打开设置，请手动前往设置'])
    first.fail(failure)
    tap(page, 'onPickLocation')
    first.complete?.(failure)
    assert.equal(picks.length, 2)
    assert.equal(toasts.length, 1)
    assert.deepEqual(centerOf(picks[1]), centerOf(location))
    picks[1].success(replacement)
    assert.deepEqual(structuredClone(page.data.locationFull), replacement)
  },
  async 'round 188 location: reopening a restored draft converts string coordinates for the native picker'() {
    const place = { name: '东站', address: '站前路', latitude: '30.25', longitude: '0' }
    const draft = { requestId: 'draft', content: '上次的草稿', tagSelected: 'daily', momentDate: '2026-11-20',
      location: place.name, locationFull: place, images: [], video: '', videoCover: '', livePhotos: [], voice: null }
    const { page, picks, quotaRefreshes, posts } = await open({ edit: false, draft })
    tap(page, 'onPickLocation')
    assert.deepEqual(centerOf(picks[0]), [30.25, 0])
    page.onHide()
    const shown = page.onShow()
    quotaRefreshes.at(-1).resolve(0)
    await shown
    picks[0].complete(cancelled)
    assert.deepEqual(page.data.locationFull, place)
    await tap(page, 'onSubmit')
    assert.equal(posts.length, 1)
    assert.deepEqual(posts[0].location, place, 'cancelling must preserve the original draft location in the write')
  },
  async 'round 188 location: an old place with an incomplete coordinate pair remains editable'() {
    const place = { name: '老街', latitude: 0 }
    const { page, picks, edits } = await open({ existing: { ...legacy, location: place } })
    tap(page, 'onPickLocation')
    assert.deepEqual(centerOf(picks[0]), [undefined, undefined], 'the picker should use its default when the pair is incomplete')
    assert.equal(Object.hasOwn(picks[0], 'latitude'), false)
    assert.equal(Object.hasOwn(picks[0], 'longitude'), false)
    picks[0].success(replacement)
    await tap(page, 'onSubmit')
    assert.deepEqual(edits, [['record', { location: replacement }]])
  },
  async 'round 188 location: a picker success without a valid coordinate pair preserves the current place'() {
    const { page, picks, toasts, edits } = await open()
    tap(page, 'onPickLocation')
    const first = picks[0]
    page.onHide()
    page.onShow()
    first.success({ ...replacement, longitude: 181 })
    first.complete(pickerSuccess)
    assert.deepEqual(page.data.locationFull, location)
    assert.deepEqual(toasts, [pickerFailureToast])
    assert.equal(control(page, 'onSubmit').attr.disabled, false)
    tap(page, 'onPickLocation')
    first.success({ ...replacement, latitude: 44 })
    assert.equal(picks.length, 2)
    assert.deepEqual(centerOf(picks[1]), centerOf(location))
    picks[1].success(replacement)
    await tap(page, 'onSubmit')
    assert.deepEqual(edits, [['record', { location: replacement }]])
  },
  async 'round 188 location: the location row shows the address and a one-tap change action'() {
    const first = { ...location, name: '同名公园', address: '北区路口' }
    const second = { ...replacement, name: first.name, address: '南区路口' }
    const { page, picks, edits } = await open({ existing: { ...legacy, location: first } })
    const label = () => text(control(page, 'onPickLocation'))
    assert.match(label(), /同名公园.*北区路口/)
    tap(page, 'onPickLocation')
    assert.equal(picks.length, 1)
    assert.deepEqual(centerOf(picks[0]), centerOf(first))
    picks[0].success(second)
    assert.match(label(), /同名公园.*南区路口/)
    assert.doesNotMatch(label(), /北区路口/)
    tap(page, 'onPickLocation')
    assert.equal(picks.length, 2)
    assert.deepEqual(centerOf(picks[1]), centerOf(second))
    picks[1].complete(cancelled)
    await tap(page, 'onSubmit')
    assert.deepEqual(edits, [['record', { location: second }]])
  },
  'round 167 location: complete-only failure before onShow allows retry': () => checkCompleteOnlyLocationFailure(true),
  'round 167 location: complete-only failure after onShow allows retry': () => checkCompleteOnlyLocationFailure(false),
  async 'round 167 location: fail followed by complete reports one failure and allows another selection'() {
    const { page, picks, modals, toasts } = await open()
    page.onPickLocation()
    picks[0].fail(pickerFailure)
    picks[0].complete?.(pickerFailure)
    assert.deepEqual(toasts, [pickerFailureToast])
    assert.equal(modals.length, 0)
    page.onPickLocation()
    assert.equal(picks.length, 2)
    picks[1].success(replacement)
    assert.equal(page.data.location, replacement.name)
  },
  async 'round 167 location: complete after permission fail leaves the single permission prompt in charge'() {
    const { page, picks, modals, toasts } = await open()
    page.onPickLocation()
    picks[0].fail(denied)
    picks[0].complete?.(denied)
    page.onPickLocation()
    assert.deepEqual([picks.length, modals.length, toasts.length], [1, 1, 0])
    modals[0].success({ confirm: false })
    page.onPickLocation()
    assert.equal(picks.length, 2)
  },
  async 'round 167 location: cancellation via fail or complete stays silent and permits another selection'() {
    const { page, picks, modals, toasts } = await open()
    page.onPickLocation()
    picks[0].fail(cancelled)
    picks[0].complete?.(cancelled)
    page.onPickLocation()
    assert.deepEqual([picks.length, modals.length, toasts.length], [2, 0, 0])
    picks[1].complete?.(cancelled)
    page.onPickLocation()
    assert.deepEqual([picks.length, modals.length, toasts.length], [3, 0, 0])
    assert.deepEqual(page.data.locationFull, location)
  },
  async 'round 167 location: saving an edit after a complete-only failure preserves the original location'() {
    const { page, picks, edits, toasts } = await open()
    page.onPickLocation()
    picks[0].complete?.(pickerFailure)
    assert.deepEqual(page.data.locationFull, location)
    assert.equal(page.data.location, location.name)
    assert.deepEqual(toasts, [pickerFailureToast])
    page.onPickTag({ currentTarget: { dataset: { key: 'travel' } } })
    await page.onSubmit()
    assert.deepEqual(edits, [['record', { tag: 'travel' }]])
  },
  async 'round 167 location: a synchronous picker exception settles once and allows retry'() {
    let opens = 0
    const { page, picks, toasts } = await open({
      onChooseLocation() {
        if (++opens === 1) throw new Error('native picker unavailable')
      },
    })
    assert.doesNotThrow(() => page.onPickLocation())
    assert.deepEqual(toasts, [pickerFailureToast])
    assert.deepEqual(page.data.locationFull, location)
    page.onPickLocation()
    assert.equal(picks.length, 2)
    picks[0].complete?.(pickerFailure)
    assert.deepEqual(toasts, [pickerFailureToast])
    picks[1].success(replacement)
    assert.equal(page.data.location, replacement.name)
  },
  ...Object.fromEntries(['before show', 'after show'].map(order => [
    `round 370: a stale rendered clear cannot remove a replacement accepted ${order}`, async () => {
      const h = await open({ edit: false, draft: round197Draft, trackDraftStorage: true })
      const { page, picks, readStoredDraft, draftClears, draftSaveCalls, toasts } = h
      const toastCount = toasts.length
      const oldClear = control(page, 'onClearLocation')
      const pick = () => tap(page, 'onPickLocation')
      pick()
      page.onHide()
      await page.draftSaveQueue
      const accept = () => {
        picks[0].success(replacement)
        picks[0].complete(pickerSuccess)
      }
      if (order === 'before show') accept()
      await refreshLimits(h)
      if (order === 'after show') accept()
      assert.match(text(control(page, 'onPickLocation')), /车站.*站前路/)
      await page.draftSaveQueue
      const saveCount = draftSaveCalls.length
      tapNode(page, oldClear)
      assert.deepEqual(structuredClone(page.data.locationFull), replacement, 'old rendered clear must preserve the new place')
      assert.match(text(control(page, 'onPickLocation')), /车站.*站前路/)
      await page.draftSaveQueue
      assert.equal(draftSaveCalls.length, saveCount)

      const beforeReturnClear = control(page, 'onClearLocation')
      pick()
      page.onHide()
      await refreshLimits(h)
      tapNode(page, oldClear)
      assert.equal(page.data.locationPicking, true, 'old clear must leave the current picker active')
      picks[1].complete(cancelled)
      assert.equal(page.data.locationPicking, false)
      assert.deepEqual(structuredClone(page.data.locationFull), replacement)
      assert.deepEqual(toasts.slice(toastCount), [])
      await page.saveDraft(true)
      assert.deepEqual(draftFields(readStoredDraft()), draftFields({ ...round197Draft, locationFull: replacement }))
      assert.equal(readStoredDraft().location, replacement.name)

      tapNode(page, beforeReturnClear)
      assert.deepEqual(structuredClone(page.data.locationFull), replacement)
      tap(page, 'onClearLocation')
      assert.equal(page.data.locationFull, null)
      assert.equal(page.data.location, '')
      assert.match(text(control(page, 'onPickLocation')), /选择地点/)
      await page.saveDraft(true)
      assert.deepEqual(draftFields(readStoredDraft()), draftFields({ ...round197Draft, locationFull: null }))
      assert.deepEqual(draftClears, [])
    },
  ])),
  async 'round 211: the native clear button wins over old location callbacks'() {
    const { page, picks, edits, modals } = await open()
    tap(page, 'onPickLocation')
    page.onHide()
    page.onShow()
    const clear = control(page, 'onClearLocation')
    const priorContent = page.data.content
    const priorDate = page.data.momentDate
    tapNode(page, clear)
    picks[0].success(replacement)
    assert.equal(page.data.content, priorContent)
    assert.equal(page.data.momentDate, priorDate)
    assert.equal(renderedNodes(page).some(({ attr }) => attr?.bindtap === 'onClearLocation'), false)
    assert.equal(page.data.locationFull, null, 'late success must not undo Clear')
    assert.equal(page.data.location, '')
    await page.onSubmit()
    assert.deepEqual(edits, [['record', { location: null }]])

    const retry = await open()
    retry.page.onPickLocation()
    retry.picks[0].fail({ errMsg: 'chooseLocation:fail cancel' })
    retry.page.onPickLocation()
    retry.picks[1].success(replacement)
    retry.picks[0].fail(denied)
    assert.equal(retry.page.data.locationFull.longitude, 0)
    assert.equal(retry.page.data.location, replacement.name)
    assert.equal(retry.modals.length, 0, 'superseded failure must not open a permission dialog')
    assert.equal(modals.length, 0)
    assert.equal(clear.tag, 'wx-button')
    assert.equal(clear.attr.ariaLabel, '移除地点')
  },
  async '#58 reopening the picker starts at the form location, including zero coordinates'() {
    const { page, picks, edits } = await open()
    const centerOf = ({ latitude, longitude }) => [latitude, longitude]
    page.onPickLocation()
    assert.deepEqual(centerOf(picks[0]), [0, 120])
    picks[0].fail({ errMsg: 'chooseLocation:fail cancel' })
    assert.deepEqual(page.data.locationFull, location)

    page.onPickLocation()
    picks[1].success(replacement)
    page.onPickLocation()
    assert.deepEqual(centerOf(picks[2]), [30, 0])
    picks[2].fail({ errMsg: 'chooseLocation:fail cancel' })
    await page.onSubmit()
    assert.deepEqual(edits, [['record', { location: replacement }]])

    const empty = await open({ edit: false, trackDraftStorage: true })
    assert.equal(renderedNodes(empty.page).some(({ attr }) => attr?.bindtap === 'onClearLocation'), false)
    tap(empty.page, 'onPickLocation')
    assert.deepEqual(centerOf(empty.picks[0]), [undefined, undefined])
    empty.picks[0].complete(cancelled)
    await empty.page.saveDraft(true)
    assert.deepEqual(empty.draftSaveCalls, [])
    assert.equal(empty.readStoredDraft(), null)
  },
  async 'location callbacks do not outlive the page'() {
    const { page, picks, modals, unload } = await open()
    page.onPickLocation()
    unload()
    picks[0].fail(denied)
    assert.equal(modals.length, 0, 'late failure must not show over the next page')

    const late = await open()
    late.page.onPickLocation()
    late.unload()
    late.picks[0].success(replacement)
  },
  async 'permission flow does not act after clear or unload'() {
    const { page, picks, modals, settings, toasts, unload } = await open()
    page.onPickLocation()
    picks[0].fail(denied)
    tap(page, 'onClearLocation')
    modals[0].success({ confirm: true })
    assert.equal(settings.length, 0, 'obsolete permission confirmation must not open settings')
    page.onPickLocation()
    picks[1].fail(denied)
    modals[1].success({ confirm: true })
    assert.equal(settings.length, 1)
    unload()
    settings[0].fail()
    assert.deepEqual(toasts, [], 'settings failure must not toast over the next page')
  },
  async 'return from picker preserves form and accepts the active result in either order'() {
    const { page, picks, modals, toasts } = await open()
    page.onPickLocation()
    page.onHide()
    picks[0].fail({ errMsg: 'chooseLocation:fail cancel' })
    page.onShow()
    assert.deepEqual([modals.length, toasts.length, page.data.locationFull], [0, 0, location])
    page.onPickLocation()
    page.onHide()
    page.onShow()
    picks[1].fail({ errMsg: 'chooseLocation:fail network error' })
    assert.deepEqual(toasts, ['地点选择失败，请重试'])
    assert.deepEqual(page.data.locationFull, location)
    assert.equal(page.data.momentDate, legacy.momentDate)
    for (const beforeShow of [true, false]) {
      page.onPickLocation()
      page.onHide()
      const result = beforeShow ? replacement : location
      if (beforeShow) picks.at(-1).success(result)
      page.onShow()
      if (!beforeShow) picks.at(-1).success(result)
      assert.deepEqual(structuredClone(page.data.locationFull), result)
    }
  },
  ...Object.fromEntries([false, true].map(edit => [
    `round 177 location: saving a ${edit ? 'changed' : 'new'} memory waits for the selected location`,
    async () => {
      const { page, picks, posts, edits, quotaRefreshes } = await open({ edit })
      page.onContentInput({ detail: { value: '地图返回后立即保存' } })
      page.onPickLocation()
      page.onHide()
      const shown = page.onShow()
      quotaRefreshes[0].resolve(0)
      await shown
      await page.onSubmit()
      const writes = edit ? edits : posts
      assert.equal(writes.length, 0, `premature save sent ${JSON.stringify(writes)}`)
      picks[0].success(replacement)
      await page.onSubmit()
      assert.deepEqual(edit ? edits[0][1].location : posts[0].location, replacement)
    },
  ])),
  async '第465批 发布页返页后只有当前的地点入口能打开地图'() {
    const { page, picks, posts, quotaRefreshes } = await open({ edit: false })
    page.onContentInput({ detail: { value: '返页后仍待发布的草稿' } })
    const locationControl = () => {
      const controls = renderedNodes(page).filter(node => node.attr?.bindtap === 'onPickLocation')
      assert.equal(controls.length, 1)
      return controls[0]
    }
    const old = locationControl()
    assert.ok(old)
    page.onHide()
    const shown = page.onShow()
    quotaRefreshes[0].resolve(0)
    await shown
    tapNode(page, old)
    assert.equal(picks.length, 0)
    picks.at(-1)?.fail({ errMsg: 'chooseLocation:fail cancel' })
    tapNode(page, locationControl())
    picks.at(-1).fail({ errMsg: 'chooseLocation:fail cancel' })
    tapNode(page, locationControl())
    picks.at(-1).success(replacement)
    await page.onSubmit()
    assert.equal(posts.length, 1)
    assert.deepEqual(posts[0].location, replacement)
  },
  async '第465批 返页后旧移除入口不清掉未变化的草稿地点'() {
    const { page, picks, posts, quotaRefreshes } = await open({ edit: false })
    page.onContentInput({ detail: { value: '返页后保留地点的草稿' } })
    tap(page, 'onPickLocation')
    picks[0].success(location)
    const old = control(page, 'onClearLocation')
    page.onHide()
    const shown = page.onShow()
    quotaRefreshes[0].resolve(0)
    await shown
    tapNode(page, old)
    console.log(`第465批 旧移除按钮清掉原地点 ${Number(!page.data.locationFull)} 次`)
    assert.deepEqual(structuredClone(page.data.locationFull), location)
    tap(page, 'onClearLocation')
    assert.equal(page.data.locationFull, null)
    await page.onSubmit()
    assert.equal(posts.length, 1)
    assert.equal(posts[0].location, null)
  },
  async '第451轮 地图仅空完成后可重选并保存草稿'() {
    const { page, picks, draftExit, toasts } = await open({ edit: false })
    page.onContentInput({ detail: { value: '地图返回后保留的草稿' } })
    tapNode(page, control(page, 'onPickLocation'))
    page.onHide()
    page.onShow()
    const first = picks[0]
    first.complete({})
    assert.equal(page.data.locationPicking, false, '无结果的地图完成回执应释放草稿保存')
    assert.equal(page.data.content, '地图返回后保留的草稿')
    assert.deepEqual(toasts, ['地点选择失败，请重试'])
    tapNode(page, control(page, 'onPickLocation'))
    assert.equal(picks.length, 2)
    first.fail(pickerFailure)
    assert.equal(page.data.locationOpening, true, '旧失败不能结束新的地图选择')
    picks[1].success(replacement)
    picks[1].complete(pickerSuccess)
    await page.onCancel()
    assert.deepEqual(draftExit.slice(-2).map(([event]) => event), ['save', 'back'])
    assert.deepEqual(draftExit.at(-2)[1].locationFull, replacement)
  },
  async 'round 177 location: saving a draft and exiting waits for the map result'() {
    const { page, picks, draftExit } = await open({ edit: false })
    page.onContentInput({ detail: { value: '带地点的草稿' } })
    page.onPickLocation()
    page.onHide()
    page.onShow()
    await page.draftSaveQueue
    draftExit.length = 0
    await page.onCancel()
    assert.deepEqual(draftExit, [], 'save and exit must wait for the location result')
    picks[0].success(replacement)
    await page.onCancel()
    assert.deepEqual(draftExit.map(([event]) => event), ['save', 'back'])
    assert.deepEqual(draftExit[0][1].locationFull, replacement)
  },
  async 'round 177 location: the footer explains the wait and cancellation restores saving'() {
    const { page, picks, edits, toasts } = await open()
    const markup = fs.readFileSync('miniprogram/pages/compose/compose.wxml', 'utf8')
    const submit = markup.match(/<button[^>]*bindtap="onSubmit">[\s\S]*?<\/button>/)?.[0]
    const exit = markup.match(/<button[^>]*bindtap="onDraftExitOptions">离开<\/button>/)?.[0]
    page.onPickLocation()
    page.onHide()
    page.onShow()
    assert.equal(page.data.locationPicking, true)
    assert.match(submit, /disabled="{{[^\n]*locationPicking/)
    assert.match(markup, /wx:if="{{locationPicking}}"[^>]*>等待地点选择返回…<\/text>/)
    assert.match(exit, /\sdisabled="{{[^\n]*locationPicking/)
    picks[0].complete(cancelled)
    assert.equal(page.data.locationPicking, false)
    assert.deepEqual(toasts, [])
    page.onPickTag({ currentTarget: { dataset: { key: 'travel' } } })
    await page.onSubmit()
    assert.deepEqual(edits, [['record', { tag: 'travel' }]])
  },
  async 'round 177 location: clearing and reopening protects the new picker from old callbacks'() {
    const { page, picks, edits } = await open()
    page.onPickLocation()
    page.onHide()
    page.onShow()
    tap(page, 'onClearLocation')
    assert.equal(page.data.locationPicking, false)
    page.onPickLocation()
    page.onHide()
    page.onShow()
    picks[0].success(location)
    picks[0].complete(pickerFailure)
    assert.equal(page.data.locationPicking, true)
    assert.equal(page.data.locationFull, null)
    picks[1].fail(pickerFailure)
    assert.equal(page.data.locationPicking, false)
    await page.onSubmit()
    assert.deepEqual(edits, [['record', { location: null }]])
  },
  async '#33 releasing or cancelling a gesture invalidates its outstanding measurement'() {
    const { page, measures, vibrations, unload } = await open({ edit: false })
    page.setData({ images: ['/a.jpg', '/b.jpg'] })
    const touch = (x = 5) => ({ identifier: 0, clientX: x, clientY: 5, pageX: x, pageY: 5 })
    const event = (x = 5) => ({
      currentTarget: { dataset: { index: 0, src: page.data.images[0] } },
      touches: [touch(x)], changedTouches: [touch(x)],
    })
    const begin = () => {
      page.onImageTouchStart(event())
      page.onLongPressImage(event())
    }
    const finish = () => page.onImageTouchEnd({ touches: [], changedTouches: [touch()] })
    const rect = { width: 312, left: 0, top: 0 }
    begin()
    finish()
    begin()
    measures[0](rect)
    page.onImageTouchMove(event(110))
    assert.deepEqual(page.data.images, ['/a.jpg', '/b.jpg'])
    assert.equal(page.data.draggingImageIndex, -1)
    assert.equal(vibrations.length, 0)
    measures[1](rect)
    assert.equal(page.data.draggingImageIndex, 0)
    page.onImageTouchMove(event(110))
    assert.deepEqual(Array.from(page.data.images), ['/b.jpg', '/a.jpg'])
    finish()
    assert.equal(page.data.draggingImageIndex, -1)
    begin()
    unload()
    measures[2](rect)
    assert.equal(vibrations.length, 1)
  },
  async '#34 old account location and settings callbacks cannot mutate the form or show a dialog'() {
    const { page, picks, modals, settings, toasts, switchAccount } = await open()
    page.onPickLocation()
    picks[0].fail(denied)
    modals[0].success({ confirm: true })
    page.onPickLocation()
    page.onHide()
    switchAccount('other-author')
    picks[1].success(replacement)
    picks[1].fail(denied)
    settings[0].fail()
    assert.deepEqual(page.data.locationFull, location)
    assert.equal(modals.length, 1)
    assert.deepEqual(toasts, [])
    switchAccount('test-author')
    page.onShow()
    picks[1].success(replacement)
    assert.deepEqual(page.data.locationFull, location, 'switching back cannot revive the old picker')
    page.onPickLocation()
    picks[2].success(replacement)
    assert.equal(page.data.location, replacement.name)
  },
  async '#35 a location with blank text and legal zero coordinates can be cleared and saved'() {
    const unnamed = { name: '', address: '', latitude: 0, longitude: 0 }
    const { page, edits } = await open({ existing: { ...legacy, location: unnamed } })
    assert.equal(page.data.location, '')
    assert.deepEqual(page.data.locationFull, unnamed)
    assert.match(text(control(page, 'onPickLocation')), /已选地点/)
    assert.equal(control(page, 'onClearLocation').tag, 'wx-button')
    tap(page, 'onClearLocation')
    assert.equal(page.data.locationFull, null)
    await page.onSubmit()
    assert.deepEqual(edits, [['record', { location: null }]])
  },
  async '#36 quota refresh happens once per zero-slot intent and a later tap can try again'() {
    const { page, quotaRefreshes, mediaPicks, toasts } = await open({ edit: false, mediaItems: 20 })
    assert.equal(quotaRefreshes.length, 0, 'loading the page does not recheck zero quota')
    const first = page.onPickAlbum()
    const second = page.onPickAlbum()
    assert.equal(quotaRefreshes.length, 1)
    quotaRefreshes[0].resolve(20)
    await Promise.all([first, second])
    assert.equal(quotaRefreshes.length, 1, 'zero reply must not recursively refresh')
    assert.equal(mediaPicks.length, 0)
    assert.deepEqual(toasts, ['媒体名额已满'])
    const failed = page.onPickAlbum()
    quotaRefreshes[1].reject(new Error('offline'))
    await failed
    assert.equal(page.data.mediaQuotaChecking, false)
    assert.equal(mediaPicks.length, 0)
    assert.deepEqual(toasts, ['媒体名额已满', '暂时无法检查媒体名额，请重试'])
    const retry = page.onPickAlbum()
    quotaRefreshes[2].resolve(18)
    await retry
    assert.equal(page.data.mediaRemaining, 2)
    assert.equal(mediaPicks[0].count, 2)
    mediaPicks[0].fail({ errMsg: 'chooseMedia:fail cancel' })
    await page.onPickAlbum()
    assert.equal(quotaRefreshes.length, 3, 'positive quota must not refresh')
    assert.equal(mediaPicks.length, 2)
  },
  async 'failed quota checks report the failure for each active entry and stay silent after leaving'() {
    for (const [handler, target] of [['onPickVideo', 'mediaPicks'], ['onPickLivePhoto', 'modals'], ['onToggleRecord', 'authorizations']]) {
      const harness = await open({ edit: false, mediaItems: 20 })
      const pending = harness.page[handler]()
      harness.quotaRefreshes[0].reject(new Error('offline'))
      await pending
      assert.equal(harness.page.data.mediaQuotaChecking, false)
      assert.equal(harness[target].length, 0)
      assert.deepEqual(harness.toasts, ['暂时无法检查媒体名额，请重试'])
    }
    for (const action of ['hide', 'switch', 'switch back', 'unload']) {
      const { page, quotaRefreshes, toasts, switchAccount, unload } = await open({ edit: false, mediaItems: 20 })
      const pending = page.onPickAlbum()
      if (action === 'hide') page.onHide()
      else if (action === 'unload') unload()
      else {
        switchAccount('other-author')
        if (action === 'switch back') switchAccount('test-author')
      }
      quotaRefreshes[0].reject(new Error('offline'))
      await pending
      assert.deepEqual(toasts, [])
    }
  },
  async 'opening a native picker while another quota check is pending preserves the picker result'() {
    const { page, quotaRefreshes, mediaPicks, toasts } = await open({ edit: false, mediaItems: 19 })
    const pending = page.onPickLivePhoto()
    await page.onPickAlbum()
    assert.equal(mediaPicks.length, 1)
    page.onHide()
    mediaPicks[0].success({ tempFiles: [{ fileType: 'image', tempFilePath: '/picked.jpg' }] })
    quotaRefreshes[0].reject(new Error('offline'))
    await pending
    assert.deepEqual([...page.data.images], ['/picked.jpg'])
    assert.deepEqual(toasts, [])
  },
  async 'live photo rechecks one stale slot and opens from the same tap'() {
    const { page, quotaRefreshes, modals, toasts } = await open({ edit: false, mediaItems: 19 })
    const pending = page.onPickLivePhoto()
    assert.equal(page.data.mediaQuotaChecking, true)
    assert.equal(quotaRefreshes.length, 1)
    assert.equal(modals.length, 0)
    quotaRefreshes[0].resolve(18)
    await pending
    assert.equal(page.data.mediaQuotaChecking, false)
    assert.equal(page.data.mediaRemaining, 2)
    assert.equal(modals.length, 1)
    assert.deepEqual(toasts, [])
  },
  async 'live photo keeps the two-slot requirement after a recheck'() {
    const { page, quotaRefreshes, modals, toasts } = await open({ edit: false, mediaItems: 19 })
    const pending = page.onPickLivePhoto()
    quotaRefreshes[0].resolve(19)
    await pending
    assert.equal(page.data.mediaQuotaChecking, false)
    assert.equal(modals.length, 0)
    assert.deepEqual(toasts, ['实况需要两个媒体名额'])
  },
  async '#36 each zero-slot media entry rechecks, and a switched or unloaded page ignores a late reply'() {
    for (const [handler, target] of [['onPickVideo', 'mediaPicks'], ['onPickLivePhoto', 'modals'], ['onToggleRecord', 'authorizations']]) {
      const harness = await open({ edit: false, mediaItems: 20 })
      const pending = harness.page[handler]()
      assert.equal(harness[target].length, 0)
      harness.quotaRefreshes[0].resolve(18)
      await pending
      assert.equal(harness[target].length, 1)
    }
    for (const change of ['switch', 'switch back', 'unload']) {
      const { page, quotaRefreshes, mediaPicks, toasts, switchAccount, unload } = await open({ edit: false, mediaItems: 20 })
      const pending = page.onPickAlbum()
      if (change === 'unload') unload()
      else {
        switchAccount('other-author')
        if (change === 'switch back') switchAccount('test-author')
      }
      quotaRefreshes[0].resolve(0)
      await pending
      assert.equal(page.data.mediaRemaining, 0)
      assert.equal(mediaPicks.length, 0)
      assert.deepEqual(toasts, [])
    }
  },
  async 'UTC+8 date limit prevents a future default on an eastward device'() {
    const { page, posts } = await open({ edit: false, tz: 'Asia/Tokyo', now: '2026-11-20T15:30:00Z' })
    page.onContentInput({ detail: { value: '新的回忆' } })
    await page.onSubmit()
    assert.equal(posts[0].momentDate, '2026-11-20', 'at 00:30 in Tokyo, Nov 21 in the payload is still future in Shanghai')
    assert.equal(page.data.maxMomentDate, '2026-11-20')
  },
  async 'date limit refreshes across midnight without rewriting a selected date'() {
    const { page, edits, advance } = await open({ now: '2026-11-20T15:59:00Z' })
    assert.equal(page.data.minMomentDate, '2026-01-01')
    assert.equal(page.data.momentDate, legacy.momentDate)
    pickDate(page, '2026-11-20')
    assert.equal(page.data.momentDateLabel, '今天')
    page.onHide()
    advance('2026-11-20T16:01:00Z')
    page.onShow()
    assert.equal(page.data.maxMomentDate, '2026-11-21', 'returning after midnight must unlock the new day')
    assert.equal(page.data.momentDate, '2026-11-20')
    assert.equal(page.data.momentDateLabel, '2026年11月20日')
    pickDate(page, '2026-11-21')
    await page.onSubmit()
    assert.deepEqual(edits, [['record', { momentDate: '2026-11-21' }]])

    for (const selected of [false, true]) {
      const fresh = await open({ edit: false, now: '2026-11-20T15:59:00Z' })
      const { page: form, timers } = fresh
      if (selected) pickDate(form, '2026-11-20')
      const timer = form.businessDayTimer
      const { callback, delay } = timers.get(timer)
      assert.equal(delay, 60_000)
      fresh.advance('2026-11-20T16:00:00Z')
      timers.delete(timer)
      callback()
      assert.equal(form.data.maxMomentDate, '2026-11-21')
      assert.deepEqual(Array.from(form.data.dateShortcuts, item => [item.label, item.date]),
        [['今天', '2026-11-21'], ['昨天', '2026-11-20'], ['前天', '2026-11-19']])
      assert.equal(form.data.momentDate, selected ? '2026-11-20' : '2026-11-21')
      assert.equal(form.data.momentDateLabel, selected ? '2026年11月20日' : '今天')
      assert.equal(form.data.contentPlaceholder, '清晨，有什么想留住？')
      const next = form.businessDayTimer
      assert.equal(timers.get(next).delay, 86_400_000)
      form.onHide()
      assert.equal(timers.has(next), false)
      form.onShow()
      const resumed = form.businessDayTimer
      assert.equal(timers.has(resumed), true)
      fresh.unload()
      assert.equal(timers.has(resumed), false)
    }
  },
  async 'show refreshes the start date without changing the selected date or form'() {
    const { page, quotaRefreshes, posts } = await open({ edit: false })
    page.onContentInput({ detail: { value: '保留的正文' } })
    pickDate(page, '2026-06-15')
    page.setData({ locationFull: location, images: ['cloud://fixture/photo.jpg'] })
    page.onHide()
    const shown = page.onShow()
    quotaRefreshes.at(-1).resolve(0, '2026-07-01')
    await shown
    assert.equal(page.data.minMomentDate, '2026-07-01')
    assert.match(page.data.momentDateError, /早于/)
    assert.equal(page.data.momentDate, '2026-06-15')
    assert.equal(page.data.content, '保留的正文')
    assert.deepEqual(page.data.locationFull, location)
    assert.deepEqual(page.data.images, ['cloud://fixture/photo.jpg'])
    await page.onSubmit()
    assert.equal(posts.length, 0)
    page.onUseAllowedMomentDate()
    assert.equal(page.data.momentDate, '2026-07-01')
    assert.equal(page.data.momentDateError, '')
  },
  async 'date rejection refreshes both create and edit forms without replacing their fields'() {
    const dateRejection = '回忆日期不能早于「在一起」开始日'
    for (const edit of [false, true]) {
      const { page, quotaRefreshes, posts, edits, toasts } = await open({ edit, dateRejection })
      page.onContentInput({ detail: { value: '保留的正文' } })
      pickDate(page, '2026-06-15')
      const submission = page.onSubmit()
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(quotaRefreshes.length, 1)
      quotaRefreshes[0].resolve(0, '2026-07-01')
      await submission
      assert.equal(posts.length + edits.length, 1)
      assert.equal(page.data.minMomentDate, '2026-07-01')
      assert.equal(page.data.momentDate, '2026-06-15')
      assert.equal(page.data.content, '保留的正文')
      assert.match(page.data.momentDateError, /早于/)
      assert.equal(page.data.posting, false)
      assert.equal(toasts.at(-1), dateRejection)
    }
  },
  async 'a date refresh ignores replies after a session switch or page unload'() {
    for (const change of ['switch', 'switch back', 'unload']) {
      const { page, quotaRefreshes, switchAccount, unload } = await open()
      page.onHide()
      const shown = page.onShow()
      if (change === 'unload') unload()
      else {
        switchAccount('other-author')
        if (change === 'switch back') switchAccount('test-author')
      }
      quotaRefreshes[0].resolve(0, '2026-07-01')
      await shown
      assert.equal(page.data.minMomentDate, '2026-01-01', change)
    }
  },
  async 'westward default follows the same business day as storage and display'() {
    const { page, posts, dateExports, momentTimeExports } = await open({ ...westward, edit: false })
    const createdAt = Date.parse(westward.now)
    assert.equal(dateExports.todayKey(), '2026-11-21')
    assert.equal(dateExports.daysBetween('2026-11-01'), 21)
    assert.equal(dateExports.daysBetween('2026-11-01', '2026-11-20'), 20)
    assert.equal(momentTimeExports.momentDateOf({ createdAt }), '2026-11-21')
    assert.equal(momentTimeExports.isBackdatedMoment({ createdAt, momentDate: '2026-11-21' }), false)
    assert.equal(momentTimeExports.isBackdatedMoment({ createdAt, momentDate: '2026-11-20' }), true)
    assert.equal(page.data.momentDate, '2026-11-21')
    assert.equal(page.data.maxMomentDate, '2026-11-21')
    assert.equal(page.data.momentDateLabel, '今天')
    page.onContentInput({ detail: { value: '今天的回忆' } })
    await page.onSubmit()
    assert.deepEqual(posts.map(post => post.momentDate), ['2026-11-21'])
  },
  async 'westward default publishes on the first business day of a space'() {
    const { page, posts } = await open({ ...westward, edit: false, startDate: '2026-11-21' })
    page.onContentInput({ detail: { value: '第一天的回忆' } })
    await page.onSubmit()
    assert.deepEqual(posts.map(post => post.momentDate), ['2026-11-21'], 'default publish must not precede the start date')
    assert.deepEqual([page.data.minMomentDate, page.data.momentDate, page.data.maxMomentDate],
      ['2026-11-21', '2026-11-21', '2026-11-21'])
  },
  async 'a restored draft keeps its date outside the current picker bounds'() {
    const name = '示例市青少年文化艺术活动中心东区图书馆二楼无障碍阅读室ABC12345678901234567890'
    const draft = { requestId: 'draft', content: '以前的草稿', momentDate: '2026-11-20',
      location: name, locationFull: { ...location, name },
      images: [], livePhotos: [], video: '', videoCover: '', voice: null }
    const { page, posts, draftExit } = await open({ ...westward, edit: false, startDate: '2026-11-21', draft })
    assert.equal(page.data.momentDate, draft.momentDate)
    assert.match(page.data.momentDateError, /早于.*开始日/)
    await page.onSubmit()
    assert.equal(posts.length, 0)
    assert.equal(page.data.content, draft.content)
    const markup = fs.readFileSync('miniprogram/pages/compose/compose.wxml', 'utf8')
    const suggestedDate = markup.match(/<view\b[^>]*wx:if="{{momentDateError && !pendingResult}}"[^>]*bindtap="(\w+)"/)
    assert.ok(suggestedDate, 'the date warning must offer a tappable correction')
    const cancel = markup.match(/bindtap="(\w+)"[^>]*>离开</)
    assert.ok(cancel, 'the compose footer must offer Cancel')
    page[suggestedDate[1]]()
    assert.equal(page.data.momentDate, '2026-11-21')
    assert.equal(page.data.momentDateError, '')
    draftExit.length = 0
    await tap(page, cancel[1])
    assert.deepEqual(draftExit.map(([action]) => action), ['save', 'back'])
    assert.equal(posts.length, 0)
    const savedDraft = draftExit[0][1]
    assert.equal(savedDraft.requestId, draft.requestId)
    assert.equal(savedDraft.momentDate, '2026-11-21')
    assert.equal(savedDraft.content, draft.content)
    assert.equal(savedDraft.location, name)
    assert.deepEqual(savedDraft.locationFull, draft.locationFull)

    const reopened = await open({ ...westward, edit: false, startDate: '2026-11-21', draft: savedDraft })
    assert.equal(reopened.page.data.momentDateError, '')
    await reopened.page.onSubmit()
    assert.equal(reopened.posts[0].momentDate, '2026-11-21')
    assert.equal(reopened.posts[0].content, draft.content)
    assert.deepEqual(reopened.posts[0].location, draft.locationFull)
  },
  async 'editing old fields does not rewrite media or date'() {
    const old = await open({ ...westward, startDate: '2026-11-21' })
    assert.equal(old.page.data.momentDate, legacy.momentDate)
    old.page.onPickTag({ currentTarget: { dataset: { key: 'travel' } } })
    await old.page.onSubmit()
    assert.deepEqual(old.edits, [['record', { tag: 'travel' }]])
    assert.deepEqual(old.page.data.images, legacy.images)
    assert.equal(old.page.data.video, legacy.videos[0])
  },
}

async function main() {
  for (const [name, check] of Object.entries(cases)) {
    try { await check(); console.log(`PASS: ${name}`) }
    catch (error) { console.error(`FAIL: ${name}\n${error.stack}`); process.exitCode = 1 }
  }
}

main()
