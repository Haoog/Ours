const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const { loadCuratedSheet } = require('./curated-sheet-fixture.cjs')

const source = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../miniprogram/pages/profile/profile.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText

const profileMarkup = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/profile/profile.wxml'), 'utf8')
const nicknameRow = profileMarkup.match(/<button\b[^>]*class="[^"]*\bsettings-row--nickname\b[^"]*"[^>]*>[\s\S]*?<\/button>/)?.[0]
assert.match(nicknameRow ?? '', /<text class="settings-title">我的昵称<\/text>/)
const nicknameHandler = nicknameRow.match(/\bbindtap="([^"]+)"/)?.[1]
assert.ok(nicknameHandler, '我的昵称应绑定到页面点击入口')

const themeSource = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../miniprogram/services/theme.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText

const coverSource = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../miniprogram/utils/couple-cover.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText

const ticketSource = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../miniprogram/utils/picked-ticket.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText

function verifyPickedTicketScope() {
  const tickets = {}
  let stored
  vm.runInNewContext(ticketSource, { exports: tickets, wx: {
    getStorageSync: () => stored, setStorageSync(key, value) { stored = value }, removeStorageSync() { stored = undefined },
  } })
  const day = '2026-12-12'
  const ticket = { day, title: ' 看海 ', mode: 'wishes', id: ' same ', pickedAt: '42' }
  const read = (space = 'a', scope = 'first') => tickets.readPickedTicketForReopen(space, day, scope, true)
  stored = JSON.stringify(ticket)
  assert.equal(read().id, 'same')
  assert.equal(read().pickedAt, 42)
  assert.equal(read('b'), null)
  assert.equal(read('a', 'other'), null)
  assert.equal(read('a', ''), null)
  assert.equal(typeof stored, 'string', '无归属单张票根不能写回到空间映射')
  assert.equal(tickets.clearPickedTicketIfMatch('a', { mode: 'wishes', id: 'same' }), false)
  for (const fields of [{ id: ' ' }, { id: 1 }, { pickedAt: 0 }, { pickedAt: -1 }, { pickedAt: 1.5 },
    { pickedAt: '0x10' }, { pickedAt: null }, { pickedAt: undefined }, { day: '2026-12-11' }, { coupleId: 'b' }]) {
    stored = { a: { ...ticket, ...fields } }
    assert.equal(read(), null)
  }
  stored = { ...ticket, spaceId: 'a' }
  assert.equal(read().title, '看海')
  assert.equal(stored.a.wishId, 'same')
  const snapshot = tickets.pickedTicketTime('a', 'wishes', 'same')
  stored = JSON.stringify({ a: { ...ticket, pickedAt: 43 }, b: ticket })
  assert.equal(read().pickedAt, 43)
  assert.equal(tickets.clearPickedTicketIfMatch('a', { mode: 'wishes', id: 'same', pickedAt: snapshot }), false)
  assert.equal(tickets.clearPickedTicketIfMatch('a', { mode: 'food', id: 'same', pickedAt: 43 }), false)
  assert.equal(tickets.clearPickedTicketIfMatch('a', { mode: 'wishes', id: 'same', pickedAt: 43 }), true)
  assert.deepEqual(JSON.parse(JSON.stringify(stored)), { b: ticket })
}
verifyPickedTicketScope()

const avatarSource = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../miniprogram/utils/avatar.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText

const dateSource = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../miniprogram/services/date.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText
const dateService = {}
vm.runInNewContext(dateSource, { exports: dateService })

const storeSource = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../miniprogram/services/store.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText
const storeValidation = {}
vm.runInNewContext(storeSource, { exports: storeValidation, require: id => id === './date' ? dateService : {} })

const memberA = { openid: 'a', nickname: '甲', avatarUrl: 'cloud://a' }
const memberB = { openid: 'b', nickname: '乙', avatarUrl: '/b.png' }
const unbound = { id: 'space', startDate: '2026-01-01', memberA, memberB: null }
const paired = { ...unbound, startDate: '2026-02-01', memberB, partnerWechatId: 'partner' }

function sessionFor(couple, role = 'A') {
  return { status: 'ready', openid: couple[`member${role}`].openid, role, couple, coupleId: couple.id }
}

function harness(initialTheme = '', useAvatarUrlCache = false, todayKey = () => '2026-11-20', daysBetween = date => date === paired.startDate ? 10 : 41) {
  let storedTheme = initialTheme
  let themeWrites = 0
  let storageReadable = true
  let storageWritable = true
  const theme = {}
  vm.runInNewContext(themeSource, {
    exports: theme,
    wx: {
      getStorageSync(key) {
        assert.equal(key, 'OURS_THEME_ID')
        if (!storageReadable) throw new Error('storage read failed')
        return storedTheme
      },
      setStorageSync(key, value) {
        assert.equal(key, 'OURS_THEME_ID')
        themeWrites++
        if (!storageWritable) throw new Error('storage write failed')
        storedTheme = value
      },
    },
  })
  let server = sessionFor(unbound)
  let session = server
  let generation = 0
  function setSession(next) {
    if (next.openid !== session.openid || next.coupleId !== session.coupleId || next.role !== session.role) generation++
    session = next
  }
  let page
  let calendarTimer
  const fadeTimers = new Set()
  let refreshes = 0
  let writeRevision = 0
  let coverWriteRevision = 0
  let now = Date.now()
  let pullStops = 0
  let verifiedSession
  let reuseFreshSession = false
  let nextSessionRead
  const sessionForces = []
  const avatarBatches = []
  const requests = []
  const navigations = []
  const recentReads = []
  const authorContexts = []
  const pageScrolls = []
  const imagePreviews = []
  const writes = []
  const cachedUrls = new Map()
  const invalidated = []
  const modals = []
  const toastOptions = []
  const saves = []
  const uploads = []
  const avatarReleases = []
  const avatarSheets = []
  const avatarImages = []
  const avatarMedia = []
  let deferAvatarSheet = false
  let nextModalError
  const missingLocalFiles = new Set()
  function save(field, value, apply) {
    const captured = generation
    return new Promise((resolve, reject) => {
      saves.push({
        field,
        value,
        fail: reject,
        finish() {
          if (captured === generation) {
            server = { ...session, couple: apply(session.couple, session.role) }
            setSession(server)
          }
          resolve()
        },
      })
    })
  }
  function toDisplayUrl(file) {
    if (!file.startsWith('cloud://')) return Promise.resolve(file)
    if (useAvatarUrlCache && cachedUrls.has(file)) return Promise.resolve(cachedUrls.get(file))
    return new Promise((resolve, reject) => requests.push({ file, resolve, reject }))
  }
  const globalData = {}
  const tickets = {}
  vm.runInNewContext(ticketSource, { exports: tickets, wx: { getStorageSync: key => globalData[key] } })
  const modules = {
    '../../utils/picked-ticket': tickets,
    '../../app': { getAppInstance: () => ({ globalData, waitBoot: async () => {} }) },
    '../../services/cloud-api': {
      getHomeWriteRevision: () => writeRevision,
      getCoupleCoverWriteRevision: () => coverWriteRevision,
    },
    '../../services/session': {
      getSession: () => session,
      getVerifiedReadySession: () => verifiedSession === session && session.status === 'ready' ? session : null,
      isReadySessionFresh: () => reuseFreshSession && verifiedSession === session,
      captureCoupleWriteSession() {
        const captured = generation
        return { getCurrent: () => captured === generation ? session : null }
      },
      async syncSession(force) {
        sessionForces.push(force)
        if (!force && reuseFreshSession && verifiedSession === session) return session
        refreshes++
        if (nextSessionRead) {
          const pending = nextSessionRead
          nextSessionRead = undefined
          if (await pending === 'invalidated') return session
        }
        setSession({ ...server })
        verifiedSession = session
        return session
      },
    },
    '../../services/store': {
      getCouple: () => session.couple,
      getIdentity: () => ({ ...session, nickname: session.couple[`member${session.role}`].nickname }),
      updateProfile(patch) {
        const [field] = Object.keys(patch)
        assert.equal(Object.keys(patch).length, 1)
        return save(field, patch[field], (couple, role) => {
          const member = `member${role}`
          return { ...couple, [member]: { ...couple[member], ...patch } }
        })
      },
      updateStartDate: date => save('startDate', date, couple => ({ ...couple, startDate: date })),
      uploadAvatar(file, track) {
        return new Promise((resolve, reject) => {
          uploads.push({ file, reject, resolve(fileID) {
            track?.(published => avatarReleases.push({ fileID, published }))
            resolve(fileID)
          } })
          if (missingLocalFiles.has(file)) reject(new Error('uploadFile:fail no such file or directory'))
        })
      },
      getRelationshipMembers: () => ({
        me: session.couple[`member${session.role}`],
        partner: session.couple[session.role === 'A' ? 'memberB' : 'memberA'],
      }),
      daysBetween,
      async listHomeRecentMoments(limit) {
        recentReads.push(limit)
        return { items: [], order: 'published' }
      },
      isAnniversaryDate: storeValidation.isAnniversaryDate,
    },
    '../../utils/haptics': { lightHaptic() {} },
    '../../services/moments-list-state': { openMomentsContext(context) {
      authorContexts.push(context)
      return options => {
        assert.equal(options?.discardStale, true)
        assert.equal(context.isCurrent(), false, '取消前必须先使发起页的交接失效')
        return true
      }
    } },
    '../../services/theme': theme,
    '../../services/date': { todayKey, msUntilNextBusinessDay: () => 1000 },
    '../../utils/avatar': {},
    '../../utils/media-url': { toDisplayUrl },
    '../../utils/cloud-url-cache': {
      async resolveCloudUrls(files) {
        avatarBatches.push(Array.from(files))
        return Object.fromEntries(await Promise.all(Array.from(new Set(files), async file => [file, await toDisplayUrl(file)])))
      },
      peekCachedUrl: file => cachedUrls.get(file) || '',
      invalidateCachedUrl(file) {
        invalidated.push(file)
        cachedUrls.delete(file)
      },
    },
  }
  const coverUtils = modules['../../utils/couple-cover'] = {}
  vm.runInNewContext(coverSource, { exports: coverUtils, require(id) {
    assert.equal(id, './cloud-url-cache')
    return modules['../../utils/cloud-url-cache']
  } })
  vm.runInNewContext(avatarSource, {
    exports: modules['../../utils/avatar'],
    Error,
    require: id => modules[`../${id}`],
    wx: {
      showActionSheet(options) {
        assert.deepEqual(Array.from(options.itemList), ['从相册选择', '拍照'])
        avatarSheets.push(options)
        if (!deferAvatarSheet) options.success({ tapIndex: 0 })
      },
      chooseImage(options) {
        assert.equal(options.count, 1)
        assert.deepEqual(Array.from(options.sourceType), ['album'])
        avatarImages.push(options)
      },
      chooseMedia(options) {
        assert.equal(options.count, 1)
        assert.deepEqual(Array.from(options.sourceType), ['album'])
        avatarMedia.push(options)
      },
    },
  })
  const sheetTimers = new Map()
  const sheetEvents = []
  const sheetModule = loadCuratedSheet({
    showLoading: () => sheetEvents.push('loading'), hideLoading: () => sheetEvents.push('hidden'),
    showToast: ({ title }) => sheetEvents.push(title),
  }, {
    setTimeout(callback, delay) { sheetTimers.set(delay, callback); return delay },
    clearTimeout(delay) { sheetTimers.delete(delay) },
  })
  vm.runInNewContext(source, {
    exports: {}, Error, require: id => id === '../../utils/curated-sheet' ? sheetModule : modules[id], Page: value => { page = value },
    Date: class extends Date { static now() { return now } },
    setTimeout: (callback, delay) => {
      if (delay === 200) {
        const entry = { delay, callback }
        fadeTimers.add(entry)
        return entry
      }
      calendarTimer = callback
      return callback
    },
    clearTimeout: timer => {
      if (timer === calendarTimer) calendarTimer = undefined
      else fadeTimers.delete(timer)
    },
    wx: {
      getStorageSync(key) {
        if (!storageReadable) throw new Error('无法读取存储')
        return globalData[key]
      },
      showModal(options) {
        if (nextModalError) {
          const error = nextModalError
          nextModalError = undefined
          throw error
        }
        modals.push(options)
      },
      showToast: options => toastOptions.push({ ...options }),
      navigateTo: options => navigations.push(options),
      stopPullDownRefresh: () => { pullStops++ },
      pageScrollTo: ({ selector, duration }) => pageScrolls.push([selector, duration]),
      previewImage: options => imagePreviews.push(options),
      getFileSystemManager: () => ({
        accessSync(file) {
          if (missingLocalFiles.has(file)) throw new Error('accessSync:fail no such file or directory')
        },
      }),
    },
  })
  page.setData = patch => {
    writes.push({ ...patch })
    Object.assign(page.data, patch)
  }
  return {
    globalData, theme, sheetTimers, sheetEvents,
    page, requests, navigations, writes, cachedUrls, invalidated, modals, toastOptions, saves, uploads, avatarReleases,
    avatarSheets, avatarImages, avatarMedia, imagePreviews, pageScrolls, authorContexts,
    get toasts() { return toastOptions.map(({ title }) => title) },
    get refreshes() { return refreshes },
    get pullStops() { return pullStops },
    setWriteRevision: value => { writeRevision = value },
    setCoverWriteRevision: value => { coverWriteRevision = value },
    fadeTimers,
    flushFadeTimers: () => {
      for (const entry of [...fadeTimers]) {
        fadeTimers.delete(entry)
        entry.callback()
      }
    },
    advanceTime: ms => { now += ms },
    setNow: value => { now = value },
    sessionForces, avatarBatches,
    reuseSession: value => { reuseFreshSession = value },
    get calendarTimer() { return calendarTimer },
    deferSessionRead({ expireCache = true } = {}) {
      if (expireCache) now += 15_000
      assert.equal(nextSessionRead, undefined)
      let resolve, reject
      nextSessionRead = new Promise((yes, no) => { resolve = yes; reject = no })
      return { resolve, reject }
    },
    get storedTheme() { return storedTheme },
    get themeWrites() { return themeWrites },
    setStoredTheme: value => { storedTheme = value },
    setStorageAccess(readable, writable) {
      storageReadable = readable
      storageWritable = writable
    },
    tapNickname: () => {
      const count = modals.length
      page[nicknameHandler]()
      assert.equal(modals.length, count + 1, '点击我的昵称应打开一个编辑框')
      return modals[count]
    },
    selectTheme: id => page.onSelectTheme({ currentTarget: { dataset: { theme: id, themeShowToken: page.data.themeShowToken } } }),
    throwOnNextModal: error => { nextModalError = error },
    deferAvatarSheet: () => { deferAvatarSheet = true },
    finishAvatarChange: (file = '/selected.png') => avatarMedia.at(-1).success({ tempFiles: [{ tempFilePath: file }] }),
    reclaimLocalFile: file => missingLocalFiles.add(file),
    get server() { return server },
    setServer: value => { server = value },
    recentReads,
    switchSession: value => { server = value; setSession(value) },
  }
}

async function verifyFreshProfileSessionAndAvatarBatch() {
  const run = harness('', true)
  const { page } = run
  const partnerAvatar = 'cloud://partner'
  run.switchSession(sessionFor({ ...paired, memberB: { ...memberB, avatarUrl: partnerAvatar } }))
  run.reuseSession(true)
  const first = page.onShow()
  await nextTurn()
  assert.deepEqual(run.avatarBatches, [[memberA.avatarUrl, partnerAvatar]])
  for (const { file, resolve } of run.requests) {
    const url = file.replace('cloud://', '/') + '.png'
    run.cachedUrls.set(file, url)
    resolve(url)
  }
  await first
  page.onHide()
  run.setServer(sessionFor({ ...paired, memberB: { ...memberB, avatarUrl: partnerAvatar }, usage: { momentCount: 12 } }))
  run.setWriteRevision(1)
  const returned = page.onShow()
  assert.equal(page.data.youAvatarSrc, '/a.png')
  assert.equal(page.data.themAvatarSrc, '/partner.png')
  await returned
  assert.deepEqual(run.sessionForces, [true, true])
  assert.equal(run.refreshes, 2)
  assert.equal(page.data.spaceStats.momentCount, 12)
  assert.equal(page.data.profileConfirmation, 'confirmed')
  assert.equal(page.data.youAvatarSrc, '/a.png')
  assert.equal(page.data.themAvatarSrc, '/partner.png')
  run.setServer(sessionFor({ ...paired, memberB: { ...memberB, avatarUrl: partnerAvatar }, usage: { momentCount: 11 } }))
  await page.onRetryProfile()
  assert.deepEqual(run.sessionForces, [true, true, true])
  assert.equal(run.refreshes, 3)
  assert.equal(page.data.spaceStats.momentCount, 11)
  page.onUnload()
}

function nextTurn() {
  return new Promise(resolve => setImmediate(resolve))
}

async function startTwoShows(run) {
  const first = run.page.onShow()
  await nextTurn()
  assert.equal(run.requests.length, 1, '第一次进入应在未绑定快照的头像处等待')
  run.page.onHide?.()
  run.setServer(sessionFor(paired))
  const second = run.page.onShow()
  await nextTurn()
  assert.equal(run.refreshes, 2)
  assert.deepEqual(run.requests.map(({ file }) => file), ['cloud://a', 'cloud://a'])
  assert.equal(run.page.data.youName, '甲')
  assert.equal(run.page.data.themName, '乙')
  assert.equal(run.page.data.bound, true)
  assert.equal(run.page.data.startDate, paired.startDate)
  assert.equal(run.page.data.days, 10)
  assert.equal(run.page.data.partnerWechatId, 'partner')
  assert.equal(run.page.data.themAvatarSrc, '/b.png', '对方的快速头像不能等待自己的慢头像')
  assert.equal(run.page.data.youAvatarSrc, '', '慢头像此时还没有响应')
  return { first, second }
}

async function verifyLatestShow() {
  const run = harness()
  const { first, second } = await startTwoShows(run)
  run.requests[1].resolve('/new-a.png')
  await second
  const expected = {
    youName: '甲', themName: '乙', youAvatarSrc: '/new-a.png', themAvatarSrc: '/b.png',
    startDate: '2026-02-01', days: 10, role: 'A', bound: true, partnerWechatId: 'partner',
  }
  for (const [field, value] of Object.entries(expected)) assert.equal(run.page.data[field], value, field)
  const writeCount = run.writes.length
  run.requests[0].resolve('/old-a.png')
  await first
  assert.equal(run.page.data.bound, true, '旧头像结果把已连接覆盖成了待连接')
  assert.equal(run.writes.length, writeCount, '旧请求不得回写任何页面字段')
}

async function verifyUnload() {
  const run = harness()
  const { first, second } = await startTwoShows(run)
  run.page.onUnload()
  const writeCount = run.writes.length
  run.requests[1].resolve('/new-a.png')
  run.requests[0].resolve('/old-a.png')
  await Promise.all([first, second])
  assert.equal(run.writes.length, writeCount, '页面卸载后，最新和旧头像请求均不得回写')

  const beforeBoot = harness()
  const showing = beforeBoot.page.onShow()
  beforeBoot.page.onUnload()
  await showing
  assert.equal(beforeBoot.refreshes, 0, '页面卸载后，启动中的 onShow 不得发起刷新')

  const avatarEdit = harness()
  const avatarPageShown = avatarEdit.page.onShow()
  await nextTurn()
  avatarEdit.requests[0].resolve('/old-a.png')
  await avatarPageShown
  const changingAvatar = avatarEdit.page.onTapAvatar({ currentTarget: { dataset: { slot: 'A' } } })
  avatarEdit.page.onUnload()
  avatarEdit.finishAvatarChange()
  await changingAvatar
  assert.equal(avatarEdit.refreshes, 1, '页面卸载后，换头像回调不得重新发起刷新')
}

async function verifyAccountIsolation() {
  const run = harness()
  const first = run.page.onShow()
  await nextTurn()
  assert.equal(run.page.data.youName, '甲')
  run.switchSession(sessionFor(paired, 'B'))
  run.requests[0].resolve('/old-a.png')
  await first
  assert.equal(run.page.data.youName, '你', '会话切换时清除已显示的旧资料')
  assert.equal(run.page.data.youAvatarSrc, '', '其他账号的头像不得回写')

  const second = run.page.onShow()
  await nextTurn()
  run.requests[1].resolve('/a-as-partner.png')
  await second
  assert.equal(run.page.data.role, 'B')
  assert.equal(run.page.data.youName, '乙')
  assert.equal(run.page.data.youAvatarSrc, '/b.png')
  assert.equal(run.page.data.themName, '甲')
  assert.equal(run.page.data.themAvatarSrc, '/a-as-partner.png')

  run.switchSession(sessionFor(unbound))
  const reopened = run.page.onShow()
  await nextTurn()
  assert.equal(run.page.data.youAvatarSrc, '')
  assert.equal(run.page.data.themAvatarSrc, '')
  assert.equal(run.page.data.partnerWechatId, '')
  run.requests[2].resolve('/a-as-self.png')
  await reopened
  assert.equal(run.page.data.role, 'A')
  assert.equal(run.page.data.youAvatarSrc, '/a-as-self.png')
  assert.equal(run.page.data.themName, 'TA')
  assert.equal(run.page.data.bound, false)
}

async function verifyAvatarRefreshFailure() {
  const run = harness()
  const shown = run.page.onShow()
  await nextTurn()
  run.requests[0].resolve('/known-avatar.png')
  await shown

  const retry = run.page.onRetryProfile()
  await nextTurn()
  run.requests[1].resolve('')
  await retry
  assert.equal(run.page.data.youAvatarSrc, '/known-avatar.png')
  assert.match(run.page.data.profileError, /头像加载失败/)

  run.setServer(sessionFor({ ...unbound, memberA: { ...memberA, avatarUrl: 'cloud://replacement' } }))
  const replaced = run.page.onRetryProfile()
  await nextTurn()
  assert.equal(run.page.data.youAvatarSrc, '', '资料已更换头像时不能显示旧图')
  run.requests[2].resolve('/replacement.png')
  await replaced
  assert.equal(run.page.data.youAvatarSrc, '/replacement.png')
  assert.equal(run.page.data.profileError, '')
}

async function verifyNativeAvatarFailure() {
  const run = harness()
  const couple = { ...paired, memberB: { ...memberB, avatarUrl: 'cloud://b' } }
  run.switchSession(sessionFor(couple))
  const shown = run.page.onShow()
  await nextTurn()
  run.cachedUrls.set('cloud://a', '/failed-a.png')
  run.requests[0].resolve('/failed-a.png')
  run.requests[1].resolve('/partner.png')
  await shown
  assert.equal(run.page.data.youAvatarSrc, '/failed-a.png')
  const failure = { currentTarget: { dataset: { field: 'youAvatarSrc', token: run.page.data.youAvatarToken } } }
  run.page.onAvatarImageError?.(failure)
  assert.equal(run.page.data.youAvatarSrc, '', '图片下载失败后应显示头像占位')
  assert.equal(run.page.data.themAvatarSrc, '/partner.png')
  assert.match(run.page.data.profileError, /头像加载失败/, '对方头像加载成功后仍应保留重试入口')
  assert.deepEqual(run.invalidated, ['cloud://a'])

  const retry = run.page.onRetryProfile()
  await nextTurn()
  run.requests[2].resolve('/recovered-a.png')
  run.requests[3].resolve('/partner.png')
  await retry
  run.page.onAvatarImageError(failure)
  assert.equal(run.page.data.youAvatarSrc, '/recovered-a.png', '旧图片错误不得清除恢复后的头像')
  assert.equal(run.page.data.profileError, '')
  assert.deepEqual(run.invalidated, ['cloud://a'])

  run.cachedUrls.set('cloud://a', '/newer-cached-a.png')
  run.page.onAvatarImageError({ currentTarget: { dataset: { field: 'youAvatarSrc', token: run.page.data.youAvatarToken } } })
  assert.equal(run.page.data.youAvatarSrc, '')
  assert.equal(run.cachedUrls.get('cloud://a'), '/newer-cached-a.png', '只失效与失败图片匹配的链接')
  const markup = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/profile/profile.wxml'), 'utf8')
  for (const slot of ['you', 'them']) {
    assert.match(markup, new RegExp(`<image[^>]*data-field="${slot}AvatarSrc"[^>]*data-token="{{${slot}AvatarToken}}"[^>]*binderror="onAvatarImageError"`))
  }
}

async function showProfile(run, load = () => {
  run.advanceTime(15_000)
  return run.page.onShow()
}) {
  const requestCount = run.requests.length
  const showing = load()
  await nextTurn()
  assert.equal(run.requests.length, requestCount + 1)
  run.requests[requestCount].resolve('/old-a.png')
  await showing
}

async function verifyProfileTabCache() {
  const run = harness('', true)
  const { page } = run
  run.cachedUrls.set(memberA.avatarUrl, '/signed-avatar.png')
  run.setServer(sessionFor(paired))
  try {
    await page.onShow()
    assert.equal(page.data.profileConfirmation, 'confirmed')
    const initial = run.refreshes
    const initialAvatarReads = run.avatarBatches.length
    page.onHide()
    run.globalData.ours_picked_ticket_v1 = { space: { day: '2026-11-20', mode: 'food', title: '寿喜烧', id: 'suki', pickedAt: 1 } }
    run.advanceTime(14_999)
    const start = run.writes.length
    await page.onShow()
    assert.equal(page.data.pickedTicket.subtitle, '今晚去吃 · 寿喜烧')
    page.onTapPicks()
    assert.equal(run.navigations.at(-1).url, '/subpages/picks/picks?mode=food&ticket=1')
    delete run.globalData.ours_picked_ticket_v1
    assert.equal(run.refreshes, initial, '有效期内切 Tab 不发 bootstrap')
    assert.equal(run.avatarBatches.length, initialAvatarReads, '有效期内切 Tab 不重新解析头像')
    assert.equal(run.writes.slice(start).some(patch => patch.profileConfirmation === 'checking'), false, '切 Tab 不闪回连线状态')
    assert.equal(page.data.profileConfirmation, 'confirmed')

    page.onHide()
    run.advanceTime(1)
    await page.onShow()
    assert.equal(page.data.pickedTicket, null)
    assert.equal(run.refreshes, initial + 1, '缓存满 15 秒强制刷新')
    assert.equal(run.sessionForces.at(-1), true)

    page.onHide()
    run.setWriteRevision(1)
    await page.onShow()
    assert.equal(run.refreshes, initial + 2, '其他页面完成写入后强制刷新')

    page.onHide()
    run.setWriteRevision(undefined)
    const staleRead = run.deferSessionRead({ expireCache: false })
    const returning = page.onShow()
    await nextTurn()
    run.setWriteRevision(2)
    staleRead.resolve()
    await returning
    assert.equal(run.refreshes, initial + 3, '进行中的写入跳过缓存')
    page.onHide()
    await page.onShow()
    assert.equal(run.refreshes, initial + 4, '写入期间读取的资料不能成为缓存')

    await page.onPullDownRefresh()
    assert.equal(run.refreshes, initial + 5, '有效缓存内主动下拉仍强制刷新')
    assert.equal(run.sessionForces.at(-1), true)
    assert.equal(run.pullStops, 1)

    page.onHide()
    run.switchSession(sessionFor(paired, 'B'))
    run.switchSession(sessionFor(paired, 'A'))
    await page.onShow()
    assert.equal(run.refreshes, initial + 6, '账号往返即使显示范围相同也必须重新确认')
  } finally {
    page.onUnload()
  }
  console.log('资料页缓存专项通过（无连线闪烁、TTL 边界、待写入、跨页写入、下拉和会话往返）')
}

async function verifyPostcardIntent({ render, find }) {
  const run = harness()
  const { page, globalData } = run
  run.switchSession(sessionFor(paired))
  const title = '相伴第 520 天'
  globalData.pendingProfilePostcard = { milestoneTitle: title }
  const slow = run.deferSessionRead()
  const entering = page.onShow()
  await nextTurn()
  assert.equal(globalData.pendingProfilePostcard, undefined)
  assert.equal(page.data.postcardOpen, false, '缓存尚未确认时不提前打开')
  slow.resolve()
  await nextTurn()
  const sheet = () => find(render(page.data), node => node.tag === 'wx-postcard-sheet')
  assert.equal(sheet().attr.title, title)
  assert.equal(sheet().attr.milestoneTitle, title)
  assert.equal(sheet().attr.mode, 'couple')
  page.onCuratedSheetReady({ detail: { attempt: page.data.sheetAttempt } })
  page.onClosePostcard()
  run.requests[0].resolve('/a.png')
  await entering
  page.onHide()
  await page.onShow()
  assert.equal(page.data.postcardOpen, false, '返回不重放已消费意图')
  page.onHide()
  globalData.pendingProfilePostcard = {}
  await page.onShow()
  assert.equal(sheet().attr.title, '双人纪念明信片')
  assert.equal(run.refreshes, 1, '命中缓存可立即打开')
  const oldAttempt = page.data.sheetAttempt
  run.sheetTimers.get(250)()
  run.sheetTimers.get(8000)()
  assert.deepEqual(run.sheetEvents, ['loading', 'hidden', '加载失败，请重试'])
  assert.equal(page.data.postcardOpen, false)
  assert.equal(run.sheetTimers.size, 0)
  page.onOpenPostcard()
  page.onCuratedSheetReady({ detail: { attempt: oldAttempt } })
  assert.equal(run.sheetTimers.size, 2, '迟到回执不撤销新一轮加载')
  page.onCuratedSheetReady({ detail: { attempt: page.data.sheetAttempt } })
  assert.equal(run.sheetTimers.size, 0)
  assert.equal(page.data.postcardOpen, true)
  page.onClosePostcard()
  page.onHide()
  globalData.pendingProfilePostcard = { milestoneTitle: title }
  const stale = run.deferSessionRead()
  const pending = page.onShow()
  await nextTurn()
  run.switchSession(sessionFor(paired, 'B'))
  stale.resolve()
  await nextTurn()
  run.requests.at(-1).resolve('/a.png')
  await pending
  assert.equal(page.data.postcardOpen, false, '账号变化后丢弃旧题签')
  page.onUnload()
  const single = harness()
  single.globalData.pendingProfilePostcard = { milestoneTitle: title }
  await showProfile(single)
  assert.equal(single.page.data.postcardOpen, false)
  assert.equal(single.globalData.pendingProfilePostcard, undefined)
  single.page.onUnload()
  console.log('纪念卡直达通过（慢加载、一次消费、缓存、切账号和单人）')
}

