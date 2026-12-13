const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')

const today = '2026-11-20'
const location = { name: '公园', address: '路口', latitude: 1, longitude: 2 }
const original = {
  content: '原正文', tagSelected: 'daily', momentDate: '2026-10-01', locationFull: null,
}
const fresh = { content: '另一端更新的正文', momentDate: '2026-10-02', location, tag: 'daily', authorRole: 'A', editVersions: { tag: 'tag-version' } }
const tagEdit = ['record', { tag: 'travel' }, {
  fields: { content: fresh.content, momentDate: fresh.momentDate, tag: fresh.tag, location: fresh.location },
  versions: fresh.editVersions,
}]
const source = ts.transpileModule(fs.readFileSync('miniprogram/pages/compose/compose.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText

const tags = {}
const tagSource = ts.transpileModule(fs.readFileSync('miniprogram/utils/tags.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText
vm.runInNewContext(tagSource, { exports: tags })

function scenario(draft, { draftWait, failSave, rejectFirstWrite, writeMoment } = {}) {
  let identity = { status: 'ready', role: 'A', coupleId: 'space', openid: 'author' }
  const saves = []
  const writes = []
  const clears = []
  const toasts = []
  let definition, modal, completeFetch, failFetch, chosenMedia = 0
  const draftWriter = {
    newPublishId: () => 'new-id',
    hasUnavailableComposeDraftMedia: () => false,
    saveComposeDraft: async data => {
      if (failSave) throw new Error('local storage full')
      saves.push(structuredClone(data))
    },
    async queueUnchangedComposeDraftRemoval(id, editId, canCommit) {
      if (canCommit()) clears.push([id, editId])
      return false
    },
    clearComposeDraft: (id, editId) => { clears.push([id, editId]) },
  }
  const modules = {
    '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
    '../../services/page-boot': { ensureCloudReadyState: async () => 'ready' },
    '../../services/session': {
      getSession: () => identity,
      captureCoupleWriteSession: () => {
        const captured = identity
        return { getCurrent: () => identity.openid === captured.openid ? identity : null }
      },
    },
    '../../services/store': {
      getIdentity: () => identity,
      getCouple: () => ({ startDate: '2026-01-01' }),
      getMoment: () => new Promise((resolve, reject) => { completeFetch = resolve; failFetch = reject }),
    },
    './compose-store': {
      updateMoment: async (id, input, baseline) => {
        writes.push([id, structuredClone(input), structuredClone(baseline)])
        if (writeMoment) return writeMoment(input, baseline)
        if (rejectFirstWrite && writes.length === 1) {
          throw Object.assign(new Error('回忆的同一字段已在别处修改，请重新打开后核对草稿'), { business: true })
        }
      },
    },
    '../../services/compose-draft': {
      readComposeDraft: () => typeof draft === 'function' ? draft() : draft,
      waitForComposeDraftSave: () => draftWait,
    },
    './compose-draft-writer': draftWriter,
    '../../services/date': { todayKey: () => today, msUntilNextBusinessDay: () => 60_000 },
    '../../utils/moment-time': { formatMomentDateLabel: date => date },
    '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
    '../../services/moments-list-state': { markMomentsListStale() {} },
    '../../services/moments-feed-cache': { feedCacheKey() {}, prefetchMomentsFeed() {} },
    '../../utils/tags': tags,
  }
  const wx = {
    getRecorderManager: () => ({ onStart() {}, onStop() {}, onError() {} }),
    getSystemInfoSync: () => ({ platform: 'ios' }),
    setNavigationBarTitle() {},
    showToast(options) { toasts.push(options.title) },
    showModal(options) { modal = options },
    chooseMedia() { chosenMedia++ },
  }
  vm.runInNewContext(source, {
    Page: value => { definition = value }, require: name => modules[name] || {}, exports: {}, wx, Error,
    setTimeout: () => 1, clearTimeout() {},
  })
  const page = {
    ...definition, data: structuredClone(definition.data),
    setData(values) {
      assert.equal(this.unloaded, false, 'must not update an unloaded page')
      Object.assign(this.data, values)
    },
  }
  return {
    page, saves, writes, clears, toasts, chosen: () => chosenMedia,
    switchUser: () => { identity = { ...identity, openid: 'other' } },
    resolveFetch: value => completeFetch(value), rejectFetch: error => failFetch(error),
    modal: () => modal,
  }
}

const tick = () => new Promise(resolve => setImmediate(resolve))
const load = test => test.page.onLoad({ id: 'record' })
const tag = (test, key) => test.page.onPickTag({ currentTarget: { dataset: { key } } })

async function verify() {
  const unchanged = scenario(null)
  const loading = load(unchanged)
  assert.equal(unchanged.page.data.editLoading, true)
  unchanged.page.onContentInput({ detail: { value: '等待时输入' } })
  unchanged.page.onPickAlbum()
  assert.equal(unchanged.page.data.content, '')
  assert.equal(unchanged.chosen(), 0)
  await tick()
  unchanged.resolveFetch(fresh)
  await loading
  unchanged.page.onUnload()
  await tick()
  assert.equal(unchanged.saves.length, 0)

  const patch = scenario({ ...original, editBase: original, requestId: 'draft', tagSelected: 'travel' })
  const patched = load(patch)
  await tick()
  patch.resolveFetch(fresh)
  await patched
  assert.equal(patch.modal(), undefined)
  assert.equal(patch.page.data.content, fresh.content)
  assert.equal(patch.page.data.momentDate, fresh.momentDate)
  assert.equal(patch.page.data.location, fresh.location.name)
  assert.equal(patch.page.data.tagSelected, 'travel')
  await patch.page.onSubmit()
  assert.deepEqual(patch.writes, [tagEdit])

  const reverted = scenario(null)
  const openingReverted = load(reverted)
  await tick()
  reverted.resolveFetch(fresh)
  await openingReverted
  reverted.page.onContentInput({ detail: { value: '已撤回的正文' } })
  await reverted.page.saveDraft()
  // Keep the old queue result available, as an already persisted draft would be.
  reverted.page.draftSaveQueue = Promise.resolve({ draft: reverted.saves.at(-1) })
  reverted.page.onContentInput({ detail: { value: fresh.content } })
  await reverted.page.onSubmit()
  assert.deepEqual(reverted.writes, [], 'saving immediately after reverting must never use the previous snapshot')
  assert.equal(reverted.page.data.saved, true)

  for (const editBase of [original, undefined]) {
    const conflict = scenario({ ...original, editBase, requestId: 'draft', content: '本地改的正文' })
    const pending = load(conflict)
    await tick()
    conflict.resolveFetch(fresh)
    await tick()
    assert.equal(conflict.page.data.editLoading, true)
    for (const label of editBase ? ['正文'] : ['正文', '日期', '地点']) {
      assert.equal(conflict.modal().title, `核对${label}`)
      conflict.modal().success({ confirm: false })
      await tick()
    }
    await pending
    assert.equal(conflict.page.data.content, fresh.content)
    assert.deepEqual(conflict.clears, [['draft', 'record']])
    tag(conflict, 'travel')
    await conflict.page.onSubmit()
    assert.deepEqual(conflict.writes, [tagEdit])
  }

  const failed = scenario(null)
  const rejected = load(failed)
  await tick()
  failed.rejectFetch(new Error('网络断开'))
  await rejected
  assert.equal(failed.page.data.editError, '网络断开')
  const retried = failed.page.onRetryEdit()
  await tick()
  failed.resolveFetch(fresh)
  await retried
  assert.equal(failed.page.data.editError, '')
  assert.equal(failed.page.data.content, fresh.content)
  let releaseDraft
  const draftWait = new Promise(resolve => { releaseDraft = resolve })
  let savedDraft = { ...original, requestId: 'draft', images: [], livePhotos: [], video: '', voice: null }
  const reopen = scenario(() => savedDraft, { draftWait })
  const opening = reopen.page.onLoad({})
  await tick()
  assert.equal(reopen.page.data.draftLoading, true)
  assert.equal(reopen.page.data.content, '')
  reopen.page.onHide()
  assert.equal(reopen.saves.length, 0)
  savedDraft = { ...savedDraft, content: '最新正文', images: ['/private/photo.jpg'] }
  releaseDraft()
  await opening
  assert.equal(reopen.page.data.draftLoading, false)
  assert.equal(reopen.page.data.content, '最新正文')
  assert.deepEqual(reopen.page.data.images, ['/private/photo.jpg'])

  const diskFull = scenario(null, { failSave: true })
  const edit = load(diskFull)
  await tick()
  diskFull.resolveFetch(fresh)
  await edit
  tag(diskFull, 'travel')
  await diskFull.page.onSubmit()
  assert.deepEqual(diskFull.writes, [tagEdit])
  const markup = fs.readFileSync('miniprogram/pages/compose/compose.wxml', 'utf8')
  for (const keepDraft of [true, false]) {
    const recovery = scenario(null, { rejectFirstWrite: true, failSave: keepDraft })
    const openingEdit = load(recovery)
    await tick()
    recovery.resolveFetch(fresh)
    await openingEdit
    recovery.page.onContentInput({ detail: { value: '我的正文' } })
    tag(recovery, 'travel')
    await recovery.page.onSubmit()
    assert.equal(recovery.page.data.editConflict, true)
    assert.match(markup, /bindtap="onSubmit"[^>]*>\s*{{[^\n]*editConflict[^\n]*核对草稿/)
    assert.equal(recovery.page.data.content, '我的正文')
    assert.deepEqual(recovery.clears, [])

    recovery.page.onContentInput({ detail: { value: '冲突后继续写的正文' } })
    const offline = recovery.page.onSubmit()
    await tick()
    if (!keepDraft) assert.equal(recovery.saves.at(-1).content, '冲突后继续写的正文')
    recovery.rejectFetch(new Error('暂时断网'))
    await offline
    assert.equal(recovery.page.data.editConflict, true)
    assert.equal(recovery.page.data.editLoading, false)
    assert.equal(recovery.page.data.content, '冲突后继续写的正文')
    assert.equal(recovery.writes.length, 1)

    const latest = {
      ...fresh, location: null,
      content: keepDraft ? fresh.content : '另一端再次更新',
      editVersions: { ...fresh.editVersions, content: 'new-content-version' },
    }
    const refreshing = recovery.page.onSubmit()
    await tick()
    recovery.resolveFetch(latest)
    await tick()
    assert.match(recovery.modal().title, /核对正文/)
    assert.equal(recovery.writes.length, 1)
    recovery.modal().success({ confirm: keepDraft })
    await refreshing
    assert.equal(recovery.page.data.editConflict, false)
    assert.equal(recovery.page.data.content, keepDraft ? '冲突后继续写的正文' : latest.content)
    assert.equal(recovery.page.data.locationFull, null)
    assert.equal(recovery.page.data.tagSelected, 'travel')
    assert.equal(recovery.writes.length, 1)
    await recovery.page.onSubmit()
    assert.deepEqual(recovery.writes[1], ['record', {
      ...(keepDraft ? { content: '冲突后继续写的正文' } : {}), tag: 'travel',
    }, {
      fields: { content: latest.content, momentDate: latest.momentDate, tag: latest.tag, location: null },
      versions: latest.editVersions,
    }])
  }
  console.log('PASS: unchanged edit drafts, field merge, conflicts, loading retry, queued restoration, and edit with storage failure')
  console.log('PASS #39: in-place conflict review retries the read, preserves unrelated edits, and saves only after confirmation')

  const initial = { ...fresh, editVersions: { ...fresh.editVersions, content: 'v1' } }
  const reviewed = { ...initial, content: '第一次并发修改', editVersions: { ...initial.editVersions, content: 'v2' } }
  async function open(test, moment = initial) {
    const opening = load(test)
    await tick()
    test.resolveFetch(moment)
    return opening
  }
  async function startConflictingEdit(test) {
    await open(test)
    test.page.onContentInput({ detail: { value: '我的正文' } })
    await test.page.onSubmit()
    assert.equal(test.page.data.editConflict, true)
  }

  const beforeReview = scenario(null, { rejectFirstWrite: true })
  await startConflictingEdit(beforeReview)
  const sameTextNewVersion = { ...initial, editVersions: { ...initial.editVersions, content: 'v3' } }
  const restartedBefore = scenario(beforeReview.saves.at(-1))
  const openingBefore = open(restartedBefore, sameTextNewVersion)
  await tick()
  assert.match(restartedBefore.modal()?.title || '', /核对正文/,
    '重启后即使正文值改回原样，字段版本变化也需要确认')
  restartedBefore.modal().success({ confirm: false })
  await openingBefore
  assert.equal(restartedBefore.page.data.content, initial.content)

  const mixed = scenario(null, { rejectFirstWrite: true })
  await open(mixed, { ...initial, tag: 'daily' })
  mixed.page.onContentInput({ detail: { value: '本机正文' } })
  tag(mixed, 'travel')
  await mixed.page.onSubmit()
  const reviewMixed = mixed.page.onSubmit()
  mixed.resolveFetch({ ...reviewed, tag: 'food', editVersions: { content: 'v2', tag: 'tag-v2' } })
  await tick()
  assert.equal(mixed.modal().title, '核对正文')
  assert.match(mixed.modal().content, /草稿：本机正文\n当前：第一次并发修改/)
  mixed.modal().success({ confirm: true })
  await tick()
  assert.equal(mixed.modal().title, '核对标签')
  mixed.modal().success({ confirm: false })
  await reviewMixed
  assert.equal(mixed.page.data.content, '本机正文')
  assert.equal(mixed.page.data.tagSelected, 'food')
  await mixed.page.onSubmit()
  assert.deepEqual(mixed.writes[1][1], { content: '本机正文' })
  console.log('PASS A3: two concurrent fields accept different versions and save only the selected draft field')

  let server = reviewed
  const repeated = scenario(null, {
    writeMoment(input, baseline) {
      if (baseline.versions.content !== server.editVersions.content) {
        throw Object.assign(new Error('回忆的同一字段已在别处修改，请重新打开后核对草稿'), { business: true })
      }
      server = { ...server, ...input }
    },
  })
  await startConflictingEdit(repeated)
  const review = repeated.page.onSubmit()
  repeated.resolveFetch(reviewed)
  await tick()
  server = { ...reviewed, content: '核对弹窗期间的并发修改', editVersions: { ...reviewed.editVersions, content: 'v3' } }
  repeated.modal().success({ confirm: true })
  await review
  assert.equal(repeated.writes.length, 1)
  assert.equal(repeated.saves.at(-1).editBase.content, reviewed.content)
  assert.deepEqual(repeated.saves.at(-1).editVersions, reviewed.editVersions)

  const restartedAfter = scenario(repeated.saves.at(-1))
  await open(restartedAfter, reviewed)
  assert.equal(restartedAfter.modal(), undefined)
  assert.equal(restartedAfter.page.data.content, '我的正文')
  await repeated.page.onSubmit()
  assert.equal(repeated.writes[1][2].versions.content, 'v2')
  assert.equal(server.content, '核对弹窗期间的并发修改')
  assert.equal(repeated.page.data.editConflict, true)
  const rereview = repeated.page.onSubmit()
  repeated.resolveFetch(server)
  await tick()
  repeated.modal().success({ confirm: true })
  await rereview
  assert.equal(repeated.writes.length, 2)
  await repeated.page.onSubmit()
  assert.equal(repeated.writes[2][2].versions.content, 'v3')
  assert.equal(server.content, '我的正文')

  for (const lifecycle of ['onHide', 'onUnload', 'switchUser']) {
    for (const stage of ['fetch', 'modal']) {
      const test = scenario(null, { rejectFirstWrite: true })
      await startConflictingEdit(test)
      test.page.onContentInput({ detail: { value: '核对前的新正文' } })
      const checking = test.page.onSubmit()
      const modalShown = stage === 'modal'
      if (modalShown) {
        test.resolveFetch(reviewed)
        await tick()
        assert.ok(test.modal())
      }
      if (lifecycle === 'switchUser') test.switchUser()
      else test.page[lifecycle]()
      if (modalShown) test.modal().success({ confirm: false })
      else test.resolveFetch(reviewed)
      await tick()
      assert.equal(!!test.modal(), modalShown, `${lifecycle} during ${stage}`)
      await checking
      assert.equal(test.page.data.editConflict, true)
      assert.equal(test.page.data.content, '核对前的新正文')
      assert.equal(test.saves.at(-1).editBase.content, initial.content)
      assert.equal(test.saves.at(-1).content, '核对前的新正文')
      assert.equal(test.writes.length, 1)
      assert.deepEqual(test.clears, [])
      assert.deepEqual(test.toasts, [])
      if (lifecycle === 'onHide') {
        await test.page.onShow()
        const retry = test.page.onSubmit()
        test.resolveFetch(reviewed)
        await tick()
        test.modal().success({ confirm: true })
        await retry
        assert.equal(test.page.data.editConflict, false)
        assert.equal(test.saves.at(-1).editVersions.content, 'v2')
      }
      if (lifecycle === 'switchUser') {
        await test.page.onSubmit()
        assert.equal(test.writes.length, 1)
      }
    }
  }
  console.log('PASS #53: restart detects reverted concurrent edits, a second conflict blocks overwrite, and late lifecycle callbacks preserve the original draft')
}

verify().catch(error => { console.error(error); process.exitCode = 1 })