async function verifyPostcardProfileReturn({ render, find }) {
  const run = harness()
  const partnerFile = 'cloud://partner-avatar'
  run.setServer(sessionFor({ ...paired, memberB: { ...memberB, avatarUrl: partnerFile } }))
  const showing = run.page.onShow()
  await nextTurn()
  for (const request of run.requests) request.resolve('/signed-avatar.png')
  await showing
  const { page } = run
  page.onOpenPostcard()
  const sheet = find(render(page.data), node => node.tag === 'wx-postcard-sheet' || node.tag === 'postcard-sheet')
  assert.ok(sheet, '打开双人明信片')
  assert.equal(sheet.attr['bind:sheetready'], 'onCuratedSheetReady')
  page.onCuratedSheetReady({ detail: { attempt: page.data.sheetAttempt } })
  assert.equal(sheet.attr.dateLabel, page.data.dateEnd)
  assert.equal(sheet.attr.youAvatar, memberA.avatarUrl)
  assert.equal(sheet.attr.themAvatar, partnerFile)
  assert.equal(sheet.attr['bind:previewstart'], 'onPostcardPreviewStart')
  assert.equal(sheet.attr['bind:previewcancel'], 'onPostcardPreviewCancel')

  const refreshes = run.refreshes
  page.onPostcardPreviewStart()
  page.onHide()
  await page.onShow()
  assert.equal(run.refreshes, refreshes, '原生预览返回保留明信片')
  assert.equal(page.data.postcardOpen, true)

  page.onPostcardPreviewStart()
  page.onPostcardPreviewCancel()
  page.onHide()
  run.advanceTime(15_000)
  const requestCount = run.requests.length
  const returning = page.onShow()
  await nextTurn()
  for (const request of run.requests.slice(requestCount)) request.resolve('/signed-avatar.png')
  await returning
  assert.equal(run.refreshes, refreshes + 1, '预览调用失败后，正常返回仍重新刷新')

  page.onClosePostcard()
  page.confirmedAvatar = { fileID: memberA.avatarUrl, path: '/local-avatar.png', isSessionCurrent: () => true }
  page.onOpenPostcard()
  assert.equal(page.data.youAvatarSource, '/local-avatar.png')
  page.onUnload()
}

async function verifyPostcardNativeFallback() {
  const postcardSource = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../miniprogram/subpages/curated/components/postcard-sheet/postcard-sheet.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText
  const calls = []
  const fileID = 'cloud://postcard/avatar.png'
  let signedUrls = []
  const wx = {
    getImageInfo({ src, success, fail }) {
      calls.push(src)
      if (src === '/temp-avatar.png') success({ path: src })
      else fail()
    },
    cloud: { downloadFile({ fileID: requested, success }) {
      calls.push(requested)
      success({ tempFilePath: '/temp-avatar.png' })
    } },
    showModal({ success }) { success({ confirm: true }) },
    openSetting({ fail }) { fail() },
  }
  let now = 0
  let resolveElapsed = 0
  const timeouts = []
  let component
  const sandbox = { wx, Date: { now: () => now }, setTimeout(callback, delay) {
    timeouts.push(delay)
    return setTimeout(callback, delay)
  }, clearTimeout, Component(definition) { component = definition }, exports: {}, require(id) {
    if (id.endsWith('/theme')) return { getThemeId: () => 'cream', getThemeColor: token => token }
    if (id.endsWith('/haptics')) return { lightHaptic() {} }
    if (id.endsWith('/truncate-text')) return { truncateText: (text, limit) => {
      const clusters = new Intl.Segmenter('zh', { granularity: 'grapheme' }).segment(text)
      return Array.from(clusters, ({ segment }) => segment).slice(0, limit).join('')
    } }
    if (!id.endsWith('/cloud-url-cache')) return {}
    return {
      resolveCloudUrl: async source => {
        calls.push('resolve')
        assert.equal(source, fileID)
        now += resolveElapsed
        return signedUrls.shift()
      },
      invalidateCachedUrl: source => { calls.push('invalidate'); assert.equal(source, fileID) },
    }
  } }
  const canvasText = {}
  const typographySource = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../miniprogram/subpages/curated/components/postcard-sheet/canvas-text.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText
  vm.runInNewContext(typographySource, { exports: canvasText, require: sandbox.require })
  vm.runInNewContext(postcardSource + '\nObject.assign(exports, { loadCardPhoto, openAlbumSettings, cancelPreview, previews })', {
    ...sandbox, require: id => id.endsWith('/canvas-text') ? canvasText : sandbox.require(id),
  })
  const { loadCardPhoto, openAlbumSettings, cancelPreview, previews } = sandbox.exports
  const cellWidth = value => [...new Intl.Segmenter().segment(value)].length
  const wrapCells = (value, width, lines) => Array.from(canvasText.wrapText(cellWidth, value, width, lines))
  assert.deepEqual(wrapCells('半夜两点半的晚安语音。', 10, 2), ['半夜两点半的晚安语', '音。'])
  assert.deepEqual(wrapCells('甲👩‍❤️‍👩。', 2, 2), ['甲', '👩‍❤️‍👩。'])
  // 共享排印严格限制行宽，不再允许末尾标点多占一个字格。
  assert.deepEqual(wrapCells('甲。', 1, 2), ['…'], '只容一个字格时不能让标点独占下一行')
  assert.deepEqual(wrapCells('甲乙。', 2, 1), ['甲…'])
  assert.deepEqual(wrapCells('甲乙。丙', 2, 1), ['甲…'])
  assert.deepEqual(wrapCells('甲乙，。丙', 3, 3), ['甲', '乙，。', '丙'])
  assert.deepEqual(wrapCells('甲乙，。丙', 3, 2), ['甲', '乙，…'])
  assert.deepEqual(wrapCells('甲乙\n丙丁。', 2, 2), ['甲乙', '丙…'])
  assert.deepEqual(wrapCells('今天太开心了！！！！！！', 6, 1), ['今天太开心…'], '连续标点应在行宽内使用省略号截断')
  const mediaPreview = () => ({ aborted: false, cancelMedia: new Set() })
  const canvas = { createImage: () => ({ width: 10, height: 10, set src(value) { this.onload() } }) }
  assert.ok(await loadCardPhoto(canvas, fileID, mediaPreview()))
  assert.deepEqual(calls.splice(0), ['resolve', fileID], '空签链只签一次并直接解码下载路径')
  signedUrls = ['https://example.invalid/first', 'https://example.invalid/second']
  assert.ok(await loadCardPhoto(canvas, fileID, mediaPreview()))
  assert.deepEqual(calls.splice(0), ['resolve', 'https://example.invalid/first', 'invalidate', 'resolve', 'https://example.invalid/second', fileID])
  signedUrls = ['https://example.invalid/same', 'https://example.invalid/same']
  assert.ok(await loadCardPhoto(canvas, fileID, mediaPreview()))
  assert.deepEqual(calls.splice(0), ['resolve', 'https://example.invalid/same', 'invalidate', 'resolve', fileID])

  timeouts.length = 0
  resolveElapsed = 3900
  signedUrls = ['https://example.invalid/slow']
  wx.getImageInfo = ({ fail }) => { now += 5000; fail() }
  wx.cloud.downloadFile = ({ fileID: requested, success }) => {
    assert.equal(requested, fileID)
    assert.ok(now > 8000, '旧全局截止时间过去后仍能开始下载')
    now += 6900
    success({ tempFilePath: '/temp-avatar.png' })
  }
  const decoded = { width: 10, height: 10, set src(value) {
    assert.equal(value, '/temp-avatar.png')
    now += 2400
    this.onload()
  } }
  assert.equal(await loadCardPhoto({ createImage: () => decoded }, fileID, mediaPreview()), decoded)
  assert.equal(decoded.onload, null)
  assert.equal(decoded.onerror, null)
  assert.deepEqual(calls.splice(0), ['resolve', 'invalidate', 'resolve'])
  assert.deepEqual(timeouts, [4000, 5000, 4000, 7000, 2500])

  let imageInfo
  wx.getImageInfo = options => { imageInfo = options }
  const owner = {}
  const preview = mediaPreview()
  previews.set(owner, preview)
  const pending = loadCardPhoto({ createImage: () => assert.fail('取消后不得解码') }, '/late.png', preview)
  assert.equal(preview.cancelMedia.size, 1)
  cancelPreview(owner)
  assert.equal(preview.cancelMedia.size, 0)
  imageInfo.success({ path: '/late.png' })
  assert.equal(await pending, undefined)

  const decoding = { width: 10, height: 10 }
  const decodePreview = mediaPreview()
  previews.set(owner, decodePreview)
  const abortedDecode = loadCardPhoto({ createImage: () => decoding }, '/local.png', decodePreview)
  imageInfo.success({ path: '/local.png' })
  await nextTurn()
  const lateLoad = decoding.onload
  assert.equal(typeof lateLoad, 'function')
  cancelPreview(owner)
  assert.equal(decoding.onload, null)
  assert.equal(decoding.onerror, null)
  lateLoad()
  assert.equal(await abortedDecode, undefined)

  const open = () => openAlbumSettings(() => true, () => calls.push('previewstart'), () => calls.push('previewcancel'))
  open()
  assert.deepEqual(calls.splice(0), ['previewstart', 'previewcancel'])
  wx.openSetting = () => { throw new Error('open setting unavailable') }
  open()
  assert.deepEqual(calls, ['previewstart', 'previewcancel'])

  const noOp = () => {}
  const texts = []
  const context = {
    setTransform: noOp, fillRect: () => { texts.length = 0 }, strokeRect: noOp,
    save: noOp, restore: noOp, beginPath: noOp, closePath: noOp, moveTo: noOp,
    lineTo: noOp, arcTo: noOp, fill: noOp, stroke: noOp, clip: noOp, drawImage: noOp,
    measureText(value) { return { width: value.length * parseInt(this.font, 10) } },
    fillText(value, x, y) { texts.push({ value, x, y }) },
  }
  canvas.getContext = () => context
  let queries = 0
  let availableOn = 3
  const card = {
    ...component.methods,
    properties: {
      visible: true, mode: 'moment', title: '存为相纸明信片', imageUrl: '/cover.png', caption: '一行文案',
      dateLabel: '', location: '', author: '', days: 0, startDate: '', youName: '', themName: '',
      youAvatar: '', themAvatar: '', monthLabel: '', summaryLine: '', metaLine: '', mediaHint: '',
    },
    data: { ...component.data, visible: true },
    setData(values) { Object.assign(this.data, values) },
    triggerEvent: noOp,
    createSelectorQuery() {
      let callback
      return {
        select() { return this },
        node(fn) { callback = fn; return this },
        exec() { callback(++queries >= availableOn ? { node: canvas } : null) },
      }
    },
  }
  wx.nextTick = queueMicrotask
  card.updateArt()
  const firstLookup = new Promise(resolve => { wx.getImageInfo = resolve })
  component.lifetimes.ready.call(card)
  const firstPreview = previews.get(card)
  const coverRequest = await firstLookup
  assert.equal(queries, 3, '第三次查询取得冷启动 Canvas')
  assert.equal(firstPreview.photoPending, true)
  assert.ok(texts.some(({ value }) => value === '正在冲洗相纸…'))
  const captionY = texts.find(({ value }) => value === '一行文案').y
  coverRequest.fail()
  await firstPreview.ready
  assert.equal(firstPreview.photoPending, false)
  assert.equal(card.data.photoFailed, true)
  assert.ok(texts.some(({ value }) => value === '一行文案'))
  wx.canvasToTempFilePath = ({ canvas: actual, success }) => {
    assert.equal(actual, canvas)
    success({ tempFilePath: '/postcard.png' })
  }
  const saves = []
  wx.saveImageToPhotosAlbum = ({ filePath, success }) => { saves.push(filePath); success() }
  await card.onSave()
  assert.deepEqual(saves, [], '缺图时禁止静默保存文字卡片')
  wx.showModal = ({ success }) => success({ confirm: true })
  card.onTextOnly()
  await card.onSave()
  assert.deepEqual(saves, ['/postcard.png'], '确认切换后的文字卡片仍可保存')
  wx.getImageInfo = ({ fail }) => fail()
  card.refreshPreview()
  await previews.get(card).ready
  wx.getImageInfo = ({ success }) => success({ path: '/cover.png' })
  card.onRetryPhoto()
  await previews.get(card).ready
  assert.equal(card.data.photoFailed, false)
  assert.equal(texts.find(({ value }) => value === '一行文案').y, captionY, '占位与真实照片的文案在同一位置')

  availableOn = queries + 4
  card.refreshPreview()
  await previews.get(card).ready
  assert.equal(previews.get(card).canvas, undefined)
  await card.onSave()
  assert.deepEqual(saves, ['/postcard.png', '/postcard.png'], '导出前可重新挂载 Canvas')

  Object.assign(card.properties, { imageUrl: '', caption: '', mediaHint: '留声 · 12″' })
  card.updateArt()
  card.refreshPreview()
  await previews.get(card).ready
  assert.ok(texts.some(({ value }) => value === '留声 · 12″'))
  assert.ok(texts.some(({ value }) => value === '这一刻的声音，留在纸上'))

  for (const layout of ['classic', 'editorial']) {
    for (const mediaHint of ['', '留声 · 18″']) {
      for (const count of [1, 2, 3, 4, 5]) {
        const caption = Array(count).fill('信笺').join('\n')
        Object.assign(card.properties, { caption, mediaHint })
        card.updateArt()
        card.setData({ layout })
        card.paintPreview()
        const captionLines = texts.filter(({ value }) => value === '信笺')
        assert.equal(captionLines.length, count)
        const mark = texts.find(({ value }) => value === (mediaHint || '—'))
        const blockTop = mark.y - (mediaHint ? 25 + 13 * 0.7 : 20 * 0.7)
        const blockBottom = captionLines.at(-1).y + 24 * 0.7
        const boxCenter = layout === 'classic' ? (123 + 386) / 2 : (92 + 432) / 2
        const opticalLift = boxCenter - (blockTop + blockBottom) / 2
        assert.ok(opticalLift >= 4 && opticalLift <= 8, `${layout} ${mediaHint || '纯文字'} ${count} 行光学居中`)
      }
    }
  }

  Object.assign(card.properties, {
    mode: 'recap', imageUrl: '/cover.png', monthLabel: '冬'.repeat(30),
    summaryLine: '记'.repeat(60), metaLine: '月'.repeat(60), caption: '信'.repeat(60),
  })
  card.updateArt()
  card.refreshPreview()
  await previews.get(card).ready
  for (const layout of ['classic', 'editorial']) {
    card.setData({ layout })
    card.paintPreview()
    const captionLines = texts.filter(({ value }) => value.startsWith('信信'))
    assert.equal(captionLines.length, 2)
    assert.ok(captionLines.every(({ y }) => y + 13 * 0.7 < 452), `${layout} 的回顾文案行框高于 y=452`)
  }
  console.log('明信片 Canvas 冷启、照片重试、保底保存、语音排印及双行回顾验收通过')
}

async function verifyDateSaveAcrossShows() {
  const run = harness()
  await showProfile(run)
  const nextDate = paired.startDate
  run.page.onPickStartDate({ detail: { value: nextDate } })
  const saving = run.modals[0].success({ confirm: true })
  assert.equal(run.saves[0].field, 'startDate')
  assert.equal(run.saves[0].value, nextDate)
  run.page.onHide()
  await showProfile(run)
  assert.equal(run.page.data.startDate, unbound.startDate)
  assert.equal(run.page.data.dateLocked, true)
  run.page.onPickStartDate({ detail: { value: '2026-03-01' } })
  assert.equal(run.modals.length, 1, '保存中返回页面，不能重复确认日期')
  run.saves[0].finish()
  await saving
  assert.equal(run.page.data.startDate, nextDate)
  assert.equal(run.page.data.days, 10)
  assert.equal(run.page.data.dateLocked, false)
  run.requests.at(-1).resolve('/old-a.png')
}

async function verifyAvatarSave() {
  const run = harness()
  await showProfile(run)
  const saving = run.page.onTapAvatar({ currentTarget: { dataset: { slot: 'A' } } })
  run.finishAvatarChange()
  await nextTurn()
  assert.equal(run.page.data.avatarSaving, true)
  assert.equal(run.uploads[0].file, '/selected.png')
  run.uploads[0].resolve('cloud://selected')
  await nextTurn()
  assert.equal(run.saves[0].field, 'avatarUrl')
  assert.equal(run.saves[0].value, 'cloud://selected')
  run.saves[0].finish()
  await nextTurn()
  assert.equal(run.requests.at(-1).file, 'cloud://selected')
  run.requests.at(-1).resolve('/saved-avatar.png')
  await saving
  assert.equal(run.page.data.youAvatarSrc, '/saved-avatar.png')
  assert.equal(run.page.data.youName, memberA.nickname)
  assert.equal(run.page.data.avatarSaving, false)
  assert.equal(run.page.data.avatarRetry, false)
  assert.deepEqual(run.toasts, ['头像已更新'])
}

function verifySharedViews() {
  const tab = compileProfileView('custom-tab-bar/index')
  const tabData = { tabs: [{}, {}, {}], menuOpen: true, hidden: false }
  const menu = hasDraft => tab.render({ ...tabData, hasDraft })
  const plus = tab.find(menu(false), node => tab.inClass(node, 'tab-bar__compose'))
  assert.equal(plus.attr['bind:longpress'], 'onComposeLongPress')
  assert.equal(plus.attr['bind:tap'], 'onComposeTap')
  assert.equal(tab.find(menu(false), node => node.attr?.['data-action'] === 'resume'), undefined)
  assert.equal(tab.find(menu(true), node => node.attr?.['data-action'] === 'resume').attr.bindtap, 'chooseCompose')
  assert.equal(tab.find(menu(true), node => node.tag === 'wx-picker').attr.bindchange, 'chooseDate')
  assert.equal(tab.find(tab.render({ ...tabData, hidden: true }), node => tab.inClass(node, 'quick-menu')), undefined)
  const sheet = compileProfileView('components/bottom-sheet/bottom-sheet')
  const panel = draggable => sheet.render({ visible: true, draggable, dragY: draggable ? 35 : 0 })
  assert.equal(sheet.find(panel(false), node => node.attr?.catchtouchmove === 'onGripMove'), undefined)
  assert.ok(sheet.inClass(sheet.find(panel(true), node => node.attr?.catchtouchmove === 'onGripMove'), 'sheet-handle'))
  assert.match(sheet.find(panel(true), node => sheet.inClass(node, 'sheet-panel')).attr.style, /translateY\(35px\)/)
  const empty = compileProfileView('components/empty-state/empty-state')
  const compact = size => empty.find(empty.render({ size }), node => empty.inClass(node, 'empty-state--compact'))
  assert.ok(compact('compact'))
  assert.equal(compact('default'), undefined)
}

function compileProfileView(relative = 'pages/profile/profile') {
  const profileDir = path.join(__dirname, '../miniprogram', path.dirname(relative))
  const filename = `./${path.basename(relative)}.wxml`
  const devToolsCompiler = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
  const bundledCompiler = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }[process.platform]
  const compiler = process.env.WXML_COMPILER || (process.platform === 'darwin' && fs.existsSync(devToolsCompiler) ?
    devToolsCompiler : require.resolve(`miniprogram-compiler/bin/${bundledCompiler}`))
  if (process.platform !== 'win32' && !(fs.statSync(compiler).mode & 0o100)) {
    fs.chmodSync(compiler, (fs.statSync(compiler).mode & 0o777) | 0o100)
  }
  const view = vm.createContext({ window: {}, console })
  vm.runInContext(execFileSync(compiler, [filename], { cwd: profileDir, encoding: 'utf8' }), view)
  const render = view.$gwx(filename)
  const find = (node, predicate) => {
    if (!node || typeof node !== 'object') return undefined
    if (predicate(node)) return node
    for (const child of node.children ?? []) {
      const found = find(child, predicate)
      if (found) return found
    }
  }
  const inClass = (node, name) => node.attr?.class?.split(/\s+/).includes(name)
  return { render, find, inClass }
}

function openAvatarSheetView(page, render, find) {
  const entry = find(render(page.data), node => node.attr?.catchtap === 'onOpenAvatarSheet')
  if (entry && !entry.attr.disabled) {
    page[entry.attr.catchtap]({ currentTarget: { dataset: { slot: entry.attr['data-slot'] } } })
  }
  return render(page.data)
}

function chooseAvatarFromSheet(page, render, find) {
  const action = find(openAvatarSheetView(page, render, find), node => node.attr?.catchtap === 'onTapAvatar')
  assert.equal(action?.attr.ariaLabel, '更换头像')
  return page[action.attr.catchtap]({ currentTarget: { dataset: { slot: action.attr['data-slot'] } } })
}

async function verifyDateConfirmation({ render, find }) {
  const cases = [
    ['仅 complete 后可重选，旧回调不影响新弹框', async ({ run, pick, state }) => {
      const first = pick(paired.startDate)
      const opened = state()
      first.complete?.({ errMsg: 'showModal:ok' })
      const completed = state()
      const retry = pick('2026-03-01')
      if (retry) {
        const late = first.success({ confirm: true })
        assert.equal(run.saves.length, 0)
        await late
        first.fail({ errMsg: 'showModal:fail' })
        first.complete?.({ errMsg: 'showModal:fail' })
      }
      const reopened = state()
      await retry?.success({ confirm: false })
      retry?.complete?.({ errMsg: 'showModal:ok' })
      assert.deepEqual([opened, completed, reopened, state()], [
        [true, 1, 0], [false, 1, 0], [true, 2, 0], [false, 2, 0],
      ])
      assert.equal(run.page.data.startDate, unbound.startDate)
      assert.deepEqual(run.toasts, [])
    }],
    ...['同步抛错', '失败及完成回调', '只有失败完成回调', '原生取消'].map(mode => [
      `日期确认框${mode}后可重选并保存`, async ({ run, pick, state }) => {
        const cancel = mode === '原生取消'
        const failure = { errMsg: `showModal:fail ${cancel ? 'cancel' : 'unavailable'}` }
        const reads = run.refreshes
        if (mode === '同步抛错') run.throwOnNextModal(new Error(failure.errMsg))
        const modal = pick(paired.startDate)
        if (modal) {
          if (mode !== '只有失败完成回调') modal.fail(failure)
          modal.complete(failure)
        }
        const feedback = cancel ? [] : ['未能打开日期确认，请重新选择']
        assert.deepEqual(state(), [false, mode === '同步抛错' ? 0 : 1, 0])
        assert.deepEqual(run.toasts, feedback)
        assert.equal(run.page.data.startDate, unbound.startDate)
        assert.equal(run.refreshes, reads)

        const retry = pick(paired.startDate)
        const saving = retry.success({ confirm: true })
        retry.complete({ errMsg: 'showModal:ok' })
        assert.equal(state()[0], true)
        assert.deepEqual(run.saves.map(({ field, value }) => [field, value]), [['startDate', paired.startDate]])
        run.saves[0].finish()
        await saving
        run.requests.at(-1).resolve('/old-a.png')
        assert.equal(state()[0], false)
        assert.equal(run.page.data.startDate, paired.startDate)
        assert.deepEqual(run.toasts, [...feedback, '已更新'])
      },
    ]),
    ...['切回页面', '切换账号'].map(transition => [`${transition}后忽略旧弹框回调`, async ({ run, pick, state }) => {
      const old = pick('2026-03-01')
      if (transition === '切回页面') run.page.onHide()
      else run.switchSession(sessionFor(paired, 'B'))
      await showProfile(run)
      const reopened = state()
      const current = pick('2026-04-01')
      old.complete?.({ errMsg: 'showModal:ok' })
      await old.success({ confirm: true })
      old.fail({ errMsg: 'showModal:fail' })
      const afterOldCallbacks = state()
      await current.success({ confirm: false })
      assert.deepEqual([reopened, afterOldCallbacks, state()], [
        [false, 1, 0], [true, 2, 0], [false, 2, 0],
      ])
      assert.equal(run.page.data.startDate, transition === '切回页面' ? unbound.startDate : paired.startDate)
      assert.deepEqual(run.toasts, [])
    }]),
    ['确认后的 complete 保持写入锁，失败可重试', async ({ run, pick, state }) => {
      const first = pick(paired.startDate)
      const saving = first.success({ confirm: true })
      first.complete?.({ errMsg: 'showModal:ok' })
      pick('2026-03-01')
      const pending = state()
      run.saves[0].fail(new Error('网络异常，请重试'))
      await saving
      const failed = state()
      assert.equal(run.page.data.startDate, unbound.startDate)

      const retry = pick(paired.startDate)
      const retried = retry.success({ confirm: true })
      retry.complete?.({ errMsg: 'showModal:ok' })
      const retryPending = state()
      run.saves[1].finish()
      await retried
      run.requests.at(-1).resolve('/old-a.png')
      assert.deepEqual([pending, failed, retryPending, state()], [
        [true, 1, 1], [false, 1, 1], [true, 2, 2], [false, 2, 2],
      ])
      assert.deepEqual(run.saves.map(({ field, value }) => [field, value]), [
        ['startDate', paired.startDate], ['startDate', paired.startDate],
      ])
      assert.equal(run.page.data.startDate, paired.startDate)
      assert.deepEqual(run.toasts, ['网络异常，请重试', '已更新'])
    }],
  ]
  const failures = []
  for (const [name, verify] of cases) {
    const run = harness()
    const picker = () => find(render(run.page.data), node => node.attr?.bindchange === 'onPickStartDate')
    const pick = value => {
      const { disabled, bindchange } = picker().attr
      if (disabled) return undefined
      const count = run.modals.length
      run.page[bindchange]({ detail: { value } })
      return run.modals[count]
    }
    const states = []
    const state = () => {
      const observed = [picker().attr.disabled, run.modals.length, run.saves.length]
      states.push(observed)
      return observed
    }
    try {
      await showProfile(run)
      await verify({ run, pick, state })
      console.log(`通过 ${name} [disabled, 弹框数, 写入数] ${JSON.stringify(states)}`)
    } catch (error) {
      failures.push(error)
      console.error(`失败 ${name} [disabled, 弹框数, 写入数] ${JSON.stringify(states)}`)
    }
  }
  console.log(`开始日期确认回归 ${cases.length - failures.length} 通过 / ${failures.length} 失败 / 0 跳过`)
  if (failures.length) throw new AggregateError(failures, '开始日期确认回归失败')
}

async function verifyProfileConflictAcrossShows({ render, find }) {
  const rejection = '资料已更新，请刷新后重试'
  const prompt = '资料已更新，点击刷新'
  const retryButton = run => find(render(run.page.data), node => node.attr?.bindtap === 'onRetryProfile')
  const observed = []
  const expected = []
  for (const field of ['startDate', 'nickname']) {
    for (const mode of ['foreground', 'reopened', 'hidden', 'refresh-in-flight', 'switched', 'switched-back']) {
      const run = harness()
      await showProfile(run)
      const nickname = field === 'nickname'
      const desired = nickname ? '本次提交的昵称' : paired.startDate
      const remote = nickname ? '另一端更新的昵称' : '2026-03-01'
      const old = nickname ? memberA.nickname : unbound.startDate
      const currentValue = () => run.page.data[nickname ? 'youName' : 'startDate']
      let saving
      if (nickname) {
        saving = run.tapNickname().success({ confirm: true, content: desired })
      } else {
        run.page.onPickStartDate({ detail: { value: desired } })
        saving = run.modals.at(-1).success({ confirm: true })
      }
      assert.deepEqual(run.saves.map(save => [save.field, save.value]), [[field, desired]])

      if (mode !== 'foreground') run.page.onHide()
      if (mode === 'reopened' || mode === 'refresh-in-flight') await showProfile(run)
      const updated = nickname ? { ...unbound, memberA: { ...memberA, nickname: remote } } : { ...unbound, startDate: remote }
      const switched = mode === 'switched' || mode === 'switched-back'
      if (switched) {
        run.switchSession(sessionFor(paired, 'B'))
        await showProfile(run)
        assert.equal(run.page.data.role, 'B')
        if (mode === 'switched-back') {
          run.page.onHide()
          run.switchSession(sessionFor(unbound))
          await showProfile(run)
        }
      }
      const before = mode === 'switched' ? (nickname ? memberB.nickname : paired.startDate) : old
      assert.equal(currentValue(), before)
      if (mode !== 'switched') run.setServer(sessionFor(updated))
      const read = mode === 'refresh-in-flight' ? run.deferSessionRead() : null
      const refreshing = read && run.page.onRetryProfile()
      if (read) await nextTurn()
      const writeCount = run.writes.length
      run.saves[0].fail(new Error(rejection))
      await saving
      if (mode === 'hidden' || switched) assert.equal(run.writes.length, writeCount)
      if (mode === 'hidden') await showProfile(run)
      if (read) {
        read.resolve()
        await showProfile(run, () => refreshing)
      }

      const retry = retryButton(run)
      const state = {
        field, mode, before, after: currentValue(), error: run.page.data.profileError,
        button: retry?.children[0] ?? '', toasts: run.toasts.slice(),
      }
      if (!switched) {
        await showProfile(run, () => run.page[retry?.attr.bindtap ?? 'onRetryProfile']())
        assert.equal(currentValue(), remote)
        assert.equal(retryButton(run), undefined)
      }
      assert.equal(run.page.data.dateLocked, false)
      observed.push(state)
      expected.push({
        field, mode, before, after: mode === 'hidden' || read ? remote : before,
        error: switched ? '' : prompt, button: switched ? '' : prompt,
        toasts: mode === 'foreground' && !nickname ? [rejection] : [],
      })
    }
  }
  const replaced = harness()
  await showProfile(replaced)
  const older = replaced.tapNickname().success({ confirm: true, content: '先提交的昵称' })
  const newer = replaced.tapNickname().success({ confirm: true, content: '后提交的昵称' })
  const writeCount = replaced.writes.length
  replaced.saves[0].fail(new Error(rejection))
  await older
  assert.equal(replaced.writes.length, writeCount)
  assert.equal(retryButton(replaced), undefined)
  replaced.saves[1].finish()
  await newer
  assert.equal(replaced.page.data.youName, '后提交的昵称')

  console.log('第 157 轮冲突回执', JSON.stringify(observed))
  assert.deepEqual(observed, expected)
}

async function verifyNicknameDraftAfterCloudRead({ render, find }) {
  const input = '  本次提交的昵称  '
  const desired = input.trim()
  const latest = '另一端后来更新的昵称'
  const refresh = run => showProfile(run, () => run.page.onRetryProfile())
  const setNickname = (run, nickname) => run.setServer(sessionFor({ ...unbound, memberA: { ...memberA, nickname } }))
  const observe = (run, mode) => ({ mode, shown: run.page.data.youName, prefill: run.tapNickname().content })
  const submitUnconfirmed = async run => {
    const saving = run.tapNickname().success({ confirm: true, content: input })
    assert.equal(run.saves[0].value, desired)
    run.saves[0].fail(Object.assign(new Error('保存结果未能确认'), { resultUncertain: true }))
    await saving
  }
  const observed = []

  const committed = harness()
  await showProfile(committed)
  await submitUnconfirmed(committed)
  setNickname(committed, desired)
  const retry = find(render(committed.page.data), node => node.attr?.bindtap === 'onRetryProfile')
  assert.equal(retry?.children[0], '保存结果未能确认，点击刷新资料')
  await showProfile(committed, () => committed.page[retry.attr.bindtap]())
  assert.equal(committed.page.data.youName, desired)
  assert.equal(committed.page.data.profileError, '')
  setNickname(committed, latest)
  await showProfile(committed)
  observed.push(observe(committed, 'confirmed-then-changed'))
  const modal = committed.modals.at(-1)
  const saving = modal.success({ confirm: true, content: modal.content })
  committed.saves.at(-1).finish()
  await saving
  assert.equal(committed.saves.length, 2)
  const confirmedValue = committed.server.couple.memberA.nickname

  const unmatched = harness()
  await showProfile(unmatched)
  await submitUnconfirmed(unmatched)
  setNickname(unmatched, latest)
  await refresh(unmatched)
  observed.push(observe(unmatched, 'different-cloud-value'))
  await unmatched.modals.at(-1).success({ confirm: false, cancel: true })
  setNickname(unmatched, desired)
  await refresh(unmatched)
  observed.push(observe(unmatched, 'matches-on-later-read'))

  const unsaved = harness()
  await showProfile(unsaved)
  const hiddenModal = unsaved.tapNickname()
  unsaved.page.onHide()
  await hiddenModal.success({ confirm: true, content: input })
  assert.equal(unsaved.saves.length, 0)
  setNickname(unsaved, desired)
  await showProfile(unsaved)
  observed.push(observe(unsaved, 'matching-unsaved-input'))

  const cached = harness()
  cached.switchSession(sessionFor({ ...unbound, memberA: { ...memberA, nickname: desired } }))
  await showProfile(cached)
  await submitUnconfirmed(cached)
  setNickname(cached, latest)
  const invalidated = cached.deferSessionRead()
  invalidated.resolve('invalidated')
  await refresh(cached)
  observed.push(observe(cached, 'matching-cache-after-invalidated-read'))
  assert.equal(cached.page.data.profileError, '保存结果未能确认，点击刷新资料')

  const newer = harness()
  await showProfile(newer)
  await submitUnconfirmed(newer)
  setNickname(newer, desired)
  const read = newer.deferSessionRead()
  const refreshing = newer.page.onRetryProfile()
  await nextTurn()
  const newerInput = `${desired} `
  const newerSave = newer.tapNickname().success({ confirm: true, content: newerInput })
  newer.saves[1].fail(Object.assign(new Error('保存结果未能确认'), { resultUncertain: true }))
  await newerSave
  read.resolve()
  await showProfile(newer, () => refreshing)
  observed.push(observe(newer, 'newer-draft-during-read'))
  assert.equal(newer.page.data.profileError, '保存结果未能确认，点击刷新资料')

  const switched = harness()
  await showProfile(switched)
  await submitUnconfirmed(switched)
  switched.page.onHide()
  switched.switchSession(sessionFor({ ...paired, memberB: { ...memberB, nickname: desired } }, 'B'))
  await showProfile(switched)
  observed.push(observe(switched, 'different-session'))
  switched.page.onHide()
  switched.switchSession(sessionFor({ ...unbound, memberA: { ...memberA, nickname: latest } }))
  await showProfile(switched)
  observed.push(observe(switched, 'returned-to-original-account'))

  console.log('第 157 轮昵称草稿', JSON.stringify({ observed, confirmedValue }))
  assert.deepEqual({ observed, confirmedValue }, {
    observed: [
      { mode: 'confirmed-then-changed', shown: latest, prefill: latest },
      { mode: 'different-cloud-value', shown: latest, prefill: input },
      { mode: 'matches-on-later-read', shown: desired, prefill: desired },
      { mode: 'matching-unsaved-input', shown: desired, prefill: input },
      { mode: 'matching-cache-after-invalidated-read', shown: desired, prefill: input },
      { mode: 'newer-draft-during-read', shown: desired, prefill: newerInput },
      { mode: 'different-session', shown: desired, prefill: desired },
      { mode: 'returned-to-original-account', shown: latest, prefill: latest },
    ],
    confirmedValue: latest,
  })
}

async function verifyUnconfirmedDateEntry({ render, find }) {
  const run = harness()
  await showProfile(run)
  const picker = find(render(run.page.data), node => node.attr?.bindchange === 'onPickStartDate')
  assert.equal(picker.attr.value, unbound.startDate)
  run.page[picker.attr.bindchange]({ detail: { value: paired.startDate } })
  const saving = run.modals.at(-1).success({ confirm: true })
  run.saves.at(-1).fail(Object.assign(new Error('保存结果未能确认'), { resultUncertain: true }))
  await saving
  const retry = find(render(run.page.data), node => node.attr?.bindtap === 'onRetryProfile')
  assert.equal(retry.children[0], '保存结果未能确认，点击刷新资料')
  const refreshed = run.page[retry.attr.bindtap]()
  await nextTurn()
  run.requests.at(-1).resolve('/old-a.png')
  await refreshed
  assert.equal(find(render(run.page.data), node => node.attr?.bindtap === 'onRetryProfile'), undefined)
  assert.equal(find(render(run.page.data), node => node.attr?.bindchange === 'onPickStartDate').attr.value, unbound.startDate)
  assert.deepEqual(run.toasts, ['保存结果未能确认'])
}

async function verifyConfirmedAvatarWhileCloudImageUnavailable({ render, find, inClass }) {
  const run = harness()
  const ownAvatar = () => find(render(run.page.data), node => inClass(node, 'hero__person--you'))
  const image = () => find(ownAvatar(), node => node.tag === 'wx-image')
  const sources = []
  function capture() {
    const src = image()?.attr.src
    assert.ok(src || find(ownAvatar(), node => inClass(node, 'hero__badge')))
    sources.push(src ?? '占位')
  }

  await showProfile(run)
  const firstSave = chooseAvatarFromSheet(run.page, render, find)
  run.finishAvatarChange()
  await nextTurn()
  run.uploads[0].resolve('cloud://selected')
  await nextTurn()
  assert.equal(run.saves[0].value, 'cloud://selected')
  run.saves[0].fail(Object.assign(new Error('保存结果未能确认'), { resultUncertain: true }))
  await firstSave
  assert.equal(image()?.attr.src, '/old-a.png', '写入未确认时仍显示原头像')
  const retry = find(render(run.page.data), node => node.attr?.bindtap === 'onRetryAvatar')
  assert.equal(retry.children[0], '头像保存结果未确认，可重试')
  const saving = run.page[retry.attr.bindtap]()
  assert.equal(run.uploads.length, 1, '重试沿用已上传的文件')
  assert.equal(run.saves[1].value, 'cloud://selected')
  run.page.onHide()
  await showProfile(run)
  assert.equal(image()?.attr.src, '/old-a.png', '返回前台时保留仍在等待确认的写入')

  run.saves[1].finish()
  await nextTurn()
  assert.equal(run.requests.at(-1).file, 'cloud://selected')
  assert.deepEqual(run.toasts, [], '上一个可见期的头像保存应直接更新照片，不弹迟到提示')
  capture()
  run.requests.at(-1).resolve('')
  await saving
  capture()
  assert.equal(run.page.data.profileError, '头像加载失败，点击重试')

  run.page.onHide()
  run.setServer(sessionFor({ ...paired, memberA: { ...memberA, avatarUrl: 'cloud://selected' } }))
  const showing = run.page.onShow()
  await nextTurn()
  assert.equal(run.page.data.profileConfirmation, 'confirmed')
  assert.equal(run.page.data.bound, true)
  assert.equal(find(render(run.page.data), node => inClass(node, 'hero__status')), undefined)
  assert.equal(run.page.data.themAvatarSrc, '/b.png')
  assert.equal(run.requests.at(-1).file, 'cloud://selected')
  capture()
  run.requests.at(-1).resolve('/saved-avatar.png')
  await showing
  capture()
  assert.equal(run.page.data.profileError, '')
  console.log(`头像实际 WXML 显示：${sources.join(' → ')}（占位 ${sources.filter(src => src === '占位').length}/${sources.length}）`)
  assert.deepEqual(sources, ['/selected.png', '/selected.png', '/selected.png', '/saved-avatar.png'])

  const failImage = node => run.page[node.attr.binderror]({ currentTarget: { dataset: {
    field: node.attr['data-field'], token: node.attr['data-token'],
  } } })
  const failedCloudImage = image()
  const requestsBeforeImageError = run.requests.length
  failImage(failedCloudImage)
  assert.equal(image()?.attr.src, '/selected.png', '云图片报错后应保留刚选的本地头像')
  assert.equal(run.requests.length, requestsBeforeImageError, '回退不应自动签链')
  assert.match(run.page.data.profileError, /头像加载失败/)
  assert.equal(run.page.data.themAvatarSrc, '/b.png')
  failImage(failedCloudImage)
  assert.equal(image()?.attr.src, '/selected.png', '已失效的云图片事件不能清除本地头像')

  failImage(image())
  assert.equal(image(), undefined, '本地头像也失败时应回退到占位，避免反复报错')
  const retryImage = find(render(run.page.data), node => node.attr?.bindtap === 'onRetryProfile')
  const reloading = run.page[retryImage.attr.bindtap]()
  await nextTurn()
  assert.equal(run.requests.at(-1).file, 'cloud://selected')
  run.requests.at(-1).resolve('/fresh-avatar.png')
  await reloading
  assert.equal(image()?.attr.src, '/fresh-avatar.png')
  assert.equal(run.uploads.length, 1)
}

async function verifyReclaimedLocalAvatar({ render, find, inClass }) {
  const local = 'wxfile://tmp_selected.png'
  const replacement = 'wxfile://tmp_reselected.png'
  const original = '/old-a.png'
  const saved = '/saved-avatar.png'
  const fileID = 'cloud://saved-avatar'
  const tree = run => render(run.page.data)
  const own = run => find(tree(run), node => inClass(node, 'hero__person--you'))
  const image = run => find(own(run), node => node.tag === 'wx-image')
  const avatar = run => image(run)?.attr.src ?? (find(own(run), node => inClass(node, 'hero__badge')) && '占位')
  const button = (run, handler) => find(tree(run), node => node.tag === 'wx-button' && node.attr?.bindtap === handler)
  const choose = (run, file, entry) => {
    const saving = entry ? run.page[entry.attr.bindtap]() : chooseAvatarFromSheet(run.page, render, find)
    run.finishAvatarChange(file)
    return saving
  }
  const closePlatformPanel = (run, reclaim) => {
    // A platform panel that interrupts page visibility. The file is reclaimed independently.
    run.page.onHide()
    reclaim()
    return run.page.onShow()
  }
  async function coldOpen(server, expectedFile, displayUrl) {
    const cold = harness()
    cold.switchSession(server)
    const showing = cold.page.onShow()
    await nextTurn()
    assert.deepEqual(cold.requests.map(({ file }) => file), [expectedFile])
    cold.requests[0].resolve(displayUrl)
    await showing
    assert.equal(cold.uploads.length + cold.saves.length, 0)
    assert.equal(button(cold, 'onRetryAvatar'), undefined)
    return avatar(cold)
  }

  // Upload finishes before eviction, then the profile write explicitly fails or succeeds.
  const outcomes = []
  for (const written of [false, true]) {
    const run = harness()
    await showProfile(run)
    const saving = choose(run, local)
    await nextTurn()
    assert.equal(run.uploads[0].file, local)
    run.uploads[0].resolve(fileID)
    await nextTurn()
    assert.equal(run.saves[0].value, fileID)
    assert.equal(avatar(run), original, '选图和上传期间显示原已确认头像')

    if (written) {
      run.saves[0].finish()
      await nextTurn()
      assert.equal(avatar(run), local, '已写入后，云图加载前可显示本地预览')
      run.requests.at(-1).resolve('')
      await saving
    }
    const showing = closePlatformPanel(run, () => {
      run.reclaimLocalFile(local)
      if (!written) run.saves[0].fail(new Error('网络异常，请重试'))
    })
    await nextTurn()
    const foreground = avatar(run)
    assert.equal(run.requests.at(-1).file, written ? fileID : memberA.avatarUrl)
    run.requests.at(-1).resolve(written ? '' : original)
    await Promise.all([showing, saving])
    const settled = avatar(run)
    const retry = button(run, written ? 'onRetryProfile' : 'onRetryAvatar')
    const label = retry?.children[0]
    // Capture the same server snapshot before using the recovery action on the warm page.
    const cold = await coldOpen(run.server, written ? fileID : memberA.avatarUrl, written ? saved : original)
    const recovery = run.page[retry.attr.bindtap]()
    if (!written) {
      assert.equal(run.saves[1].value, fileID)
      assert.equal(avatar(run), original)
      run.saves[1].finish()
    }
    await nextTurn()
    assert.equal(run.requests.at(-1).file, fileID)
    run.requests.at(-1).resolve(saved)
    await recovery
    assert.equal(run.uploads.length, 1)
    assert.equal(run.saves.length, written ? 1 : 2)
    assert.equal(avatar(run), saved)
    outcomes.push({ written, foreground, settled, label, cold })
    run.page.onUnload()
  }

  const failed = harness()
  await showProfile(failed)
  const first = choose(failed, local)
  await nextTurn()
  const returning = closePlatformPanel(failed, () => {
    failed.reclaimLocalFile(local)
    failed.uploads[0].reject(new Error('uploadFile:fail no such file or directory'))
  })
  await nextTurn()
  failed.requests.at(-1).resolve(original)
  await Promise.all([first, returning])
  assert.equal(avatar(failed), original)
  assert.equal(failed.saves.length, 0)
  const retry = button(failed, 'onRetryAvatar')
  const retryLabel = retry?.children[0]
  assert.equal(retryLabel, '头像图片已失效，重新选择')
  const recovered = choose(failed, replacement, retry)
  await nextTurn()
  assert.deepEqual(failed.uploads.map(({ file }) => file), [local, replacement])
  failed.uploads.at(-1).resolve(fileID)
  await nextTurn()
  failed.saves[0].finish()
  await nextTurn()
  failed.requests.at(-1).resolve(saved)
  await recovered
  assert.equal(avatar(failed), saved)
  assert.deepEqual(outcomes, [
    { written: false, foreground: original, settled: original, label: '头像保存失败，重试', cold: original },
    { written: true, foreground: '占位', settled: '占位', label: '头像加载失败，点击重试', cold: saved },
  ])
  console.log('临时文件回收 WXML：', JSON.stringify({ outcomes, retryLabel, reclaimedPathUploads: 1, recovered: avatar(failed) }))
}

async function verifyNicknameConflictDuringAvatarSave() {
  const run = harness()
  await showProfile(run)
  const avatarSaving = run.page.onTapAvatar({ currentTarget: { dataset: { slot: 'A' } } })
  run.finishAvatarChange()
  await nextTurn()
  run.uploads[0].resolve('cloud://selected')
  await nextTurn()

  run.page.onHide()
  await showProfile(run)
  assert.equal(run.page.data.avatarSaving, true, '切回同一账号后应继续显示头像保存中')

  const input = '  我的新昵称  '
  const nicknameSaving = run.tapNickname().success({ confirm: true, content: input })
  assert.deepEqual(run.saves.map(({ field }) => field), ['avatarUrl', 'nickname'])
  run.saves[1].fail(new Error('资料已更新，请刷新后重试'))
  await nicknameSaving
  assert.equal(run.page.data.profileError, '资料已更新，点击刷新')

  run.saves[0].finish()
  await nextTurn()
  assert.equal(run.requests.at(-1).file, 'cloud://selected')
  run.requests.at(-1).resolve('/saved-avatar.png')
  await avatarSaving
  assert.equal(run.page.data.youAvatarSrc, '/saved-avatar.png')
  assert.equal(run.page.data.profileError, '资料已更新，点击刷新', '头像保存成功不能清除昵称冲突的刷新入口')
  const pendingNickname = run.tapNickname()
  assert.equal(pendingNickname.content, input)
  await pendingNickname.success({ confirm: false, cancel: true })

  run.setServer(sessionFor({
    ...unbound,
    memberA: { ...memberA, nickname: '另一端的昵称', avatarUrl: 'cloud://selected' },
  }))
  const refreshing = run.page.onRetryProfile()
  await nextTurn()
  run.requests.at(-1).resolve('/saved-avatar.png')
  await refreshing
  assert.equal(run.page.data.youName, '另一端的昵称')
  assert.equal(run.page.data.profileError, '')
  const retry = run.tapNickname()
  assert.equal(retry.content, input, '刷新资料后应保留未保存的昵称')
  const retried = retry.success({ confirm: true, content: retry.content })
  assert.equal(run.saves[2].value, input.trim())
  run.saves[2].finish()
  await retried
  assert.equal(run.page.data.youName, input.trim())
}

async function verifyNicknameSaveAcrossShows() {
  const run = harness()
  await showProfile(run)
  const modal = run.tapNickname()
  assert.equal(modal.content, memberA.nickname)
  const nickname = '小 甲'
  const saving = modal.success({ confirm: true, content: ` ${nickname} ` })
  assert.equal(run.saves[0].field, 'nickname')
  assert.equal(run.saves[0].value, nickname)
  run.page.onHide()
  run.setServer(sessionFor(paired))
  await showProfile(run)
  assert.equal(run.page.data.bound, true)
  assert.equal(run.page.data.youName, memberA.nickname, '返回时保存仍在等待旧资料')
  const nextModal = run.tapNickname()
  assert.equal(nextModal.content, ` ${nickname} `, '伴侣状态更新后应保留待确认的昵称输入')
  run.saves[0].finish()
  await saving
  assert.equal(run.page.data.youName, nickname, '返回后完成的昵称保存应立即反映在页面')
  const nextNickname = '新的 昵称'
  const nextSave = nextModal.success({ confirm: true, content: nextNickname })
  assert.equal(run.saves[1].value, nextNickname, '上次保存完成后应保留当前弹窗输入')
  run.saves[1].finish()
  await nextSave
  assert.equal(run.page.data.youName, nextNickname)
  run.requests.slice(2).forEach(request => request.resolve('/old-a.png'))
}

async function verifyNicknameValidation({ render, find, inClass }) {
  const run = harness()
  const { page, saves, toastOptions } = run
  const entry = () => find(render(page.data), node => inClass(node, 'settings-row--nickname'))
  const label = () => find(entry(), node => inClass(node, 'settings-nickname'))?.children[0]
  const open = () => {
    assert.equal(entry()?.attr.bindtap, nicknameHandler, '编译后的昵称行应打开编辑弹窗')
    const modal = run.tapNickname()
    assert.equal(modal.editable, true)
    return modal
  }
  const respond = async (modal, confirm, content) => {
    const writeStart = saves.length
    const toastStart = toastOptions.length
    const response = modal.success({ confirm, cancel: !confirm, content })
    assert.equal(saves.length, writeStart, '本次弹窗回调无需保存')
    await response
    return { writes: saves.length - writeStart, toasts: toastOptions.slice(toastStart) }
  }

  await showProfile(run)
  const results = {}
  for (const [name, confirm, input] of [['空值', true, ''], ['全空格', true, '   '], ['超长', true, '🌿'.repeat(33)], ['取消', false, '']]) {
    const modal = open()
    assert.equal(modal.content, memberA.nickname, '空输入和取消都保留原昵称')
    results[name] = await respond(modal, confirm, input)
  }

  const input = `  ${'🌿'.repeat(32)}  `
  const saving = open().success({ confirm: true, cancel: false, content: input })
  assert.deepEqual(saves.map(({ field, value }) => [field, value]), [['nickname', input.trim()]])
  saves[0].finish()
  await saving
  assert.equal(label(), input.trim())
  assert.deepEqual(toastOptions.at(-1), { title: '已更新', icon: 'success' })

  const oldModal = open()
  page.onHide()
  run.switchSession(sessionFor(paired, 'B'))
  await showProfile(run)
  results['切换会话后的旧弹窗'] = await respond(oldModal, true, ' ')
  assert.equal(open().content, memberB.nickname)
  assert.equal(label(), memberB.nickname)
  page.onUnload()

  console.log(`  资料页 WXML 昵称弹窗：${JSON.stringify(results)}，有效输入保存=${saves[0].value}`)
  const invalid = { writes: 0, toasts: [{ title: '请输入昵称', icon: 'none' }] }
  const silent = { writes: 0, toasts: [] }
  assert.deepEqual(results, { 空值: invalid, 全空格: invalid, 超长: { writes: 0, toasts: [{ title: '昵称最多 32 个字哦', icon: 'none' }] }, 取消: silent, 切换会话后的旧弹窗: silent })
  console.log('通过 第 163 轮资料页昵称输入校验')
}

async function verifyNicknameDraftAcrossBackground({ render, find, inClass }) {
  const run = harness()
  const { page, requests, saves } = run
  const draft = '  待保存的昵称  '
  const classNode = name => find(render(page.data), node => inClass(node, name))
  const status = () => classNode('hero__status')?.children[0]?.children[0]
  const nickname = () => classNode('settings-nickname')?.children[0]
  const retryButton = () => find(render(page.data), node => node.attr?.bindtap === 'onRetryProfile')
  const finishAvatars = async (count, refresh) => {
    await nextTurn()
    assert.equal(requests.length, count + 1)
    requests[count].resolve('/old-a.png')
    await refresh
  }

  const failedRead = run.deferSessionRead()
  const opening = page.onShow()
  await nextTurn()
  assert.equal(status(), '正在连线…')
  assert.equal(nickname(), memberA.nickname)
  assert.equal(classNode('hero__invite'), undefined)
  failedRead.reject(new Error('fixture offline'))
  await finishAvatars(0, opening)
  assert.equal(status(), '离线浏览中')
  assert.equal(classNode('hero__invite'), undefined)
  assert.equal(classNode('hero__connected'), undefined)
  assert.equal(retryButton()?.children[0], '资料暂时离线，点击重试')
  const verified = page[retryButton().attr.bindtap]()
  await finishAvatars(1, verified)
  assert.equal(status(), '等待 TA 加入')
  assert.equal(classNode('hero__invite')?.attr.bindtap, 'onTapInvite')

  const modal = run.tapNickname()
  page.onHide()
  await modal.success({ confirm: true, content: draft })
  assert.equal(saves.length, 0, '离页后回到的同账号弹窗输入只保留为草稿')
  const serverNickname = '另一端保存的昵称'
  run.setServer(sessionFor({ ...paired, memberA: { ...memberA, nickname: serverNickname } }))
  const pendingRead = run.deferSessionRead()
  const returning = page.onShow()
  await nextTurn()
  assert.equal(status(), '正在连线…')
  assert.equal(nickname(), memberA.nickname)
  assert.equal(classNode('hero__invite'), undefined)
  pendingRead.resolve()
  await finishAvatars(2, returning)
  assert.equal(status(), undefined)
  assert.equal(classNode('hero__status'), undefined)
  assert.equal(nickname(), serverNickname)
  assert.equal(retryButton(), undefined)
  const retry = run.tapNickname()
  assert.equal(retry.content, draft, '同账号云端更新后保留用户的原始输入')
  const saving = retry.success({ confirm: true, content: retry.content })
  assert.equal(saves[0].value, draft.trim())
  saves[0].finish()
  await saving
  assert.equal(nickname(), draft.trim())
  assert.equal(status(), undefined)
  page.onUnload()
}

async function verifyNicknameSaveAccountIsolation() {
  const run = harness()
  await showProfile(run)
  const saving = run.tapNickname().success({ confirm: true, content: '甲的新昵称' })
  run.page.onHide()
  run.switchSession(sessionFor(paired, 'B'))
  await showProfile(run)
  const writeCount = run.writes.length
  run.saves[0].finish()
  await saving
  assert.equal(run.page.data.youName, memberB.nickname)
  assert.equal(run.writes.length, writeCount, '旧账号的保存结束后不能刷新现账号页面')
  assert.equal(run.tapNickname().content, memberB.nickname)
  assert.deepEqual(run.toasts, [])
}

async function verifyNicknameDraftAccountIsolation() {
  const run = harness()
  await showProfile(run)
  const olderDraft = '甲的旧草稿'
  const olderSave = run.tapNickname().success({ confirm: true, content: olderDraft })
  const latestDraft = '甲的新草稿'
  const latestSave = run.tapNickname().success({ confirm: true, content: latestDraft })
  run.saves[1].fail(new Error('网络异常，请重试'))
  await latestSave
  const oldModal = run.tapNickname()
  assert.equal(oldModal.content, latestDraft)

  run.page.onHide()
  run.switchSession(sessionFor(paired, 'B'))
  await showProfile(run)
  assert.equal(run.page.data.youName, memberB.nickname)
  assert.equal(run.tapNickname().content, memberB.nickname)
  await oldModal.success({ confirm: true, content: '旧弹窗输入' })
  assert.equal(run.saves.length, 2, '旧账号的弹窗不得写入')

  run.page.onHide()
  run.switchSession(sessionFor(unbound))
  await showProfile(run)
  const writeCount = run.writes.length
  run.saves[0].fail(new Error('迟到的网络错误'))
  await olderSave
  assert.equal(run.writes.length, writeCount)
  assert.deepEqual(run.toasts, ['网络异常，请重试'])
  assert.equal(run.page.data.youName, memberA.nickname)
  assert.equal(run.tapNickname().content, memberA.nickname, '切回账号后不得恢复旧会话的草稿')
}

async function verifyNicknameDraftAfterOlderSave() {
  const run = harness()
  await showProfile(run)
  const olderNickname = '先提交的昵称'
  const earlierSave = run.tapNickname().success({ confirm: true, content: olderNickname })
  const draft = '后提交的昵称'
  const laterSave = run.tapNickname().success({ confirm: true, content: draft })
  run.saves[1].fail(new Error('网络异常，请重试'))
  await laterSave
  run.saves[0].finish()
  await earlierSave
  assert.equal(run.page.data.youName, olderNickname, '昵称行应反映实际已保存的值')
  const retry = run.tapNickname()
  assert.equal(retry.content, draft, '迟到的成功回包不得清理较新的草稿')
  assert.deepEqual(run.toasts, ['网络异常，请重试'])
  const saving = retry.success({ confirm: true, content: retry.content })
  assert.equal(run.saves[2].value, draft, '可以原样重试草稿')
  run.saves[2].finish()
  await saving
  assert.equal(run.page.data.youName, draft)
}

async function verifyProfileEditRetries() {
  const run = harness()
  await showProfile(run)

  const input = ' 新的昵称 '
  const failedNickname = run.tapNickname().success({ confirm: true, content: input })
  assert.equal(run.saves.at(-1).value, input.trim())
  run.saves.at(-1).fail(new Error('网络异常，请重试'))
  await failedNickname
  assert.equal(run.page.data.youName, memberA.nickname)
  assert.deepEqual(run.toasts, ['网络异常，请重试'])
  assert.equal(run.modals.length, 1, '失败后由用户决定何时重新打开编辑框')
  const reopened = run.tapNickname()
  assert.equal(reopened.content, input, '重新打开时应恢复失败的昵称草稿')
  await reopened.success({ confirm: false, content: '取消的内容' })
  assert.equal(run.saves.length, 1, '取消不得写入')
  run.page.onHide()
  await showProfile(run)
  const retry = run.tapNickname()
  assert.equal(retry.content, input, '取消应保留打开前的草稿')
  const editedNickname = '修改后的昵称'
  const retriedNickname = retry.success({ confirm: true, content: editedNickname })
  assert.equal(run.saves.at(-1).value, editedNickname)
  assert.equal(run.page.data.youName, memberA.nickname)
  run.saves.at(-1).finish()
  await retriedNickname
  assert.equal(run.page.data.youName, editedNickname)
  const savedNickname = run.tapNickname()
  assert.equal(savedNickname.content, editedNickname)
  await savedNickname.success({ confirm: false, cancel: true })
  run.requests.forEach(request => request.resolve('/old-a.png'))

  const latestSaved = '其他设备保存的昵称'
  run.setServer(sessionFor({ ...unbound, memberA: { ...memberA, nickname: latestSaved } }))
  await showProfile(run)
  assert.equal(run.tapNickname().content, latestSaved, '成功后应清理草稿，使用最新已保存昵称')

  const pickDate = () => run.page.onPickStartDate({ detail: { value: paired.startDate } })
  pickDate()
  assert.equal(run.page.data.dateLocked, true)
  run.modals.at(-1).fail({ errMsg: 'showModal:fail' })
  assert.equal(run.page.data.dateLocked, false)
  assert.equal(run.saves.length, 2)
  pickDate()
  await run.modals.at(-1).success({ confirm: false })
  assert.equal(run.page.data.dateLocked, false)
  assert.equal(run.saves.length, 2)
  pickDate()
  const failedDate = run.modals.at(-1).success({ confirm: true })
  run.saves.at(-1).fail('network failure')
  await failedDate
  assert.equal(run.page.data.startDate, unbound.startDate)
  assert.equal(run.page.data.dateLocked, false)
  assert.equal(run.toasts.at(-1), '更新失败')
  pickDate()
  const retriedDate = run.modals.at(-1).success({ confirm: true })
  assert.equal(run.saves.at(-1).value, paired.startDate)
  run.saves.at(-1).finish()
  await retriedDate
  assert.equal(run.saves.length, 4)
  assert.equal(run.page.data.startDate, paired.startDate)
  assert.equal(run.page.data.dateLocked, false)
  run.requests.forEach(request => request.resolve('/old-a.png'))
}

function assertProfileTheme(run, id, label, background) {
  assert.match(run.page.data.themeStyle, new RegExp(`--c-bg:${background}(?:;|$)`))
  assert.equal(run.page.data.themeId, id)
  assert.equal(run.page.data.themeLabel, label)
}

async function verifyBackupFreshness({ render, find, inClass }) {
  const run = harness('', true, dateService.todayKey, dateService.daysBetween)
  const { page, globalData } = run
  run.cachedUrls.set(memberA.avatarUrl, '/signed-a.png')
  const pair = { ...paired, usage: { momentCount: 12 } }
  run.switchSession(sessionFor(pair))
  const key = 'OURS_LAST_BACKUP_META_V1'
  const now = Date.parse('2026-12-13T00:00:00+08:00')
  run.setNow(now)
  const hint = () => {
    const row = find(render(page.data), node => node.attr?.bindtap === 'onTapBackup')
    return find(row, node => inClass(node, 'settings-hint')).children[0]
  }
  const empty = '把照片、声音和日记存回本机'
  try {
    await page.onShow()
    assert.equal(hint(), empty)
    page.onHide()
    globalData[key] = JSON.stringify({ space: { exportedAt: now - 1000, momentCount: 9 } })
    await page.onShow()
    assert.equal(hint(), '上次备份于 1 天前 · 新增 3 条回忆')
    globalData[key] = { space: { exportedAt: now - 1000 }, another: { exportedAt: now - 2000 } }
    run.advanceTime(86_400_000)
    page.updateCalendar()
    assert.equal(hint(), '上次备份于 2 天前')
    globalData[key] = { space: { exportedAt: now + 1000, momentCount: 15 } }
    page.updateCalendar()
    assert.equal(hint(), '上次备份于 1 天前')
    globalData[key] = { space: { exportedAt: now + 86_400_000 - 1000 } }
    page.updateCalendar()
    assert.match(hint(), /上次备份于 1 天前/)
    globalData[key] = { space: { exportedAt: now + 86_400_000, momentCount: 12 } }
    page.updateCalendar()
    assert.equal(hint(), '今天已备份')
    for (const invalid of ['{bad json', { space: { exportedAt: '0' } }, { another: { exportedAt: now } }, { space: { exportedAt: now + 172_800_000 } }]) {
      globalData[key] = invalid
      page.updateCalendar()
      assert.equal(hint(), empty)
    }
    const loading = render({ ...page.data, hasProfile: false, profileLoading: true })
    const skeleton = find(loading, node => inClass(node, 'profile-loading'))
    assert.ok(skeleton)
    assert.equal(find(skeleton, node => inClass(node, 'hero__top')), undefined)
    assert.equal(find(skeleton.children.find(node => node.attr?.ariaHidden), node => node.attr?.ariaRole === 'status'), undefined)
  } finally { page.onUnload() }
}

async function verifySettingsJump({ render, find, inClass }) {
  for (const role of ['A', 'B']) {
    const run = harness('peach')
    run.switchSession(sessionFor(paired, role))
    try {
      for (let visits = 0; visits < 2; visits++) {
        await showProfile(run)
        const effects = () => [run.refreshes, run.writes.length, run.themeWrites, run.navigations.length]
        const before = effects()
        const tree = render(run.page.data)
        assert.equal(find(tree, node => node.attr?.bindtap === 'onJumpToSettings'), undefined)
        const settings = find(tree, node => node.attr?.id === 'profile-settings')
        assert.ok(settings)
        assert.ok(find(settings, node => node.attr?.bindtap === 'onTapBackup'))
        assert.ok(find(settings, node => inClass(node, 'settings-row--nickname')))
        assert.ok(find(tree, node => inClass(node, 'theme-options')))
        assert.deepEqual(run.pageScrolls, [])
        assert.deepEqual(effects(), before)
        run.page.onHide()
      }
    } finally {
      run.page.onUnload()
    }
  }
}

async function verifyThemeControl({ render, find, inClass }) {
  const run = harness('peach')
  const card = (root, id) => find(root, node => inClass(node, 'theme-option') && node.attr['data-theme'] === id)
  const css = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/profile/profile.wxss'), 'utf8')
  assert.match(css, /\.theme-auto__switch::after\s*\{[^}]*background: var\(--c-surface\)/)
  assert.match(css, /\.theme-auto__switch\s*\{[^}]*background: var\(--c-muted\)/)
  assert.match(css, /\.theme-option__swatch\s*\{[^}]*width: 68rpx;[^}]*height: 82rpx;/)
  assert.match(css, /@media \(max-width: 340px\)\s*\{\s*\.theme-option__hint \{ display: none; \}\s*\.theme-current-hint \{ display: inline;/)
  for (const [days, digits] of [[1000, 'digits-four'], [12345, 'digits-five']]) {
    const number = find(render({ ...run.page.data, hasProfile: true, days }), node => inClass(node, 'hero__days-number'))
    assert.ok(inClass(number, 'display-num') && inClass(number, digits))
    assert.equal(Number(number.children[0]), days)
  }
  const assertPreviews = run => {
    const root = render(run.page.data)
    for (const { id } of run.page.data.themes) {
      const preview = find(card(root, id), node => inClass(node, 'theme-option__swatch'))
      assert.equal(preview?.attr.ariaHidden, true)
      const color = key => run.theme.getThemeColor(`--c-${key}`, id)
      assert.equal(preview.attr.style, `background: ${color('paper')}; border-color: ${color('paper-edge')}; color: ${color('text')}`)
      assert.equal(preview.children.filter(node => inClass(node, 'paper-line')).length, 2)
      assert.ok(find(preview, node => inClass(node, 'paper-line--short')))
      assert.equal(find(preview, node => inClass(node, 'paper-dot')).attr.style, `background: ${color('accent')}`)
    }
  }
  const assertSelection = (run, id, label) => {
    const root = render(run.page.data)
    const group = find(root, node => inClass(node, 'theme-options'))
    assert.equal(group.attr.ariaRole, 'radiogroup')
    assert.equal(group.attr.ariaLabel, '纸面主题')
    const header = find(root, node => inClass(node, 'theme-setting__head'))
    assert.match(JSON.stringify(header), /纸面主题/)
    assert.equal(find(header, node => inClass(node, 'settings-value')).children[0], label)
    const cards = []
    find(group, node => {
      if (inClass(node, 'theme-option')) cards.push(node)
      return false
    })
    assert.deepEqual(cards.map(node => node.attr['data-theme']), ['lavender', 'peach', 'mint', 'sky', 'darkroom'])
    for (const [index, { id: option, label, hint }] of run.page.data.themes.entries()) {
      const node = cards[index]
      const selected = option === id
      assert.equal(node.tag, 'wx-button')
      assert.equal(node.attr.ariaRole, 'radio')
      assert.equal(node.attr.ariaChecked, selected)
      assert.equal(node.attr.ariaLabel, `${label}，${hint}`)
      assert.equal(inClass(node, 'is-on'), selected)
      if (selected) assert.ok(find(header, child => inClass(child, 'theme-current-hint')).children.join('').includes(hint))
    }
  }
  const button = id => {
    const { attr } = card(render(run.page.data), id)
    assert.equal(attr['data-theme'], id)
    return attr
  }
  const tap = attr => run.page[attr.bindtap]({ currentTarget: { dataset: {
    theme: attr['data-theme'], themeShowToken: attr['data-theme-show-token'],
  } } })

  await showProfile(run)
  assertSelection(run, 'peach', '暮紫')
  assertPreviews(run)
  assert.equal(run.themeWrites, 0)
  run.setStorageAccess(true, false)
  tap(button('mint'))
  assertSelection(run, 'mint', '林雾')
  assertProfileTheme(run, 'mint', '林雾', '#F3F6F3')
  assertPreviews(run)
  assert.equal(run.themeWrites, 1)
  assert.equal(run.storedTheme, 'peach')
  run.setStorageAccess(true, true)
  tap(button('mint'))
  assertSelection(run, 'mint', '林雾')
  assert.equal(run.storedTheme, 'mint', '重复点击已选色仍能重试本地写入')
  tap(button('mint'))
  assertSelection(run, 'mint', '林雾')
  assert.equal(run.storedTheme, 'mint')

  const hiddenChoice = button('sky')
  const writesBeforeHide = run.themeWrites
  run.page.onHide()
  assert.equal(run.page.visible, false)
  tap(hiddenChoice)
  console.log(`第377轮隐藏页旧主题点击：写入 ${run.themeWrites - writesBeforeHide} 次，存储 ${run.storedTheme}`)
  assert.equal(run.themeWrites, writesBeforeHide)
  assert.equal(run.storedTheme, 'mint')
  await showProfile(run)
  assertSelection(run, 'mint', '林雾')

  const cloudCounts = () => [run.refreshes, run.requests.length, run.saves.length, run.uploads.length]
  const beforeTapCloud = cloudCounts()
  const beforeTapWrites = run.themeWrites
  const currentChoice = button('sky')
  tap(hiddenChoice)
  console.log(`第401轮返回后旧主题点击：写入 ${run.themeWrites - beforeTapWrites} 次，存储 ${run.storedTheme}，页面 ${run.page.data.themeId}`)
  assert.equal(run.themeWrites - beforeTapWrites, 0, '返回后旧色卡不能写入本机主题')
  assert.equal(run.storedTheme, 'mint')
  assertSelection(run, 'mint', '林雾')
  assert.deepEqual(cloudCounts(), beforeTapCloud)

  tap(currentChoice)
  console.log(`第401轮返回后新主题点击：写入 ${run.themeWrites - beforeTapWrites} 次，存储 ${run.storedTheme}，页面 ${run.page.data.themeId}，云调用增量 ${cloudCounts().map((count, index) => count - beforeTapCloud[index]).join('/')}`)
  assert.equal(run.themeWrites - beforeTapWrites, 1)
  assert.equal(run.storedTheme, 'sky')
  assertSelection(run, 'sky', '海盐')
  assertProfileTheme(run, 'sky', '海盐', '#F3F6F9')
  assert.deepEqual(cloudCounts(), beforeTapCloud)

  const navConfig = require('../miniprogram/pages/profile/profile.json')
  assert.equal(navConfig.navigationStyle, 'custom')
  assert.equal(find(render(run.page.data), node => node.tag === 'wx-nav-bar')?.children[0]?.children[0], '我们')
  const tabUpdates = []
  run.page.getTabBar = () => ({ syncTab: index => tabUpdates.push(index), refreshTheme: () => tabUpdates.push(run.storedTheme) })
  run.page.onHide()
  await showProfile(run)
  tap(button('darkroom'))
  assert.deepEqual(tabUpdates, [2, 'darkroom'])
  assertSelection(run, 'darkroom', '暗房')
  assert.equal(run.theme.getDaylightGlow(), 'radial-gradient(ellipse at 76% 24%, rgba(244, 179, 116, 0.055), transparent 70%)')
  assert.match(css, /\.theme-auto__switch\s*\{[^}]*transition: background-color 180ms ease;/)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.theme-auto__switch,\s*\.theme-auto__switch::after\s*\{\s*transition: none;/)
  assertProfileTheme(run, 'darkroom', '暗房', '#171514')
  const reopened = harness(run.storedTheme)
  await showProfile(reopened)
  assertSelection(reopened, 'darkroom', '暗房')
  assertProfileTheme(reopened, 'darkroom', '暗房', '#171514')
  assertPreviews(reopened)
  console.log('我们页主题色卡专项通过（编译模板实际配色、选中态、重复点击与重开）')
}

async function verifyThemeCacheAcrossShows() {
  assertProfileTheme(harness(), 'lavender', '暖纸', '#F6F2EC')
  const run = harness('peach')
  assertProfileTheme(run, 'peach', '暮紫', '#F8F5F7')
  await showProfile(run)
  run.page.onHide()
  run.switchSession(sessionFor(paired, 'B'))
  await showProfile(run)
  assert.equal(run.page.data.role, 'B')
  assertProfileTheme(run, 'peach', '暮紫', '#F8F5F7')
  run.page.onHide()
  run.setStoredTheme('mint')
  await showProfile(run)
  assertProfileTheme(run, 'mint', '林雾', '#F3F6F3')
  run.page.onHide()
  run.setStoredTheme({ id: 'sky' })
  await showProfile(run)
  assertProfileTheme(run, 'lavender', '暖纸', '#F6F2EC')
  run.selectTheme('sky')
  assert.equal(run.storedTheme, 'sky')
  assertProfileTheme(harness(run.storedTheme), 'sky', '海盐', '#F3F6F9')
}

async function verifyThemeStorageRecovery() {
  const run = harness('peach')
  await showProfile(run)
  run.page.onHide()
  run.setStorageAccess(false, true)
  await showProfile(run)
  assertProfileTheme(run, 'peach', '暮紫', '#F8F5F7')

  run.setStorageAccess(true, false)
  run.selectTheme('sky')
  assertProfileTheme(run, 'sky', '海盐', '#F3F6F9')
  assert.equal(run.storedTheme, 'peach')
  run.page.onHide()
  await showProfile(run)
  assertProfileTheme(run, 'sky', '海盐', '#F3F6F9')
  run.page.onHide()
  run.setStorageAccess(true, true)
  await showProfile(run)
  assertProfileTheme(run, 'sky', '海盐', '#F3F6F9')
  assert.equal(run.storedTheme, 'sky')
}

async function verifyAvatarReadBack({ render, find }, mode) {
  const run = harness()
  const fileID = 'cloud://chosen-avatar'
  const displayUrl = '/chosen-avatar.png'
  const selected = sessionFor({ ...unbound, memberA: { ...memberA, avatarUrl: fileID } })
  const nodeFor = (binding, handler) => find(render(run.page.data), node => node.attr?.[binding] === handler)
  const button = () => nodeFor('bindtap', 'onRetryAvatar')
  const image = () => find(render(run.page.data), node => node.attr?.['data-field'] === 'youAvatarSrc')
  const unconfirmed = () => Object.assign(new Error('保存结果未能确认'), { resultUncertain: true })
  const pendingLabel = '头像保存结果未确认，可重试'
  const published = [{ fileID, published: true }]
  const finishRead = async (reading, requestedFile, url) => {
    await nextTurn()
    assert.equal(run.requests.at(-1).file, requestedFile)
    run.requests.at(-1).resolve(url)
    await reading
  }

  await showProfile(run)
  const saving = chooseAvatarFromSheet(run.page, render, find)
  run.finishAvatarChange()
  await nextTurn()
  run.uploads[0].resolve(fileID)
  await nextTurn()
  assert.deepEqual(run.saves.map(({ field, value }) => [field, value]), [['avatarUrl', fileID]])
  run.saves[0].fail(unconfirmed())
  await saving
  assert.equal(button()?.children[0], pendingLabel)
  assert.equal(image()?.attr.src, '/old-a.png')
  assert.deepEqual(run.avatarReleases, [])

  if (mode === 'invalidated') run.switchSession(selected)
  else if (mode !== 'old') run.setServer(selected)
  if (mode === 'manual') {
    const { attr } = image()
    run.page[attr.binderror]({ currentTarget: { dataset: { field: attr['data-field'], token: attr['data-token'] } } })
  }
  const pending = mode === 'invalidated' || mode === 'newer-attempt' ? run.deferSessionRead() : null
  let reading
  if (mode === 'manual') {
    const retryProfile = nodeFor('bindtap', 'onRetryProfile')
    reading = run.page[retryProfile.attr.bindtap]()
  } else {
    run.page.onHide()
    reading = run.page.onShow()
  }
  if (mode === 'newer-attempt') {
    await nextTurn()
    const retrying = run.page[button().attr.bindtap]()
    assert.equal(run.saves[1].value, fileID)
    run.saves[1].fail(unconfirmed())
    await retrying
  }
  pending?.resolve(mode === 'invalidated' ? 'invalidated' : undefined)
  await finishRead(reading, mode === 'old' ? memberA.avatarUrl : fileID, mode === 'old' ? '/old-a.png' : displayUrl)

  const confirmsAvatar = mode === 'matched' || mode === 'manual'
  if (confirmsAvatar) {
    const retryLabel = button()?.children[0] ?? ''
    const writeCount = run.saves.length
    // Deliver a queued tap from the previous button after the new snapshot renders.
    const retrying = run.page.onRetryAvatar()
    if (run.saves.length > writeCount) {
      run.saves.at(-1).finish()
      await finishRead(retrying, fileID, displayUrl)
    } else {
      await retrying
    }
    assert.deepEqual({ retryLabel, extraWrites: run.saves.length - writeCount }, { retryLabel: '', extraWrites: 0 })
  } else {
    assert.equal(button()?.children[0], pendingLabel)
    assert.deepEqual(run.avatarReleases, [])
    if (mode !== 'old') {
      assert.equal(run.uploads.length, 1)
      assert.equal(run.saves.length, mode === 'invalidated' ? 1 : 2)
      return
    }
    assert.equal(image()?.attr.src, '/old-a.png')
    const retrying = run.page[button().attr.bindtap]()
    assert.equal(run.saves.length, 2)
    assert.equal(run.saves[1].value, fileID)
    run.saves[1].finish()
    await finishRead(retrying, fileID, displayUrl)
  }
  assert.equal(button(), undefined)
  assert.equal(image()?.attr.src, displayUrl)
  assert.equal(run.uploads.length, 1)
  assert.deepEqual(run.avatarReleases, published)
  run.page.onUnload()
  assert.deepEqual(run.avatarReleases, published)
}

async function verifyDateFailureAfterReturn({ render, find, inClass }, mode) {
  const run = harness()
  const targetDate = paired.startDate
  const failure = '开始日期不能晚于今天'
  const picker = () => find(render(run.page.data), node => node.attr?.bindchange === 'onPickStartDate')
  const hint = () => find(picker(), node => inClass(node, 'hero__since-feedback'))?.children[0]
  const confirmDate = date => {
    const { attr } = picker()
    assert.equal(attr.disabled, false)
    run.page[attr.bindchange]({ detail: { value: date } })
    const modal = run.modals.at(-1)
    const saving = modal.success({ confirm: true })
    modal.complete({ errMsg: 'showModal:ok' })
    return saving
  }
  const state = () => ({ date: picker().attr.value, days: run.page.data.days, locked: picker().attr.disabled })
  const old = { date: unbound.startDate, days: 41, locked: false }
  const saved = { date: targetDate, days: 10, locked: false }

  await showProfile(run)
  assert.deepEqual(state(), old)
  const saving = confirmDate(targetDate)
  assert.equal(run.saves[0].value, targetDate)
  const switched = mode === 'switched' || mode === 'switched-back'
  if (mode !== 'foreground') run.page.onHide()
  if (switched) {
    run.switchSession(sessionFor(paired, 'B'))
    await showProfile(run)
    if (mode === 'switched-back') {
      run.page.onHide()
      run.switchSession(sessionFor(unbound))
      await showProfile(run)
    }
  } else if (mode === 'returned') {
    await showProfile(run)
    assert.deepEqual(state(), { ...old, locked: true })
  }
  const writesBeforeFailure = run.writes.length
  run.saves[0].fail(Object.assign(new Error(failure), { business: true }))
  await saving
  if (mode === 'hidden' || switched) assert.equal(run.writes.length, writesBeforeFailure)
  if (mode === 'hidden') {
    const read = run.deferSessionRead()
    const returning = run.page.onShow()
    assert.equal(hint(), '开始日期保存失败，请重新选择')
    read.resolve()
    await showProfile(run, () => returning)
  }

  assert.deepEqual(state(), mode === 'switched' ? saved : old)
  assert.deepEqual(run.toasts, mode === 'foreground' ? [failure] : [])
  assert.equal(hint(), mode === 'returned' || mode === 'hidden' ? '开始日期保存失败，请重新选择' : undefined)
  assert.equal(find(render(run.page.data), node => node.attr?.bindtap === 'onRetryProfile'), undefined)
  if (!switched) {
    const retrying = confirmDate(targetDate)
    assert.deepEqual(state(), { ...old, locked: true })
    assert.equal(hint(), '本次修改完成后可再次选择')
    assert.equal(run.saves[1].value, targetDate)
    run.saves[1].finish()
    await retrying
    run.requests.at(-1).resolve('/old-a.png')
    assert.deepEqual(state(), saved)
    assert.equal(hint(), undefined)
  }
}

async function verifyProfileRecovery(view) {
  const cases = [
    ...['matched', 'manual', 'old', 'invalidated', 'newer-attempt'].map(mode =>
      [`头像 ${mode}`, () => verifyAvatarReadBack(view, mode)]),
    ...['returned', 'hidden', 'foreground', 'switched', 'switched-back'].map(mode =>
      [`开始日期 ${mode}`, () => verifyDateFailureAfterReturn(view, mode)]),
  ]
  const results = await Promise.allSettled(cases.map(([, verify]) => verify()))
  const failures = []
  for (const [index, result] of results.entries()) {
    const [name] = cases[index]
    if (result.status === 'fulfilled') console.log(`通过 第 160 轮 ${name}`)
    else {
      failures.push(result.reason)
      console.error(`失败 第 160 轮 ${name}`)
    }
  }
  console.log(`第 160 轮资料页恢复回归 ${cases.length - failures.length} 通过 / ${failures.length} 失败 / 0 跳过`)
  if (failures.length) throw new AggregateError(failures, '第 160 轮资料页恢复回归失败')
}

async function verifyBackgroundFeedback({ render, find, inClass }) {
  const original = '/old-a.png'
  const input = '  待重试的昵称  '
  const saveFailure = '昵称保存失败，点击编辑重试'
  const modalFailure = '未能打开昵称编辑，请重试'
  const pickerFailure = '未能选择头像，请重试'
  const normalHint = undefined
  const unconfirmed = '保存结果未能确认，点击刷新资料'
  const cases = []
  for (const mode of ['foreground', 'hidden', 'returned', 'switched', 'unloaded', 'unconfirmed', 'confirmed', 'success']) {
    cases.push([`昵称保存 ${mode}`, async ctx => {
      const { run, page, edit, nickname, nicknameFeedback, node, transition } = ctx
      const modal = edit()
      const saving = modal.success({ confirm: true, content: input })
      modal.complete?.({ errMsg: 'showModal:ok' })
      assert.deepEqual(run.saves.map(({ field, value }) => [field, value]), [['nickname', input.trim()]])
      if (mode === 'confirmed') page.onHide()
      else await transition(mode)
      const before = run.writes.length
      if (mode === 'success') run.saves[0].finish()
      else if (mode === 'unconfirmed' || mode === 'confirmed') {
        run.saves[0].fail(Object.assign(new Error('保存结果未能确认'), { resultUncertain: true }))
      } else run.saves[0].fail(Object.assign(new Error('昵称包含不支持的字符'), { business: true }))
      await saving
      if (['hidden', 'confirmed', 'switched', 'unloaded'].includes(mode)) assert.equal(run.writes.length, before)
      if (mode === 'confirmed') run.setServer(sessionFor({ ...unbound, memberA: { ...memberA, nickname: input.trim() } }))
      if (mode === 'hidden' || mode === 'confirmed') await showProfile(run)
      const showSaveFailure = ['foreground', 'hidden', 'returned'].includes(mode)
      const shown = mode === 'switched' ? memberB.nickname : mode === 'success' || mode === 'confirmed' ? input.trim() : memberA.nickname
      assert.deepEqual({ name: nickname(), notice: nicknameFeedback(), toasts: run.toasts }, {
        name: shown, notice: showSaveFailure ? saveFailure : undefined,
        toasts: mode === 'foreground' ? ['昵称包含不支持的字符'] : mode === 'success' ? ['已更新'] : [],
      })
      if (mode === 'switched' || mode === 'unloaded') return
      if (mode === 'unconfirmed') {
        const retry = node('bindtap', 'onRetryProfile')
        assert.equal(retry?.children[0], unconfirmed)
        await showProfile(run, () => page[retry.attr.bindtap]())
        assert.equal(nickname(), memberA.nickname)
      } else assert.equal(node('bindtap', 'onRetryProfile'), undefined)
      const feedbackCount = run.toasts.length
      page.onHide()
      await showProfile(run)
      assert.equal(run.toasts.length, feedbackCount)
      assert.equal(nicknameFeedback(), showSaveFailure ? saveFailure : undefined)
      if (mode === 'success' || mode === 'confirmed') return
      const retry = edit()
      assert.equal(retry.content, input, '失败或未确认都保留原输入')
      const resaving = retry.success({ confirm: true, content: retry.content })
      assert.equal(nicknameFeedback(), undefined)
      assert.equal(run.saves[1].value, input.trim())
      run.saves[1].finish()
      await resaving
      assert.equal(nickname(), input.trim())
      assert.equal(run.toasts.length, feedbackCount + 1)
    }])
  }
  for (const mode of ['throw', 'hidden', 'returned', 'complete-only', 'cancel', 'switched', 'unloaded', 'duplicate-confirm']) {
    cases.push([`昵称弹窗 ${mode}`, async ctx => {
      const { run, page, edit, nickname, nicknameFeedback, transition } = ctx
      let modal
      if (mode === 'throw') {
        run.throwOnNextModal(new Error('showModal:fail unavailable'))
        edit()
      } else {
        modal = edit()
        await transition(mode)
        const failure = { errMsg: 'showModal:fail unavailable' }
        if (mode === 'cancel') {
          await modal.success({ confirm: false, cancel: true })
          modal.complete?.({ errMsg: 'showModal:ok' })
        } else if (mode === 'duplicate-confirm') {
          const result = { confirm: true, content: input }
          const saving = modal.success(result)
          modal.complete?.({ errMsg: 'showModal:ok' })
          const duplicate = modal.success(result)
          const submitted = run.saves.length
          run.saves.forEach(save => save.finish())
          await Promise.all([saving, duplicate])
          assert.equal(submitted, 1)
          assert.deepEqual(run.toasts, ['已更新'])
          return
        } else {
          const before = run.writes.length
          if (mode !== 'complete-only') modal.fail?.(failure)
          modal.complete?.(failure)
          if (mode === 'hidden' || mode === 'switched' || mode === 'unloaded') assert.equal(run.writes.length, before)
          if (mode === 'hidden') await showProfile(run)
        }
      }
      const backgroundFailure = mode === 'hidden' || mode === 'returned'
      assert.deepEqual({ name: nickname(), notice: nicknameFeedback(), toasts: run.toasts }, {
        name: mode === 'switched' ? memberB.nickname : memberA.nickname,
        notice: backgroundFailure ? modalFailure : undefined,
        toasts: mode === 'throw' || mode === 'complete-only' ? [modalFailure] : [],
      })
      assert.equal(run.saves.length, 0)
      if (mode === 'switched' || mode === 'unloaded') return
      if (mode !== 'cancel') {
        const retry = edit()
        assert.equal(nicknameFeedback(), undefined)
        assert.equal(retry.content, memberA.nickname)
        const late = modal?.success({ confirm: true, content: '旧弹窗内容' })
        assert.equal(run.saves.length, 0)
        await late
        await retry.success({ confirm: false, cancel: true })
      }
    }])
  }
  for (const [stage, mode] of [
    ['sheet', 'hidden'], ['sheet', 'switched'], ['sheet', 'cancel'],
    ['image', 'cancel'], ['media', 'cancel'], ['media', 'returned'], ['media', 'foreground'], ['media', 'unloaded'],
  ]) {
    cases.push([`头像选图 ${stage} ${mode}`, async ctx => {
      const { run, page, choose, classNode, ownAvatar, transition } = ctx
      run.deferAvatarSheet()
      const picking = choose()
      const sheet = run.avatarSheets[0]
      if (stage !== 'sheet') sheet.success({ tapIndex: 0 })
      if (stage === 'image') {
        run.avatarMedia[0].fail({ errMsg: 'chooseMedia:fail unavailable' })
        await nextTurn()
        assert.equal(run.avatarImages.length, 1)
        assert.deepEqual(run.toasts, [], '相册回退期间没有最终失败提示')
      }
      await transition(mode)
      const options = { sheet, image: run.avatarImages[0], media: run.avatarMedia[0] }[stage]
      const failure = { errMsg: `${stage}:fail ${mode === 'cancel' ? 'cancel' : 'unavailable'}` }
      options.fail(failure)
      options.fail(failure)
      if (stage === 'media' && mode !== 'cancel') {
        await nextTurn()
        assert.equal(run.avatarImages.length, 1)
        run.avatarImages[0].fail({ errMsg: 'chooseImage:fail unavailable' })
      }
      await picking
      if (mode === 'hidden') await showProfile(run)
      const backgroundFailure = mode === 'hidden' || mode === 'returned'
      assert.deepEqual({ hint: classNode('hero__hint')?.children[0], toasts: run.toasts, avatar: page.data.youAvatarSrc }, {
        hint: backgroundFailure ? pickerFailure : mode === 'switched' ? undefined : normalHint,
        toasts: mode === 'foreground' ? [pickerFailure] : [],
        avatar: mode === 'switched' ? '/b.png' : original,
      })
      assert.equal(run.avatarMedia.length, stage === 'sheet' ? 0 : 1)
      assert.equal(run.avatarImages.length, stage === 'image' || (stage === 'media' && mode !== 'cancel') ? 1 : 0)
      assert.equal(run.uploads.length + run.saves.length, 0)
      if (mode === 'switched' || mode === 'unloaded') return
      assert.equal(ownAvatar().attr.disabled, false)
      const retry = choose()
      assert.equal(classNode('hero__hint')?.children[0], normalHint)
      run.avatarSheets[1].fail({ errMsg: 'showActionSheet:fail cancel' })
      await retry
      assert.equal(run.toasts.length, mode === 'foreground' ? 1 : 0)
    }])
  }
  cases.push(['昵称重试弹窗打开后收到上一笔失败', async ({ run, page, edit, nickname, nicknameFeedback }) => {
    const first = edit().success({ confirm: true, content: input })
    page.onHide()
    await showProfile(run)
    const reopened = edit()
    run.saves[0].fail(new Error('昵称保存失败'))
    await first
    assert.equal(nicknameFeedback(), saveFailure)
    await reopened.success({ confirm: false, cancel: true })
    assert.equal(nicknameFeedback(), saveFailure)
    const retry = edit()
    assert.equal(retry.content, input)
    // Simulate another earlier write settling after the edit modal reopens.
    const waiting = retry.success({ confirm: true, content: retry.content })
    page.onHide()
    await showProfile(run)
    const newModal = edit()
    run.saves[1].fail(new Error('昵称保存失败'))
    await waiting
    assert.equal(nicknameFeedback(), saveFailure)
    const saving = newModal.success({ confirm: true, content: '新昵称' })
    const duringRetry = nicknameFeedback()
    run.saves[2].finish()
    await saving
    assert.deepEqual({ duringRetry, notice: nicknameFeedback(), name: nickname(), toasts: run.toasts }, {
      duringRetry: undefined, notice: undefined, name: '新昵称', toasts: ['已更新'],
    })
  }])
  cases.push(['头像保存后台冲突可刷新后重试', async ({ run, page, choose, node }) => {
    const fileID = 'cloud://pending-avatar'
    const saving = choose()
    run.finishAvatarChange()
    await nextTurn()
    run.uploads[0].resolve(fileID)
    await nextTurn()
    page.onHide()
    run.saves[0].fail(new Error('资料已更新，请刷新后重试'))
    await saving
    const requestCount = run.requests.length
    const returning = page.onShow()
    const beforeRead = node('bindtap', 'onRetryProfile')?.children[0]
    await nextTurn()
    run.requests[requestCount].resolve(original)
    await returning
    assert.equal(page.data.youAvatarSrc, original)
    const refresh = node('bindtap', 'onRetryProfile')
    assert.deepEqual([beforeRead, refresh?.children[0]], ['正在刷新资料…', '资料已更新，点击刷新'])
    const retry = node('bindtap', 'onRetryAvatar')
    const earlyRetry = page[retry.attr.bindtap]()
    const earlyWrites = run.saves.length - 1
    if (earlyWrites) run.saves[1].fail(new Error('资料已更新，请刷新后重试'))
    await earlyRetry
    assert.deepEqual([retry.children[0], retry.attr.disabled, earlyWrites], ['刷新资料后可继续保存头像', true, 0])
    assert.deepEqual(run.toasts, [])
    await showProfile(run, () => page[refresh.attr.bindtap]())
    assert.equal(node('bindtap', 'onRetryProfile'), undefined)
    const enabled = node('bindtap', 'onRetryAvatar')
    assert.equal(enabled.attr.disabled, false)
    const retrying = page[enabled.attr.bindtap]()
    assert.equal(run.uploads.length, 1)
    assert.equal(run.saves[1].value, fileID)
    run.saves[1].finish()
    await nextTurn()
    run.requests.at(-1).resolve('/saved-avatar.png')
    await retrying
    assert.equal(page.data.youAvatarSrc, '/saved-avatar.png')
    assert.deepEqual(run.toasts, ['头像已更新'])
  }])
  cases.push(['头像上传失败保留原照片，手动重传后再保存', async ({ run, page, choose, node }) => {
    const uploading = choose()
    run.finishAvatarChange()
    await nextTurn()
    page.onHide()
    run.uploads[0].reject(Object.assign(new Error('上传回执丢失'), { resultUncertain: true }))
    await uploading
    await showProfile(run)
    assert.equal(page.data.youAvatarSrc, original)
    assert.equal(run.saves.length, 0)
    assert.deepEqual(run.toasts, [])
    const retry = node('bindtap', 'onRetryAvatar')
    assert.equal(retry?.children[0], '头像保存失败，重试')
    const retrying = page[retry.attr.bindtap]()
    assert.deepEqual(run.uploads.map(({ file }) => file), Array(2).fill('/selected.png'))
    run.uploads[1].resolve('cloud://uploaded-again')
    await nextTurn()
    assert.deepEqual(run.saves.map(({ value }) => value), ['cloud://uploaded-again'])
    run.saves[0].finish()
    await nextTurn()
    run.requests.at(-1).resolve('/saved-avatar.png')
    await retrying
    assert.equal(page.data.youAvatarSrc, '/saved-avatar.png')
    assert.deepEqual(run.toasts, ['头像已更新'])
  }])
  for (const [mode, confirmed] of [['switched', true], ['unloaded', true], ['switched', false], ['unloaded', false]]) {
    cases.push([`头像保存 ${mode} ${confirmed ? 'success' : 'failure'}`, async ({ run, page, choose, node, transition }) => {
      const fileID = 'cloud://pending-avatar'
      const saving = choose()
      run.finishAvatarChange()
      await nextTurn()
      run.uploads[0].resolve(fileID)
      await nextTurn()
      await transition(mode)
      const before = run.writes.length
      if (confirmed) run.saves[0].finish()
      else run.saves[0].fail(new Error('资料已更新，请刷新后重试'))
      await saving
      assert.equal(run.writes.length, before)
      assert.equal(page.data.youAvatarSrc, mode === 'switched' ? '/b.png' : original)
      assert.equal(node('bindtap', 'onRetryProfile'), undefined)
      assert.deepEqual(run.toasts, [])
      assert.deepEqual(run.avatarReleases, [{ fileID, published: confirmed }])
    }])
  }
  cases.push(['旧选图失败后保留头像保存草稿', async ({ run, page, choose, node, classNode }) => {
    const saving = choose()
    run.finishAvatarChange()
    await nextTurn()
    run.uploads[0].resolve('cloud://pending-avatar')
    await nextTurn()
    page.onHide()
    run.saves[0].fail(new Error('头像保存失败'))
    await saving
    await showProfile(run)
    assert.equal(page.data.youAvatarSrc, original)
    const retry = node('bindtap', 'onRetryAvatar')
    assert.equal(retry?.children[0], '头像保存失败，重试')
    run.deferAvatarSheet()
    const replacing = choose()
    page.onHide()
    await showProfile(run)
    run.avatarSheets[1].fail({ errMsg: 'showActionSheet:fail unavailable' })
    await replacing
    assert.equal(classNode('hero__hint')?.children[0], pickerFailure)
    assert.equal(page.data.youAvatarSrc, original)
    const retrying = page[node('bindtap', 'onRetryAvatar').attr.bindtap]()
    assert.equal(classNode('hero__hint')?.children[0], normalHint)
    assert.deepEqual(run.saves.map(({ value }) => value), Array(2).fill('cloud://pending-avatar'))
    assert.equal(run.uploads.length, 1)
    run.saves[1].finish()
    await nextTurn()
    run.requests.at(-1).resolve('/saved-avatar.png')
    await retrying
    assert.equal(page.data.youAvatarSrc, '/saved-avatar.png')
    assert.equal(node('bindtap', 'onRetryAvatar'), undefined)
    assert.deepEqual(run.toasts, ['头像已更新'])
  }])

  const results = await Promise.allSettled(cases.map(async ([, verify]) => {
    const run = harness()
    const { page } = run
    const tree = () => render(page.data)
    const classNode = name => find(tree(), node => inClass(node, name))
    const ownAvatar = () => find(classNode('hero__person--you'), node => inClass(node, 'hero__avatar-wrap'))
    await showProfile(run)
    await verify({
      run, page, classNode, ownAvatar,
      node: (event, handler) => find(tree(), node => node.attr?.[event] === handler),
      nickname: () => classNode('settings-nickname')?.children[0],
      nicknameFeedback: () => classNode('settings-edit-feedback')?.children[0],
      edit() {
        const { attr } = classNode('settings-row--nickname')
        page[attr.bindtap]()
        return run.modals.at(-1)
      },
      choose() {
        const { attr } = ownAvatar()
        assert.equal(attr.disabled, false)
        return chooseAvatarFromSheet(page, render, find)
      },
      async transition(mode) {
        if (mode === 'unloaded') return page.onUnload()
        if (!['hidden', 'returned', 'switched'].includes(mode)) return
        page.onHide()
        if (mode === 'switched') run.switchSession(sessionFor(paired, 'B'))
        if (mode !== 'hidden') await showProfile(run)
      },
    })
  }))
  const failures = []
  for (const [index, result] of results.entries()) {
    const [name] = cases[index]
    if (result.status === 'fulfilled') console.log(`通过 第 168 轮 ${name}`)
    else {
      failures.push(result.reason)
      console.error(`失败 第 168 轮 ${name}`)
    }
  }
  console.log(`第 168 轮资料页反馈回归 ${cases.length - failures.length} 通过 / ${failures.length} 失败 / 0 跳过`)
  if (failures.length) throw new AggregateError(failures, '第 168 轮资料页反馈回归失败')
}

async function verifyConfirmedProfileOnReturn({ render, find, inClass }) {
  const cases = [
    ...['nickname', 'startDate', 'avatarUrl'].map(field => [`弱网返页立即显示已保存的 ${field}`, async run => {
      const { page } = run
      const expected = { nickname: '已保存的昵称', startDate: paired.startDate, avatarUrl: '/selected.png' }[field]
      let saving
      if (field === 'nickname') saving = run.tapNickname().success({ confirm: true, content: expected })
      if (field === 'startDate') saving = pickDate(run, expected)
      if (field === 'avatarUrl') {
        saving = page.onTapAvatar({ currentTarget: { dataset: { slot: 'A' } } })
        run.finishAvatarChange(expected)
        await nextTurn()
        run.uploads[0].resolve('cloud://saved')
        await nextTurn()
      }
      assert.deepEqual(run.saves.map(save => save.field), [field])
      page.onHide()
      run.saves[0].finish()
      await saving
      const read = run.deferSessionRead()
      const returning = page.onShow()
      await nextTurn()
      const tree = render(page.data)
      const hero = find(tree, node => inClass(node, 'hero__person--you'))
      const status = find(tree, node => inClass(node, 'hero__status')).children.at(-1).children[0]
      const shown = {
        nickname: find(hero, node => inClass(node, 'hero__name')).children[0],
        startDate: find(tree, node => node.attr?.bindchange === 'onPickStartDate').attr.value,
        avatarUrl: find(hero, node => node.tag === 'wx-image').attr.src,
      }[field]
      const days = page.data.days
      read.reject(new Error('bootstrap timeout'))
      await finishAvatarRead(run, returning, field === 'avatarUrl' ? '' : '/old-a.png')
      const final = { nickname: page.data.youName, startDate: page.data.startDate, avatarUrl: page.data.youAvatarSrc }[field]
      assert.deepEqual({ shown, final, status, days, reads: run.refreshes, writes: run.saves.length }, {
        shown: expected, final: expected, status: '正在连线…', days: field === 'startDate' ? 10 : 41, reads: 2, writes: 1,
      })
      assert.equal(page.data.profileConfirmation, 'cached')
    }]),
    ['已失效的读取保留缓存状态，重试后恢复邀请入口', async run => {
      const read = run.deferSessionRead()
      const returning = run.page.onShow()
      read.resolve('invalidated')
      await finishAvatarRead(run, returning)
      const tree = render(run.page.data)
      const retry = find(tree, node => node.attr?.bindtap === 'onRetryProfile')
      const stale = {
        confirmation: run.page.data.profileConfirmation,
        invite: !!find(tree, node => node.attr?.bindtap === 'onTapInvite'),
        feedback: retry?.children[0],
      }
      const pending = run.deferSessionRead()
      const refreshing = run.page[retry.attr.bindtap]()
      await nextTurn()
      const showing = render(run.page.data)
      const retryWhileLoading = find(showing, node => node.attr?.bindtap === 'onRetryProfile')
      const observed = [retryWhileLoading.attr.disabled, retryWhileLoading.children[0]]
      assert.equal(run.page.data.hasProfile, true, 'pending confirmation keeps existing profile visible')
      const duplicate = run.page[retry.attr.bindtap]()
      pending.resolve()
      await duplicate
      await finishAvatarRead(run, refreshing)
      assert.equal(run.page.data.profileConfirmation, 'confirmed')
      assert.ok(find(render(run.page.data), node => node.attr?.bindtap === 'onTapInvite'))
      assert.deepEqual(stale, { confirmation: 'cached', invite: false, feedback: '资料尚未确认，点击刷新' })
      assert.equal(run.refreshes, 3)
      assert.deepEqual(observed, [true, '正在刷新资料…'])
    }],
    ...['matches', 'differs', 'invalidated', 'newer'].map(mode => [`开始日期回查 ${mode}`, async run => {
      const first = pickDate(run, paired.startDate)
      run.page.onHide()
      failUncertain(run.saves[0])
      await first
      if (mode !== 'differs') run.setServer(sessionFor(paired))
      const deferred = ['newer', 'invalidated'].includes(mode) ? run.deferSessionRead() : null
      const showing = run.page.onShow()
      if (mode === 'newer') {
        await nextTurn()
        const newer = pickDate(run, '2026-03-01')
        failUncertain(run.saves[1])
        await newer
      }
      deferred?.resolve(mode === 'invalidated' ? 'invalidated' : undefined)
      await finishAvatarRead(run, showing)
      const tree = render(run.page.data)
      const retry = find(tree, node => node.attr?.bindtap === 'onRetryProfile')
      assert.deepEqual({ date: run.page.data.startDate, days: run.page.data.days, feedback: retry?.children[0], writes: run.saves.length }, {
        date: ['differs', 'invalidated'].includes(mode) ? unbound.startDate : paired.startDate,
        days: ['differs', 'invalidated'].includes(mode) ? 41 : 10,
        feedback: mode === 'matches' ? undefined : '保存结果未能确认，点击刷新资料',
        writes: mode === 'newer' ? 2 : 1,
      })
    }]),
    ['顶部自己的名字可一步编辑并复用昵称草稿', async run => {
      const tree = render(run.page.data)
      const own = find(tree, node => inClass(node, 'hero__person--you'))
      const partner = find(tree, node => inClass(node, 'hero__person--them'))
      const name = find(own, node => inClass(node, 'hero__name-edit') || inClass(node, 'hero__name'))
      const edit = name.attr?.bindtap
      assert.deepEqual({ tag: name.tag, edit, label: name.attr?.ariaLabel }, {
        tag: 'wx-button', edit: nicknameHandler, label: '修改我的昵称，当前昵称甲',
      })
      assert.equal(find(partner, node => node.attr?.bindtap === edit), undefined)
      assert.ok(find(tree, node => inClass(node, 'settings-row--nickname')))
      run.page[edit]()
      assert.equal(run.modals.length, 1)
      assert.equal(run.modals[0].content, '甲')
      run.page.onHide()
      await run.modals[0].success({ confirm: true, content: '未提交的昵称' })
      await showProfile(run)
      run.page[edit]()
      assert.equal(run.modals[1].content, '未提交的昵称')
      assert.equal(run.saves.length, 0)
    }],
  ]
  function pickDate(run, date) {
    const picker = find(render(run.page.data), node => node.attr?.bindchange === 'onPickStartDate')
    run.page[picker.attr.bindchange]({ detail: { value: date } })
    return run.modals.at(-1).success({ confirm: true })
  }
  function failUncertain(save) {
    save.fail(Object.assign(new Error('保存结果未能确认'), { resultUncertain: true }))
  }
  async function finishAvatarRead(run, pending, url = '/old-a.png') {
    await nextTurn()
    run.requests.at(-1).resolve(url)
    await pending
  }
  const results = await Promise.allSettled(cases.map(async ([, verify]) => {
    const run = harness()
    await showProfile(run)
    await verify(run)
  }))
  const failures = []
  for (const [index, result] of results.entries()) {
    const [name] = cases[index]
    if (result.status === 'fulfilled') console.log(`通过 第 174 轮 ${name}`)
    else {
      console.error(`失败 第 174 轮 ${name}`)
      failures.push(result.reason)
    }
  }
  console.log(`第 174 轮资料页返页和操作回归 ${cases.length - failures.length} 通过 / ${failures.length} 失败 / 0 跳过`)
  if (failures.length) throw new AggregateError(failures, '第 174 轮资料页回归失败')
}

async function verifyDateConflictRequiresRefresh({ render, find, inClass }) {
  const desired = paired.startDate
  const remote = '2026-03-01'
  const modes = ['foreground', 'returned', 'offline']
  const results = await Promise.allSettled(modes.map(async mode => {
    const run = harness()
    await showProfile(run)
    const tree = () => render(run.page.data)
    const picker = () => find(tree(), node => node.attr?.bindchange === 'onPickStartDate')
    const retry = () => find(tree(), node => node.attr?.bindtap === 'onRetryProfile')
    const pick = () => run.page[picker().attr.bindchange]({ detail: { value: desired } })
    const refresh = () => showProfile(run, () => run.page[retry().attr.bindtap]())

    pick()
    const saving = run.modals.at(-1).success({ confirm: true })
    run.setServer(sessionFor({ ...unbound, startDate: remote }))
    if (mode === 'returned') run.page.onHide()
    run.saves[0].fail(new Error('资料已更新，请刷新后重试'))
    await saving
    if (mode === 'returned') await showProfile(run)
    if (mode === 'offline') {
      const read = run.deferSessionRead()
      const refreshing = refresh()
      read.reject(new Error('模拟资料读取断线'))
      await refreshing
    }

    assert.ok(retry(), '应保留可点击的刷新入口')
    const blocked = picker()
    const hint = find(blocked, node => inClass(node, 'hero__since-feedback'))
    assert.equal(blocked.attr.value, mode === 'returned' ? remote : unbound.startDate)
    const modalCount = run.modals.length
    pick() // Exercise a late picker event even when the rendered control is disabled.
    assert.deepEqual({
      disabled: blocked.attr.disabled,
      ariaDisabled: blocked.attr.ariaDisabled,
      hint: hint.children[0],
      extraModals: run.modals.length - modalCount,
      writes: run.saves.length,
    }, {
      disabled: true,
      ariaDisabled: true,
      hint: '请先刷新资料，再选择开始日期',
      extraModals: 0,
      writes: 1,
    })

    await refresh()
    assert.equal(retry(), undefined)
    assert.equal(picker().attr.value, remote)
    assert.equal(picker().attr.disabled, false)
    pick()
    assert.equal(run.modals.length, modalCount + 1)
    const retrying = run.modals.at(-1).success({ confirm: true })
    assert.deepEqual(run.saves.map(({ field, value }) => [field, value]), [
      ['startDate', desired], ['startDate', desired],
    ])
    run.saves[1].finish()
    await retrying
    await nextTurn()
    assert.equal(picker().attr.value, desired)
  }))
  const failures = []
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') console.log(`通过 第 181 轮 开始日期冲突 ${modes[index]}`)
    else {
      console.error(`失败 第 181 轮 开始日期冲突 ${modes[index]}`)
      failures.push(result.reason)
    }
  }
  console.log(`第 181 轮开始日期冲突回归 ${modes.length - failures.length} 通过 / ${failures.length} 失败 / 0 跳过`)
  if (failures.length) throw new AggregateError(failures, '第 181 轮开始日期冲突回归失败')
}

async function verifyNicknameRetryOnCard({ render, find, inClass }) {
  const run = harness()
  const { page } = run
  run.switchSession(sessionFor(paired, 'B'))
  const tree = () => render(page.data)
  const person = side => find(tree(), node => inClass(node, `hero__person--${side}`))
  const name = side => find(person(side), node => inClass(node, 'hero__name'))?.children[0]
  const edit = () => find(person('you'), node => inClass(node, 'hero__name-edit'))
  const action = () => edit().attr.ariaLabel.split('，')[0]
  const status = () => find(tree(), node => inClass(node, 'hero__status'))?.children.at(-1).children[0]
  const retryProfile = () => find(tree(), node => node.attr?.bindtap === 'onRetryProfile')
  const open = () => {
    page[edit().attr.bindtap]()
    return run.modals.at(-1)
  }

  await showProfile(run)
  const input = '  合成昵称乙  '
  const failed = open().success({ confirm: true, content: input })
  run.saves[0].fail(new Error('昵称包含不支持的字符'))
  await failed
  const afterFailure = action()
  page.onHide()
  const read = run.deferSessionRead()
  const returning = page.onShow()
  read.reject(new Error('synthetic timeout'))
  await showProfile(run, () => returning)
  const cached = { status: status(), name: name('you'), partner: name('them'), action: action(), label: edit().attr.ariaLabel }
  assert.equal(retryProfile()?.children[0], '资料暂时离线，点击重试')

  const changedPartner = { ...memberA, nickname: '另一端的新昵称', avatarUrl: 'cloud://new-partner' }
  run.setServer(sessionFor({ ...paired, memberA: changedPartner }, 'B'))
  await showProfile(run, () => page[retryProfile().attr.bindtap]())
  const online = { status: status(), name: name('you'), partner: name('them'), action: action() }
  assert.equal(retryProfile(), undefined)
  assert.equal(find(person('them'), node => node.attr?.bindtap === nicknameHandler), undefined)
  const retry = open()
  const retrying = retry.success({ confirm: true, content: retry.content })
  run.saves[1].finish()
  await retrying
  const observed = {
    afterFailure, cached, online, final: { name: name('you'), partner: name('them'), action: action() },
    prefill: retry.content, calls: run.saves.map(save => save.value), reads: run.refreshes,
  }
  console.log('第 187 轮昵称原位重试', JSON.stringify(observed))
  assert.deepEqual(observed, {
    afterFailure: '重试昵称',
    cached: { status: '离线浏览中', name: '乙', partner: '甲', action: '重试昵称', label: '重试昵称，当前昵称乙' },
    online: { status: undefined, name: '乙', partner: '另一端的新昵称', action: '重试昵称' },
    final: { name: input.trim(), partner: '另一端的新昵称', action: '修改我的昵称' },
    prefill: input, calls: [input.trim(), input.trim()], reads: 3,
  })
}

async function verifyNicknameModalSingleOpen({ render, find, inClass }) {
  const run = harness()
  const { page } = run
  const tap = className => {
    const button = find(render(page.data), node => inClass(node, className))
    assert.equal(button.attr.bindtap, 'onEditNickname')
    page[button.attr.bindtap]()
  }
  try {
    await showProfile(run)
    const reads = run.refreshes
    tap('hero__name-edit')
    const first = run.modals[0]
    assert.ok(first)
    tap('hero__name-edit')
    tap('settings-row--nickname')
    const pendingOpens = run.modals.length
    const saving = first.success({ confirm: true, content: '合成昵称' })
    first.complete({ errMsg: 'showModal:ok' })
    run.saves.forEach(save => save.finish())
    await saving
    console.log(`第420轮昵称弹窗：确认前原生打开 ${pendingOpens} 次，确认首框写入 ${run.saves.length} 次`)
    assert.equal(pendingOpens, 1)
    assert.deepEqual(run.saves.map(save => [save.field, save.value]), [['nickname', '合成昵称']])
    assert.equal(page.data.youName, '合成昵称')
    assert.equal(run.refreshes, reads)

    tap('settings-row--nickname')
    const failed = run.modals[1]
    assert.ok(failed)
    failed.complete({ errMsg: 'showModal:fail unavailable' })
    tap('hero__name-edit')
    assert.equal(run.modals.length, 3)
    failed.fail({ errMsg: 'showModal:fail unavailable' })
    assert.equal(run.toasts.length, 2, '保存成功和弹窗失败各提示一次')
    tap('settings-row--nickname')
    assert.equal(run.modals.length, 3, '旧失败回调不能解除当前弹窗的保护')
    run.modals[2].success({ confirm: false, cancel: true })
    tap('settings-row--nickname')
    assert.equal(run.modals.length, 4, '取消后可以立即重新编辑')
    assert.equal(run.saves.length, 1)
  } finally {
    page.onUnload()
  }
}

async function verifyNicknameContinuationOnReturn({ render, find, inClass }) {
  const input = '  合成昵称续写  '
  const pendingAction = '继续保存昵称'
  const pendingHint = '昵称尚未保存，可继续编辑'
  const cases = [
    ['隐藏时收到确认，角色 A', 'A', 'hidden'],
    ['返页资料仍在读取时收到确认，角色 B', 'B', 'checking'],
    ['返页读完后收到确认，角色 A', 'A', 'returned'],
    ['同账号换空间后才收到旧确认', 'A', 'switched'],
    ['同账号换空间再切回，不恢复旧草稿', 'A', 'switched-back'],
    ['原生取消，返页不提示未保存', 'B', 'cancelled'],
  ]
  const results = await Promise.allSettled(cases.map(async ([name, role, mode]) => {
    const run = harness()
    const { page } = run
    const self = role === 'A' ? memberA : memberB
    const other = role === 'A' ? 'B' : 'A'
    const isSwitched = mode.startsWith('switched')
    const resumable = !isSwitched && mode !== 'cancelled'
    const updatedPartner = { ...paired[`member${other}`], nickname: '对方更新的昵称', avatarUrl: 'cloud://updated-partner' }
    const updated = { ...paired, [`member${other}`]: updatedPartner }
    const changedSpace = { ...updated, id: 'another-space', memberA: { ...memberA, nickname: '新空间本人', avatarUrl: '/new-space-self.png' } }
    const tree = () => render(page.data)
    const byClass = (root, className) => find(root, node => inClass(node, className))
    const person = side => byClass(tree(), `hero__person--${side}`)
    const edit = () => byClass(person('you'), 'hero__name-edit')
    const settings = () => byClass(tree(), 'settings-row--nickname')
    const open = button => {
      const before = run.modals.length
      page[button.attr.bindtap]()
      assert.equal(run.modals.length, before + 1, '点一次只打开一个原生编辑框')
      return run.modals.at(-1)
    }
    const summary = () => ['you', 'them'].map(side => [
      byClass(person(side), 'hero__name')?.children[0],
      byClass(person(side), 'hero__avatar')?.attr.src,
    ])
    const controls = () => ({
      action: edit().attr.ariaLabel.split('，')[0],
      label: edit().attr.ariaLabel,
      settingAction: settings().attr.ariaLabel.split('，')[0],
      settingLabel: settings().attr.ariaLabel,
      hint: byClass(settings(), 'settings-edit-feedback')?.children[0],
    })
    const normalControls = nickname => ({
      action: '修改我的昵称', label: `修改我的昵称，当前昵称${nickname}`,
      settingAction: '编辑我的昵称', settingLabel: `编辑我的昵称，当前昵称${nickname}`, hint: undefined,
    })
    const confirm = { confirm: true, content: input }
    const finishRead = async (show, start = run.requests.length) => {
      const returning = show()
      await nextTurn()
      run.requests.slice(start).forEach(request => request.resolve(request.file === updatedPartner.avatarUrl ? '/updated-partner.png' : '/old-a.png'))
      await returning
    }
    const nickWrites = () => run.saves.map(({ field, value }) => [field, value])

    run.switchSession(sessionFor(paired, role))
    await showProfile(run)
    const native = open(edit())
    assert.equal(native.content, self.nickname)
    page.onHide()
    run.setServer(sessionFor(updated, role))
    // Changes from the partner's device are picked up after the local TTL.
    run.advanceTime(15_000)
    if (mode === 'hidden' || mode === 'switched-back') await native.success(confirm)
    if (isSwitched) run.switchSession(sessionFor(changedSpace, role))
    const read = mode === 'checking' ? run.deferSessionRead() : null
    const requestStart = run.requests.length
    const returning = page.onShow()
    let whileChecking
    if (read) {
      await nextTurn()
      await native.success(confirm)
      whileChecking = controls().action
      assert.equal(page.data.profileConfirmation, 'checking')
      read.resolve()
    }
    await finishRead(() => returning, requestStart)
    if (mode === 'returned' || mode === 'switched') await native.success(confirm)
    if (mode === 'cancelled') await native.success({ confirm: false, cancel: true, content: input })
    native.complete?.({ errMsg: 'showModal:ok' })
    await native.success(confirm) // A duplicate native callback must not submit or replace the draft.
    if (mode === 'switched-back') {
      assert.deepEqual(controls(), normalControls(changedSpace.memberA.nickname))
      page.onHide()
      run.switchSession(sessionFor(updated, role))
      await finishRead(() => page.onShow())
    }
    const displayedSelf = mode === 'switched' ? changedSpace.memberA : self
    const shownAvatar = displayedSelf.avatarUrl === 'cloud://a' ? '/old-a.png' : displayedSelf.avatarUrl
    const before = {
      ...controls(), both: summary(), whileChecking, reads: run.refreshes,
      avatarReads: run.requests.map(({ file }) => file), writes: nickWrites(), toasts: run.toasts,
    }
    assert.equal(find(person('them'), node => node.attr?.bindtap === nicknameHandler), undefined)
    assert.deepEqual(before.writes, [], '原生回程不得自动发起写入')
    const resumed = open(mode === 'checking' ? settings() : edit())
    if (resumable) {
      await resumed.success({ confirm: false, cancel: true, content: '不保存的改动' })
      assert.deepEqual(controls(), { action: before.action, label: before.label, settingAction: before.settingAction, settingLabel: before.settingLabel, hint: before.hint })
      assert.deepEqual(nickWrites(), [])
      const resumedAgain = open(edit())
      assert.equal(resumedAgain.content, input)
      const saving = resumedAgain.success({ confirm: true, content: resumedAgain.content })
      resumedAgain.complete?.({ errMsg: 'showModal:ok' })
      const duplicate = resumedAgain.success(confirm)
      run.saves.forEach(save => save.finish())
      await Promise.all([saving, duplicate])
    } else await resumed.success({ confirm: false, cancel: true })
    const endNickname = resumable ? input.trim() : displayedSelf.nickname
    const expectedReads = mode === 'switched-back' ? 3 : 2
    const observed = {
      before, prefill: resumed.content, final: { ...controls(), both: summary() }, reads: run.refreshes,
      nativeOpens: run.modals.length, writes: nickWrites(), uploads: run.uploads.length, toasts: run.toasts,
    }
    console.log(`第 193 轮 ${name}：${JSON.stringify(observed)}`)
    assert.deepEqual(observed, {
      before: {
        ...(resumable ? {
          action: pendingAction, label: `${pendingAction}，当前昵称${displayedSelf.nickname}`,
          settingAction: pendingAction, settingLabel: `${pendingAction}，当前昵称${displayedSelf.nickname}`, hint: pendingHint,
        } : normalControls(displayedSelf.nickname)),
        both: [[displayedSelf.nickname, shownAvatar], [updatedPartner.nickname, '/updated-partner.png']],
        whileChecking: read ? pendingAction : undefined, reads: expectedReads,
        avatarReads: [memberA.avatarUrl, ...(!isSwitched && role === 'A' ? [memberA.avatarUrl] : []), updatedPartner.avatarUrl,
          ...(mode === 'switched-back' ? [memberA.avatarUrl, updatedPartner.avatarUrl] : [])],
        writes: [], toasts: [],
      },
      prefill: resumable ? input : displayedSelf.nickname,
      final: { ...normalControls(endNickname), both: [[endNickname, shownAvatar], [updatedPartner.nickname, '/updated-partner.png']] },
      reads: expectedReads, nativeOpens: resumable ? 3 : 2,
      writes: resumable ? [['nickname', input.trim()]] : [], uploads: 0, toasts: resumable ? ['已更新'] : [],
    })
  }))
  const failures = results.flatMap((result, index) => result.status === 'rejected' ? [new Error(cases[index][0], { cause: result.reason })] : [])
  console.log(`第 193 轮资料定向：${cases.length - failures.length} 通过 / ${failures.length} 失败 / 0 跳过`)
  if (failures.length) throw new AggregateError(failures, '第 193 轮昵称原生回程回归失败')
}

async function verifyAvatarRetryInCard({ render, find, inClass }) {
  const run = harness()
  const { page } = run
  const original = '/old-a.png'
  const updatedPartner = '/updated-partner.png'
  const tree = () => render(page.data)
  const card = () => find(tree(), node => inClass(node, 'couple-hero'))
  const person = side => find(card(), node => inClass(node, `hero__person--${side}`))
  const avatar = side => find(person(side), node => inClass(node, 'hero__avatar'))?.attr.src
  const retryButton = node => node.tag === 'wx-button' && node.attr?.bindtap === 'onRetryAvatar'
  const choose = () => chooseAvatarFromSheet(page, render, find)

  run.switchSession(sessionFor(paired))
  await showProfile(run)
  const saving = choose()
  run.finishAvatarChange('wxfile://tmp_profile198.png')
  await nextTurn()
  run.uploads[0].resolve('cloud://profile198')
  await nextTurn()
  page.onHide()
  run.saves[0].fail(new Error('保存失败'))
  await saving
  run.setServer(sessionFor({ ...paired, memberB: { ...memberB, avatarUrl: updatedPartner } }))
  await showProfile(run)

  const replacing = choose()
  run.avatarMedia.at(-1).fail({ errMsg: 'chooseMedia:fail cancel' })
  await replacing
  const retryInCard = find(card(), retryButton)
  const retry = retryInCard ?? find(tree(), retryButton)
  const observed = {
    retryInCard: Number(!!retryInCard && !retryInCard.attr.disabled),
    retryLabel: retry?.children[0], avatarsAfterCancel: [avatar('you'), avatar('them')],
    opensAfterCancel: run.avatarMedia.length, uploadsAfterCancel: run.uploads.length,
    writesAfterCancel: run.saves.length, toastsAfterCancel: run.toasts.length,
  }
  const retrying = page[retry.attr.bindtap]()
  run.saves[1].finish()
  await nextTurn()
  run.requests.at(-1).resolve('/saved-profile198.png')
  await retrying
  Object.assign(observed, {
    opensAddedByRetry: run.avatarMedia.length - observed.opensAfterCancel,
    uploadsAddedByRetry: run.uploads.length - observed.uploadsAfterCancel,
    writesAddedByRetry: run.saves.length - observed.writesAfterCancel,
    writtenIds: run.saves.map(save => save.value), finalAvatars: [avatar('you'), avatar('them')],
    retryAfterSuccess: Number(!!find(tree(), retryButton)),
  })
  console.log('第 198 轮 头像返页原位重试：', JSON.stringify(observed))
  assert.deepEqual(observed, {
    retryInCard: 1, retryLabel: '头像保存失败，重试', avatarsAfterCancel: [original, updatedPartner],
    opensAfterCancel: 2, uploadsAfterCancel: 1, writesAfterCancel: 1, toastsAfterCancel: 0,
    opensAddedByRetry: 0, uploadsAddedByRetry: 0, writesAddedByRetry: 1,
    writtenIds: ['cloud://profile198', 'cloud://profile198'], finalAvatars: ['/saved-profile198.png', updatedPartner],
    retryAfterSuccess: 0,
  })
}

async function verifyPartnerAvatarErrorOnReturn(view) {
  for (const mode of ['same-link', 'newer-link', 'switched-space']) {
    await verifyPartnerAvatarReturnCase(view, mode)
  }
}

async function verifyPartnerAvatarReturnCase({ render, find, inClass }, mode) {
  const run = harness('', true)
  const { page } = run
  const file = 'cloud://partner-profile198'
  const expired = '/expired-partner.png'
  const recovered = '/recovered-partner.png'
  const person = side => find(render(page.data), node => inClass(node, `hero__person--${side}`))
  const image = side => find(person(side), node => inClass(node, 'hero__avatar'))
  const avatar = side => image(side)?.attr.src ?? find(person(side), node => inClass(node, 'hero__badge'))?.children[0]
  run.switchSession(sessionFor({ ...paired, memberB: { ...memberB, avatarUrl: file } }))
  run.cachedUrls.set(memberA.avatarUrl, '/old-a.png')
  run.cachedUrls.set(file, expired)
  await page.onShow()
  const oldImage = image('them')
  assert.equal(oldImage.attr.src, expired)
  const failOldImage = () => page[oldImage.attr.binderror]({ currentTarget: { dataset: {
    field: oldImage.attr['data-field'], token: oldImage.attr['data-token'],
  } } })

  page.onHide()
  const before = run.writes.length
  failOldImage()
  failOldImage()
  const hiddenWrites = run.writes.length - before
  if (mode !== 'same-link') run.cachedUrls.set(file, recovered)
  if (mode === 'switched-space') {
    run.switchSession(sessionFor({ ...paired, id: 'other-profile198-space',
      memberA: { ...memberA, avatarUrl: '/other-self.png' }, memberB: { ...memberB, avatarUrl: file },
    }))
  }
  const reading = page.onShow()
  await nextTurn()
  const beforeSigning = [avatar('you'), avatar('them')]
  const signings = run.requests.map(({ file }) => file)
  run.requests.forEach(request => request.resolve(recovered))
  await reading
  const observed = {
    hiddenWrites, beforeSigning, invalidated: [...run.invalidated], signings,
    afterSigning: [avatar('you'), avatar('them')], refreshes: run.refreshes, uploads: run.uploads.length,
    profileWrites: run.saves.length,
  }
  console.log(`第 198 轮 伴侣头像后台错误返页（${mode}）：`, JSON.stringify(observed))
  const sameLink = mode === 'same-link'
  const self = mode === 'switched-space' ? '/other-self.png' : '/old-a.png'
  assert.deepEqual(observed, {
    hiddenWrites: 0, beforeSigning: [self, sameLink ? memberB.nickname : recovered],
    invalidated: sameLink ? [file] : [], signings: sameLink ? [file] : [],
    afterSigning: [self, recovered], refreshes: 2, uploads: 0, profileWrites: 0,
  })
  failOldImage()
  assert.equal(avatar('them'), recovered, '上一张图的迟到事件不得清除新图')
}

async function verifyProfileCovers({ render, find, inClass }) {
  const fileID = 'cloud://fixture/covers/space/paired.jpg'
  const photo = { fileID, width: 1352, height: 560, source: 'album', schemaVersion: 1, bytes: 888,
    profile: { fit: 'fill', x: .75, y: .25, scale: 2 }, home: { fit: 'contain', x: .5, y: .5, scale: 1 } }
  const portrait = { ...photo, width: 560, height: 1120, profile: photo.home }
  const pair = (cover = photo, coverVersion = 1, role = 'A') => ({
    ...sessionFor({ ...paired, cover, coverVersion }, role), coupleCoverSupported: true, capabilities: { coupleCover: true },
  })
  const css = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/profile/profile.wxss'), 'utf8')
  const byClass = (root, name) => find(root, node => inClass(node, name))
  const button = root => find(root, node => node.attr?.bindtap === 'onTapCover')
  const image = root => find(root, node => node.tag === 'wx-image')
  let passed = 0
  async function check(name, exercise, initial = pair()) {
    const run = harness('', true)
    const { page, cachedUrls } = run
    cachedUrls.set(memberA.avatarUrl, '/self.png')
    run.switchSession(initial)
    const tree = () => render(page.data)
    const node = name => byClass(tree(), name)
    const window = () => node('folio')
    const row = () => button(node('theme-setting'))
    const event = (type, item = image(window())) => page[item.attr[`bind${type}`]]({
      type, currentTarget: { dataset: { token: item.attr['data-token'] } },
    })
    try {
      await exercise({ ...run, run, tree, node, window, row, event })
      assert.equal(run.saves.length + run.uploads.length, 0)
      passed++
    } catch (err) {
      throw new Error(`扉页回归失败 · ${name}`, { cause: err })
    } finally {
      page.onUnload()
    }
  }

  for (const [name, initial] of [
    ['单人', { ...sessionFor({ ...unbound, cover: photo }), coupleCoverSupported: true }],
    ['旧云', sessionFor(paired)], ['撤回能力', { ...pair(), coupleCoverSupported: false }],
  ]) {
    await check(name, async ({ page, node, window, row, navigations, requests }) => {
      await page.onShow()
      assert.equal(row(), undefined)
      assert.equal(window(), undefined)
      assert.equal(!!node('hero__invite'), !initial.couple.memberB)
      page.onTapCover()
      assert.equal(navigations.length + requests.length, 0)
    }, initial)
  }
  for (const cover of [null, { ...photo, fileID: ' ' }, { ...photo, width: 0 },
    { ...photo, fileID: [fileID] }, { ...photo, fileID: 'https://fixture.invalid/not-a-cloud-id' }]) {
    await check('无封面或无效数据', async ({ page, node, row, window, requests }) => {
      await page.onShow()
      assert.equal(requests.length, 0)
      assert.equal(window(), undefined)
      assert.ok(!inClass(node('couple-hero'), 'framed'))
      assert.equal(node('hero__title').children[0], '我们的时光')
      assert.equal(image(row()), undefined)
      assert.equal(byClass(row(), 'settings-value').children[0], '去设置')
      const arrow = row().children.at(-1)
      assert.deepEqual([arrow.tag, arrow.attr.name, arrow.attr.ariaHidden], ['wx-ui-icon', 'chevron-right', true])
    }, pair(cover))
  }

  const sameNames = pair(photo, 3, 'B')
  Object.assign(sameNames.couple, {
    memberB: { ...memberB, nickname: memberA.nickname }, startDate: '', usage: { momentCount: 12, mediaItems: 9 },
    capsule: { locked: true, content: '不公开的胶囊', unlockDate: '2099-12-31', images: ['cloud://fixture/secret.jpg'] },
  })
  await check('双人同名、缺日期、用量及私密字段隔离', async ({ page, node, tree, cachedUrls, run }) => {
    cachedUrls.set(fileID, '/personal.jpg')
    await page.onShow()
    assert.equal(page.data.role, 'B')
    assert.equal(page.data.youName, page.data.themName)
    assert.equal(page.data.youAvatarSrc, memberB.avatarUrl)
    assert.equal(page.data.themAvatarSrc, '/self.png')
    for (const author of ['me', 'partner']) {
      const entry = find(tree(), el => el.attr?.['data-author'] === author)
      assert.equal(entry.attr.ariaLabel, `查看${memberA.nickname}写的回忆`)
      assert.equal(entry.attr.bindtap, 'onTapAuthorMemories')
    }
    assert.match(node('hero__since-date').children[0], /开始日期未设置/)
    assert.equal(page.data.spaceStats.colophon, '已珍藏 12 篇 · 9 份影像')
    assert.doesNotMatch(JSON.stringify([run.writes, tree()]), /不公开的胶囊|2099-12-31|secret\.jpg/)
    assert.doesNotMatch(JSON.stringify(page.onShareAppMessage()), /personal\.jpg|cloud:|胶囊|2099/)
  }, sameNames)

  await check('冷启动、双入口顺序、离线和私密分享', async ({ page, run, cachedUrls, node, window, row, event }) => {
    cachedUrls.set(fileID, '/private.jpg')
    const slow = run.deferSessionRead()
    const show = page.onShow()
    const layout = node('page')
    const grid = layout.children.findIndex(child => inClass(child, 'quick-card-row'))
    const hero = layout.children.findIndex(child => byClass(child, 'couple-hero'))
    assert.ok(hero >= 0 && hero < grid)
    assert.equal(layout.children[grid].children.length, 7)
    const eyebrow = layout.children[grid + 1], theme = layout.children[grid + 2]
    assert.ok(inClass(eyebrow, 'profile-settings-eyebrow') && inClass(theme, 'theme-setting'))
    assert.equal(eyebrow.children[0], '外观与空间')
    assert.ok(button(theme.children[0]))
    assert.ok(inClass(theme.children[1], 'theme-setting__head'))
    const action = button(window())
    assert.equal(action.tag, 'wx-button')
    assert.equal(action.attr.ariaLabel, '管理我们的扉页')
    assert.equal(row().tag, 'wx-button')
    assert.equal(row().attr.ariaLabel, '我们的扉页，两个人共同使用')
    assert.equal(byClass(row(), 'settings-heading').children[0], '我们的扉页')
    assert.equal(byClass(row(), 'settings-hint').children[0], '两个人共同使用')
    assert.equal(image(row()).attr.src, '/private.jpg')
    assert.equal(node('hero__status').children[0].children[0], '正在连线…')
    assert.equal(window().children.length, 2)
    assert.ok(!byClass(window(), 'hero__people') && !byClass(window(), 'hero__status'))
    assert.ok(node('hero__title') && node('hero__avatar-wrap') && node('hero__since-picker') && node('hero__postcard'))
    const first = image(window()).attr
    assert.equal(first.src, '/private.jpg')
    assert.equal(first.lazyLoad, false)
    assert.equal(first.ariaHidden, true)
    assert.equal(first.style, 'width:1352rpx;height:560rpx;transform:translate3d(-676rpx,0rpx,0);transform-origin:0 0;')
    assert.ok(!inClass(window(), 'ready'))
    event('load')
    assert.ok(inClass(window(), 'ready'))
    await nextTurn()
    slow.reject(new Error('offline'))
    await show
    assert.equal(node('hero__status').children[0].children[0], '离线浏览中')
    assert.equal(run.requests.length, 0)
    assert.deepEqual({ ...page.onShareAppMessage() }, {
      title: '打开我们的「Ours」', path: '/pages/home/home', imageUrl: '/assets/share-cover.png',
    })
  })

  await check('触控边界、纸色、压光与减弱动态', async ({ page, cachedUrls, node, window }) => {
    cachedUrls.set(fileID, '/portrait.jpg')
    await page.onShow()
    assert.equal(image(window()).attr.style, 'width:140rpx;height:280rpx;transform:translate3d(268rpx,0rpx,0);transform-origin:0 0;')
    assert.ok(inClass(node('couple-hero'), 'framed'))
    assert.match(css, /\.folio\s*\{[^}]*height:\s*280rpx;[^}]*opacity:\s*0;[^}]*transition:\s*opacity 160ms/)
    const hit = css.match(/\.folio button\.profile-action\s*\{([^}]+)\}/)[1]
    const top = Number(css.match(/\.framed \.hero__people\s*\{[^}]*margin-top:\s*(-?\d+)rpx/)[1]) + 280
    assert.match(hit, /min-height:\s*44px/)
    assert.match(hit, /top:\s*0;/)
    assert.ok(Number(hit.match(/\bheight:\s*(\d+)rpx/)[1]) <= top && top < 280 && top + 73 - 15 >= 280)
    assert.match(css, /\.folio__layers,\s*\.folio__layer,\s*\.folio::after\s*\{[^}]*pointer-events:\s*none/)
    assert.match(css, /\.folio__image,\s*\.folio__dim\s*\{[^}]*position:\s*absolute;\s*top:\s*0;\s*left:\s*0;\s*pointer-events:\s*none/)
    assert.doesNotMatch(css, /\.folio\s+image\s*\{[^}]*inset:\s*0/)
    assert.match(css, /\.folio__dim\s*\{\s*background:\s*rgba\(0,0,0,var\(--c-cover-dim, 0\)\);\s*\}/)
    assert.match(css, /\.folio::after\s*\{[^}]*linear-gradient\(rgba\(var\(--c-surface-rgb\),0\) 60%,.*\.45\) 78%,.*\.96\) 95%,var\(--c-surface\) 100%\);/)
    assert.doesNotMatch(css, /\.folio::after\s*\{[^}]*--c-cover-dim/)
    assert.match(css, /\.framed \.hero__people\s*\{[^}]*z-index:\s*2;/)
    assert.doesNotMatch(css, /\.framed \.hero__top\s*\{[^}]*order:\s*1/)
    assert.match(css, /button\.settings-row\s*\{[^}]*min-height:\s*44px;[^}]*padding:\s*20rpx 0;[^}]*border-bottom:\s*1rpx solid var\(--c-divider\)/)
    assert.match(css, /\.theme-setting image\s*\{[^}]*width:\s*88rpx;[^}]*height:\s*56rpx;[^}]*border-radius:\s*8rpx;/)
    const reduced = css.match(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.folio,.*\.folio__layer,.*\.folio__image,.*\.folio__dim,.*hero__postcard-label.*hero__postcard ui-icon.*transition:\s*none/)
    assert.ok(reduced && reduced.index > css.lastIndexOf('var(--speed,160ms)'), '普通过渡不能覆盖减弱动态规则')
    assert.match(css, /\.hero__postcard\.u-press\s*\{[^}]*--edge:var\(--foil\);\s*--speed:90ms/)
    assert.doesNotMatch(css, /\.gilt\b/)
    assert.equal(node('couple-hero').attr.hoverClass, undefined)
    assert.equal(node('hero__postcard').attr.hoverClass, 'u-press')
    assert.equal(byClass(window(), 'folio__dim').attr.style, 'width:140rpx;height:280rpx;transform:translate3d(268rpx,0rpx,0);transform-origin:0 0;')
    assert.doesNotMatch(css, /object-position|head__settings|hero__status-dot|\binfinite\b/)
    page.onSelectTheme({ currentTarget: { dataset: { theme: 'darkroom', themeShowToken: page.data.themeShowToken } } })
    assert.ok(inClass(node('couple-hero'), 'darkroom'))
    assert.match(page.data.themeStyle, /--c-cover-dim:0\.12/)
  }, pair(portrait, 2, 'B'))

  await check('两入口共锁、分包失败、迟到回调与重入', async ({ run, page, cachedUrls, window, row, navigations }) => {
    cachedUrls.set(fileID, '/first.jpg')
    await page.onShow()
    const tap = el => page[el.attr.bindtap]()
    tap(button(window()))
    tap(row())
    assert.equal(navigations.length, 1)
    const first = navigations[0]
    assert.equal(first.url, '/subpages/cover/cover')
    first.complete({ errMsg: 'navigateTo:fail package' })
    tap(row())
    first.fail()
    tap(button(window()))
    assert.equal(navigations.length, 2)
    assert.deepEqual(run.toasts, ['未能打开扉页，请重试'])
    navigations[1].success()
    tap(row())
    page.onHide()
    tap(row())
    assert.equal(navigations.length, 2)
    assert.equal(run.calendarTimer, undefined)
    await page.onShow()
    tap(row())
    assert.deepEqual(navigations.map(n => n.url), Array(3).fill('/subpages/cover/cover'))
    page.onUnload()
    navigations[2].fail()
    assert.equal(page.navigation, null)
    assert.equal(run.toasts.length, 1)
  })

  await check('分包修改和移除在缓存期内同步生效', async ({ run, page, cachedUrls, row, window, event, node }) => {
    await page.onShow()
    page[row().attr.bindtap]()
    run.navigations[0].success()
    page.onHide()
    run.switchSession(pair(photo, 2))
    cachedUrls.set(fileID, '/edited.jpg')
    const slow = run.deferSessionRead({ expireCache: false })
    const showing = page.onShow()
    const edited = image(window())
    assert.equal(edited.attr.src, '/edited.jpg')
    assert.equal(image(row()).attr.src, '/edited.jpg')
    event('load')
    slow.resolve()
    await showing
    page[button(window()).attr.bindtap]()
    run.navigations[1].success()
    page.onHide()
    run.switchSession(pair(null, 3))
    const removed = page.onShow()
    assert.equal(window(), undefined)
    assert.equal(image(row()), undefined)
    event('load', edited)
    event('error', edited)
    await removed
    assert.equal(window(), undefined)
    assert.ok(!inClass(node('couple-hero'), 'framed'))
    assert.equal(run.requests.length, 0)
  }, pair(null))

  await check('对方只改同一张图的构图，再换图和清空', async ({ run, page, cachedUrls, row, window, event }) => {
    cachedUrls.set(fileID, '/before.jpg')
    await page.onShow()
    const before = image(window())
    event('load')
    page.onHide()
    run.setServer(pair({ ...photo, profile: portrait.profile }, 2))
    await page.onShow()
    assert.equal(run.refreshes, 1, '15 秒缓存期内切回不重刷')
    page.onHide()
    run.advanceTime(15_000)
    const writeStart = run.writes.length
    await page.onShow()
    assert.notEqual(image(window()).attr.style, before.attr.style)
    assert.equal(image(window()).attr['data-token'], before.attr['data-token'], '同文件仅调构图原地更新 style，不换 token 不重挂载')
    assert.equal(inClass(window(), 'ready'), true)
    assert.equal(run.writes.slice(writeStart).some(patch => patch.cover === null), false, '调构图绝不卸载 .folio')
    const next = { ...photo, fileID: 'cloud://fixture/covers/space/other.jpg' }
    cachedUrls.set(next.fileID, '/partner.jpg')
    run.switchSession(pair(next, 3))
    const swapStart = run.writes.length
    page.onSessionRecovered()
    assert.equal(run.writes.slice(swapStart).some(patch => patch.cover === null), false, '换图绝不先置 null 塌陷')
    assert.equal(image(window()).attr.src, '/partner.jpg')
    assert.equal(image(row()).attr.src, '/partner.jpg')
    assert.equal(byClass(window(), 'folio__layer--outgoing')?.children[0]?.attr.src, '/before.jpg')
    event('error', before)
    assert.deepEqual(run.invalidated, [])
    event('load')
    page.onCoverLayerTransitionEnd({ currentTarget: { dataset: { token: image(window()).attr['data-token'] } } })
    assert.equal(byClass(window(), 'folio__layer--outgoing'), undefined)
    run.setServer(pair(null, 4))
    await page.onPullDownRefresh()
    assert.equal(run.pullStops, 1)
    assert.equal(window(), undefined)
    assert.equal(image(row()), undefined)
  })

  await check('一次受控重签、重复旧事件、二次坏图回纸面', async ({ page, run, cachedUrls, requests, window, row, event }) => {
    cachedUrls.set(fileID, '/stale.jpg')
    await page.onShow()
    const stale = image(window())
    event('error', stale)
    event('error', stale)
    assert.deepEqual(run.invalidated, [fileID])
    assert.deepEqual(requests.map(r => r.file), [fileID])
    cachedUrls.set(fileID, '/signed.jpg')
    requests[0].resolve('/signed.jpg')
    await nextTurn()
    event('load', stale)
    event('error', stale)
    assert.equal(image(window()).attr.src, '/signed.jpg')
    assert.ok(!inClass(window(), 'ready'))
    event('error')
    page.onSessionRecovered()
    await nextTurn()
    assert.deepEqual(run.invalidated, [fileID, fileID])
    assert.equal(requests.length, 1)
    assert.equal(window(), undefined)
    assert.equal(image(row()), undefined)
    assert.equal(page.data.profileError, '')
    assert.deepEqual(run.toasts, [])
  })

  await check('更新后的签名不能被旧图清除', async ({ page, run, cachedUrls, window, event }) => {
    cachedUrls.set(fileID, '/previous.jpg')
    await page.onShow()
    cachedUrls.set(fileID, '/newer.jpg')
    event('error')
    assert.equal(image(window()).attr.src, '/newer.jpg')
    event('load')
    assert.ok(inClass(window(), 'ready'))
    assert.equal(run.requests.length, 0)
    assert.deepEqual(run.invalidated, [])
  })

  await check('缩略图和主图同时失效共用一次重签', async ({ page, run, cachedUrls, requests, window, row, event }) => {
    cachedUrls.set(fileID, '/bad.jpg')
    await page.onShow()
    const main = image(window()), thumb = image(row())
    event('load', main)
    event('error', thumb)
    event('error', main)
    assert.equal(requests.length, 1)
    requests[0].resolve('/retry.jpg')
    await nextTurn()
    event('error', thumb)
    assert.equal(image(row()).attr.src, '/retry.jpg')
    event('load')
    assert.ok(inClass(window(), 'ready'))
    assert.deepEqual(run.invalidated, [fileID])
    assert.equal(requests.length, 1)
  })

  await check('缓存期解除绑定后恢复单人邀请，旧按钮不能导航', async ({ run, page, cachedUrls, window, row, node }) => {
    cachedUrls.set(fileID, '/paired.jpg')
    await page.onShow()
    const previous = row()
    page.onHide()
    run.switchSession({ ...sessionFor(unbound), coupleCoverSupported: true })
    await page.onShow()
    page[previous.attr.bindtap]()
    assert.equal(run.navigations.length, 0)
    assert.equal(row(), undefined)
    assert.equal(window(), undefined)
    assert.ok(node('hero__invite'))
  })

  await check('签名超时后再返回空链接', async ({ page, run, requests, window, row }) => {
    await page.onShow()
    assert.equal(requests.length, 1)
    requests[0].reject(new Error('timeout'))
    await nextTurn()
    requests[1].resolve('')
    await nextTurn()
    assert.equal(requests.length, 2)
    assert.equal(window(), undefined)
    assert.ok(row())
    assert.deepEqual(run.toasts, [])
    run.cachedUrls.set(fileID, '/recovered.jpg')
    await page.onPullDownRefresh()
    assert.equal(image(window()).attr.src, '/recovered.jpg')
    assert.equal(requests.length, 2)
  })

  for (const mode of ['同图改版', '删除', '身份往返', '退后台', '卸载']) {
    await check(`慢签名失效 · ${mode}`, async ({ page, run, requests, window, event }) => {
      await page.onShow()
      assert.equal(requests.length, 1)
      if (mode === '同图改版') {
        run.switchSession(pair(portrait, 2))
        page.onSessionRecovered()
        requests[1].resolve('/latest.jpg')
        await nextTurn()
        event('load')
      } else if (mode === '删除') {
        run.switchSession(pair(null, 2))
        page.onSessionRecovered()
      } else if (mode === '身份往返') {
        run.switchSession(pair(photo, 1, 'B'))
        run.switchSession(pair())
      } else if (mode === '退后台') page.onHide()
      else page.onUnload()
      const writes = run.writes.length
      requests[0].resolve('/obsolete.jpg')
      await nextTurn()
      assert.equal(run.writes.length, writes)
      assert.equal(image(window())?.attr.src, mode === '同图改版' ? '/latest.jpg' : undefined)
      if (mode === '退后台') {
        await page.onShow()
        requests[1].resolve('/resumed.jpg')
        await nextTurn()
        assert.equal(image(window()).attr.src, '/resumed.jpg')
      }
    })
  }
  assert.equal(passed, 24, '扉页专项漏跑')
  console.log(`我们页扉页专项 ${passed}/24 通过，0 失败，0 跳过`)
}

async function verifyQuickLinksAfterProfile({ render, find, inClass }) {
  const style = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/profile/profile.wxss'), 'utf8')
  const titleStyle = style.match(/\.quick-card__title\s*\{([^}]+)\}/)?.[1] ?? ''
  assert.match(titleStyle, /min-width:\s*0;/)
  assert.match(titleStyle, /white-space:\s*nowrap;/)
  assert.match(titleStyle, /overflow:\s*hidden;/)
  assert.match(titleStyle, /text-overflow:\s*ellipsis;/)
  const links = [
    { label: '一起编的合辑', subtitle: '重温我们选进合辑的回忆', handler: 'onTapCurated', url: '/subpages/curated/curated', failure: '未能打开合辑，请重试' },
    { label: '纪念日', subtitle: '重要日子与倒计时', handler: 'onTapAnniversaries', url: '/subpages/anniversaries/anniversaries', failure: '未能打开纪念日，请重试' },
    { label: '我们的足迹', subtitle: '一起走过的城与地', handler: 'onTapMap', url: '/subpages/map/map', failure: '未能打开足迹，请重试' },
    { label: '未赴之约', subtitle: '一起想做的小事与赴约印记', handler: 'onTapWishes', url: '/subpages/wishes/wishes', failure: '未能打开心愿清单，请重试' },
    { label: '偏爱手账', subtitle: '记下关于 TA 的小偏好', handler: 'onTapLoverNotes', url: '/subpages/lover-notes/lover-notes', failure: '未能打开偏爱手账，请重试' },
    { label: '今日签筒', subtitle: '今晚吃什么 · 周末去哪', spokenSubtitle: '今晚吃什么 · 周末去哪，摇一签', handler: 'onTapPicks', url: '/subpages/picks/picks', failure: '未能打开今日签筒，请重试' },
    { label: '年度特刊', subtitle: '翻阅我们的时光年鉴', handler: 'onTapZine', url: '/subpages/zine/zine', failure: '未能打开年度特刊，请重试' },
  ]
  const styles = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/profile/profile.wxss'), 'utf8')
  assert.match(styles, /\.quick-card-row\s*\{[^}]*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\);[^}]*grid-auto-rows:\s*1fr;/)
  assert.match(styles, /button\.quick-card\s*\{[^}]*border-radius:\s*24rpx;/)
  assert.match(styles, /\.theme-options\s*\{[^}]*grid-template-columns:\s*repeat\(5, minmax\(0, 1fr\)\);/)
  assert.match(styles, /\.theme-option\.is-on .theme-option__swatch::after\s*\{[^}]*inset:\s*-4rpx;[^}]*border:\s*2rpx solid var\(--c-accent\);/)
  assert.match(styles, /\.theme-auto__switch--on\s*\{[^}]*background:\s*var\(--c-accent\);/)
  const cases = ['A', 'B'].map(async role => {
    const run = harness()
    const { page } = run
    run.switchSession(sessionFor(paired, role))
    const positions = []
    const navigationResults = []
    function tapLinks(state, feedback) {
      assert.equal(page.data.profileConfirmation, state)
      const tree = render(page.data)
      const layout = find(tree, node => inClass(node, 'page'))
      const heroIndex = layout.children.findIndex(child => find(child, node => inClass(node, 'couple-hero')))
      assert.ok(heroIndex >= 0, '合成双人资料卡已渲染')
      if (feedback) {
        const refresh = find(tree, node => node.attr?.bindtap === 'onRetryProfile')
        assert.equal(refresh?.children[0], feedback)
      }
      const grid = find(layout, node => inClass(node, 'quick-card-row'))
      const gridIndex = layout.children.indexOf(grid)
      assert.ok(gridIndex > heroIndex)
      assert.deepEqual(Array.from(grid.children, child => child.attr.bindtap), links.map(({ handler }) => handler))
      assert.ok(grid.children.every(child => inClass(child, 'quick-card')))
      const eyebrow = layout.children[gridIndex + 1]
      assert.ok(inClass(eyebrow, 'profile-settings-eyebrow'))
      assert.equal(eyebrow.children[0], '外观与空间')
      assert.ok(inClass(layout.children[gridIndex + 2], 'theme-setting'))
      const earlier = []
      for (const { label, subtitle, spokenSubtitle = subtitle, handler, url, failure } of links) {
        const isLink = node => node.attr?.bindtap === handler
        const entry = find(tree, isLink)
        assert.equal(entry.tag, 'wx-button')
        assert.equal(entry.attr.ariaLabel, `${label}，${spokenSubtitle}`)
        const title = find(entry, node => inClass(node, 'quick-card__title')).children[0]
        assert.equal(title, label)
        assert.equal(find(entry, node => inClass(node, 'quick-card__subtitle')).children[0], subtitle)
        const index = layout.children.findIndex(child => find(child, isLink))
        earlier.push(index > heroIndex)
        const result = { state: feedback || state, label, failure }
        const error = { errMsg: 'navigateTo:fail page stack limit' }
        const tap = () => {
          const before = run.navigations.length
          page[entry.attr.bindtap]()
          page[entry.attr.bindtap]()
          assert.equal(run.navigations.length, before + 1, `${label} 发起一次跳转并拦住重复点击`)
          const navigation = run.navigations[before]
          assert.equal(navigation.url, url)
          return navigation
        }
        let toastStart = run.toasts.length
        tap().complete({})
        result.noResult = run.toasts.slice(toastStart)

        toastStart = run.toasts.length
        tap().complete(error)
        result.completeOnly = run.toasts.slice(toastStart)

        toastStart = run.toasts.length
        const failed = tap()
        failed.complete(error)
        result.completeFirst = run.toasts.slice(toastStart)

        const retry = tap()
        toastStart = run.toasts.length
        failed.fail(error)
        result.lateFail = run.toasts.slice(toastStart)
        const pending = run.navigations.length
        page[entry.attr.bindtap]()
        assert.equal(run.navigations.length, pending, `${label} 的旧 fail 不释放当前重试`)

        toastStart = run.toasts.length
        retry.fail(error)
        retry.complete(error)
        result.failFirst = run.toasts.slice(toastStart)
        navigationResults.push(result)
      }
      positions.push({ label: feedback || state, count: earlier.filter(Boolean).length })
    }

    const weakRead = run.deferSessionRead()
    const showing = page.onShow()
    await nextTurn()
    tapLinks('checking')
    weakRead.reject(new Error('session timeout'))
    await nextTurn()
    run.requests.at(-1).resolve('/old-a.png')
    await showing
    tapLinks('cached', '资料暂时离线，点击重试')

    const unconfirmedRead = run.deferSessionRead()
    const retryEntry = find(render(page.data), node => node.attr?.bindtap === 'onRetryProfile')
    const retry = page[retryEntry.attr.bindtap]()
    unconfirmedRead.resolve('invalidated')
    await nextTurn()
    run.requests.at(-1).resolve('/old-a.png')
    await retry
    tapLinks('cached', '资料尚未确认，点击刷新')

    const retryAgain = find(render(page.data), node => node.attr?.bindtap === 'onRetryProfile')
    await showProfile(run, () => page[retryAgain.attr.bindtap]())
    tapLinks('confirmed')
    assert.equal(run.navigations.length, navigationResults.length * 4)
    assert.equal(run.refreshes, 3, '常用入口不触发额外资料读取')
    assert.equal(run.saves.length, 0, '常用入口不写双人资料')
    const summary = positions.map(({ label, count }) => `${label} ${count}/${links.length}`).join('、')
    console.log(`角色 ${role} · 资料卡之前的常用入口 ${summary} · 路由 ${run.navigations.length} · 资料写入 ${run.saves.length}`)
    for (const { label } of links) {
      const samples = navigationResults.filter(result => result.label === label)
      const toastCount = stage => samples.reduce((total, result) => total + result[stage].length, 0)
      console.log(`角色 ${role} ${label} · ${samples.length} 组 · 仅 complete 提示 ${toastCount('completeOnly')} · complete 先到提示 ${toastCount('completeFirst')} · 迟到 fail 提示 ${toastCount('lateFail')} · fail 先到提示 ${toastCount('failFirst')} · 有效重试 ${samples.length * 2}`)
    }
    console.log(`第431轮 角色 ${role} 无结果回执提示 ${navigationResults.filter(result => result.noResult.length).length}/${navigationResults.length}`)
    for (const { state, label, failure, noResult, completeOnly, completeFirst, lateFail, failFirst } of navigationResults) {
      const context = `角色 ${role} ${state} ${label}`
      assert.deepEqual(noResult, [failure], `${context} 无结果回执应提示重试一次`)
      assert.deepEqual(completeOnly, [failure], `${context} 仅失败 complete 应提示重试一次`)
      assert.deepEqual(completeFirst, [failure], `${context} 失败 complete 先到应立即提示重试一次`)
      assert.deepEqual(lateFail, [], `${context} 迟到 fail 不重复提示`)
      assert.deepEqual(failFirst, [failure], `${context} fail 先到、complete 后到只提示重试一次`)
    }
    for (const { label, count } of positions) {
      assert.equal(count, links.length, `角色 ${role} ${label}，常用入口都应排在资料卡之后`)
    }
  })
  const results = await Promise.allSettled(cases)
  const failed = results.filter(result => result.status === 'rejected')
  console.log(`我们页常用入口专项 ${results.length - failed.length}/${results.length} 通过，${failed.length} 失败，0 跳过`)
  if (failed.length) throw new AggregateError(failed.map(result => result.reason), '我们页常用入口专项失败')
}

async function verifyMemoryNavigation({ render, find, inClass }) {
  const { tabBar: { list } } = require('../miniprogram/app.json')
  const momentsRoute = 'pages/moments/moments'
  const memoryTabs = list.filter(({ pagePath, text }) => pagePath === momentsRoute || text === '回忆')
  assert.equal(memoryTabs.length, 1)
  assert.equal(memoryTabs[0].pagePath, momentsRoute)
  assert.equal(memoryTabs[0].text, '回忆')
  assert.doesNotMatch(profileMarkup, /recent-memories|recentMemories|近期回忆|找旧回忆|我的回忆|TA 的回忆|pages\/moments\/moments/)

  for (const role of ['A', 'B']) {
    const run = harness('', true)
    const { page } = run
    run.cachedUrls.set(memberA.avatarUrl, '/synthetic-a.png')
    run.switchSession(sessionFor(paired, role))
    const view = () => render(page.data)
    const verifyLayout = () => {
      const tree = view()
      assert.equal(find(tree, node => inClass(node, 'recent-memories') ||
        (node.attr?.['data-author'] && node.attr.bindtap !== 'onTapAuthorMemories') ||
        node.children?.includes('回忆') || node.attr?.ariaLabel === '回忆'), undefined)
      for (const [author, name] of [['me', page.data.youName], ['partner', page.data.themName]]) {
        const entry = find(tree, node => node.attr?.['data-author'] === author)
        assert.equal(entry?.attr.bindtap, 'onTapAuthorMemories')
        assert.equal(entry?.attr.ariaLabel, `查看${name}写的回忆`)
      }
      assert.ok(find(tree, node => node.attr?.bindtap === 'onTapAnniversaries'))
      assert.ok(find(tree, node => node.attr?.bindtap === 'onTapMap'))
      assert.ok(find(tree, node => inClass(node, 'couple-hero')))
      assert.ok(find(tree, node => node.attr?.id === 'profile-settings'))
    }
    try {
      await page.onShow()
      assert.equal(page.data.profileConfirmation, 'confirmed')
      verifyLayout()
      page.onHide()
      const read = run.deferSessionRead()
      const returning = page.onShow()
      assert.equal(page.data.profileConfirmation, 'checking')
      verifyLayout()
      read.reject(new Error('fixture offline'))
      await returning
      assert.equal(page.data.profileConfirmation, 'cached')
      verifyLayout()
      const retry = find(view(), node => node.attr?.bindtap === 'onRetryProfile')
      assert.ok(retry)
      await page[retry.attr.bindtap]()
      assert.equal(page.data.profileConfirmation, 'confirmed')
      verifyLayout()
      const author = role === 'A' ? 'me' : 'partner'
      const entry = find(view(), node => node.attr?.['data-author'] === author)
      page[entry.attr.bindtap]({ currentTarget: { dataset: { author } } })
      assert.equal(run.authorContexts.length, 1)
      const { locationKey, label, authorFilter, isCurrent } = run.authorContexts[0]
      assert.deepEqual({ locationKey, label, authorFilter }, { locationKey: '', label: '', authorFilter: author })
      page.onHide()
      assert.equal(isCurrent(), true, '切换标签页后交接仍有效')
      assert.equal(run.refreshes, 3)
      assert.deepEqual(run.recentReads, [], '首次进入、返回、重试资料和作者直达均不应从我们页读取回忆列表')
    } finally {
      page.onUnload()
    }
    assert.equal(run.authorContexts[0].isCurrent(), false, '卸载后交接失效')
  }
  console.log('我们页回忆入口专项 2/2 通过，底部「回忆」入口 1 个，资料页回忆列表读取 0 次')
}

async function verifyInviteInProfileCard({ render, find, inClass }) {
  const run = harness('', true)
  const { page } = run
  run.cachedUrls.set(memberA.avatarUrl, '/synthetic-a.png')
  const isInvite = node => node.attr?.bindtap === 'onTapInvite'
  const read = run.deferSessionRead()
  const showing = page.onShow()
  await nextTurn()
  assert.equal(page.data.profileConfirmation, 'checking')
  assert.equal(find(render(page.data), isInvite), undefined)
  read.resolve()
  await showing
  assert.equal(page.data.profileConfirmation, 'confirmed')
  assert.equal(page.data.bound, false)

  const tree = render(page.data)
  const hero = find(tree, node => inClass(node, 'couple-hero'))
  const invite = find(hero, isInvite)
  assert.equal(invite?.tag, 'wx-button')
  assert.equal(invite.attr.ariaLabel, '邀请 TA 加入这个空间')
  const inviteIndex = hero.children.findIndex(child => find(child, isInvite))
  const editEntries = [
    node => node.tag === 'wx-button' && node.attr?.catchtap === 'onOpenAvatarSheet',
    node => node.attr?.bindtap === 'onEditNickname',
    node => node.attr?.bindchange === 'onPickStartDate',
  ]
  const editIndices = editEntries.map(entry => hero.children.findIndex(child => find(child, entry)))
  assert.ok(editIndices.every(index => index >= 0), '资料编辑入口均保留在卡片内')
  const editsBeforeInvite = editIndices.filter(index => index < inviteIndex).length

  const readsBeforeTap = run.refreshes
  page[invite.attr.bindtap]()
  page[invite.attr.bindtap]()
  assert.deepEqual(run.navigations.map(({ url }) => url), ['/pages/bind/bind'])
  const first = run.navigations[0]
  const toastsBefore = run.toasts.length
  first.complete({})
  console.log(`第440轮 邀请页无结果完成回执提示 ${run.toasts.length - toastsBefore} 次`)
  assert.deepEqual(run.toasts.slice(toastsBefore), ['未能打开邀请页，请重试'])
  page[invite.attr.bindtap]()
  assert.deepEqual(run.navigations.map(({ url }) => url), ['/pages/bind/bind', '/pages/bind/bind'])
  first.fail({ errMsg: 'navigateTo:fail late' })
  page[invite.attr.bindtap]()
  assert.equal(run.navigations.length, 2, '旧失败不得释放当前邀请跳转')
  run.navigations[1].complete({ errMsg: 'navigateTo:ok' })
  page[invite.attr.bindtap]()
  assert.equal(run.navigations.length, 2, '明确成功的完成回执应保持转场锁')
  assert.equal(run.toasts.length - toastsBefore, 1)
  const extraReads = run.refreshes - readsBeforeTap
  assert.equal(extraReads, 0)
  assert.equal(run.saves.length, 0)

  page.onHide()
  run.setServer(sessionFor(paired))
  await page.onShow()
  assert.equal(page.data.profileConfirmation, 'confirmed')
  assert.equal(page.data.bound, true)
  assert.equal(find(render(page.data), isInvite), undefined)
  assert.ok(find(render(page.data), node => node.attr?.bindtap === 'onTapAnniversaries'))
  page.onUnload()

  console.log(`第 230 轮邀请入口 · 邀请前资料编辑操作 ${editsBeforeInvite}/${editEntries.length} · 跳转 ${run.navigations.length} · 点击额外读 ${extraReads}、资料写入 ${run.saves.length}`)
  assert.equal(editsBeforeInvite, editEntries.length, '未配对时也先展示头像和日期，再展示邀请')
}

async function verifyDateInProfileCard({ render, find, inClass }) {
  const results = await Promise.allSettled(['A', 'B'].map(async role => {
    const run = harness('', true)
    const { page } = run
    run.cachedUrls.set(memberA.avatarUrl, '/synthetic-a.png')
    run.switchSession(sessionFor(paired, role))
    await page.onShow()
    const isDatePicker = node => node?.attr?.bindchange === 'onPickStartDate'
    const count = (node, matches) => Number(matches(node)) + (node?.children ?? [])
      .reduce((sum, child) => sum + count(child, matches), 0)
    const layout = () => {
      const tree = render(page.data)
      const card = find(tree, node => inClass(node, 'hero__since'))
      return {
        pickers: count(tree, isDatePicker),
        inCard: count(card, isDatePicker),
        inSettings: count(find(tree, node => inClass(node, 'settings')), isDatePicker),
        visibleDates: count(tree, node => typeof node === 'string' && node.includes(page.data.startDate.replace(/-/g, '.'))),
        days: String(find(card, node => inClass(node, 'hero__days-number')).children[0]),
        picker: find(tree, isDatePicker),
      }
    }
    const { picker, ...before } = layout()
    assert.equal(picker.attr.value, paired.startDate)
    assert.equal(picker.attr.end, page.data.dateEnd)
    assert.equal(picker.attr.disabled, false)
    const pick = () => page[picker.attr.bindchange]({ detail: { value: unbound.startDate } })
    pick()
    assert.equal(run.modals.length, 1)
    assert.equal(layout().picker.attr.disabled, true)
    await run.modals[0].success({ confirm: false })
    assert.equal(run.saves.length, 0)
    assert.equal(layout().picker.attr.disabled, false)
    assert.equal(layout().picker.attr.value, paired.startDate)
    pick()
    const saving = run.modals[1].success({ confirm: true })
    assert.deepEqual(run.saves.map(({ field, value }) => [field, value]), [['startDate', unbound.startDate]])
    run.saves[0].finish()
    await saving
    await nextTurn()
    const { picker: updated, ...after } = layout()
    assert.equal(updated.attr.value, unbound.startDate)
    assert.equal(updated.attr.ariaLabel, `修改开始日期，当前日期${unbound.startDate}`)
    assert.equal(updated.attr.disabled, false)
    console.log(`第 223 轮 · 角色 ${role} · ${JSON.stringify({ before, after, writes: run.saves.length })}`)
    const expectedLayout = { pickers: 1, inCard: 1, inSettings: 0, visibleDates: 1 }
    assert.deepEqual(before, { ...expectedLayout, days: '10' })
    assert.deepEqual(after, { ...expectedLayout, days: '41' })
    assert.equal(find(updated, node => inClass(node, 'hero__since-edit')).attr.name, 'edit')
  }))
  const failures = results.filter(result => result.status === 'rejected').map(result => result.reason)
  console.log(`第 223 轮资料卡日期专项 ${results.length - failures.length}/${results.length} 通过，${failures.length} 失败，0 跳过`)
  if (failures.length) throw new AggregateError(failures, '资料卡日期入口专项失败')
}

async function verifyCoupleAvatarPreview({ render, find, inClass }) {
  async function openSpace(couple, role) {
    const run = harness('', true)
    run.cachedUrls.set(memberA.avatarUrl, '/synthetic-a.png')
    run.switchSession(sessionFor(couple, role))
    await run.page.onShow()
    return run
  }
  function controls(page) {
    const root = render(page.data)
    const partner = find(root, node => inClass(node, 'hero__person--them'))
    return {
      own: find(root, node => inClass(node, 'hero__avatar-wrap') && node.attr?.catchtap === 'onOpenAvatarSheet'),
      partner: find(partner, node => inClass(node, 'hero__avatar-wrap')),
      sheetPreview: () => find(openAvatarSheetView(page, render, find), node => inClass(node, 'hero__avatar-preview')),
    }
  }
  function dispatch(page, node, binding) {
    const dataset = Object.fromEntries(Object.entries(node.attr).filter(([key]) => key.startsWith('data-'))
      .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
    return page[node.attr[binding]]({ currentTarget: { dataset } })
  }
  function counts(run) {
    const profileWrites = run.writes.filter(patch => !Object.hasOwn(patch, 'avatarSheetOpen'))
    return [run.refreshes, run.requests.length, run.saves.length, run.uploads.length, profileWrites.length,
      run.themeWrites, run.navigations.length, run.avatarSheets.length, run.avatarImages.length, run.avatarMedia.length]
  }
  const cases = [
    ['A 双头像', paired, 'A', '查看双人头像', ['/synthetic-a.png', '/b.png'], '/b.png'],
    ['B 双头像', paired, 'B', '查看双人头像', ['/b.png', '/synthetic-a.png'], '/synthetic-a.png'],
    ['仅我的头像', { ...paired, memberB: { ...memberB, avatarUrl: '' } }, 'A', '查看我的头像', ['/synthetic-a.png']],
    ['仅 TA 的头像', { ...paired, memberA: { ...memberA, avatarUrl: '' } }, 'A', '查看 TA 的头像', ['/b.png'], '/b.png'],
    ['均无头像', { ...paired, memberA: { ...memberA, avatarUrl: '' }, memberB: { ...memberB, avatarUrl: '' } }, 'A', '', []],
    ['未配对', unbound, 'A', '查看我的头像', ['/synthetic-a.png']],
  ]
  const results = await Promise.allSettled([
    ...cases.map(async ([label, couple, role, expectedLabel, expectedUrls, partnerUrl]) => {
      const run = await openSpace(couple, role)
      const { page } = run
      try {
        const { own, partner, sheetPreview } = controls(page)
        assert.equal(find(render(page.data), node => inClass(node, 'hero__avatar-preview')), undefined)
        assert.equal(own.tag, 'wx-button', `${label}：本人头像仍可编辑`)
        assert.equal(own.attr['data-slot'], role)
        assert.equal(partner.tag, partnerUrl ? 'wx-button' : 'wx-view', `${label}：伴侣头像入口可用性`)
        const before = counts(run)
        if (partnerUrl) {
          assert.equal(partner.attr.ariaLabel, '查看 TA 的头像')
          const image = find(partner, node => node.attr?.['data-field'] === 'themAvatarSrc')
          assert.equal(image.attr.src, partnerUrl, `${label}：入口包含实际显示的伴侣图`)
          dispatch(page, partner, 'catchtap')
          run.imagePreviews.at(-1).success()
        }
        const previewAction = sheetPreview()
        assert.equal(page.data.avatarSheetOpen, true)
        assert.equal(previewAction?.children.at(-1).children[0] ?? '', expectedLabel)
        if (previewAction) dispatch(page, previewAction, 'bindtap')
        else page.onCloseAvatarSheet()
        assert.equal(page.data.avatarSheetOpen, false)
        const previews = run.imagePreviews.map(({ current, urls }) => [current, Array.from(urls)])
        assert.deepEqual(previews, [
          ...(partnerUrl ? [[partnerUrl, expectedUrls]] : []),
          ...(previewAction ? [[expectedUrls[0], expectedUrls]] : []),
        ], `${label}：首次 current 与原生预览可横滑的 URL 列表`)
        assert.deepEqual(counts(run), before, `${label}：查看头像无需读写、签链、上传、切页或选图`)
        if (expectedUrls.length === 2) {
          const image = find(partner, node => node.attr?.['data-field'] === 'themAvatarSrc')
          dispatch(page, image, 'binderror')
          assert.equal(controls(page).partner.tag, 'wx-view', '伴侣图失效后收起直接入口')
          const afterError = counts(run)
          dispatch(page, partner, 'catchtap')
          dispatch(page, previewAction, 'bindtap')
          assert.equal(run.imagePreviews.length, 2, '伴侣头像变化后拒绝两个旧按钮事件')
          for (const preview of run.imagePreviews) preview.fail({ errMsg: 'previewImage:fail unavailable' })
          assert.deepEqual(run.toasts, [], '伴侣头像变化后忽略旧预览的失败回调')
          assert.deepEqual(counts(run), afterError, '拒绝旧按钮时无需读写')
        }
        console.log(`${label} · 直接入口 current ${partnerUrl ?? '无'} · 抽屉入口 ${expectedLabel || '无'} · urls ${expectedUrls.join(' ↔ ') || '无'} · 新增读写 0`)
      } finally {
        page.onUnload()
      }
    }),
    (async () => {
      const run = await openSpace(paired, 'A')
      const { page } = run
      try {
        const { partner, sheetPreview } = controls(page)
        const previewAction = sheetPreview()
        const assertBlocked = label => {
          const rendered = controls(page)
          assert.equal(rendered.partner.tag, 'wx-view', label)
          assert.equal(rendered.sheetPreview(), undefined, label)
          const before = counts(run)
          dispatch(page, partner, 'catchtap')
          dispatch(page, previewAction, 'bindtap')
          assert.equal(run.imagePreviews.length, 0, label)
          assert.deepEqual(counts(run), before, label)
        }
        const firstPick = chooseAvatarFromSheet(page, render, find)
        assertBlocked('选图中隐藏并拦截两个入口')
        page.onHide()
        run.avatarMedia[0].fail({ errMsg: 'chooseMedia:fail unavailable' })
        await nextTurn()
        run.avatarImages[0].fail({ errMsg: 'chooseImage:fail unavailable' })
        await firstPick
        await page.onShow()
        assertBlocked('后台选图失败提示期间隐藏并拦截两个入口')
        const saving = chooseAvatarFromSheet(page, render, find)
        run.finishAvatarChange()
        await nextTurn()
        assertBlocked('保存中隐藏并拦截两个入口')
        run.uploads[0].reject(new Error('uploadFile:fail unavailable'))
        await saving
        assertBlocked('等待重试时隐藏并拦截两个入口')
        console.log('本人头像编辑 · 选图、后台选图失败提示、保存、等待重试时两个预览入口均不可用 · 新增读写 0')
      } finally {
        page.onUnload()
      }
    })(),
  ])
  const failures = results.filter(result => result.status === 'rejected').map(result => result.reason)
  console.log(`双人头像专项 ${results.length - failures.length}/${results.length} 通过，${failures.length} 失败，0 跳过`)
  if (failures.length) throw new AggregateError(failures, '双人头像专项失败')
}

async function verifyAvatarPreviewRecovery(view) {
  const cases = ['恢复', '签链失败后再试', '另一张仍可查看', '账号往返', '头像更新', '页面隐藏',
    '取消', '普通不可用', '明确非过期错误', '普通 HTTP', '本地图片', '旧原生回调', '缓存已有新链接',
    '仅 complete 过期', '仅 complete 本人头像过期', 'fail 后重复 complete', 'complete 后重复 fail',
    '仅 complete 取消', '仅 complete 成功', '隐藏后 complete', '卸载后 complete']
  const results = await Promise.allSettled(cases.map(mode => verifyAvatarPreviewRecoveryCase(view, mode)))
  const failures = results.flatMap((result, i) => result.status === 'rejected' ? [new Error(cases[i], { cause: result.reason })] : [])
  console.log(`第 343、405 轮头像预览专项 ${cases.length - failures.length}/${cases.length} 通过，${failures.length} 失败，0 跳过，0 取消`)
  if (failures.length) throw new AggregateError(failures, '头像预览恢复失败')
}

async function verifyAvatarPreviewRecoveryCase({ render, find, inClass }, mode) {
  const run = harness('', true)
  const { page } = run
  const partnerFile = 'cloud://round343-partner'
  const own = 'https://synthetic.invalid/own?token=valid'
  const expired = mode === '本地图片' ? '/synthetic-partner.png' : 'https://synthetic.invalid/partner?token=expired'
  const fresh = 'https://synthetic.invalid/partner?token=fresh'
  const avatarUrl = mode === '本地图片' || mode === '普通 HTTP' ? expired : partnerFile
  const couple = { ...paired, memberB: { ...memberB, avatarUrl } }
  const initial = sessionFor(couple)
  const updated = sessionFor({ ...couple, memberB: { ...memberB, avatarUrl: '/updated-partner.png' } })
  run.cachedUrls.set(memberA.avatarUrl, own)
  run.cachedUrls.set(partnerFile, expired)
  run.switchSession(initial)
  await page.onShow()
  const root = () => render(page.data)
  const partnerButton = () => find(root(), node => node.attr?.['data-start-at'] === 'partner')
  const tap = (button = partnerButton()) => page[button.attr.catchtap ?? button.attr.bindtap]({ currentTarget: { dataset: {
    startAt: button.attr['data-start-at'], token: button.attr['data-token'], partnerToken: button.attr['data-partner-token'],
  } } })
  const preview = () => run.imagePreviews.map(({ current, urls }) => [current, Array.from(urls)])
  const counts = () => [run.refreshes, run.saves.length, run.uploads.length]
  const before = counts()
  const ownToken = page.data.youAvatarToken
  const partnerToken = page.data.themAvatarToken
  const ownButton = () => find(openAvatarSheetView(page, render, find), node => inClass(node, 'hero__avatar-preview'))
  const startAtOwn = mode === '仅 complete 本人头像过期'
  const expiry = 'previewImage:fail unavailable (RequestHasExpired)'
  try {
    tap(startAtOwn ? ownButton() : partnerButton())
    assert.deepEqual(preview(), [[startAtOwn ? own : expired, [own, expired]]])
    const fail = (errMsg = expiry) => run.imagePreviews[0].fail({ errMsg })
    const complete = (errMsg = expiry) => run.imagePreviews[0].complete({ errMsg })
    const messages = {
      取消: 'previewImage:fail cancel',
      普通不可用: 'previewImage:fail unavailable',
      明确非过期错误: 'previewImage:fail invalid image format',
    }
    if (mode === '旧原生回调') {
      run.switchSession(sessionFor(couple, 'B'))
      run.switchSession(initial)
      fail()
      assert.deepEqual(run.invalidated, [])
      assert.deepEqual(run.toasts, [])
      assert.deepEqual(counts(), before)
      return
    }
    if (mode === '缓存已有新链接') run.cachedUrls.set(partnerFile, fresh)
    if (mode === '隐藏后 complete' || mode === '卸载后 complete') {
      if (mode === '隐藏后 complete') page.onHide()
      else page.onUnload()
      const avatarState = () => [page.data.youAvatarSrc, page.data.themAvatarSrc, page.data.youAvatarToken,
        page.data.themAvatarToken, page.data.youAvatarPreviewRetry, page.data.themAvatarPreviewRetry]
      const state = avatarState()
      complete()
      assert.deepEqual(avatarState(), state)
      assert.deepEqual([run.toasts, run.invalidated, run.requests], [[], [], []])
      assert.equal(preview().length, 1)
      assert.deepEqual(counts(), before)
      return
    }
    if (mode === '仅 complete 取消' || mode === '仅 complete 成功') {
      complete(mode === '仅 complete 取消' ? messages.取消 : 'previewImage:ok')
      fail()
      assert.equal(partnerButton().attr.ariaLabel, '查看 TA 的头像')
      await tap()
      assert.deepEqual(preview(), [[expired, [own, expired]], [expired, [own, expired]]])
      assert.deepEqual([run.toasts, run.invalidated, run.requests], [[], [], []])
      assert.deepEqual(counts(), before)
      return
    }
    if (startAtOwn) {
      complete()
      assert.deepEqual(run.toasts, ['未能查看头像，请重试'])
      assert.equal(ownButton().children.at(-1).children[0], '重试查看我的头像')
      assert.deepEqual(run.requests, [])
      assert.deepEqual(run.invalidated, [memberA.avatarUrl])
      const retry = tap(ownButton())
      assert.deepEqual(run.requests.map(({ file }) => file), [memberA.avatarUrl])
      assert.equal(preview().length, 1)
      const freshOwn = 'https://synthetic.invalid/own?token=fresh'
      run.requests[0].resolve(freshOwn)
      await retry
      assert.deepEqual(preview(), [[own, [own, expired]], [freshOwn, [freshOwn, expired]]])
      assert.equal(page.data.themAvatarToken, partnerToken)
      assert.equal(page.data.themAvatarSrc, expired)
      assert.equal(run.cachedUrls.get(partnerFile), expired)
      assert.deepEqual(counts(), before)
      return
    }
    const completeExpiry = ['仅 complete 过期', 'fail 后重复 complete', 'complete 后重复 fail'].includes(mode)
    if (completeExpiry) {
      if (mode === 'fail 后重复 complete') fail()
      complete()
      if (mode === 'complete 后重复 fail') fail()
      assert.deepEqual(run.toasts, ['未能查看头像，请重试'])
      assert.equal(partnerButton().attr.ariaLabel, '重试查看 TA 的头像')
    } else fail(messages[mode])
    assert.equal(run.requests.length, 0, '原生失败后等待用户手动重试')
    if (messages[mode] || avatarUrl !== partnerFile) {
      assert.equal(partnerButton().attr.ariaLabel, '查看 TA 的头像')
      await tap()
      assert.deepEqual(preview(), [[expired, [own, expired]], [expired, [own, expired]]])
      assert.deepEqual(run.toasts, mode === '取消' ? [] : ['未能查看头像，请重试'])
      assert.deepEqual(run.invalidated, [])
      assert.equal(run.requests.length, 0)
      assert.deepEqual(counts(), before)
      return
    }
    const retry = tap()
    if (mode === '缓存已有新链接') {
      await retry
      assert.deepEqual(preview(), [[expired, [own, expired]], [fresh, [own, fresh]]])
      assert.equal(run.requests.length, 0)
      assert.deepEqual(run.invalidated, [])
      assert.deepEqual(counts(), before)
      return
    }
    await tap()
    await nextTurn()
    const signed = run.requests.map(({ file }) => file)
    const displayed = find(find(root(), node => inClass(node, 'hero__person--you')), node => inClass(node, 'hero__avatar'))?.attr.src
    if (mode === '恢复') console.log(`第 343 轮 · 手动重试签链 ${signed.length} 次 · 签链回执前预览 ${preview().length} 次 · 本人头像 ${displayed}`)
    if (completeExpiry) console.log(`第 405 轮 · ${mode} · 提示 ${run.toasts.length} 次 · 签链 ${signed.join(', ')} · 回执前预览 ${preview().length} 次`)
    assert.deepEqual(signed, [partnerFile], '只为原生预览中选中的失效头像重新签链，连点共用请求')
    assert.deepEqual(run.invalidated, [partnerFile])
    assert.equal(preview().length, 1, '签链回执前不会再次打开旧链接')
    assert.equal(displayed, own)
    if (mode === '签链失败后再试') {
      run.requests[0].resolve('')
      await retry
      assert.equal(preview().length, 1)
      assert.equal(partnerButton().attr.ariaLabel, '重试查看 TA 的头像')
      const again = tap()
      assert.deepEqual(run.requests.map(({ file }) => file), [partnerFile, partnerFile])
      run.requests[1].resolve(fresh)
      await again
    } else {
      if (mode === '另一张仍可查看') {
        await tap(ownButton())
        assert.deepEqual(preview().at(-1), [own, [own]])
      } else if (mode === '账号往返') {
        run.switchSession(sessionFor(couple, 'B'))
        run.switchSession(initial)
      } else if (mode === '头像更新') {
        run.switchSession(updated)
      } else if (mode === '页面隐藏') {
        page.onHide()
      }
      run.requests[0].resolve(fresh)
      await retry
    }
    if (mode === '恢复' || mode === '签链失败后再试' || completeExpiry) {
      assert.deepEqual(preview(), [[expired, [own, expired]], [fresh, [own, fresh]]])
    } else {
      assert.equal(preview().length, mode === '另一张仍可查看' ? 2 : 1)
      assert.equal(page.data.themAvatarSrc, '')
      assert.deepEqual(run.toasts, ['未能查看头像，请重试'])
    }
    assert.equal(page.data.youAvatarSrc, own)
    assert.equal(page.data.youAvatarToken, ownToken)
    assert.equal(run.cachedUrls.get(memberA.avatarUrl), own)
    assert.deepEqual(counts(), before)
  } finally {
    page.onUnload()
  }
}

async function verifyLocalAvatarPreviewFallback({ render, find }) {
  const run = harness('', true)
  const { page } = run
  const fileID = 'cloud://round360-avatar'
  const local = '/round360-selected.png'
  const expired = 'https://synthetic.invalid/round360-avatar?token=expired'
  const tap = (node, binding) => page[node.attr[binding]]({ currentTarget: { dataset: {
    slot: node.attr['data-slot'], token: node.attr['data-token'], partnerToken: node.attr['data-partner-token'],
  } } })
  const preview = () => find(openAvatarSheetView(page, render, find), node => node.attr?.bindtap === 'onPreviewAvatars')
  try {
    run.cachedUrls.set(memberA.avatarUrl, '/old-a.png')
    run.switchSession(sessionFor(paired))
    await page.onShow()
    const saving = chooseAvatarFromSheet(page, render, find)
    run.finishAvatarChange(local)
    await nextTurn()
    run.uploads[0].resolve(fileID)
    await nextTurn()
    assert.deepEqual(run.saves.map(({ field, value }) => [field, value]), [['avatarUrl', fileID]])
    run.cachedUrls.set(fileID, expired)
    run.saves[0].finish()
    await saving

    await tap(preview(), 'bindtap')
    assert.equal(run.imagePreviews[0].current, expired)
    run.imagePreviews[0].fail({ errMsg: 'previewImage:fail RequestHasExpired' })
    const ownImage = find(render(page.data), node => node.attr?.['data-field'] === 'youAvatarSrc')
    assert.equal(ownImage.attr.src, local, '云预览失效后资料卡保留已保存的本地图')
    const entry = preview()
    const before = [run.refreshes, run.requests.length, run.saves.length, run.uploads.length]
    const reopening = tap(entry, 'bindtap')
    for (const request of run.requests.slice(before[1])) request.resolve('')
    await reopening
    const after = [run.refreshes, run.requests.length, run.saves.length, run.uploads.length]
    const reopened = run.imagePreviews.slice(1).map(({ current, urls }) => [current, Array.from(urls)])
    const observed = { label: entry.children.at(-1).children[0], reopened, added: after.map((count, i) => count - before[i]) }
    console.log(`第 360 轮头像兜底 ${JSON.stringify(observed)}`)
    assert.deepEqual(observed, {
      label: '查看双人头像', reopened: [[local, [local, '/b.png']]], added: [0, 0, 0, 0],
    })
  } finally {
    page.onUnload()
  }
}

async function verifyOwnAvatarPreview({ render, find }) {
  const results = await Promise.allSettled(['A', 'B'].map(async role => {
    const run = harness('', true)
    const { page } = run
    run.cachedUrls.set(memberA.avatarUrl, '/synthetic-a.png')
    run.switchSession(sessionFor(paired, role))
    await page.onShow()
    const preview = () => find(openAvatarSheetView(page, render, find), node => node.attr?.bindtap === 'onPreviewAvatars')
    const tap = (node, event) => page[event]({ currentTarget: { dataset: {
      slot: node.attr['data-slot'], token: node.attr['data-token'], partnerToken: node.attr['data-partner-token'],
    } } })
    const original = preview()
    const saving = chooseAvatarFromSheet(page, render, find)
    run.finishAvatarChange('/synthetic-selected.png')
    await nextTurn()
    assert.equal(preview(), undefined, '保存中不展示仍指向旧头像的预览入口')
    run.uploads[0].resolve('cloud://synthetic-preview')
    await nextTurn()
    run.saves[0].finish()
    await nextTurn()
    run.requests.at(-1).resolve('/synthetic-saved.png')
    await saving
    const current = preview()
    const counts = () => [run.refreshes, run.requests.length, run.uploads.length, run.saves.length, run.navigations.length, run.avatarMedia.length, run.avatarImages.length]
    const before = counts()
    if (original) tap(original, original.attr.bindtap)
    assert.equal(run.imagePreviews.length, 0, '旧头像控件不能打开新头像')
    if (current) tap(current, current.attr.bindtap)
    const previews = run.imagePreviews.map(({ current, urls }) => [current, Array.from(urls)])
    console.log(`第 236 轮 · 角色 ${role} · 保存后预览入口 ${Number(Boolean(current))} · 打开 ${previews.length} 次 · 额外资料读写、上传、路由和选图 ${counts().map((value, index) => value - before[index]).join('/')}`)
    const partner = role === 'A' ? '/b.png' : '/synthetic-a.png'
    assert.deepEqual(previews, [['/synthetic-saved.png', ['/synthetic-saved.png', partner]]])
    assert.deepEqual(counts(), before)
    assert.equal(current.tag, 'wx-button')
    assert.equal(current.children.at(-1).children[0], '查看双人头像')
    run.imagePreviews[0].fail({ errMsg: 'previewImage:fail unavailable' })
    assert.deepEqual(run.toasts, ['头像已更新', '未能查看头像，请重试'])
    tap(current, current.attr.bindtap)
    assert.equal(run.imagePreviews.length, 2, '预览失败后可原地重试')
    run.switchSession(sessionFor(paired, role === 'A' ? 'B' : 'A'))
    tap(current, current.attr.bindtap)
    page.onHide()
    tap(current, current.attr.bindtap)
    assert.equal(run.imagePreviews.length, 2, '切换账号或隐藏后，旧控件不能再打开预览')
    run.imagePreviews[1].fail({ errMsg: 'previewImage:fail unavailable' })
    assert.deepEqual(run.toasts, ['头像已更新', '未能查看头像，请重试'], '隐藏后不显示旧预览的失败提示')
    page.onUnload()
  }))
  const failed = results.filter(result => result.status === 'rejected')
  console.log(`第 236 轮头像核对专项 ${results.length - failed.length}/${results.length} 通过，${failed.length} 失败，0 跳过`)
  if (failed.length) throw new AggregateError(failed.map(result => result.reason), '头像核对专项失败')
}

async function verifySpaceCreatedDate({ render, find, inClass }) {
  const createdAt = Date.parse('2026-11-18T16:30:00Z')
  const cases = [
    ['paired A', { ...paired, createdAt }, 'A', '空间创建于 2026-11-19'],
    ['paired B', { ...paired, createdAt }, 'B', '空间创建于 2026-11-19'],
    ['older paired space', paired, 'A', undefined],
    ['unpaired space', { ...unbound, createdAt }, 'A', '空间创建于 2026-11-19'],
  ]
  const results = await Promise.allSettled(cases.map(async ([label, couple, role, expected]) => {
    const run = harness('', false, (date = new Date('2026-11-20T00:00:00Z')) => dateService.todayKey(date))
    run.switchSession(sessionFor(couple, role))
    await showProfile(run)
    const tree = render(run.page.data)
    const row = find(tree, node => inClass(node, 'hero__connected'))
    const shown = row?.children[0]?.children.join('')
    const start = find(tree, node => inClass(node, 'hero__since-date'))?.children.join('')
    run.page.onUnload()
    console.log(`${label} · space: ${shown ?? '(hidden)'} · relationship: ${start} · profile reads: ${run.refreshes}`)
    assert.equal(shown, expected, label)
    assert.equal(start, `始于 ${couple.startDate.replace(/-/g, '.')}`)
    assert.equal(run.refreshes, 1)
    assert.equal(run.saves.length, 0)
  }))
  const failures = results.filter(result => result.status === 'rejected')
  console.log(`Round 242 profile date focus: ${results.length - failures.length}/${results.length} passed, ${failures.length} failed`)
  if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Space creation date focus failed')
}

async function verifyPairedNicknameLayout({ render, find, inClass }) {
  const nameA = '每个周末都去看海的小熊一号'
  const nameB = '每个周末都去看海的小熊二号'
  const couple = { ...paired, memberA: { ...memberA, nickname: nameA }, memberB: { ...memberB, nickname: nameB } }
  const style = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/profile/profile.wxss'), 'utf8')
  const nameStyle = style.match(/(?:^|\n)\.hero__name\s*\{([^}]+)\}/)?.[1] ?? ''
  const results = await Promise.allSettled(['A', 'B'].map(async role => {
    const run = harness()
    run.switchSession(sessionFor(couple, role))
    await showProfile(run)
    const view = render(run.page.data)
    const own = find(view, node => inClass(node, 'hero__person--you'))
    const partner = find(view, node => inClass(node, 'hero__person--them'))
    const button = find(own, node => inClass(node, 'hero__name-edit'))
    const nicknames = [own, partner].map(person => find(person, node => inClass(node, 'hero__name'))?.children.join(''))
    assert.deepEqual(nicknames, role === 'A' ? [nameA, nameB] : [nameB, nameA])
    assert.equal(button?.tag, 'wx-button')
    assert.equal(button.attr.ariaLabel, `修改我的昵称，当前昵称${nicknames[0]}`)
    assert.equal(find(partner, node => node.attr?.bindtap === button.attr.bindtap), undefined)
    run.page[button.attr.bindtap]()
    assert.equal(run.modals.length, 1)
    assert.equal(run.modals[0].content, nicknames[0])
    assert.equal(run.refreshes, 1)
    assert.equal(run.saves.length, 0)
    run.page.onUnload()
    assert.doesNotMatch(nameStyle, /white-space:\s*nowrap|text-overflow:\s*ellipsis/, '双方昵称应显示区别彼此的完整后缀')
    assert.match(nameStyle, /overflow-wrap:\s*anywhere\s*;/, '无空格昵称也应能换行')
  }))
  const failures = results.filter(result => result.status === 'rejected')
  console.log(`第 256 轮双人昵称专项 ${results.length - failures.length}/${results.length} 通过，${failures.length} 失败，0 跳过`)
  if (failures.length) throw new AggregateError(failures.map(result => result.reason), '双人昵称专项失败')
}

async function verifyDateChangePreview({ render, find, inClass }) {
  const today = '2026-11-20'
  const startDate = '2026-11-11'
  const cases = [
    ['A', '2026-11-01', 20],
    ['B', '2026-11-16', 5],
    ['A', today, 1],
  ]
  const results = await Promise.allSettled(cases.map(async ([role, next, expectedDays]) => {
    const run = harness('', true, () => today, (start, end = today) => dateService.daysBetween(start, end))
    const { page } = run
    run.cachedUrls.set(memberA.avatarUrl, '/synthetic-a.png')
    run.switchSession(sessionFor({ ...paired, startDate }, role))
    const readCard = () => {
      const tree = render(page.data)
      return {
        picker: find(tree, node => node.attr?.bindchange === 'onPickStartDate'),
        days: Number(find(tree, node => inClass(node, 'hero__days-number')).children[0]),
      }
    }
    const counts = () => [run.refreshes, run.requests.length, run.saves.length, run.modals.length]
    const pick = value => {
      const { picker } = readCard()
      assert.equal(picker.tag, 'wx-picker')
      assert.equal(picker.attr.mode, 'date')
      assert.equal(picker.attr.disabled, false)
      page[picker.attr.bindchange]({ detail: { value } })
    }
    try {
      await page.onShow()
      const { picker, days } = readCard()
      assert.equal(picker.attr.value, startDate)
      assert.equal(picker.attr.end, today)
      assert.equal(days, 10)
      const initial = counts()
      pick(startDate)
      const same = counts()
      pick(next)
      const modal = run.modals[0]
      const opened = counts()
      assert.equal(readCard().picker.attr.disabled, true)
      assert.equal(readCard().picker.attr.value, startDate)
      assert.equal(readCard().days, 10)
      await modal.success({ confirm: false })
      modal.complete({ errMsg: 'showModal:ok' })
      const canceled = counts()
      assert.equal(readCard().picker.attr.value, startDate)
      assert.equal(readCard().days, 10)
      pick(next)
      const retry = run.modals[1]
      assert.equal(retry.content, modal.content)
      const saving = retry.success({ confirm: true })
      retry.complete({ errMsg: 'showModal:ok' })
      const pending = counts()
      assert.equal(readCard().picker.attr.disabled, true)
      assert.deepEqual(run.saves.map(({ field, value }) => [field, value]), [['startDate', next]])
      run.saves[0].finish()
      await saving
      await nextTurn()
      assert.equal(readCard().picker.attr.disabled, false)
      assert.equal(readCard().picker.attr.value, next)
      assert.equal(readCard().days, expectedDays)
      const saved = counts()
      pick(next)
      const sameAfterSave = counts()
      console.log(`角色 ${role} · ${startDate} → ${next} · 弹框 ${JSON.stringify(modal.content)} · 保存后 ${readCard().days} 天`)
      console.log(`角色 ${role} · 初始/同值/打开/取消/确认待回执/保存/保存后同值 [资料读取, 头像签名, 日期写入, 弹框] ${JSON.stringify([initial, same, opened, canceled, pending, saved, sameAfterSave])}`)
      assert.deepEqual([initial, same, opened, canceled, pending, saved, sameAfterSave], [
        [1, 0, 0, 0], [1, 0, 0, 0], [1, 0, 0, 1], [1, 0, 0, 1], [1, 0, 1, 2], [1, 0, 1, 2], [1, 0, 1, 2],
      ])
      assert.deepEqual([modal.title, modal.confirmText, modal.cancelText], ['修改开始日期？', '确认修改', '再想想'])
      assert.equal(modal.content, [
        `原日期：${startDate}`,
        `新日期：${next}`,
        `改后今天是你们在一起的第 ${expectedDays} 天。`,
        '已有回忆的日期保持不变。',
      ].join('\n'))
    } finally {
      page.onUnload()
    }
  }))
  const failures = results.filter(result => result.status === 'rejected')
  console.log(`第 304 轮日期修改预览专项 ${results.length - failures.length}/${results.length} 通过，${failures.length} 失败，0 跳过`)
  if (failures.length) throw new AggregateError(failures.map(result => result.reason), '日期修改预览专项失败')
}

async function verifyTogetherAnniversary({ render, find, inClass }) {
  const upcoming = (date, years, days) => `下次相伴 ${years} 周年 · 还有 ${days} 天（${date}）`
  const today = (date, years) => `今天是相伴 ${years} 周年（${date}）`
  const scenarios = [
    ['跨年', '2020-01-01', '2026-12-31', upcoming('2027-01-01', 7, 1)],
    ['当天', '2020-01-01', '2027-01-01', today('2027-01-01', 7)],
    ['当天之后', '2020-01-01', '2027-01-02', upcoming('2028-01-01', 8, 364)],
    ['刚开始', '2027-01-01', '2027-01-01', upcoming('2028-01-01', 1, 365)],
    ['平年闰日周年前', '2020-02-29', '2026-02-27', upcoming('2026-02-28', 6, 1)],
    ['平年闰日周年当天', '2020-02-29', '2026-02-28', today('2026-02-28', 6)],
    ['平年转闰年', '2020-02-29', '2027-03-01', upcoming('2028-02-29', 8, 365)],
    ['闰年闰日前一天', '2020-02-29', '2028-02-28', upcoming('2028-02-29', 8, 1)],
    ['闰年闰日当天', '2020-02-29', '2028-02-29', today('2028-02-29', 8)],
    ['世纪平年', '2096-02-29', '2100-02-28', today('2100-02-28', 4)],
    ['四百年整年仍为闰年', '2396-02-29', '2400-02-28', upcoming('2400-02-29', 4, 1)],
    ['跨四位年份', '9996-02-29', '9999-12-31', upcoming('10000-02-29', 4, 60)],
    ['未填', '', '2027-01-01', undefined],
    ['日期溢出', '2026-02-30', '2027-01-01', undefined],
    ['历史非法闰日', '1900-02-29', '2027-01-01', undefined],
    ['格式无效', '2026-1-01', '2027-01-01', undefined],
    ['日期在未来', '2027-01-02', '2027-01-01', undefined],
  ]
  const makeRun = clock => {
    const run = harness('', true, clock, (start, end = clock()) => dateService.daysBetween(start, end))
    run.cachedUrls.set(memberA.avatarUrl, '/synthetic-a.png')
    return run
  }
  const readCard = run => {
    const tree = render(run.page.data)
    const card = find(tree, node => inClass(node, 'hero__since'))
    return {
      picker: find(card, node => node.attr?.bindchange === 'onPickStartDate'),
      days: find(card, node => inClass(node, 'hero__days-number'))?.children.join(''),
      anniversary: find(card, node => inClass(node, 'hero__since-anniversary'))?.children.join(''),
    }
  }
  const io = run => [run.refreshes, run.requests.length, run.saves.length, run.themeWrites]
  const cases = ['A', 'B'].flatMap(role => scenarios.map(([name, startDate, dateEnd, expected]) => [
    `${role} · ${name}`, async () => {
      const run = makeRun(() => dateEnd)
      run.switchSession(sessionFor({ ...paired, startDate }, role))
      try {
        await run.page.onShow()
        const { picker, days, anniversary } = readCard(run)
        assert.ok(picker, '原开始日期入口仍在在一起卡内')
        assert.equal(picker.attr.value ?? '', startDate)
        if (name === '跨年') console.log(`角色 ${role} · 开始 ${picker.attr.value} · 已过 ${days} 天 · ${anniversary ?? '卡内无周年日期'}`)
        assert.deepEqual(io(run), [1, 0, 0, 0], '沿用进入资料页原有的 1 次确认，周年新增读取和写入均为 0')
        assert.equal(anniversary, expected)
      } finally {
        run.page.onUnload()
      }
    },
  ]))
  cases.push(['北京时间午夜、原改日期入口、切换到单人空间', async () => {
    let now = new Date('2026-12-31T15:59:59Z')
    const startDate = '2020-01-01'
    const run = makeRun(() => dateService.todayKey(now))
    const { page } = run
    run.switchSession(sessionFor({ ...paired, startDate }, 'B'))
    try {
      await page.onShow()
      assert.equal(readCard(run).anniversary, upcoming('2027-01-01', 7, 1))
      now = new Date('2026-12-31T16:00:00Z')
      run.calendarTimer()
      assert.equal(readCard(run).anniversary, today('2027-01-01', 7))
      assert.deepEqual(io(run), [1, 0, 0, 0])

      const { picker, days } = readCard(run)
      const next = '2020-02-29'
      const pick = () => page[picker.attr.bindchange]({ detail: { value: next } })
      pick()
      assert.equal(run.modals[0].title, '修改开始日期？')
      await run.modals[0].success({ confirm: false })
      assert.equal(readCard(run).anniversary, today('2027-01-01', 7))
      assert.deepEqual(io(run), [1, 0, 0, 0])
      pick()
      const saving = run.modals[1].success({ confirm: true })
      assert.equal(readCard(run).picker.attr.value, startDate)
      assert.equal(readCard(run).anniversary, today('2027-01-01', 7))
      assert.deepEqual(run.saves.map(({ field, value }) => [field, value]), [['startDate', next]])
      run.saves[0].finish()
      await saving
      await nextTurn()
      assert.equal(readCard(run).picker.attr.value, next)
      assert.notEqual(readCard(run).days, days)
      assert.equal(readCard(run).anniversary, upcoming('2027-02-28', 7, 58))
      assert.deepEqual(io(run), [1, 0, 1, 0])

      page.onHide()
      assert.equal(run.calendarTimer, undefined, '离页后取消跨日定时器')
      now = new Date('2027-01-01T16:00:00Z')
      const returningRead = run.deferSessionRead()
      const returning = page.onShow()
      assert.equal(readCard(run).anniversary, upcoming('2027-02-28', 7, 57), '返回时在资料确认前按新的一天更新')
      returningRead.resolve()
      await returning
      assert.deepEqual(io(run), [2, 0, 1, 0])

      page.onHide()
      run.switchSession(sessionFor({ ...unbound, id: 'solo', startDate: '2026-01-02' }))
      const pending = run.deferSessionRead()
      const showing = page.onShow()
      assert.equal(readCard(run).anniversary, undefined, '新空间确认前不得显示旧空间周年')
      pending.resolve()
      await showing
      assert.equal(readCard(run).picker.attr.value, '2026-01-02')
      assert.equal(readCard(run).anniversary, undefined, '单人空间不显示相伴周年')
      assert.deepEqual(io(run), [3, 0, 1, 0])
    } finally {
      page.onUnload()
    }
  }])
  const results = await Promise.allSettled(cases.map(async ([name, check]) => {
    try {
      await check()
    } catch (error) {
      throw new Error(`${name} · ${error.message}`, { cause: error })
    }
  }))
  const failures = results.filter(result => result.status === 'rejected')
  console.log(`第 300 轮相伴周年专项 ${results.length - failures.length}/${results.length} 通过，${failures.length} 失败，0 跳过`)
  if (failures.length) throw new AggregateError(failures.map(result => result.reason), '相伴周年专项失败')
}

async function verifyProfileR7Upgrades({ render, find, inClass }) {
  const fileA = 'cloud://fixture/covers/space/r7-a.jpg'
  const fileB = 'cloud://fixture/covers/space/r7-b.jpg'
  const photoA = {
    fileID: fileA, width: 1352, height: 560, source: 'album', schemaVersion: 1, bytes: 512,
    profile: { fit: 'fill', x: 0.5, y: 0.5, scale: 1 }, home: { fit: 'fill', x: 0.5, y: 0.5, scale: 1 },
  }
  const photoB = { ...photoA, fileID: fileB }
  const portraitA = { ...photoA, width: 560, height: 1120, profile: { fit: 'contain', x: 0.5, y: 0.5, scale: 1 } }
  const pair = (cover = photoA, coverVersion = 1, couple = paired) => ({
    ...sessionFor({ ...couple, cover, coverVersion }), coupleCoverSupported: true, capabilities: { coupleCover: true },
  })

  // P5 + U1 + U3 status layout: 冷启动封面与双人头像单次合并批签，且离线/连线中状态条位于头像区下方实纸区
  {
    const run = harness('', true)
    const { page } = run
    const partnerAvatar = 'cloud://r7-partner-avatar'
    const couple = { ...paired, memberB: { ...memberB, avatarUrl: partnerAvatar } }
    run.switchSession(pair(portraitA, 1, couple))
    const slowBoot = run.deferSessionRead({ expireCache: false })
    const showing = page.onShow()
    await nextTurn()
    const checkingHero = find(render(page.data), n => inClass(n, 'couple-hero'))
    const peopleIdx = checkingHero.children.findIndex(n => inClass(n, 'hero__people'))
    const topIdx = checkingHero.children.findIndex(n => inClass(n, 'hero__top'))
    const footerIdx = checkingHero.children.findIndex(n => inClass(n, 'hero__footer'))
    assert.ok(peopleIdx >= 0 && topIdx === peopleIdx + 1 && topIdx < footerIdx, 'framed 状态条必须紧跟双人头像区且在底部操作区之前')
    assert.equal(find(checkingHero.children[topIdx], n => inClass(n, 'hero__status')).children[0].children[0], '正在连线…')

    slowBoot.resolve()
    await nextTurn()
    assert.equal(run.avatarBatches.length, 1, 'P5: 冷启动双人头像与封面应合并为单次 resolveCloudUrls 批签')
    assert.deepEqual(run.avatarBatches[0], [memberA.avatarUrl, partnerAvatar, fileA])
    for (const { file, resolve } of run.requests) {
      const url = file === fileA ? '/r7-a.jpg' : `${file.replace('cloud://', '/')}.png`
      run.cachedUrls.set(file, url)
      resolve(url)
    }
    await showing
    assert.equal(page.data.youAvatarSrc, '/a.png')
    assert.equal(page.data.themAvatarSrc, '/r7-partner-avatar.png')
    assert.equal(page.data.cover.src, '/r7-a.jpg')
    assert.equal(run.avatarBatches.length, 1)

    // U2: 暗房模式下竖图 contain 的遮罩严格限定在照片实际矩形，与两侧留白零接缝
    page.onSelectTheme({ currentTarget: { dataset: { theme: 'darkroom', themeShowToken: page.data.themeShowToken } } })
    const tree = render(page.data)
    const dim = find(tree, n => inClass(n, 'folio__dim'))
    const img = find(tree, n => inClass(n, 'folio__image'))
    assert.equal(dim.attr.style, img.attr.style)
    assert.equal(dim.attr.style, 'width:140rpx;height:280rpx;transform:translate3d(268rpx,0rpx,0);transform-origin:0 0;')

    // U1: 同文件仅调构图，不置 null、不重签、token 不变
    page[img.attr.bindload]({ type: 'load', currentTarget: { dataset: { token: img.attr['data-token'] } } })
    const initialToken = page.data.cover.token
    run.switchSession(pair({ ...portraitA, profile: { fit: 'fill', x: 0.2, y: 0.8, scale: 1.5 } }, 2, couple))
    const cropStart = run.writes.length
    page.onSessionRecovered()
    assert.equal(run.writes.slice(cropStart).some(p => p.cover === null), false)
    assert.equal(page.data.cover.token, initialToken)
    assert.equal(page.data.cover.ready, true)
    assert.equal(run.avatarBatches.length, 1)

    // U1: 换新图保留旧图垫底，bindload 后由减弱动态兜底定时器清理旧图
    const writeStart = run.writes.length
    run.switchSession(pair(photoB, 3, couple))
    page.onSessionRecovered()
    assert.equal(run.writes.slice(writeStart).some(p => p.cover === null), false, '异步签名期间也不得塌陷')
    assert.equal(page.data.cover.src, '/r7-a.jpg')
    await nextTurn()
    run.requests.at(-1).resolve('/r7-b.jpg')
    await nextTurn()
    assert.equal(run.writes.slice(writeStart).some(p => p.cover === null), false)
    assert.equal(page.data.cover.src, '/r7-b.jpg')
    assert.equal(page.data.cover.ready, false)
    assert.equal(page.data.coverOutgoing.src, '/r7-a.jpg')
    assert.ok(inClass(find(render(page.data), n => inClass(n, 'folio')), 'ready'), '垫底旧图存在时 .folio 保持可见')
    page.onCoverImage({ type: 'load', currentTarget: { dataset: { token: page.data.cover.token } } })
    assert.equal(page.data.cover.ready, true)
    assert.equal(run.fadeTimers.size, 1, 'prefers-reduced-motion 下补齐 200ms 兜底定时器')
    run.flushFadeTimers()
    assert.equal(page.data.coverOutgoing, null, '兜底定时器触发后清理旧图')
    page.onUnload()
  }

  // P4: 带封面的已绑定空间在 15s 缓存期内切回 0 次 bootstrap；从封面页返回/写版本变更/下拉/过期保留强制刷新
  {
    const run = harness('', true)
    const { page } = run
    run.reuseSession(true)
    run.cachedUrls.set(memberA.avatarUrl, '/a.png')
    run.cachedUrls.set(fileA, '/p4-a.jpg')
    run.switchSession(pair(photoA, 1))
    await page.onShow()
    assert.equal(run.refreshes, 1)

    page.onHide()
    run.advanceTime(14_999)
    const tabStart = run.writes.length
    await page.onShow()
    assert.equal(run.refreshes, 1, 'P4: 15s 缓存期内切回我们页 0 次 bootstrap')
    assert.equal(run.writes.slice(tabStart).some(p => p.profileConfirmation === 'checking'), false)

    // 从 /subpages/cover/cover 编辑返回必须强制刷新
    page.onTapCover()
    assert.equal(run.navigations.at(-1).url, '/subpages/cover/cover')
    run.navigations.at(-1).success()
    page.onHide()
    run.setServer(pair(photoB, 2))
    run.cachedUrls.set(fileB, '/p4-b.jpg')
    await page.onShow()
    assert.equal(run.refreshes, 2, '从封面编辑页返回触发强制刷新')
    assert.equal(run.sessionForces.at(-1), true)
    assert.equal(page.data.cover.src, '/p4-b.jpg')

    // 返回后再切 Tab（仍在 15s 内）恢复 0 次 bootstrap
    page.onHide()
    run.advanceTime(5_000)
    await page.onShow()
    assert.equal(run.refreshes, 2, '返回校准后再次切 Tab 仍命中 15s 缓存')

    // 封面写版本变化触发强制刷新
    page.onHide()
    run.setCoverWriteRevision(1)
    await page.onShow()
    assert.equal(run.refreshes, 3, '封面写版本变更跳过缓存')

    // 主动下拉刷新触发强制刷新
    await page.onPullDownRefresh()
    assert.equal(run.refreshes, 4, '下拉刷新强制校准')
    assert.equal(run.pullStops, 1)
    page.onUnload()
  }
  console.log('R7 我们页 U1-U3 / P4-P5 专项通过')
}

async function verifyAvatarPreviewSingleOpen({ render, find }) {
  const run = harness('', true)
  const { page } = run
  run.cachedUrls.set(memberA.avatarUrl, '/synthetic-a.png')
  run.switchSession(sessionFor(paired))
  await page.onShow()
  const tap = (startAt = 'partner') => {
    const root = startAt === 'partner' ? render(page.data) : openAvatarSheetView(page, render, find)
    const entry = find(root, node => (node.attr?.catchtap ?? node.attr?.bindtap) === 'onPreviewAvatars' &&
      node.attr['data-start-at'] === (startAt === 'partner' ? 'partner' : undefined))
    assert.ok(entry)
    return page[entry.attr.catchtap ?? entry.attr.bindtap]({ currentTarget: { dataset: {
      startAt, token: entry.attr['data-token'], partnerToken: entry.attr['data-partner-token'],
    } } })
  }
  try {
    await tap()
    await tap()
    const initial = run.imagePreviews.length
    console.log(`第 429 轮伴侣头像连点发起 ${initial} 次原生预览`)
    assert.equal(initial, 1)
    await tap('own')
    assert.equal(run.imagePreviews.length, 1, '双人预览入口共用在途锁')
    const first = run.imagePreviews[0]
    first.complete({ errMsg: 'previewImage:fail unavailable' })
    await tap('partner')
    const retry = run.imagePreviews[1]
    first.success()
    await tap('partner')
    assert.equal(run.imagePreviews.length, 2, '旧回调不解除当前预览锁')
    retry.complete({ errMsg: 'previewImage:ok' })
    await tap('partner')
    assert.deepEqual(run.imagePreviews.map(call => call.current), ['/b.png', '/b.png', '/b.png'])
    assert.deepEqual(run.toasts, ['未能查看头像，请重试'])
    console.log('第 429 轮头像重试、旧回调和成功后重开均通过')
  } finally {
    page.onUnload()
  }
}

async function main() {
  if (process.argv.includes('--tab-cache')) return verifyProfileTabCache()
  if (process.argv.includes('--memory-navigation')) return verifyMemoryNavigation(compileProfileView())
  if (process.argv.includes('--avatar-preview-single-open')) return verifyAvatarPreviewSingleOpen(compileProfileView())
  if (process.argv.includes('--local-avatar-preview-fallback')) return verifyLocalAvatarPreviewFallback(compileProfileView())
  if (process.argv.includes('--avatar-preview-recovery')) return verifyAvatarPreviewRecovery(compileProfileView())
  if (process.argv.includes('--together-anniversary')) return verifyTogetherAnniversary(compileProfileView())
  if (process.argv.includes('--date-change-preview')) return verifyDateChangePreview(compileProfileView())
  if (process.argv.includes('--date-confirmation')) return verifyDateConfirmation(compileProfileView())
  if (process.argv.includes('--paired-nickname-layout')) return verifyPairedNicknameLayout(compileProfileView())
  if (process.argv.includes('--couple-avatar-preview')) return verifyCoupleAvatarPreview(compileProfileView())
  if (process.argv.includes('--space-created-date')) return verifySpaceCreatedDate(compileProfileView())
  if (process.argv.includes('--own-avatar-preview')) return verifyOwnAvatarPreview(compileProfileView())
  if (process.argv.includes('--invite-first')) return verifyInviteInProfileCard(compileProfileView())
  if (process.argv.includes('--date-in-profile-card')) return verifyDateInProfileCard(compileProfileView())
  if (process.argv.includes('--quick-links-first')) return verifyQuickLinksAfterProfile(compileProfileView())
  if (process.argv.includes('--avatar-retry-in-card')) return verifyAvatarRetryInCard(compileProfileView())
  if (process.argv.includes('--partner-avatar-error-return')) return verifyPartnerAvatarErrorOnReturn(compileProfileView())
  if (process.argv.includes('--nickname-modal-single-open')) return verifyNicknameModalSingleOpen(compileProfileView())
  if (process.argv.includes('--nickname-continuation-return')) return verifyNicknameContinuationOnReturn(compileProfileView())
  if (process.argv.includes('--nickname-retry-card')) return verifyNicknameRetryOnCard(compileProfileView())
  if (process.argv.includes('--date-conflict-refresh')) return verifyDateConflictRequiresRefresh(compileProfileView())
  if (process.argv.includes('--confirmed-profile-return')) return verifyConfirmedProfileOnReturn(compileProfileView())
  if (process.argv.includes('--background-feedback')) return verifyBackgroundFeedback(compileProfileView())
  if (process.argv.includes('--theme-control')) return verifyThemeControl(compileProfileView())
  if (process.argv.includes('--settings-jump')) return verifySettingsJump(compileProfileView())
  await verifyProfileTabCache()
  await verifyThemeCacheAcrossShows()
  await verifyThemeStorageRecovery()
  console.log('我们页主题回归通过（缓存、账号切换、前后台、存储恢复）')
  await verifyNativeAvatarFailure()
  await verifyLatestShow()
  await verifyAvatarRefreshFailure()
  await verifyUnload()
  await verifyAccountIsolation()
  await verifyDateSaveAcrossShows()
  await verifyAvatarSave()
  await verifyNicknameConflictDuringAvatarSave()
  await verifyNicknameSaveAccountIsolation()
  await verifyNicknameSaveAcrossShows()
  await verifyNicknameDraftAccountIsolation()
  await verifyNicknameDraftAfterOlderSave()
  await verifyProfileEditRetries()
  const profileView = compileProfileView()
  await verifyProfileCovers(profileView)
  verifySharedViews()
  await verifyPostcardIntent(profileView)
  await verifyPostcardProfileReturn(profileView)
  await verifyPostcardNativeFallback()
  await verifyLocalAvatarPreviewFallback(profileView)
  await verifySettingsJump(profileView)
  await verifyBackupFreshness(profileView)
  console.log('我们页备份副标题校验通过（跨日、增量、其他空间与坏数据）')
  await verifyThemeControl(profileView)
  await verifyUnconfirmedDateEntry(profileView)
  console.log('实际 WXML 日期选择、待确认提示和手动刷新入口通过')
  await verifyNicknameDraftAcrossBackground(profileView)
  console.log('#56 实际 WXML 区分连线中、离线、待加入和正常连接，同账号回前台保留昵称草稿')
  await verifyConfirmedAvatarWhileCloudImageUnavailable(profileView)
  await verifyReclaimedLocalAvatar(profileView)
  console.log('既有我们页回归通过（头像加载与保存、卸载、账号隔离、昵称与日期切回及重试）')
  await verifyDateConfirmation(profileView)
  await verifyDateConflictRequiresRefresh(profileView)
  const results = await Promise.allSettled([
    verifyProfileConflictAcrossShows(profileView),
    verifyNicknameDraftAfterCloudRead(profileView),
  ])
  const failures = results.filter(result => result.status === 'rejected').map(result => result.reason)
  if (failures.length) throw new AggregateError(failures, '第 157 轮资料页回归失败')
  console.log('第 157 轮资料页冲突回执与昵称草稿回归通过')
  await verifyProfileRecovery(profileView)
  await verifyNicknameValidation(profileView)
  await verifyBackgroundFeedback(profileView)
  await verifyConfirmedProfileOnReturn(profileView)
  await verifyNicknameRetryOnCard(profileView)
  await verifyNicknameModalSingleOpen(profileView)
  await verifyNicknameContinuationOnReturn(profileView)
  await verifyAvatarRetryInCard(profileView)
  await verifyPartnerAvatarErrorOnReturn(profileView)
  await verifyQuickLinksAfterProfile(profileView)
  await verifyInviteInProfileCard(profileView)
  await verifyMemoryNavigation(profileView)
  await verifyDateInProfileCard(profileView)
  await verifyOwnAvatarPreview(profileView)
  await verifyCoupleAvatarPreview(profileView)
  await verifyAvatarPreviewSingleOpen(profileView)
  await verifyAvatarPreviewRecovery(profileView)
  await verifySpaceCreatedDate(profileView)
  await verifyPairedNicknameLayout(profileView)
  await verifyDateChangePreview(profileView)
  await verifyTogetherAnniversary(profileView)
  await verifyFreshProfileSessionAndAvatarBatch()
  await verifyProfileR7Upgrades(profileView)
  console.log('我们页完整专项通过')
}

let finished = false
process.once('beforeExit', () => {
  if (!finished && !process.exitCode) {
    console.error('我们页回归仍在等待未完成的模拟回调')
    process.exitCode = 1
  }
})
main().then(() => {
  finished = true
}).catch(error => {
  console.error(error)
  process.exitCode = 1
})
