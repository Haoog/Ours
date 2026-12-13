const assert = require('assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const { createHash } = require('crypto')
const vm = require('vm')
const ts = require('typescript')

let cloudDownloadSequence = 0
function cloudTemporaryCopy(sourcePath) {
  const tempFilePath = `${sourcePath}.download-${++cloudDownloadSequence}`
  fs.copyFileSync(sourcePath, tempFilePath)
  return { statusCode: 200, tempFilePath }
}

function wechatStat(file) {
  const stat = fs.statSync(file)
  return Object.assign(stat, { lastModifiedTime: stat.mtimeMs })
}

const storage = new Map(), files = new Set()
const removeAttempts = [], shares = [], toasts = []
const tempStats = new Map(), tempRemovals = [], undeletableTemps = new Set()
let batchName = ''
let page, user = 'a', modal, downloads = 0, unlinks = 0, failDelete = false, failStorage = false, failRead = false, missingSession = false, holdDownload = null, holdRename = null, holdDelete = null
let holdBoot, starts = 0, exportsRequested = 0, reads = 0, directoryReads = 0, passed = false
let space = 'space', sessionRevision = 0, failRemove = false
const switchSession = (openid, coupleId) => {
  if (user !== openid || space !== coupleId) sessionRevision++
  user = openid
  space = coupleId
}
const requireSession = () => {
  if (missingSession) throw new Error('尚未完成空间初始化')
  return { coupleId: space, openid: user }
}
let downloadError, copyError, renameError, downloadStatus = 200, omitUrl = false, holdCloudDownload = null
const unavailableCloud = new Error('cloud download failed')
let cloudError = unavailableCloud, cloudDownloads = 0, renameAttempts = 0, cloudDownloadResult, cloudDownloadAtBoundary
let lastUrl, lastFileID, lastExport
const cloudTemp = 'cloud-download.tmp'
const zipIntegrity = { bytes: 128, sha256: 'a'.repeat(64) }
const badFiles = new Set()
let badHTTP = false, badCloud = false, verificationUnavailable = false, holdStart, holdExport
let lastStart, nextSnapshot, exportAtBoundary, claimBatch, legacyCloud, capabilityError
process.on('beforeExit', () => { if (!passed && !process.exitCode) throw new Error('Backup regression stopped before finishing') })
const info = { snapshotFileID: 'cloud://snapshot', parts: 2, files: 2, moments: 1, createdAt: Math.floor(Date.now() / 1000) * 1000 + 100 }
const wx = {
  env: { USER_DATA_PATH: '/data' },
  getStorageSync: key => { reads++; if (failRead) throw new Error('storage failed'); return storage.get(key) },
  setStorageSync: (key, value) => { if (failStorage) throw new Error('storage failed'); storage.set(key, structuredClone(value)) },
  removeStorageSync: key => {
    removeAttempts.push(key)
    if (failRemove) throw { errMsg: 'removeStorageSync:fail' }
    storage.delete(key)
  },
  getFileSystemManager: () => ({
    readdirSync: () => { directoryReads++; return [...files] },
    statSync: path => {
      const name = path.split('/').pop()
      if (!files.has(name)) throw new Error('not found')
      return tempStats.get(name) ?? { isFile: () => true, size: zipIntegrity.bytes, lastModifiedTime: 1700000000000 }
    },
    unlinkSync: path => {
      const name = path.split('/').pop()
      if (tempStats.has(name)) tempRemovals.push(name)
      if (undeletableTemps.has(name)) throw new Error('busy')
      files.delete(name)
      badFiles.delete(name)
    },
    getFileInfo: ({ filePath, digestAlgorithm, success, fail }) => {
      assert.equal(digestAlgorithm, 'sha256')
      const name = filePath.split('/').pop()
      if (verificationUnavailable || !files.has(name)) return fail()
      success({ size: zipIntegrity.bytes, digest: badFiles.has(name) ? 'b'.repeat(64) : zipIntegrity.sha256 })
    },
    unlink: ({ filePath, success, fail }) => {
      unlinks++
      if (failDelete) return fail()
      const remove = () => files.delete(filePath.split('/').pop())
      const run = () => { remove(); success() }
      if (holdDelete) Object.assign(holdDelete, { remove, success, fail, run })
      else run()
    },
    copyFile: ({ srcPath, destPath, success, fail }) => {
      assert.equal(srcPath, `/tmp/${cloudTemp}`)
      files.add(destPath.split('/').pop())
      if (badCloud) badFiles.add(destPath.split('/').pop())
      if (copyError) return fail(copyError)
      success()
    },
    rename: ({ oldPath, newPath, success, fail }) => {
      if (oldPath === `/tmp/${cloudTemp}`) return fail({ errMsg: 'rename:fail EXDEV' })
      renameAttempts++
      const target = newPath.split('/').pop()
      assert.ok(!files.has(target), `rename would overwrite ${target}`)
      if (renameError) return fail(renameError)
      const run = () => { files.delete(oldPath.split('/').pop()); files.add(target); success() }
      if (holdRename) holdRename.run = run
      else run()
    },
  }),
  downloadFile: ({ url, filePath, success, fail }) => {
    downloads++
    lastUrl = url
    files.add(filePath.split('/').pop())
    if (badHTTP) badFiles.add(filePath.split('/').pop())
    if (downloadError) return fail(downloadError)
    const run = () => success({ statusCode: downloadStatus })
    if (!holdDownload) return run()
    const held = holdDownload
    held.run = run
    return {
      onProgressUpdate(listener) { held.emit = listener },
      offProgressUpdate(listener) { assert.equal(held.emit, listener); held.detached = true },
    }
  },
  cloud: { downloadFile: async ({ fileID }) => {
    cloudDownloads++
    lastFileID = fileID
    if (holdCloudDownload) await new Promise(resolve => { holdCloudDownload.run = resolve })
    if (cloudError) throw cloudError
    const result = cloudDownloadAtBoundary?.(fileID) ?? cloudDownloadResult
    if (result) return result
    files.add(cloudTemp)
    return { statusCode: 200, tempFilePath: `/tmp/${cloudTemp}` }
  } },
  showModal: options => { modal = options },
  showToast: options => { toasts.push(options.title) },
  shareFileMessage: options => { shares.push(options) },
}
const transpile = file => ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText
const source = transpile('miniprogram/subpages/backup/backup.ts')
let clock
class BackupDate extends Date {
  constructor(...args) { super(...(args.length ? args : [BackupDate.now()])) }
  static now() { return clock ?? Date.now() }
}
const dateService = {}
vm.runInNewContext(transpile('miniprogram/services/date.ts'), { Date: BackupDate, exports: dateService })
const timers = new Map()
let timerId = 0
const context = vm.createContext({ wx, Date: BackupDate, Math, Number, Error, encodeURIComponent,
  setTimeout: (callback, delay) => { timers.set(++timerId, { callback, at: BackupDate.now() + delay }); return timerId },
  clearTimeout: id => timers.delete(id),
  exports: {}, Page: value => { page = value }, require: id => {
  if (id.includes('session')) return {
    coupleId: () => requireSession().coupleId,
    requireSession,
    getSession: () => missingSession ? null : requireSession(),
    captureSessionAccount() {
      const revision = sessionRevision
      return () => revision === sessionRevision
    },
    captureCoupleWriteSession() {
      const owner = requireSession(), revision = sessionRevision
      return { getCurrent: () => !missingSession && sessionRevision === revision && owner.openid === user && owner.coupleId === space ? requireSession() : null }
    },
  }
  if (id.includes('cloud-api')) return { callOurs: async (action, payload) => {
    if (action === 'startBackup') {
      starts++; lastStart = payload
      if (holdStart) await new Promise((resolve, reject) => Object.assign(holdStart, { resolve, reject }))
      return nextSnapshot ?? info
    }
    if (action === 'claimBackupBatch') {
      if (legacyCloud) throw new Error('未知 action: claimBackupBatch')
      if (payload.capabilitiesOnly) {
        if (capabilityError) throw capabilityError
        return { backupProtocol: 2 }
      }
      return claimBatch(payload)
    }
    exportsRequested++
    lastExport = payload
    if (holdExport) await new Promise(resolve => { holdExport.resolve = resolve })
    if (exportAtBoundary) return exportAtBoundary(payload)
    return {
      ...zipIntegrity, expiresAt: Date.now() + 86400000,
      fileID: `cloud://zip-${exportsRequested}`, url: omitUrl ? undefined : `https://example.invalid/zip-${exportsRequested}`,
      name: `Ours-2026-01-01-${batchName}${payload.part + 1}.zip`, missing: 0,
    }
  } }
  if (id === '../../services/date') return dateService
  if (id.includes('page-boot')) return { ensureCloudReady: () => holdBoot ? new Promise(resolve => { holdBoot.run = resolve }) : Promise.resolve() }
  return { getThemeStyle: () => '', syncTheme() {} }
} })
vm.runInContext(source, context)
const createPage = () => { const instance = { ...page, data: structuredClone(page.data) }; instance.setData = value => Object.assign(instance.data, value); return instance }
const packageEvent = path => ({ currentTarget: { dataset: { path } } })
const deletePackage = (page, index = 0) => page.onDeleteLocal(packageEvent(page.data.localPackages[index]?.path))
const answer = async (action, confirm = true) => { modal.success({ confirm }); await action }
const tick = () => new Promise(resolve => setImmediate(resolve))
const template = fs.readFileSync('miniprogram/subpages/backup/backup.wxml', 'utf8')
const actionVisible = (page, action, item = {}) => {
  const binding = template.match(new RegExp(`<(?:view|button)\\s+wx:if="\\{\\{([^"]+)\\}\\}"[^>]*bindtap="${action}"`))
  return Boolean(binding && vm.runInNewContext(binding[1], { ...page.data, item }))
}
// Optional local layout check. CI still exercises the compiled WXML handlers without Chrome.
function verifyBackupLayout(render, fixture, data) {
  const chrome = process.env.BACKUP_LAYOUT_CHROME
  if (!chrome) return
  const compiler = process.env.WXSS_COMPILER || path.join(path.dirname(compilerForWxml()), process.platform === 'win32' ? 'wcsc.exe' : 'wcsc')
  const css = ['app.wxss', 'subpages/backup/backup.wxss'].map(file =>
    execFileSync(compiler, ['-lc', file], { cwd: 'miniprogram', encoding: 'utf8' })).join('\n')
  const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')
  const tags = { 'wx-page': 'div', 'wx-view': 'div', 'wx-text': 'span', 'wx-button': 'button', 'wx-ui-icon': 'span', 'wx-empty-state': 'div' }
  const markup = node => {
    if (typeof node !== 'object') return escape(node)
    const tag = tags[node.tag]
    assert.ok(tag, `Unsupported layout proxy element: ${node.tag}`)
    const attrs = Object.entries(node.attr || {}).map(([name, value]) => {
      if (name === 'disabled') return value ? ' disabled' : ''
      const htmlName = { bindtap: 'data-tap', ariaLabel: 'aria-label' }[name] ?? name
      return ` ${htmlName}="${escape(value)}"`
    }).join('')
    return `<${tag}${attrs}>${node.children.map(markup).join('')}</${tag}>`
  }
  // Use the timestamp format produced by refreshLocalPackages and a synthetic multi-digit volume.
  const local = { volume: 123, batch: '2026-01-01 08:00:00.123', name: '1767225600123-Ours-2026-01-01-123.zip', path: '/synthetic/123.zip' }
  const healthy = { ...data, missingParts: [], progressBlocked: false, localPackages: [local], chatExportAvailable: true, desktopExportAvailable: true }
  const scenarios = {
    healthy: { data: healthy, taps: ['onSaveLocal', 'onSaveToDisk', 'onDeleteLocal'] },
    unreadable: {
      data: { ...healthy, localRejectionsReadFailed: true, localPackages: [{ ...local, exportBlock: 'unreadable' }] },
      taps: ['retryLocalVerificationStatus', 'onDeleteLocal'],
    },
    missing: { data: { ...healthy, missingParts: [0], progressBlocked: true }, taps: ['onAbandon', 'onRepair', 'onDeleteLocal'] },
    current: {
      data: { ...healthy, localPackages: [], packages: [{ part: 0, name: local.name, path: local.path, missing: 1 }] },
      taps: ['onSave', 'onSaveToDisk'],
    },
  }
  const cases = [[320, 1], [320, 1.5], [320, 2], [320, 2.5], [375, 1], [430, 1], [430, 2]].flatMap(([width, scale]) => {
    // Match the WCSc runtime's DPR-1 rpx rounding. Font scaling applies to text only.
    const styles = css.replaceAll('%%HERESUFFIX%%', '').replace(/%%\?([\d.]+)rpx\?%%/g, (_, rpx) => {
      const size = Number(rpx)
      return `${size === 0 ? 0 : Math.max(1, Math.floor(size * width / 750 + 1e-4))}px`
    })
      .replace(/(font-size\s*:\s*|--fs-body\s*:\s*)([\d.]+)px/g, (_, property, size) => `${property}${Number(size) * scale}px`)
    return Object.entries(scenarios).map(([scenario, input]) => ({ width, scale, scenario, taps: input.taps, styles, body: markup(render(input.data)) }))
  })
  function measureLayout(inputs) {
    const results = inputs.map(({ width, scale, scenario, taps, styles, body }) => {
      const frame = document.createElement('iframe')
      frame.style.cssText = `width:${width}px;height:640px;border:0;display:block`
      document.body.appendChild(frame)
      const doc = frame.contentDocument
      doc.open()
      // Browser substitutes for the WX component boxes and native button defaults.
      doc.write(`<!doctype html><meta charset="utf-8"><style>html{scrollbar-width:none}body{margin:0}button{box-sizing:border-box;position:relative;margin:0 auto;text-align:center;line-height:2.55555556;overflow:hidden;font-family:inherit}${styles}</style>${body}`)
      doc.close()
      const page = doc.querySelector('.page')
      const bounds = page.getBoundingClientRect()
      const pageStyle = frame.contentWindow.getComputedStyle(page)
      const left = bounds.left + parseFloat(pageStyle.paddingLeft)
      const right = bounds.right - parseFloat(pageStyle.paddingRight)
      const textRects = node => {
        const range = doc.createRange()
        range.selectNodeContents(node)
        return [...range.getClientRects()]
      }
      const within = (inner, outer) => inner.left >= outer.left - 1 && inner.right <= outer.right + 1 &&
        inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1
      const row = [...doc.querySelectorAll('.package')].at(-1)
      const copy = row.querySelector('.package-copy')
      const heading = copy.firstElementChild
      const statusPrefix = { unreadable: '无法读取本机校验状态', missing: '缺少', current: '1 个媒体未能导出' }[scenario]
      const status = statusPrefix && [...doc.querySelectorAll('.error')].find(node => node.textContent.startsWith(statusPrefix))
      const badControls = taps.filter(tap => {
        const controls = doc.querySelectorAll(`[data-tap="${tap}"]`)
        if (controls.length !== 1) return true
        const node = controls[0]
        node.scrollIntoView({ block: 'center', inline: 'nearest' })
        frame.contentWindow.scrollTo(0, frame.contentWindow.scrollY)
        const box = node.getBoundingClientRect()
        const hit = doc.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
        return node.disabled || box.left < left - 1 || box.right > right + 1 || !node.contains(hit) ||
          textRects(node).some(rect => !within(rect, box))
      })
      const actions = [...row.querySelectorAll('[data-tap]')]
      const expectedActions = scenario === 'current' ? ['onSave', 'onSaveToDisk'] :
        scenario === 'unreadable' ? ['onDeleteLocal'] : ['onSaveLocal', 'onSaveToDisk', 'onDeleteLocal']
      const copyBox = copy.getBoundingClientRect()
      const result = {
        width, scale, scenario, overflow: doc.documentElement.scrollWidth - width,
        copyWidth: Math.round(copyBox.width), titleLines: textRects(heading).length,
        actionRows: new Set(actions.map(node => Math.round(node.getBoundingClientRect().top))).size,
        actionsBelow: actions.every(node => node.getBoundingClientRect().top >= copyBox.bottom - 1),
        rightOverrun: Math.max(0, Math.round(actions.at(-1).getBoundingClientRect().right - right)),
        badControls,
        textFits: textRects(copy).every(rect => within(rect, copyBox)) &&
          (!statusPrefix || (!!status && textRects(status).every(rect => within(rect, status.getBoundingClientRect())))),
        correctActions: actions.map(node => node.dataset.tap).join() === expectedActions.join(),
      }
      frame.remove()
      return result
    })
    document.querySelector('pre').textContent = JSON.stringify(results)
  }
  const html = path.join(fixture, 'backup-layout.html')
  fs.writeFileSync(html, `<!doctype html><meta charset="utf-8"><pre></pre><script>(${measureLayout})(${JSON.stringify(cases).replaceAll('<', '\\u003c')})</script>`)
  const output = execFileSync(chrome, ['--headless', '--no-first-run', '--disable-background-networking', '--hide-scrollbars', `--user-data-dir=${path.join(fixture, 'chrome')}`, '--dump-dom', require('url').pathToFileURL(html).href], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] })
  const results = JSON.parse(output.match(/<pre>(.+)<\/pre>/)?.[1] || 'null')
  assert.equal(results?.length, cases.length, 'Chrome must return all compiled layout measurements')
  for (const item of results) console.log('Backup layout:', JSON.stringify(item))
  for (const item of results) {
    const label = `${item.width}px @ ${item.scale}× (${item.scenario})`
    assert.ok(item.overflow <= 1 && item.rightOverrun <= 1 && item.textFits, `${label}: text and actions must fit`)
    assert.deepEqual(item.badControls, [], `${label}: action labels and hit points must be reachable`)
    assert.ok(item.correctActions, `${label}: the expected ZIP controls must render in order`)
    if (item.scale === 1) assert.ok(!item.actionsBelow && item.actionRows === 1, `${label}: keep the standard inline row`)
  }
}

function compilerForWxml() {
  const devToolsCompiler = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
  const bundledCompiler = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }[process.platform]
  return process.env.WXML_COMPILER || (fs.existsSync(devToolsCompiler)
    ? devToolsCompiler : require.resolve(`miniprogram-compiler/bin/${bundledCompiler}`))
}

function compileBackupTemplate(fixture) {
  const templateName = './backup.wxml'
  fs.writeFileSync(path.join(fixture, templateName), template)
  const view = vm.createContext({ window: {}, console })
  vm.runInContext(execFileSync(compilerForWxml(), [templateName], { cwd: fixture, encoding: 'utf8' }), view)
  return view.$gwx(templateName)
}

const nodes = node => node && typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : []
const dateChange = (value, revision) => ({ type: 'change', detail: { value }, currentTarget: { dataset: { revision } } })

async function verifyBackupDatePickers() {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ours-backup-dates-'))
  try {
    const render = compileBackupTemplate(fixture)
    const current = instance => nodes(render(instance.data))
    const tap = (instance, label) => {
      const button = current(instance).find(node => node.tag === 'wx-button' && node.children.includes(label))
      assert.ok(button?.attr.bindtap && !button.attr.disabled, `expected enabled button: ${label}`)
      return instance[button.attr.bindtap]({ type: 'tap' })
    }
    const pickers = instance => {
      const controls = current(instance).filter(node => node.tag === 'wx-picker' && node.attr.mode === 'date')
      assert.equal(controls.length, 2)
      return controls.map(node => node.attr)
    }
    const assertRange = (instance, from, to, today) => {
      const [start, end] = pickers(instance)
      assert.deepEqual([start.value, start.end, end.value, end.start, end.end], [from, to, to, from, today])
    }
    const select = (instance, index, value) => {
      const picker = pickers(instance)[index]
      assert.ok(picker.bindchange && !picker.disabled, 'expected enabled picker with a change binding')
      instance[picker.bindchange](dateChange(value, picker['data-revision']))
    }
    const advanceClock = now => {
      clock = now
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now && timers.delete(id)) timer.callback()
      }
    }
    const submitRange = async (instance, label, from, to) => {
      const before = starts
      nextSnapshot = { ...info, batch: 1, batches: 1, batchId: '1'.repeat(24), dateRange: { from, to } }
      await tap(instance, label)
      assert.equal(instance.data.error, '')
      assert.equal(starts, before + 1)
      assert.deepEqual(structuredClone(lastStart.dateRange), { from, to })
      assert.deepEqual(storage.get(instance.progressKey()).info.dateRange, { from, to })
    }
    const cases = [
      ['foreground month rollover keeps both selections and advances the end limit', async instance => {
        const midnight = Date.parse('2026-04-01T00:00:00+08:00')
        clock = midnight - 2
        await instance.onLoad()
        await instance.onShow()
        await tap(instance, '按日期范围')
        select(instance, 0, '2026-03-28')
        advanceClock(midnight - 1)
        assertRange(instance, '2026-03-28', '2026-03-31', '2026-03-31')
        advanceClock(midnight)
        assertRange(instance, '2026-03-28', '2026-03-31', '2026-04-01')
        select(instance, 1, '2026-04-01')
        await tap(instance, '全部日期')
        assert.equal(timers.size, 0)
        await tap(instance, '按日期范围')
        assertRange(instance, '2026-03-28', '2026-04-01', '2026-04-01')
        advanceClock(Date.parse('2026-04-02T00:00:00+08:00'))
        assertRange(instance, '2026-03-28', '2026-04-01', '2026-04-02')
        await submitRange(instance, '生成备份', '2026-03-28', '2026-04-01')
      }],
      ['background year rollover refreshes the limit before generating a new batch', async instance => {
        const midnight = Date.parse('2027-01-01T00:00:00+08:00')
        clock = midnight - 1
        storage.set(instance.progressKey(), { info: { ...info, parts: 1 }, nextPart: 1, packages: [], deletedParts: [0] })
        await instance.onLoad()
        await instance.onShow()
        await tap(instance, '按日期范围')
        select(instance, 0, '2026-12-27')
        assertRange(instance, '2026-12-27', '2026-12-31', '2026-12-31')
        instance.onHide()
        assert.equal(timers.size, 0)
        advanceClock(midnight)
        assertRange(instance, '2026-12-27', '2026-12-31', '2026-12-31')
        const showing = instance.onShow()
        assertRange(instance, '2026-12-27', '2026-12-31', '2027-01-01')
        await showing

        const before = starts
        // Inject invalid change values through the binding to check the submit guard.
        for (const invalidEnd of ['', '2026-12-26', '2027-01-02']) {
          select(instance, 1, invalidEnd)
          await tap(instance, '生成新批次')
          assert.match(instance.data.error, /请选择有效的备份开始和结束日期/)
          assert.equal(starts, before)
        }
        select(instance, 1, '2027-01-01')
        select(instance, 0, '2027-01-01')
        assertRange(instance, '2027-01-01', '2027-01-01', '2027-01-01')
        await submitRange(instance, '生成新批次', '2027-01-01', '2027-01-01')
      }],
      ['opening a range across midnight uses the new day for defaults and limits', async instance => {
        const midnight = Date.parse('2026-06-16T00:00:00+08:00')
        clock = midnight - 1
        await instance.onLoad()
        await instance.onShow()
        const opening = tap(instance, '按日期范围')
        clock = midnight // Let the capability check return without running timers.
        await opening
        assertRange(instance, '2026-06-16', '2026-06-16', '2026-06-16')
        assert.equal(timers.size, 1)
        instance.onUnload()
        assert.equal(timers.size, 0)
      }],
      ['restoring a pending range after onShow also refreshes at midnight', async instance => {
        const midnight = Date.parse('2026-08-01T00:00:00+08:00')
        const pending = { requestId: 'pending-date-0001', dateRange: { from: '2026-07-30', to: '2026-07-31' } }
        clock = midnight - 1
        storage.set(instance.progressKey(), pending)
        const loading = instance.onLoad()
        await instance.onShow()
        await loading
        assertRange(instance, '2026-07-30', '2026-07-31', '2026-07-31')
        assert.ok(pickers(instance).every(picker => picker.disabled))
        advanceClock(midnight)
        assertRange(instance, '2026-07-30', '2026-07-31', '2026-08-01')
        assert.deepEqual(storage.get(instance.progressKey()), pending)
        await answer(tap(instance, '放弃待确认的备份'))
        select(instance, 1, '2026-08-01')
        assertRange(instance, '2026-07-30', '2026-08-01', '2026-08-01')
      }],
    ]
    const failures = []
    for (const [label, test] of cases) {
      const instance = createPage()
      try {
        await test(instance)
        console.log(`PASS: compiled WXML date pickers: ${label}`)
      } catch (error) {
        failures.push(new Error(label, { cause: error }))
      } finally {
        instance.onUnload()
        storage.clear()
        clock = nextSnapshot = undefined
      }
    }
    if (failures.length) throw new AggregateError(failures, `${failures.length}/${cases.length} compiled WXML date picker cases failed`)
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true })
  }
}

async function verifyBackupRangeAndReturn() {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ours-backup-range-return-'))
  const originalDownload = wx.downloadFile
  const originalCloudDownload = wx.cloud.downloadFile
  const originalReceipt = exportAtBoundary
  const savedIntegrity = { ...zipIntegrity }
  const cases = [], failures = []
  try {
    Object.assign(zipIntegrity, { bytes: 128, sha256: 'a'.repeat(64) })
    const render = compileBackupTemplate(fixture)
    const visible = p => nodes(render(p.data))
    const text = p => visible(p).flatMap(node => node.children.filter(child => typeof child === 'string')).join(' ')
    const button = (p, action) => visible(p).find(node => node.tag === 'wx-button' && node.attr.bindtap === action)
    const tap = (p, action) => {
      const control = visible(p).find(node => node.tag === 'wx-button' && node.attr.bindtap === action && !node.attr.disabled)
      assert.ok(control, `expected enabled ${action}`)
      const dataset = Object.fromEntries(Object.entries(control.attr)
        .filter(([name]) => name.startsWith('data-'))
        .map(([name, value]) => [name.slice(5).replace(/-([a-z])/g, (_, char) => char.toUpperCase()), value]))
      return p[control.attr.bindtap]({ type: 'tap', currentTarget: { dataset } })
    }
    const download = p => tap(p, 'onContinue')
    const choose = (p, action, value) => {
      const picker = visible(p).find(node => node.tag === 'wx-picker' && node.attr.bindchange === action)
      assert.ok(picker && !picker.attr.disabled)
      p[picker.attr.bindchange](dateChange(value, picker.attr['data-revision']))
    }
    const month = { from: '2026-04-01', to: '2026-04-18' }
    const monthClock = Date.parse('2026-04-18T00:30:00+08:00')
    const newReceipt = dateRange => ({ ...info, batch: 1, batches: 1, batchId: '1'.repeat(24), dateRange })
    cases.push(['manual month and all dates keep the exact existing requests', async p => {
      clock = monthClock
      await p.onLoad()
      await tap(p, 'onToggleDateMode')
      choose(p, 'onDateFrom', month.from)
      assert.equal(p.data.dateTo, month.to)
      const before = starts
      nextSnapshot = newReceipt(month)
      await tap(p, 'onStart')
      assert.equal(starts, before + 1)
      assert.deepEqual(structuredClone(lastStart.dateRange), month)
      assert.match(text(p), /本批日期：2026-04-01 至 2026-04-18/)
      console.log('Round 170 manual month: 3 interactions including open options, 1 date picker, 1 generation')

      storage.set(p.progressKey(), { info: { ...nextSnapshot, parts: 1 }, nextPart: 1, packages: [], deletedParts: [0] })
      await p.onShow()
      await tap(p, 'onToggleDateMode')
      nextSnapshot = newReceipt(undefined)
      await tap(p, 'onStartNewBatch')
      assert.equal(starts, before + 2)
      assert.equal(Object.hasOwn(lastStart, 'dateRange'), false)
      assert.equal(storage.get(p.progressKey()).info.dateRange, undefined)
    }], ['month preset needs no picker and does not generate until confirmed', async p => {
      clock = monthClock
      await p.onLoad()
      assert.match(text(p), /备份范围：全部日期/)
      const before = [starts, exportsRequested, downloads]
      await tap(p, 'onToggleDateMode')
      await tap(p, 'onSelectThisMonth')
      assert.deepEqual([starts, exportsRequested, downloads], before)
      assert.equal(storage.has(p.progressKey()), false)
      assert.match(text(p), /备份范围：2026-04-01 至 2026-04-18（含首尾两天）/)
      // Returning next month does not slide an already selected range forward.
      p.onHide()
      clock = Date.parse('2026-05-01T00:00:00+08:00')
      await p.onShow()
      assert.match(text(p), /备份范围：2026-04-01 至 2026-04-18/)
      nextSnapshot = newReceipt(month)
      await tap(p, 'onStart')
      assert.deepEqual(structuredClone(lastStart.dateRange), month)
      assert.deepEqual([starts, exportsRequested, downloads], [before[0] + 1, before[1], before[2]])
      assert.deepEqual(storage.get(p.progressKey()).info.dateRange, month)
      assert.equal(button(p, 'onSelectThisMonth'), undefined)
      console.log('Round 170 preset month: 3 interactions including open options, 0 date pickers, 1 generation')
    }], ['discarded picker bindings cannot replace dates after a mode round trip or preset', async p => {
      clock = monthClock
      await p.onLoad()
      await tap(p, 'onToggleDateMode')
      choose(p, 'onDateFrom', month.from)
      const capturePickers = () => visible(p).filter(node => node.tag === 'wx-picker')
      const sendLateChanges = controls => {
        assert.equal(controls.length, 2)
        controls.forEach(({ attr }) => p[attr.bindchange](dateChange('2026-04-10', attr['data-revision'])))
      }
      const oldControls = capturePickers()
      await tap(p, 'onToggleDateMode')
      sendLateChanges(oldControls)
      await tap(p, 'onToggleDateMode')
      sendLateChanges(oldControls)
      assert.deepEqual([p.data.dateFrom, p.data.dateTo], [month.from, month.to])
      const beforePreset = capturePickers()
      await tap(p, 'onSelectThisMonth')
      sendLateChanges(beforePreset)
      assert.deepEqual([p.data.dateFrom, p.data.dateTo], [month.from, month.to])
      nextSnapshot = newReceipt(month)
      await tap(p, 'onStart')
      assert.deepEqual(structuredClone(lastStart.dateRange), month)
    }], ['pending and completed ranges are distinct from any next range', async p => {
      clock = monthClock
      const key = p.progressKey()
      const pending = { requestId: 'r170-pending-month', dateRange: month }
      storage.set(key, pending)
      await p.onLoad()
      assert.match(text(p), /待确认范围：2026-04-01 至 2026-04-18/)
      const preset = button(p, 'onSelectThisMonth')
      assert.ok(preset?.attr.disabled)
      clock += 86_400_000
      p[preset.attr.bindtap]()
      assert.deepEqual(storage.get(key), pending)
      nextSnapshot = newReceipt(month)
      await tap(p, 'onStart')
      assert.equal(lastStart.requestId, pending.requestId)
      assert.deepEqual(structuredClone(lastStart.dateRange), month)
      storage.set(key, { info: { ...nextSnapshot, parts: 1 }, nextPart: 1, packages: [], deletedParts: [0] })
      await p.onShow()
      await tap(p, 'onToggleDateMode')
      assert.match(text(p), /下次备份范围：全部日期/)
      assert.match(text(p), /本批日期：2026-04-01 至 2026-04-18/)
      nextSnapshot = newReceipt(undefined)
      await tap(p, 'onStartNewBatch')
      assert.equal(Object.hasOwn(lastStart, 'dateRange'), false)
    }])

    const captureDownloads = () => {
      const requests = []
      wx.downloadFile = options => {
        downloads++
        files.add(path.basename(options.filePath))
        requests.push(options)
        return {
          onProgressUpdate(listener) { options.emit = listener },
          offProgressUpdate(listener) { assert.equal(options.emit, listener); options.detached = true },
          abort() { options.aborted = true },
        }
      }
      return requests
    }
    const openTransfer = async p => {
      const createdAt = BackupDate.now()
      storage.set(p.progressKey(), { info: { ...info, createdAt }, nextPart: 0, packages: [] })
      exportAtBoundary = ({ part }) => {
        assert.equal(part, 0)
        return { ...zipIntegrity, name: 'Ours-2026-01-01-1.zip', missing: 0, expiresAt: createdAt + 86_400_000,
          fileID: 'cloud://round-170', url: 'https://example.invalid/round-170' }
      }
      await p.onLoad()
      return { action: download(p) }
    }
    cases.push(['foreground publishes the newest throttled percentage without a new native callback', async p => {
      const requests = captureDownloads()
      clock = monthClock
      const { action } = await openTransfer(p)
      try {
        await tick()
        assert.equal(requests.length, 1, `expected HTTPS transfer (hint=${p.data.hint}; error=${p.data.error}; issue=${p.data.progressIssue}; bytes=${zipIntegrity.bytes})`)
        const request = requests[0]
        request.emit({ progress: 38 })
        clock += 249
        request.emit({ progress: 68 })
        assert.match(text(p), /38%/)
        const before = [downloads, exportsRequested, renameAttempts]
        p.onHide()
        request.emit({ progress: 71 })
        clock += 10_000 // No more native events before, during, or immediately after onShow.
        const hiddenText = text(p)
        await p.onShow()
        const shownText = text(p)
        console.log(`Round 170 foreground: hidden=${hiddenText.match(/\d+%/)?.[0]} shown=${shownText.match(/\d+%/)?.[0]}; additional native callbacks after return=0`)
        assert.match(hiddenText, /38%/)
        assert.match(shownText, /71%/)
        p.onHide()
        clock += 10_000
        request.emit({ progress: 75 })
        assert.match(text(p), /71%/)
        await p.onShow()
        assert.match(text(p), /75%/)
        assert.equal(p.data.nextPart, 0)
        assert.equal(request.aborted, undefined)
        assert.deepEqual([downloads, exportsRequested, renameAttempts], before)
        request.success({ statusCode: 200 })
        request.complete?.({ errMsg: 'downloadFile:ok' })
        await action
        assert.equal(p.data.nextPart, 1)
        assert.equal(request.detached, true)
        request.emit({ progress: 100 })
        await p.onShow()
        assert.doesNotMatch(text(p), /\d+%/)
        assert.deepEqual([downloads, exportsRequested, renameAttempts], [before[0], before[1], before[2] + 1])
      } finally { p.onUnload(); await action }
    }])
    for (const [reply, cloudSucceeds] of [['fail synthetic', false], ['ok', true]]) {
      cases.push([`HTTPS complete-only (${reply}) settles with ordinary fallback and preserves receipt`, async p => {
        const requests = captureDownloads()
        cloudError = cloudSucceeds ? undefined : unavailableCloud
        const before = [exportsRequested, downloads, cloudDownloads, renameAttempts]
        const { action } = await openTransfer(p)
        let retry
        try {
          await tick()
          const old = requests[0]
          old.emit({ progress: 30 })
          p.onHide()
          await p.onShow()
          if (cloudSucceeds) holdRename = {}
          old.complete?.({ errMsg: `downloadFile:${reply}` })
          await tick()
          if (cloudSucceeds && holdRename.run) {
            // The abandoned HTTPS path can reappear while cloud bytes are still staged.
            const cloudStaging = [...files].find(name => name.startsWith('.ours-backup-'))
            const oldStaging = path.basename(old.filePath)
            assert.ok(cloudStaging && cloudStaging !== oldStaging)
            files.add(oldStaging)
            old.success({ statusCode: 200 })
            assert.equal(files.has(oldStaging), false)
            assert.equal(files.has(cloudStaging), true)
            assert.match(text(p), /保存备份 1\/2/)
            holdRename.run()
            holdRename = null
            await tick()
          }
          console.log(`Round 170 complete-only ${reply}: working=${p.data.working}; fallback=${cloudDownloads - before[2]}; confirmed=${p.data.nextPart}`)
          assert.equal(p.data.working, false)
          await action
          assert.equal(old.detached, true)
          assert.equal(p.data.hint, '')
          assert.equal(p.data.nextPart, Number(cloudSucceeds))
          if (!cloudSucceeds) {
            assert.match(text(p), /cloud download failed/)
            retry = download(p)
            await tick()
            assert.equal(requests.length, 2)
            old.emit({ progress: 100 })
            old.success({ statusCode: 200 })
            old.fail({ errMsg: 'downloadFile:fail stale' })
            old.complete?.({ errMsg: 'downloadFile:ok' })
            await tick()
            assert.equal(p.data.working, true)
            assert.equal(p.data.nextPart, 0)
            assert.doesNotMatch(text(p), /100%/)
            requests[1].success({ statusCode: 200 })
            requests[1].complete?.({ errMsg: 'downloadFile:ok' })
            await retry
          } else {
            old.success({ statusCode: 200 })
            old.fail({ errMsg: 'downloadFile:fail stale' })
            await tick()
          }
          assert.equal(p.data.nextPart, 1)
          assert.equal(p.data.error, '')
          assert.equal(storage.get(p.progressKey()).pending, undefined)
          assert.deepEqual([exportsRequested, downloads, cloudDownloads, renameAttempts], [before[0] + 1, before[1] + (cloudSucceeds ? 1 : 2), before[2] + 1, before[3] + 1])
        } finally {
          p.onUnload()
          holdRename?.run?.()
          holdRename = null
          await action
          await retry
        }
      }])
    }

    const recoveryCases = [false, true].map(viaHTTPS => [
      `release a stalled ${viaHTTPS ? 'HTTPS fallback' : 'direct'} cloud download after returning`, async p => {
        clock = monthClock
        const key = p.progressKey()
        const snapshot = { ...info, createdAt: clock }
        const receipt = { ...zipIntegrity, name: 'Ours-2026-01-01-1.zip', fileID: 'cloud://round-180',
          expiresAt: clock + 86_400_000, missing: 0, ...(viaHTTPS ? { url: 'https://example.invalid/round-180' } : {}) }
        storage.set(key, { info: snapshot, nextPart: 0, packages: [] })
        exportAtBoundary = () => receipt
        wx.downloadFile = options => options.fail({ errMsg: 'downloadFile:fail network disconnected' })
        const cloud = []
        wx.cloud.downloadFile = ({ fileID }) => new Promise(resolve => {
          assert.equal(fileID, receipt.fileID)
          cloud.push(() => resolve({ statusCode: 200, tempFilePath: `/tmp/${cloudTemp}` }))
        })
        const before = [exportsRequested, renameAttempts]
        await p.onLoad()
        const first = download(p)
        let retry, target = p
        try {
          await tick()
          assert.equal(cloud.length, 1)
          assert.equal(button(p, 'onRecoverCloudDownload'), undefined)
          p.onHide()
          await p.onShow()
          const release = button(p, 'onRecoverCloudDownload')
          if (release) {
            tap(p, 'onRecoverCloudDownload')
          } else {
            p.onUnload()
            target = createPage()
            await target.onLoad()
          }
          await first
          assert.equal(button(target, 'onContinue')?.attr.disabled, false)
          assert.equal(storage.get(key).receipts[0].result.fileID, receipt.fileID)
          assert.equal(storage.get(key).nextPart, 0)
          retry = download(target)
          await tick()
          assert.equal(cloud.length, 2)
          cloud[0]()
          await tick()
          assert.equal(target.data.working, true)
          assert.equal(renameAttempts, before[1])
          cloud[1]()
          await retry
          assert.equal(target.data.nextPart, 1)
          assert.equal(target.data.error, '')
          assert.equal(button(target, 'onRecoverCloudDownload'), undefined)
          assert.deepEqual([exportsRequested, renameAttempts], [before[0] + 1, before[1] + 1])
          console.log(`Round 180 cloud download: actions=${release ? 2 : 3}; page exits=${release ? 0 : 1}; claims=1; saved=1`)
          assert.equal(target, p, 'recovery must work on the original page')
        } finally {
          target.onUnload()
          await first
          await retry
        }
      },
    ])
    recoveryCases.push(['protocol check failure leaves the replacement receipt immediately retryable', async p => {
      clock = monthClock
      const key = p.progressKey()
      const snapshot = { ...info, createdAt: clock, batch: 1, batches: 1, batchId: '1'.repeat(24) }
      const receipt = { ...zipIntegrity, name: `Ours-2026-01-01-${snapshot.batchId}-1.zip`, fileID: 'cloud://old-round-180',
        url: 'https://example.invalid/old', expiresAt: clock + 86_400_000, missing: 0, retry: 'file' }
      const receiptKey = JSON.stringify([key, snapshot.snapshotFileID, snapshot.createdAt, 0, snapshot.batchId])
      storage.set(key, { info: snapshot, nextPart: 0, packages: [], receipts: { 0: { key: receiptKey, result: receipt } } })
      const replacements = []
      exportAtBoundary = request => {
        replacements.push(request.replaceFileID)
        return { ...receipt, retry: undefined, fileID: 'cloud://new-round-180', url: 'https://example.invalid/new' }
      }
      await p.onLoad()
      capabilityError = new Error('network disconnected before replacement')
      await download(p)
      assert.match(text(p), /network disconnected before replacement/)
      assert.equal(replacements.length, 0)
      const consumed = storage.get(key).receipts[0].result.attemptedRecovery?.file !== undefined
      p.onHide()
      await p.onShow()
      capabilityError = undefined
      await download(p)
      console.log(`Round 180 replacement: cooldown consumed=${consumed}; immediate replacements=${replacements.length}; saved=${p.data.nextPart}`)
      assert.deepEqual(replacements, [receipt.fileID])
      assert.equal(p.data.nextPart, 1)
      assert.equal(consumed, false)
    }])

    const round180Only = process.env.BACKUP_ROUND_180_ONLY === '1'
    const round170Only = process.env.BACKUP_ROUND_170_ONLY === '1'
    const selected = [...(round180Only ? [] : cases.map(entry => [170, ...entry])),
      ...(round170Only ? [] : recoveryCases.map(entry => [180, ...entry]))]
    for (const [round, label, test] of selected) {
      const instance = createPage()
      try {
        await test(instance)
        console.log(`PASS round ${round} backup: ${label}`)
      } catch (error) {
        failures.push(new Error(label, { cause: error }))
      } finally {
        instance.onUnload()
        storage.clear()
        files.clear()
        clock = nextSnapshot = undefined
        cloudError = unavailableCloud
        wx.downloadFile = originalDownload
        wx.cloud.downloadFile = originalCloudDownload
        capabilityError = undefined
      }
    }
    console.log(`Backup range, foreground and recovery: ${selected.length - failures.length} passed, ${failures.length} failed, 0 skipped`)
    if (failures.length) throw new AggregateError(failures, 'Backup range, foreground and recovery regressions')
  } finally {
    exportAtBoundary = originalReceipt
    Object.assign(zipIntegrity, savedIntegrity)
    fs.rmSync(fixture, { recursive: true, force: true })
  }
}

async function verifyLocalExportOptions() {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ours-backup-export-options-'))
  const initialClock = clock
  const createdAt = 1767225600123
  const original = { shareFileMessage: wx.shareFileMessage, saveFileToDisk: wx.saveFileToDisk,
    getDeviceInfo: wx.getDeviceInfo, canIUse: wx.canIUse, getFileSystemManager: wx.getFileSystemManager }
  const failures = []
  try {
    const render = compileBackupTemplate(fixture)
    clock = createdAt + 1000
    // 微信官方 API 将转发到聊天和保存到用户磁盘定义为两个独立动作：
    // https://developers.weixin.qq.com/miniprogram/dev/api/share/wx.shareFileMessage.html
    // https://developers.weixin.qq.com/miniprogram/dev/api/file/wx.saveFileToDisk.html
    // 修前按下列顺序：原生发送/保存次数 0/1、0/0（错误地提示无法导出）、1/0。
    const cases = [
      { handler: 'onSaveLocal', loseChat: true },
      { handler: 'onSaveToDisk', loseChat: false },
      { handler: 'onSave', loseChat: true, atHandoff: true },
      { handler: 'onSave', loseChat: true, atHandoff: true, subset: { dateRange: { from: '2025-12-01', to: '2025-12-31' } } },
      { handler: 'onSave', loseChat: true, atHandoff: true, subset: { batch: 1, batches: 2, batchId: '1'.repeat(24) } },
    ]
    for (const { handler, loseChat, atHandoff = false, subset } of cases) {
      const volumeName = `Ours-2026-01-01-${subset?.batchId ? `${subset.batchId}-` : ''}1.zip`
      const name = `${createdAt}-${volumeName}`
      const filePath = `${wx.env.USER_DATA_PATH}/${name}`
      files.add(name)
      const { api, alternative, alternativeApi, label, alternativeLabel } = loseChat
        ? { api: 'shareFileMessage', alternative: 'onSaveToDisk', alternativeApi: 'saveFileToDisk', label: '发到聊天', alternativeLabel: '保存到电脑' }
        : { api: 'saveFileToDisk', alternative: 'onSaveLocal', alternativeApi: 'shareFileMessage', label: '保存到电脑', alternativeLabel: '发到聊天' }
      const p = createPage()
      const owner = p.progressKey()
      const saved = [...storage]
      const requests = []
      const beforeToasts = toasts.length
      const metaKey = 'OURS_LAST_BACKUP_META_V1'
      const otherSpace = { exportedAt: 123, momentCount: 2 }
      try {
        storage.set(metaKey, subset ? { space: { exportedAt: 123, momentCount: 40 } }
          : atHandoff ? '{malformed' : JSON.stringify({ 'another-space': otherSpace }))
        if (atHandoff) storage.set(owner, { info: { ...info, ...subset, createdAt }, nextPart: 1,
          packages: [{ ...zipIntegrity, name: volumeName, part: 0, path: filePath, missing: 0 }] })
        for (const method of ['shareFileMessage', 'saveFileToDisk']) wx[method] = options => requests.push({ method, options })
        wx.getDeviceInfo = () => ({ platform: 'mac' })
        wx.canIUse = () => true
        await p.onShow()
        const row = () => nodes(render(p.data)).find(node => node.attr?.class?.split(/\s+/).includes('package') &&
          nodes(node).some(child => child.attr?.['data-path'] === filePath) &&
          nodes(node).some(child => child.attr?.bindtap === 'onDeleteLocal') !== atHandoff)
        const button = binding => nodes(row()).find(node => node.attr?.bindtap === binding && node.attr['data-path'] === filePath)
        const text = () => nodes(row()).flatMap(node => node.children.filter(child => typeof child === 'string')).join(' ')
        const tap = node => p[node.attr.bindtap](packageEvent(node.attr['data-path']))
        const stale = button(handler)
        assert.equal(stale?.attr.disabled, false)
        assert.equal(button(alternative)?.attr.disabled, false)
        const operations = () => [starts, exportsRequested, downloads, cloudDownloads, renameAttempts, unlinks]
        const before = operations()
        const beforeStorage = structuredClone([...storage])

        if (atHandoff) {
          let digest
          wx.getFileSystemManager = () => ({ ...original.getFileSystemManager(), getFileInfo: options => { digest = options } })
          tap(stale)
          assert.equal(digest?.filePath, filePath)
          assert.equal(p.data.exporting, true)
          assert.deepEqual(requests, [])
          wx.getFileSystemManager = original.getFileSystemManager
          wx.canIUse = method => method !== api
          digest.success({ size: zipIntegrity.bytes, digest: zipIntegrity.sha256 })
        } else {
          wx.canIUse = method => method !== api
          tap(stale)
        }
        console.log(`Round 191 ${handler}: initial share=${requests.filter(request => request.method === 'shareFileMessage').length}; save=${requests.filter(request => request.method === 'saveFileToDisk').length}; feedback=${p.data.exportError || p.data.exportStatus || '(none)'}`)
        assert.deepEqual(requests.map(request => request.method), [], 'a stale export action must open zero native windows')
        assert.equal(p.data.exporting, false)
        assert.match(text(), new RegExp(`无法${label}.*ZIP 已保留.*${alternativeLabel}`))
        assert.equal(button(handler), undefined)
        assert.equal(button(alternative)?.attr.disabled, false)
        tap(button(alternative))
        assert.deepEqual(requests.map(request => [request.method, request.options.filePath]), [[alternativeApi, filePath]])
        requests[0].options.success()
        const assertSubsetMeta = message => {
          if (!subset) return
          const { space } = storage.get(metaKey)
          assert.deepEqual(space, { exportedAt: BackupDate.now() }, message)
          assert.ok(space.exportedAt > 123)
        }
        assertSubsetMeta('桌面保存只更新部分备份时间')

        p.onHide()
        wx.canIUse = () => true
        await p.onShow()
        assert.equal(button(handler)?.attr.disabled, false)
        clock++
        tap(button(handler))
        if (atHandoff) {
          assert.equal(requests.length, 1, '旧收据先校验，原生分享须由下一次点击打开')
          assert.match(text(), /校验通过，请再次轻点发到聊天/)
          assertSubsetMeta('校验只更新部分备份时间')
          tap(button(handler))
        }
        assert.deepEqual(requests.map(request => [request.method, request.options.filePath]), [[alternativeApi, filePath], [api, filePath]])
        clock++
        requests[1].options.success()
        assert.equal(files.has(name), true)
        const meta = storage.get(metaKey)
        assert.ok(Number.isFinite(meta.space.exportedAt) && meta.space.exportedAt > 0)
        if (atHandoff) {
          if (subset) assertSubsetMeta('聊天发送只更新部分备份时间')
          else assert.equal(meta.space.momentCount, info.moments)
          let desktop
          p.shareBackupVolume = (volume, _, channel) => { desktop = { volume, channel } }
          p.onSaveToDisk(packageEvent(filePath))
          assert.equal(desktop.channel, 'desktop')
          assert.equal(desktop.volume.bytes, zipIntegrity.bytes)
        } else assert.deepEqual(meta['another-space'], otherSpace)
        const unchanged = ([entry]) => entry !== metaKey && (!atHandoff || entry !== `OURS_BACKUP_LOCAL_INTEGRITY_V1:${filePath}`)
        if (atHandoff) assert.equal(storage.get(`OURS_BACKUP_LOCAL_INTEGRITY_V1:${filePath}`).verified, true)
        assert.deepEqual([...storage].filter(unchanged), beforeStorage.filter(unchanged))
        assert.deepEqual(operations(), before)
        const scope = subset?.dateRange ? 'date range' : subset?.batches ? 'split batch' : 'full or legacy'
        console.log(`PASS Round 191 ${handler} (${scope}): explicit alternative=1; original action after onShow=1`)
      } catch (error) {
        failures.push(error)
        console.error(`FAIL Round 191 ${handler}: ${error.message}`)
      } finally {
        p.onUnload()
        wx.getFileSystemManager = original.getFileSystemManager
        files.delete(name)
        storage.clear(); for (const [key, value] of saved) storage.set(key, value)
        toasts.length = beforeToasts
      }
    }
    console.log(`Round 191 export options: ${cases.length - failures.length} passed, ${failures.length} failed, 0 skipped`)
    if (failures.length) throw new AggregateError(failures, 'Round 191 local export options')
  } finally {
    clock = initialClock
    Object.assign(wx, original)
    fs.rmSync(fixture, { recursive: true, force: true })
  }
}

async function verifyLocalInventoryRecovery() {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ours-backup-inventory-'))
  const original = { getFileSystemManager: wx.getFileSystemManager, getStorageSync: wx.getStorageSync,
    setStorageSync: wx.setStorageSync, removeStorageSync: wx.removeStorageSync, shareFileMessage: wx.shareFileMessage,
    showModal: wx.showModal, pageScrollTo: wx.pageScrollTo }
  const originalRoot = wx.env.USER_DATA_PATH
  const failures = []
  const scenarios = ['single failure with missing volume', 'persistent failure with files intact', 'cold read failure then empty directory', 'single failure with pending ZIP']
  try {
    const render = compileBackupTemplate(fixture)
    fs.writeFileSync(path.join(fixture, 'records.json'), '{"fixture":"synthetic backup"}')
    const sourceZip = path.join(fixture, 'synthetic.zip')
    execFileSync('zip', ['-q', sourceZip, 'records.json'], { cwd: fixture })
    const bytes = fs.readFileSync(sourceZip)
    for (const [index, scenario] of scenarios.entries()) {
      const root = fs.mkdtempSync(path.join(fixture, 'data-'))
      const p = createPage()
      const owner = p.progressKey()
      const saved = structuredClone([...storage])
      const beforeNetwork = [starts, exportsRequested, downloads, cloudDownloads]
      const snapshot = { ...info, parts: 3, createdAt: info.createdAt + index }
      const volumes = [1, 2].map((volume, part) => {
        const name = `Ours-2026-01-01-${volume}.zip`
        return { name, part, path: path.join(root, `${snapshot.createdAt}-${name}`), missing: 0,
          bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
      })
      const [first, second] = volumes
      const pending = index === 3
      const counters = { directory: 0, stat: 0, digest: 0, storageRead: 0, storageWrite: 0,
        removeStorage: 0, rename: 0, unlink: 0, share: 0, modal: 0 }
      let remainingFailures = 0
      let retryClicks = 0, findClicks = 0, scrolls = 0
      let digest
      try {
        if (index !== 2) {
          for (const item of pending ? [first] : volumes) fs.copyFileSync(sourceZip, item.path)
          storage.set(owner, { info: snapshot, nextPart: pending ? 1 : 2, packages: pending ? [first] : volumes })
        }
        wx.env.USER_DATA_PATH = root
        // The official directory API returns a name array on success and lists I/O failure separately.
        // https://developers.weixin.qq.com/miniprogram/dev/api/file/FileSystemManager.readdirSync.html
        wx.getFileSystemManager = () => ({
          readdirSync(dir) {
            counters.directory++
            assert.equal(dir, root)
            if (remainingFailures > 0) { remainingFailures--; throw { errCode: 1300005, errMsg: 'readdirSync:fail Input/output error' } }
            return fs.readdirSync(dir)
          },
          statSync(file) { counters.stat++; return wechatStat(file) },
          getFileInfo(request) {
            counters.digest++
            assert.equal(request.digestAlgorithm, 'sha256')
            digest = request
          },
          rename() { counters.rename++ },
          unlink() { counters.unlink++ },
          unlinkSync() { counters.unlink++ },
        })
        wx.getStorageSync = key => { counters.storageRead++; return original.getStorageSync(key) }
        wx.setStorageSync = (key, value) => { counters.storageWrite++; original.setStorageSync(key, value) }
        wx.removeStorageSync = key => { counters.removeStorage++; original.removeStorageSync(key) }
        wx.shareFileMessage = request => { counters.share++; request.fail({ errMsg: 'shareFileMessage:fail cancel' }) }
        wx.showModal = request => { counters.modal++; request.success({ confirm: false }) }
        wx.pageScrollTo = request => { assert.equal(request.selector, '#local-backups'); scrolls++ }
        const elements = () => nodes(render(p.data))
        const text = () => elements().flatMap(node => node.children.filter(child => typeof child === 'string')).join(' ')
        const button = (handler, file) => elements().find(node => node.tag === 'wx-button' && node.attr?.bindtap === handler &&
          (!file || node.attr['data-path'] === file))
        const measure = before => Object.fromEntries(Object.entries(counters).map(([key, value]) => [key, value - before[key]]))
        const retry = () => {
          const target = elements().filter(node => node.attr?.bindtap === 'onRetryProgress' && node.children.some(label =>
            label === '重读本机备份' || label === '无法读取本地备份，请稍后重试，点击重试')).at(-1)
          assert.equal(target?.attr.disabled, false)
          retryClicks++
          return p[target.attr.bindtap]({ type: 'tap' })
        }
        if (index !== 2) await p.onLoad()
        if (index === 0) fs.unlinkSync(first.path)
        if (pending) {
          fs.copyFileSync(sourceZip, second.path)
          storage.set(owner, { ...storage.get(owner), pending: second })
        }
        const expectedFiles = fs.readdirSync(root).sort()
        const beforeStorage = structuredClone([...storage])
        const staleExport = button('onSaveLocal', first.path)
        const staleDelete = button('onDeleteLocal', first.path)
        const beforeFailure = { ...counters }
        remainingFailures = index === 1 ? 100 : 1
        const opening = index === 2 ? p.onLoad() : (p.onHide(), p.onShow())
        await tick()
        const failed = { counts: measure(beforeFailure), busy: p.data.working,
          repair: !!button('onRepair'), next: !!button('onContinue'),
          exportEnabled: button('onSaveLocal', first.path)?.attr.disabled === false,
          deleteEnabled: button('onDeleteLocal', first.path)?.attr.disabled === false,
          saysUnconfirmed: /暂时无法确认本机备份/.test(text()), rows: p.data.localPackages.length }
        const find = button('onFindLocal')
        findClicks++; p[find.attr.bindtap]()
        // Deliver the original compiled event as well: pre-failure controls can be queued.
        if (staleExport) p[staleExport.attr.bindtap](packageEvent(first.path))
        if (staleDelete) await p[staleDelete.attr.bindtap](packageEvent(first.path))
        const staleClicks = measure(beforeFailure)
        const completeDigest = () => {
          if (!digest) return
          const current = digest
          digest = undefined
          const fileBytes = fs.readFileSync(current.filePath)
          current.success({ size: fileBytes.length, digest: createHash('sha256').update(fileBytes).digest('hex') })
        }
        completeDigest()
        await opening
        const afterFailureStorage = structuredClone([...storage])
        remainingFailures = 0
        const beforeRetry = { ...counters }
        const retrying = retry()
        await tick()
        const retryWait = p.data.working
        const waitCopy = /正在重读本机备份/.test(text())
        const waitShowsAvailable = /本机共有|个已确认卷/.test(text()) || !!button('onSaveLocal') || !!button('onDeleteLocal')
        completeDigest()
        await retrying
        const recovered = { counts: measure(beforeRetry), busy: p.data.working,
          rows: p.data.localPackages.length, repair: !!button('onRepair'), next: !!button('onContinue'),
          exportEnabled: button('onSaveLocal', second.path)?.attr.disabled === false }
        console.log(`Round 196 ${scenario}: ${JSON.stringify({ findClicks, retryClicks, scrolls, failed, staleClicks, retryWait, waitCopy, recovered, files: expectedFiles.length })}`)
        assert.equal(failed.counts.directory, 1, 'a failed listing must not trigger a second listing in the same attempt')
        assert.equal(failed.counts.stat, 0)
        assert.equal(failed.counts.digest, 0)
        assert.equal(failed.busy, false)
        assert.equal(failed.saysUnconfirmed, true)
        assert.equal(failed.exportEnabled || failed.deleteEnabled || failed.repair || failed.next, false)
        assert.equal(failed.rows, index === 2 ? 0 : pending ? 1 : 2)
        assert.deepEqual(staleClicks, failed.counts, 'stale export and delete events must have no I/O or native UI')
        assert.deepEqual(afterFailureStorage, beforeStorage)
        assert.equal(retryWait, pending)
        assert.equal(waitCopy, pending)
        if (pending) assert.equal(waitShowsAvailable, false)
        assert.equal(recovered.counts.directory, pending ? 2 : 1, 'an asynchronous checksum requires a fresh inventory before confirming the receipt')
        assert.equal(recovered.counts.digest, pending ? 1 : 0)
        assert.equal(recovered.busy, false)
        assert.equal(recovered.rows, index === 2 ? 0 : index === 0 ? 1 : 2)
        assert.equal(recovered.repair, index === 0)
        assert.equal(recovered.next, index === 1 || pending)
        assert.equal(recovered.exportEnabled, index !== 2)
        assert.equal(elements().some(node => node.tag === 'wx-empty-state' && node.attr.title === '暂无本机备份包'), index === 2)
        assert.equal(recovered.counts.storageWrite, pending ? 4 : 0)
        if (pending) assert.ok(storage.get('OURS_LAST_BACKUP_META_V1')?.space?.exportedAt > 0)
        // On a successful listing only, discard the confirmed-missing path's old integrity record.
        assert.equal(recovered.counts.removeStorage, index === 0 ? 1 : 0)
        assert.equal(recovered.counts.rename + recovered.counts.unlink, 0)
        assert.deepEqual(fs.readdirSync(root).sort(), expectedFiles)
        for (const name of expectedFiles) assert.deepEqual(fs.readFileSync(path.join(root, name)), bytes)
        assert.deepEqual([starts, exportsRequested, downloads, cloudDownloads], beforeNetwork)
      } catch (error) {
        failures.push(error)
        console.error(`FAIL Round 196 ${scenario}: ${error.message}`)
      } finally {
        p.onUnload()
        Object.assign(wx, original)
        storage.clear(); for (const [key, value] of saved) storage.set(key, value)
      }
    }
    console.log(`Round 196 local inventory: ${scenarios.length - failures.length} passed, ${failures.length} failed, 0 skipped`)
    if (failures.length) throw new AggregateError(failures, 'Round 196 local inventory recovery')
  } finally {
    wx.env.USER_DATA_PATH = originalRoot
    fs.rmSync(fixture, { recursive: true, force: true })
  }
}

;(async () => {
  if (process.env.BACKUP_ROUND_196_ONLY === '1') {
    await verifyLocalInventoryRecovery(); passed = true; return
  }
  if (process.env.BACKUP_ROUND_191_ONLY === '1') {
    await verifyLocalExportOptions(); passed = true; return
  }
  await verifyBackupDatePickers()
  if (process.env.BACKUP_DATE_ONLY === '1') { passed = true; return }
  // Keep the earlier cases' absolute counters unchanged.
  if (process.env.BACKUP_ROUND_170_ONLY === '1' || process.env.BACKUP_ROUND_180_ONLY === '1') {
    await verifyBackupRangeAndReturn(); passed = true; return
  }
  await verifyLocalExportOptions()

  let p = createPage()
  missingSession = true
  await p.onStart()
  assert.match(p.data.error, /尚未完成空间初始化/); assert.equal(p.data.working, false); assert.equal(p.data.hint, '')
  assert.equal(downloads, 0); assert.equal(storage.size, 0)
  missingSession = false
  await p.onStart()
  assert.equal(p.data.nextPart, 1)
  assert.equal(downloads, 1)
  p = createPage(); await p.restoreProgress(); assert.equal(p.data.nextPart, 1)
  user = 'b'; const other = createPage(); await other.restoreProgress(); assert.equal(other.data.info, null); user = 'a'
  p.refreshLocalPackages(); let deleting = deletePackage(p)
  assert.equal(files.size, 1); await answer(deleting, false); assert.equal(files.size, 1)
  const unlinksBeforeReadFailure = unlinks, savedBeforeReadFailure = structuredClone(storage.get(p.data.progressOwner))
  deleting = deletePackage(p); failRead = true; await answer(deleting); failRead = false
  assert.match(p.data.cleanupError, /无法读取备份进度/); assert.equal(unlinks, unlinksBeforeReadFailure)
  assert.equal(files.size, 1); assert.deepEqual(storage.get(p.data.progressOwner), savedBeforeReadFailure)
  failDelete = true; await answer(deletePackage(p)); assert.equal(files.size, 1); assert.match(p.data.cleanupError, /删除失败/)
  failDelete = false; await answer(deletePackage(p)); assert.equal(files.size, 0)
  downloadError = new Error('download failed'); await p.onContinue(); assert.equal(p.data.nextPart, 1); assert.equal(files.size, 0); assert.ok(p.data.error)
  downloadError = undefined; await p.onContinue(); assert.equal(p.data.nextPart, 2); assert.equal(downloads, 3)
  p = createPage(); await p.restoreProgress(); assert.equal(p.data.nextPart, 2)
  await answer(p.onAbandon()); assert.equal(files.size, 1); assert.equal(p.data.info, null)
  const expired = { ...info, createdAt: Date.now() - 86400001 }
  p.saveProgress(expired, 0, []); await p.restoreProgress(); assert.match(p.data.generationStatus, /过期/)
  await p.onContinue(); assert.match(p.data.generationStatus, /过期/); assert.equal(downloads, 4); assert.equal(p.data.nextPart, 1)
  // Confirmation must never act on a newly selected owner.
  storage.clear(); files.clear(); user = 'a'; p = createPage(); await p.onStart()
  const keyA = p.progressKey(); const abandoning = p.onAbandon(); user = 'b'; const keyB = p.progressKey()
  storage.set(keyB, { marker: 'B' }); await answer(abandoning)
  assert.deepEqual(storage.get(keyB), { marker: 'B' }); assert.ok(storage.has(keyA))
  user = 'a'; p.refreshLocalPackages(); deleting = deletePackage(p); user = 'b'; await answer(deleting); assert.equal(files.size, 1)
  // Failed reads or missing sessions must not open a confirmation or change data.
  user = 'a'; p.refreshLocalPackages()
  const savedBefore = structuredClone(storage.get(keyA)), filesBefore = [...files]
  for (const failure of ['read', 'session']) {
    const infoBefore = p.data.info
    failRead = failure === 'read'; missingSession = failure === 'session'
    modal = null; await p.onAbandon(); assert.equal(modal, null); assert.match(p.data.error, failure === 'read' ? /无法读取备份进度/ : /会话已失效/)
    modal = null; await deletePackage(p); assert.equal(modal, null); assert.match(p.data.cleanupError, failure === 'read' ? /无法读取备份进度/ : /会话已失效/)
    assert.deepEqual(storage.get(keyA), savedBefore); assert.deepEqual([...files], filesBefore); assert.equal(p.data.info, infoBefore)
    failRead = false; missingSession = false
    if (p.data.progressIssue === 'read') await p.reloadProgress()
  }
  // An unexplained missing volume cannot be silently marked complete.
  user = 'a'; files.clear(); p = createPage(); await p.restoreProgress(); assert.equal(p.data.progressBlocked, true); assert.ok(p.data.missingParts.length > 0)
  const before = downloads; await p.onContinue(); assert.equal(downloads, before); assert.ok(p.data.missingParts.length > 0)
  // Missing a completed volume, including an ambiguous legacy record, is blocked.
  storage.set(keyA, { info, nextPart: 2, packages: [] }); p = createPage(); await p.restoreProgress()
  assert.equal(p.data.progressBlocked, true); assert.ok(p.data.missingParts.length > 0)
  // A pre-existing destination is never overwritten.
  storage.clear(); files.clear(); files.add(`${info.createdAt}-Ours-2026-01-01-1.zip`)
  const beforeCollisionRenames = renameAttempts, beforeCollisionDownloads = downloads
  p = createPage(); await p.onStart(); assert.match(p.data.error, /已存在/); assert.equal(files.size, 1)
  assert.equal(renameAttempts, beforeCollisionRenames); assert.equal(downloads, beforeCollisionDownloads)
  // Confirmed deletion is recorded and survives a restart.
  storage.clear(); files.clear(); p = createPage(); await p.onStart(); p.refreshLocalPackages()
  await answer(deletePackage(p))
  p = createPage(); await p.restoreProgress(); assert.equal(p.data.progressBlocked, false); assert.equal(p.data.deletedParts[0], 0)
  await p.onContinue(); assert.equal(p.data.nextPart, 2)
  // Switching during the download cleans only this download's temporary file.
  storage.clear(); files.clear(); p = createPage(); holdDownload = {}; const downloading = p.onStart()
  await tick(); assert.equal(typeof holdDownload.run, 'function')
  files.add('user-file.tmp'); user = 'b'; holdDownload.run(); await downloading; holdDownload = null
  assert.deepEqual([...files], ['user-file.tmp']); assert.equal(storage.get(keyA).nextPart, 0)
  // Rename completes after a switch: the pending journal recovers the finished file.
  user = 'a'; storage.clear(); files.clear(); p = createPage(); holdRename = {}; const renaming = p.onStart()
  await tick(); assert.equal(typeof holdRename.run, 'function')
  user = 'b'; holdRename.run(); await renaming; holdRename = null
  user = 'a'; p = createPage(); await p.restoreProgress(); assert.equal(p.data.nextPart, 1); assert.equal(p.data.packages.length, 1)
  // Delete may finish after switching: record A's deletion without touching B's state.
  p.refreshLocalPackages(); holdDelete = {}; deleting = deletePackage(p); modal.success({ confirm: true }); await tick()
  user = 'b'; holdDelete.run(); await deleting; holdDelete = null; assert.deepEqual(storage.get(keyA).deletedParts, [0])
  user = 'a'; p = createPage(); await p.restoreProgress(); assert.equal(p.data.progressBlocked, false)
  // A failed persistence after a successful unlink stays visible after refreshing.
  storage.clear(); files.clear(); p = createPage(); await p.onStart(); p.refreshLocalPackages()
  holdDelete = {}; deleting = deletePackage(p); modal.success({ confirm: true }); await tick()
  failStorage = true; holdDelete.run(); await deleting; failStorage = false; holdDelete = null
  assert.match(p.data.cleanupError, /保存失败/); p.refreshLocalPackages(); assert.match(p.data.cleanupError, /保存失败/)
  p = createPage(); await p.restoreProgress(); assert.equal(p.data.progressBlocked, true)
  // Two completed volumes: a failed write after switching sessions must invalidate
  // the still-visible A page immediately, and remain blocked after restoring A.
  storage.clear(); files.clear(); user = 'a'; p = createPage(); await p.onStart(); await p.onContinue(); p.refreshLocalPackages()
  const completedA = structuredClone(storage.get(keyA))
  storage.set(keyB, { marker: 'B' }); const untouchedB = structuredClone(storage.get(keyB))
  holdDelete = {}; deleting = deletePackage(p); modal.success({ confirm: true }); await tick()
  user = 'b'; failStorage = true; holdDelete.run(); await deleting; failStorage = false; holdDelete = null
  assert.equal(p.data.progressOwner, keyA); assert.equal(p.data.nextPart, 2); assert.equal(p.data.progressBlocked, true)
  assert.match(p.data.error, /删除状态未能保存/); assert.match(p.data.cleanupError, /保存失败/)
  assert.deepEqual(storage.get(keyA), completedA); assert.deepEqual(storage.get(keyB), untouchedB)
  user = 'a'; await p.restoreProgress(); assert.equal(p.data.progressBlocked, true); assert.ok(p.data.missingParts.length > 0)
  assert.equal(p.data.packages.length, 1); assert.deepEqual(storage.get(keyA), completedA)
  // If B has actually loaded before the callback, neither its UI nor storage
  // may change; restoring A still detects the missing completed volume.
  storage.clear(); files.clear(); user = 'a'; p = createPage(); await p.onStart(); await p.onContinue(); p.refreshLocalPackages()
  const completedA2 = structuredClone(storage.get(keyA))
  const bInfo = { ...info, snapshotFileID: 'cloud://b', createdAt: info.createdAt + 1 }
  const bName = 'Ours-2026-01-01-1.zip', bPath = `/data/${bInfo.createdAt}-${bName}`
  files.add(bPath.split('/').pop()); storage.set(keyB, { info: bInfo, nextPart: 1, packages: [{ part: 0, name: bName, path: bPath, missing: 0 }], deletedParts: [] })
  const savedB = structuredClone(storage.get(keyB))
  holdDelete = {}; deleting = deletePackage(p, 1); modal.success({ confirm: true }); await tick()
  user = 'b'; await p.restoreProgress(); const pageB = structuredClone(p.data)
  failStorage = true; holdDelete.run(); await deleting; failStorage = false; holdDelete = null
  assert.deepEqual(structuredClone(p.data), { ...pageB, working: false }); assert.deepEqual(storage.get(keyB), savedB); assert.deepEqual(storage.get(keyA), completedA2)
  user = 'a'; await p.restoreProgress(); assert.equal(p.data.progressBlocked, true); assert.ok(p.data.missingParts.length > 0); assert.equal(p.data.packages.length, 1)
  assert.deepEqual(storage.get(keyB), savedB); assert.deepEqual(storage.get(keyA), completedA2)
  // Successful confirmed deletion of a completed volume remains complete.
  storage.clear(); files.clear(); user = 'a'; p = createPage(); await p.onStart(); await p.onContinue(); p.refreshLocalPackages()
  await answer(deletePackage(p))
  assert.equal(p.data.nextPart, 2); assert.equal(p.data.progressBlocked, false); assert.equal(p.data.error, '')
  assert.equal(storage.get(keyA).deletedParts.length, 1); assert.equal(storage.get(keyA).packages.length, 1)
  await p.restoreProgress(); assert.equal(p.data.nextPart, 2); assert.equal(p.data.progressBlocked, false); assert.equal(p.data.error, '')
  // A reopened page waits past the gap between physical deletion and its callback.
  storage.clear(); files.clear(); p = createPage(); await p.onLoad(); await p.onStart()
  const firstVolume = p.data.packages[0]
  const savedFirst = structuredClone(storage.get(keyA))
  const firstExports = exportsRequested
  const firstUnlinks = unlinks
  holdDelete = {}
  deleting = deletePackage(p)
  const deleteConfirmation = modal
  await p.onContinue(); await p.onAbandon(); await deletePackage(p)
  assert.equal(modal, deleteConfirmation); assert.equal(exportsRequested, firstExports); assert.equal(unlinks, firstUnlinks)
  deleteConfirmation.success({ confirm: true }); await tick()
  holdDelete.remove()
  assert.equal(files.size, 0); assert.equal(unlinks, firstUnlinks + 1)
  const reopened = createPage()
  p.onUnload()
  const reopening = reopened.onLoad()
  await tick()
  await reopened.onStart(); await reopened.onContinue(); await p.onContinue()
  assert.equal(reopened.data.info, null); assert.equal(reopened.data.error, '')
  assert.deepEqual(storage.get(keyA), savedFirst); assert.equal(exportsRequested, firstExports)
  holdDelete.success(); await deleting; await reopening; holdDelete = null
  assert.equal(reopened.data.progressBlocked, false); assert.deepEqual([...reopened.data.deletedParts], [0])
  assert.equal(reopened.data.nextPart, 1); assert.equal(reopened.data.localPackages.length, 0)
  await reopened.onContinue()
  assert.equal(exportsRequested, firstExports + 1)
  assert.equal(storage.get(keyA).nextPart, 2); assert.deepEqual(storage.get(keyA).deletedParts, [0])
  assert.deepEqual(storage.get(keyA).packages.map(pkg => pkg.part), [1])
  p = createPage(); await p.onLoad()
  assert.equal(p.data.nextPart, 2); assert.equal(p.data.progressBlocked, false)
  assert.deepEqual([...p.data.packages.map(pkg => pkg.part)], [1])

  // Download first: neither management action opens a modal during the download.
  storage.clear(); files.clear(); p = createPage(); await p.onLoad(); await p.onStart()
  holdDownload = {}
  const continuing = p.onContinue(); await tick()
  const pendingSecond = structuredClone(storage.get(keyA))
  assert.equal(pendingSecond.pending.part, 1)
  modal = null
  await deletePackage(p); await p.onAbandon(); await p.onContinue()
  assert.equal(modal, null); assert.equal(unlinks, firstUnlinks + 1)
  assert.deepEqual(storage.get(keyA), pendingSecond)
  holdDownload.run(); await continuing; holdDownload = null
  assert.equal(p.data.nextPart, 2); assert.equal(p.data.packages.length, 2)

  // An abandon confirmation excludes competing writes; failed and late callbacks release safely.
  storage.clear(); files.clear(); p = createPage(); await p.onLoad(); await p.onStart()
  const pendingAbandon = p.onAbandon(), abandonConfirmation = modal
  const beforeAbandonExports = exportsRequested
  await deletePackage(p); await p.onContinue()
  assert.equal(modal, abandonConfirmation); assert.equal(exportsRequested, beforeAbandonExports)
  abandonConfirmation.fail({ errMsg: 'showModal:fail' }); await pendingAbandon
  abandonConfirmation.success({ confirm: true })
  assert.match(p.data.error, /无法清除备份进度/); assert.equal(storage.get(keyA).nextPart, 1)
  deleting = deletePackage(p)
  const lateDeleteConfirmation = modal
  p.onUnload(); await deleting
  lateDeleteConfirmation.success({ confirm: true })
  p = createPage(); await p.onLoad()
  assert.equal(p.data.nextPart, 1); assert.equal(files.size, 1)
  holdDelete = {}; deleting = deletePackage(p)
  modal.success({ confirm: true }); await tick()
  const beforeUnlinkFailure = structuredClone(storage.get(keyA))
  await p.onContinue(); assert.equal(exportsRequested, beforeAbandonExports)
  holdDelete.fail(); await deleting; holdDelete = null
  assert.match(p.data.cleanupError, /删除失败/); assert.equal(files.size, 1)
  assert.deepEqual(storage.get(keyA), beforeUnlinkFailure)

  // Initialization and failed storage reads cannot overwrite an existing snapshot.
  const originalStarts = starts, originalExports = exportsRequested
  const beforeBoot = structuredClone(storage.get(keyA))
  holdBoot = {}; p = createPage(); const booting = p.onLoad()
  await p.onStart(); await p.onContinue(); await p.onAbandon(); await deletePackage(p)
  assert.equal(starts, originalStarts); assert.equal(exportsRequested, originalExports)
  assert.deepEqual(storage.get(keyA), beforeBoot)
  holdBoot.run(); await booting; holdBoot = null
  assert.equal(p.data.nextPart, 1)
  failRead = true; await p.onContinue(); failRead = false
  assert.match(p.data.error, /无法读取备份进度/); assert.equal(exportsRequested, originalExports)
  assert.deepEqual(storage.get(keyA), beforeBoot)

  // A legacy record still works when its downloaded volume is present, and
  // deleting that volume preserves the pending journal from a failed download.
  const legacy = structuredClone(storage.get(keyA))
  delete legacy.deletedParts
  legacy.pending = pendingSecond.pending
  storage.set(keyA, legacy)
  p = createPage(); await p.onLoad()
  assert.equal(p.data.progressBlocked, false)
  await answer(deletePackage(p))
  assert.deepEqual(storage.get(keyA).pending, pendingSecond.pending)
  assert.deepEqual(storage.get(keyA).deletedParts, [0])
  p = createPage(); await p.onLoad()
  assert.equal(p.data.progressBlocked, false)
  await p.onContinue()
  assert.equal(p.data.nextPart, 2); assert.deepEqual(storage.get(keyA).deletedParts, [0])

  // Cleanup of an unrelated old file must not clear an existing missing-volume block.
  storage.set(keyA, legacy); files.clear()
  const oldName = `${info.createdAt - 1}-${firstVolume.name}`
  files.add(oldName)
  p = createPage(); await p.onLoad()
  assert.equal(p.data.progressBlocked, true)
  await answer(deletePackage(p))
  assert.equal(files.size, 0); assert.equal(p.data.progressBlocked, true)
  assert.ok(p.data.missingParts.length > 0); assert.deepEqual(storage.get(keyA), legacy)

  // Native write failures keep the same part pending and clean only the current attempt's temporary file.
  storage.clear(); files.clear(); p = createPage(); await p.onLoad()
  const history = new Set([oldName, 'user-file.tmp', '.ours-backup-other.tmp'])
  history.forEach(name => files.add(name))
  const beforeWriteExports = exportsRequested, beforeWriteCloud = cloudDownloads, beforeWriteRenames = renameAttempts
  const diskHint = /本地存储空间不足.*释放.*下载或补领当前卷/
  downloadError = { errMsg: 'downloadFile:fail no space left on device' }
  await p.onStart()
  const writeJournal = structuredClone(storage.get(keyA))
  const cachedUrl = lastUrl
  assert.equal(writeJournal.pending.part, 0)
  assert.equal(writeJournal.nextPart, 0)
  const assertFailedWrite = (message, expectedFiles, expectedRenames) => {
    assert.match(p.data.error, message)
    assert.equal(p.data.nextPart, 0)
    assert.equal(p.data.packages.length, 0)
    assert.equal(p.data.working, false)
    assert.deepEqual(storage.get(keyA), writeJournal)
    assert.deepEqual(files, expectedFiles)
    assert.equal(renameAttempts, expectedRenames)
    assert.equal(exportsRequested, beforeWriteExports + 1)
    assert.equal(lastUrl, cachedUrl)
  }
  assertFailedWrite(diskHint, history, beforeWriteRenames)
  assert.equal(cloudDownloads, beforeWriteCloud)

  // Exercise the file-system callback in the cloud-download fallback as well as direct writes.
  downloadError = { errMsg: 'downloadFile:fail url not in domain list' }
  cloudError = undefined
  copyError = { errMsg: 'copyFile:fail the maximum size of the file storage limit is exceeded' }
  await p.onContinue()
  assert.equal(lastFileID, `cloud://zip-${beforeWriteExports + 1}`)
  assertFailedWrite(diskHint, history, beforeWriteRenames)
  for (const errMsg of ['copyFile:fail permission denied', 'copyFile:fail individual file size limit exceeded']) {
    copyError = { errMsg, message: 'generic fallback message' }
    await p.onContinue()
    assert.equal(p.data.error, errMsg)
    assertFailedWrite(/^copyFile:fail/, history, beforeWriteRenames)
  }
  downloadError = copyError = undefined; cloudError = unavailableCloud
  renameError = { errMsg: 'rename:fail ENOSPC' }
  await p.onContinue()
  assertFailedWrite(diskHint, history, beforeWriteRenames + 1)

  renameError = undefined
  p.refreshLocalPackages()
  const beforeCachedDeleteDownloads = downloads
  modal = null
  deleting = deletePackage(p)
  assert.equal(typeof modal?.success, 'function')
  await p.onContinue()
  assert.equal(downloads, beforeCachedDeleteDownloads)
  await answer(deleting, false)
  await p.onContinue()
  assert.equal(p.data.nextPart, 1); assert.equal(exportsRequested, beforeWriteExports + 1)
  assert.equal(lastUrl, cachedUrl); assert.equal(p.data.error, '')
  assert.deepEqual(storage.get(keyA).packages, [writeJournal.pending])
  assert.equal(storage.get(keyA).pending, undefined)
  assert.deepEqual(files, new Set([...history, writeJournal.pending.path.split('/').pop()]))
  await p.onContinue()
  assert.equal(lastExport.part, 1); assert.equal(exportsRequested, beforeWriteExports + 2)
  assert.equal(p.data.nextPart, info.parts); assert.equal(storage.get(keyA).nextPart, info.parts)

  // An expired URL still gets the cloud-file fallback. If that attempt fails, the next tap regenerates the part.
  storage.clear(); files.clear(); p = createPage(); await p.onLoad()
  renameError = { errMsg: 'rename:fail no space left on device' }
  await p.onStart(); renameError = undefined
  const expiredUrl = lastUrl, beforeExpiry = exportsRequested
  downloadStatus = 403; cloudError = { errMsg: 'cloud.downloadFile:fail network timeout' }
  await p.onContinue()
  assert.equal(lastUrl, expiredUrl); assert.equal(lastFileID, `cloud://zip-${beforeExpiry}`)
  assert.equal(exportsRequested, beforeExpiry); assert.equal(storage.get(keyA).nextPart, 0)
  assert.equal(p.data.error, cloudError.errMsg); assert.equal(files.size, 0)
  downloadStatus = 200; cloudError = unavailableCloud
  await p.onContinue()
  assert.equal(exportsRequested, beforeExpiry + 1); assert.notEqual(lastUrl, expiredUrl)
  assert.equal(storage.get(keyA).nextPart, 1)

  // When there is no public URL, cache the cloud file ID until storage confirms the file is gone.
  storage.clear(); files.clear(); p = createPage(); await p.onLoad()
  omitUrl = true; cloudError = undefined; copyError = { errMsg: 'copyFile:fail ENOSPC' }
  await p.onStart(); copyError = undefined
  const beforeMissing = exportsRequested, noUrlFile = lastFileID
  assert.match(p.data.error, diskHint)
  cloudError = { errMsg: 'cloud.downloadFile:fail network timeout' }
  await p.onContinue()
  assert.equal(lastFileID, noUrlFile); assert.equal(exportsRequested, beforeMissing)
  cloudError = { errCode: -503003, errMsg: 'cloud.downloadFile:fail storage file not exists' }
  await p.onContinue()
  assert.equal(lastFileID, noUrlFile); assert.equal(exportsRequested, beforeMissing)
  assert.equal(storage.get(keyA).nextPart, 0)
  cloudError = undefined
  await p.onContinue()
  assert.notEqual(lastFileID, noUrlFile); assert.equal(exportsRequested, beforeMissing + 1)
  assert.equal(storage.get(keyA).nextPart, 1)
  omitUrl = false; cloudError = unavailableCloud

  // A reopened page reuses its receipt. An unrelated owner or snapshot cannot inherit it.
  for (const change of ['page', 'owner', 'snapshot', 'abandon']) {
    storage.clear(); files.clear(); user = 'a'; p = createPage(); await p.onLoad()
    renameError = { errMsg: 'rename:fail ENOSPC' }
    await p.onStart(); renameError = undefined
    const previousUrl = lastUrl, beforeChange = exportsRequested
    const previousProgress = structuredClone(storage.get(keyA))
    if (change === 'page') {
      p.onUnload(); p = createPage(); await p.onLoad()
    } else if (change === 'owner') {
      storage.set(keyB, structuredClone(previousProgress)); user = 'b'
      await p.onContinue()
      assert.match(p.data.error, /已切换/); assert.equal(exportsRequested, beforeChange)
      await p.restoreProgress()
    } else if (change === 'snapshot') {
      storage.set(keyA, { ...previousProgress, info: { ...info, snapshotFileID: 'cloud://new-snapshot' } })
      const beforeRefresh = [downloads, cloudDownloads, exportsRequested]
      await p.onContinue()
      assert.equal(p.data.info.snapshotFileID, 'cloud://new-snapshot')
      assert.deepEqual([downloads, cloudDownloads, exportsRequested], beforeRefresh)
    } else {
      await answer(p.onAbandon())
    }
    if (change === 'abandon') await p.onStart()
    else await p.onContinue()
    assert.equal(exportsRequested, beforeChange + (change === 'page' ? 0 : 1), change)
    if (change === 'page') assert.equal(lastUrl, previousUrl)
    else assert.notEqual(lastUrl, previousUrl, change)
    assert.equal(p.data.nextPart, 1, change)
    if (change === 'owner') assert.deepEqual(storage.get(keyA), previousProgress)
    if (change === 'snapshot') assert.equal(lastExport.snapshotFileID, 'cloud://new-snapshot')
  }

  // First show with a malformed record used to offer Generate, which read the same record again and stopped.
  user = 'a'; storage.clear(); files.clear()
  const malformed = { info: { ...info, createdAt: info.createdAt - 1 }, nextPart: 1 }
  storage.set(keyA, structuredClone(malformed)); files.add(oldName)
  p = createPage(); await p.onLoad(); await p.onShow?.()
  const generateVisible = actionVisible(p, 'onStart')
  const readsBeforeGenerate = reads, startsBeforeRecovery = starts
  if (generateVisible) await p.onStart()
  assert.equal(starts, startsBeforeRecovery)
  assert.deepEqual(storage.get(keyA), malformed)
  assert.deepEqual([...files], [oldName])
  assert.equal(p.data.localPackages[0].name, oldName)
  assert.ok(actionVisible(p, 'onAbandon'),
    `应显示清除入口。实际提示「${p.data.error}」，生成按钮可见=${generateVisible}，点击生成后新增读取=${reads - readsBeforeGenerate}`)
  assert.equal(generateVisible, false)
  assert.match(p.data.error, /格式/)
  assert.equal(p.data.progressIssue, 'invalid')
  assert.equal(actionVisible(p, 'onRetryProgress'), false)
  for (const packages of [null, [null], [{}]]) {
    storage.set(keyA, { ...malformed, packages }); await p.onShow()
    assert.equal(p.data.progressIssue, 'invalid'); assert.deepEqual([...files], [oldName])
  }
  storage.set(keyA, structuredClone(malformed)); await p.onShow()

  // Recovery is scoped to the confirmed account and space, and shares the existing operation lock.
  switchSession('a', 'other-space'); const keyOtherSpace = p.progressKey()
  switchSession('a', 'space')
  storage.set(keyB, { marker: 'other account' })
  storage.set(keyOtherSpace, { marker: 'other space' })
  storage.set('unrelated', { marker: 'unrelated storage' })
  const recordsBeforeRecovery = structuredClone(storage)
  const removeBeforeRecovery = removeAttempts.length, unlinksBeforeRecovery = unlinks
  const assertUntouched = () => {
    assert.deepEqual(storage, recordsBeforeRecovery)
    assert.deepEqual([...files], [oldName])
    assert.equal(unlinks, unlinksBeforeRecovery)
  }
  let clearing = p.onAbandon()
  const clearConfirmation = modal, readsAtConfirmation = reads
  assert.equal(clearConfirmation.confirmText, '清除进度')
  assert.match(clearConfirmation.content, /本地备份包不会删除/)
  await p.onAbandon(); await p.onStart(); await p.onContinue(); await deletePackage(p)
  await p.reloadProgress(); await p.onShow()
  assert.equal(modal, clearConfirmation); assert.equal(reads, readsAtConfirmation)
  assert.equal(removeAttempts.length, removeBeforeRecovery); assertUntouched()
  await answer(clearing, false)
  assert.equal(actionVisible(p, 'onAbandon'), true); assertUntouched()

  clearing = p.onAbandon()
  modal.fail({ errMsg: 'showModal:fail' }); await clearing
  assert.match(p.data.error, /无法清除备份进度/); assertUntouched()
  for (const [openid, coupleId, switchBack] of [['b', 'space', false], ['a', 'other-space', false], ['b', 'space', true]]) {
    clearing = p.onAbandon()
    switchSession(openid, coupleId)
    if (switchBack) switchSession('a', 'space')
    await answer(clearing)
    assert.match(p.data.error, /已切换/)
    assert.equal(removeAttempts.length, removeBeforeRecovery); assertUntouched()
    switchSession('a', 'space')
  }

  clearing = p.onAbandon()
  const valid = {
    ...malformed, packages: [{ ...firstVolume, path: `/data/${oldName}` }],
  }
  storage.set(keyA, structuredClone(valid))
  await answer(clearing)
  assert.match(p.data.error, /进度已变化/)
  assert.deepEqual(storage.get(keyA), valid); assert.equal(removeAttempts.length, removeBeforeRecovery)
  await p.onShow(); assert.equal(p.data.progressIssue, ''); assert.equal(p.data.nextPart, 1)
  const migratedKey = `OURS_BACKUP_LOCAL_INTEGRITY_V1:/data/${oldName}`
  assert.deepEqual(storage.get(migratedKey), { bytes: firstVolume.bytes, sha256: firstVolume.sha256, verified: true })
  recordsBeforeRecovery.set(migratedKey, storage.get(migratedKey))
  storage.set(keyA, structuredClone(malformed)); await p.onShow()
  assert.equal(p.data.progressIssue, 'invalid')

  // A failed read during confirmation requires a fresh read and fresh consent.
  clearing = p.onAbandon()
  failRead = true; await answer(clearing)
  assert.equal(p.data.progressIssue, 'read'); assert.match(p.data.error, /无法读取备份进度/)
  assert.equal(actionVisible(p, 'onAbandon'), false); assert.equal(actionVisible(p, 'onRetryProgress'), true)
  await p.reloadProgress()
  assert.equal(p.data.progressIssue, 'read'); assertUntouched()
  failRead = false; await p.reloadProgress()
  assert.equal(p.data.progressIssue, 'invalid'); assert.equal(removeAttempts.length, removeBeforeRecovery)
  assertUntouched()

  failRemove = true; await answer(p.onAbandon()); failRemove = false
  assert.match(p.data.error, /无法清除备份进度/)
  assert.equal(p.data.progressIssue, 'invalid'); assertUntouched()
  assert.deepEqual(removeAttempts.slice(removeBeforeRecovery), [keyA])

  clearing = p.onAbandon()
  const lateClear = modal
  p.onUnload(); await clearing
  lateClear.success({ confirm: true }); assertUntouched()
  p = createPage(); await p.onLoad()
  await answer(p.onAbandon())
  recordsBeforeRecovery.delete(keyA)
  assert.deepEqual(removeAttempts.slice(removeBeforeRecovery), [keyA, keyA]); assertUntouched()
  assert.equal(p.data.error, ''); assert.equal(actionVisible(p, 'onStart'), true)
  assert.equal(actionVisible(p, 'onAbandon'), false)
  await p.onStart()
  assert.equal(starts, startsBeforeRecovery + 1)
  assert.equal(p.data.nextPart, 1); assert.equal(files.has(oldName), true)

  // A read failure on entry leaves readable progress recoverable and never offers a destructive action.
  storage.set(keyA, structuredClone(valid))
  failRead = true; p = createPage(); await p.onLoad(); await p.onShow()
  assert.equal(p.data.progressIssue, 'read'); assert.match(p.data.error, /无法读取备份进度/)
  assert.equal(actionVisible(p, 'onStart'), false); assert.equal(actionVisible(p, 'onAbandon'), false)
  assert.equal(actionVisible(p, 'onRetryProgress'), true)
  modal = null; const removalsBeforeRetry = removeAttempts.length
  await p.onStart(); await p.onAbandon(); await p.onContinue()
  assert.equal(modal, null); assert.equal(removeAttempts.length, removalsBeforeRetry)
  assert.deepEqual(storage.get(keyA), valid); assert.equal(files.has(oldName), true)
  failRead = false; await p.reloadProgress()
  assert.equal(p.data.progressIssue, ''); assert.equal(p.data.error, '')
  assert.equal(p.data.nextPart, 1); assert.equal(actionVisible(p, 'onContinue'), true)
  assert.equal(actionVisible(p, 'onRetryProgress'), false)
  assert.deepEqual(storage.get(keyA), valid)

  // Both visible export buttons share one outstanding native request.
  for (const handler of ['onSave', 'onSaveLocal', 'onDeleteLocal']) {
    assert.match(template, new RegExp(`data-path="\\{\\{item.path\\}\\}" bindtap="${handler}"`))
  }
  const oldEvent = packageEvent(`/data/${oldName}`)
  p.onSaveLocal(oldEvent); p.onSave(oldEvent)
  assert.deepEqual(shares.map(share => share.filePath), [`/data/${oldName}`])
  shares[0].fail({ errMsg: 'shareFileMessage:fail cancel' }); assert.deepEqual(toasts, [])
  p.onSave(oldEvent)
  shares[1].fail({ errMsg: 'shareFileMessage:fail' }); assert.match(toasts.pop(), /保存失败/)
  p.onSave(oldEvent); shares[2].success()
  assert.deepEqual(toasts, [])
  p.onSave(oldEvent); p.onUnload()
  shares[3].fail({ errMsg: 'shareFileMessage:fail unavailable' }); assert.deepEqual(toasts, [])
  p = createPage(); await p.onLoad()
  const savedFiles = new Set(files)
  const share = wx.shareFileMessage
  delete wx.shareFileMessage
  p.onSaveLocal(oldEvent); p.onSave(oldEvent)
  assert.equal(toasts.length, 2); toasts.forEach(title => assert.match(title, /无法导出.*已保留/))
  assert.deepEqual(files, savedFiles); assert.deepEqual(storage.get(keyA), valid)
  wx.shareFileMessage = share

  // A page that was already loaded refreshes when the other page completes its write.
  storage.clear(); files.clear()
  const first = createPage(), second = createPage()
  await first.onLoad(); await second.onLoad()
  holdDownload = {}; const firstDownload = first.onStart(); await tick()
  await second.onShow(); await second.onShow()
  assert.equal(second.data.nextPart, 0)
  holdDownload.run(); await firstDownload; holdDownload = null
  assert.equal(second.data.nextPart, 1); assert.equal(second.data.localPackages.length, 1)
  const firstPath = second.data.localPackages[0].path
  const firstEvent = packageEvent(firstPath)
  await first.onContinue(); await second.onShow()
  assert.equal(second.data.localPackages[0].path, firstPath)
  assert.deepEqual(Array.from(second.data.localPackages, item => item.volume), [1, 2])
  second.onSaveLocal(firstEvent); assert.equal(shares.at(-1).filePath, firstPath)
  shares.at(-1).success()
  const deletion = second.onDeleteLocal(firstEvent)
  switchSession('b', 'space'); switchSession('a', 'space')
  await answer(deletion)
  assert.match(second.data.cleanupError, /已切换/); assert.equal(files.size, 2)
  await answer(second.onDeleteLocal(firstEvent))
  assert.equal(files.has(firstPath.split('/').pop()), false); assert.equal(files.size, 1)
  const shareCount = shares.length, unlinkCount = unlinks
  second.onSaveLocal(firstEvent); await second.onDeleteLocal(firstEvent)
  assert.equal(shares.length, shareCount); assert.equal(unlinks, unlinkCount)

  // Once unloaded, a late download is discarded, while an in-flight rename is recoverable.
  for (const stage of ['download', 'rename']) {
    storage.clear(); files.clear(); p = createPage(); await p.onLoad()
    if (stage === 'download') holdDownload = {}; else holdRename = {}
    const starting = p.onStart(); await tick()
    const release = (holdDownload ?? holdRename).run
    p.onUnload(); p.setData = () => assert.fail('Unloaded page was updated')
    release(); await starting
    holdDownload = holdRename = null
    const reopened = createPage(); await reopened.onLoad()
    assert.equal(reopened.data.nextPart, stage === 'rename' ? 1 : 0)
    assert.equal(reopened.data.localPackages.length, reopened.data.nextPart)
    assert.ok([...files].every(name => name.endsWith('.zip')))
  }

  // Two open pages can see the same ZIP while native export is still pending.
  storage.clear(); files.clear()
  const sharingPage = createPage(), managingPage = createPage()
  await sharingPage.onLoad(); await sharingPage.onStart(); await managingPage.onLoad()
  const sharedPath = sharingPage.data.packages[0].path
  const sharedEvent = packageEvent(sharedPath)
  sharingPage.onSave(sharedEvent)
  const shareRequest = shares.at(-1)
  const beforeCrossPageShare = shares.length
  assert.equal(shareRequest.filePath, sharedPath)
  modal = null
  const deletingWhileShared = managingPage.onDeleteLocal(sharedEvent)
  const openedDuringShare = modal
  if (openedDuringShare) openedDuringShare.success({ confirm: true })
  await deletingWhileShared
  assert.ok(files.has(sharedPath.split('/').pop()), 'Another page deleted a ZIP pending native export')
  assert.equal(openedDuringShare, null)
  managingPage.onSaveLocal(sharedEvent)
  assert.equal(shares.length, beforeCrossPageShare)
  shareRequest.success()
  await answer(managingPage.onDeleteLocal(sharedEvent))
  assert.equal(files.has(sharedPath.split('/').pop()), false)
  assert.deepEqual(storage.get(keyA).deletedParts, [0])

  // With many ZIPs, deletion identifies the exact file even when two export names match.
  storage.clear(); files.clear(); p = createPage(); await p.onLoad(); await p.onStart(); await p.onContinue()
  const currentProgress = structuredClone(storage.get(keyA))
  const historicalTime = info.createdAt - 1000
  const exportName = `Ours-2026-01-01-${'a'.repeat(24)}-1.zip`
  const siblingName = `${historicalTime}-${exportName}`
  const targetName = siblingName.replace(/\.zip$/, '-retry.zip')
  files.add(siblingName); files.add(targetName)
  for (let batch = 1; batch <= 20; batch++) {
    for (const volume of [1, 2]) files.add(`${historicalTime - batch * 1000}-Ours-2026-01-01-${volume}.zip`)
  }
  const targetEvent = packageEvent(`/data/${targetName}`)
  storage.set(`OURS_BACKUP_LOCAL_INTEGRITY_V1:/data/${targetName}`, { ...zipIntegrity, verified: true })
  const beforeHistoryDelete = new Set(files), beforeHistoryUnlinks = unlinks
  p.onUnload(); p = createPage(); await p.onLoad()
  assert.equal(p.data.localPackages.length, 44)
  const beforeLegacyShare = shares.length
  p.onSaveLocal(targetEvent)
  assert.equal(shares.length, beforeLegacyShare)
  assert.match(p.data.exportStatus, /校验通过，请再次轻点发到聊天/)
  p.onSaveLocal(targetEvent)
  assert.equal(shares.at(-1).filePath, `/data/${targetName}`)
  assert.equal(shares.at(-1).fileName, exportName)
  shares.at(-1).success()
  const historyUpdates = []
  const applyHistoryUpdate = p.setData
  p.setData = patch => {
    if ('localPackages' in patch) historyUpdates.push(patch.localPackages.length)
    applyHistoryUpdate(patch)
  }
  const beforeHistoryReads = directoryReads
  p.onHide(); await p.onShow()
  p.onHide(); await p.onShow()
  assert.equal(directoryReads - beforeHistoryReads, 2)
  assert.deepEqual(historyUpdates, [], 'unchanged history should not resend any ZIP rows')
  const historyDeletion = p.onDeleteLocal(targetEvent)
  assert.ok(modal.content.split('\n').includes(targetName), 'the confirmation must name the exact local ZIP')
  assert.match(modal.content, /第 1 卷.*北京时间/)
  assert.ok(!modal.content.split('\n').includes(siblingName))
  assert.equal(unlinks, beforeHistoryUnlinks)
  await answer(historyDeletion, false)
  assert.deepEqual(files, beforeHistoryDelete)
  const siblingDeletion = p.onDeleteLocal(packageEvent(`/data/${siblingName}`))
  assert.ok(modal.content.split('\n').includes(siblingName))
  assert.ok(!modal.content.split('\n').includes(targetName))
  await answer(siblingDeletion, false)
  await answer(p.onDeleteLocal(targetEvent))
  beforeHistoryDelete.delete(targetName)
  assert.deepEqual(files, beforeHistoryDelete)
  assert.equal(unlinks, beforeHistoryUnlinks + 1)
  assert.equal(p.data.localPackages.length, 43)
  assert.deepEqual(historyUpdates, [43], 'a successful deletion should publish the changed history once')
  assert.deepEqual(storage.get(keyA), currentProgress)
  p.onUnload(); p = createPage(); await p.onLoad()
  assert.equal(p.data.localPackages.length, 43)
  assert.equal(p.data.nextPart, currentProgress.nextPart)
  assert.ok(p.data.localPackages.some(item => item.name === siblingName))
  assert.ok(!p.data.localPackages.some(item => item.name === targetName))

  // The cloud-file download can hit the same disk limit before copyFile starts.
  storage.clear(); files.clear(); p = createPage(); await p.onLoad()
  omitUrl = true
  cloudError = { errMsg: 'cloud.downloadFile:fail no space left on device' }
  const beforeCloudDiskExports = exportsRequested
  await p.onStart()
  assert.match(p.data.error, diskHint)
  assert.equal(p.data.nextPart, 0)
  assert.equal(storage.get(keyA).pending.part, 0)
  assert.equal(files.size, 0)
  const retryFileID = lastFileID
  cloudError = undefined
  await p.onContinue()
  assert.equal(lastFileID, retryFileID)
  assert.equal(exportsRequested, beforeCloudDiskExports + 1)
  assert.equal(p.data.nextPart, 1)
  omitUrl = false; cloudError = unavailableCloud

  // A completed backup can repair a lost volume without moving nextPart or rewriting the other ZIP.
  storage.clear(); files.clear(); p = createPage(); await p.onStart(); await p.onContinue()
  const completed = structuredClone(storage.get(keyA))
  const [lost, kept] = completed.packages
  files.delete(lost.path.split('/').pop())
  p = createPage(); await p.onLoad()
  assert.deepEqual([...p.data.missingParts], [0])
  assert.equal(actionVisible(p, 'onStartNewBatch'), false)
  assert.equal(actionVisible(p, 'onRepair'), true)
  assert.equal(actionVisible(p, 'onContinue'), false)
  const beforeRepair = exportsRequested
  await p.onRepair()
  assert.equal(exportsRequested, beforeRepair, 'reused the receipt of the lost volume')
  assert.equal(p.data.nextPart, info.parts)
  assert.deepEqual(storage.get(keyA).packages, [lost, kept])
  assert.ok(files.has(kept.path.split('/').pop()))
  assert.equal(p.data.progressBlocked, false)

  // A cloud response after unload or session change still finishes the original snapshot journal.
  storage.clear(); files.clear(); p = createPage(); await p.onLoad()
  holdStart = {}; const startingLate = p.onStart(); await tick()
  const lateRequestId = lastStart.requestId
  assert.equal(storage.get(keyA).requestId, lateRequestId)
  const beforeLateDownload = downloads
  p.onUnload(); p.setData = () => assert.fail('Unloaded snapshot page was updated')
  switchSession('b', 'space')
  holdStart.resolve(); await startingLate; holdStart = undefined
  assert.equal(storage.get(keyB), undefined)
  assert.equal(storage.get(keyA).info.snapshotFileID, info.snapshotFileID)
  assert.equal(downloads, beforeLateDownload)
  switchSession('a', 'space'); p = createPage(); await p.onLoad()
  assert.equal(p.data.nextPart, 0); await p.onContinue(); assert.equal(p.data.nextPart, 1)

  // When the client times out before a response, the same persisted request can recover it later.
  storage.clear(); files.clear(); p = createPage(); await p.onLoad()
  holdStart = {}; const timedOut = p.onStart(); await tick()
  const timedOutRequestId = lastStart.requestId
  holdStart.reject(new Error('网络较慢，请稍后重试')); await timedOut; holdStart = undefined
  assert.equal(storage.get(keyA).requestId, timedOutRequestId)
  p.onUnload(); p = createPage(); await p.onLoad(); assert.equal(p.data.startPending, true)
  await p.onStart(); assert.equal(lastStart.requestId, timedOutRequestId); assert.equal(p.data.nextPart, 1)

  // A failed start can be retried with the same ID or explicitly discarded without deleting any ZIP.
  storage.set(keyA, { requestId: timedOutRequestId }); p = createPage(); await p.onLoad()
  const zipNamesBeforeDiscard = [...files]
  assert.equal(actionVisible(p, 'onAbandon'), true)
  await answer(p.onAbandon(), false)
  assert.equal(storage.get(keyA).requestId, timedOutRequestId)
  const discarding = p.onAbandon()
  const completedWhileConfirming = { info, nextPart: 0, packages: [] }
  storage.set(keyA, completedWhileConfirming)
  await answer(discarding)
  assert.deepEqual(storage.get(keyA), completedWhileConfirming)
  storage.set(keyA, { requestId: timedOutRequestId }); await p.reloadProgress()
  await answer(p.onAbandon())
  assert.equal(storage.has(keyA), false); assert.equal(p.data.startPending, false)
  assert.deepEqual([...files], zipNamesBeforeDiscard)
  await p.onStart(); assert.notEqual(lastStart.requestId, timedOutRequestId)

  // A late ZIP receipt is saved before page ownership is checked and remains usable after the snapshot expires.
  storage.clear(); files.clear(); storage.set(keyA, { info: expired, nextPart: 0, packages: [] })
  p = createPage(); await p.onLoad(); holdExport = {}
  const claiming = p.onContinue(); await tick()
  const beforeReopenClaim = exportsRequested
  p.onUnload(); p.setData = () => assert.fail('Unloaded ZIP page was updated')
  holdExport.resolve(); await claiming; holdExport = undefined
  assert.equal(storage.get(keyA).receipts[0].result.sha256, zipIntegrity.sha256)
  p = createPage(); await p.onLoad(); await p.onContinue()
  assert.equal(exportsRequested, beforeReopenClaim); assert.equal(p.data.nextPart, 1)

  // A timed-out date-range request resumes with the same options after opening the page again.
  storage.clear(); files.clear(); p = createPage(); await p.onLoad()
  legacyCloud = true
  const beforeLegacyDateStart = starts
  await p.onToggleDateMode()
  assert.equal(p.data.dateMode, false)
  assert.match(p.data.error, /升级云函数/)
  await p.onStart()
  assert.equal(starts, beforeLegacyDateStart)
  legacyCloud = false
  await p.onToggleDateMode()
  p.onDateFrom(dateChange('2024-01-01', p.data.dateRevision))
  p.onDateTo(dateChange('2024-01-31', p.data.dateRevision))
  holdStart = {}
  const startingRange = p.onStart(); await tick()
  const dateRequest = structuredClone(lastStart)
  const chosenRange = { from: '2024-01-01', to: '2024-01-31' }
  assert.deepEqual(dateRequest.dateRange, chosenRange)
  assert.equal(p.data.working, true)
  p.onDateTo(dateChange('2024-02-01', p.data.dateRevision))
  assert.equal(p.data.dateTo, chosenRange.to)
  holdStart.reject(new Error('synthetic timeout')); await startingRange; holdStart = undefined
  p.onUnload(); p = createPage(); await p.onLoad()
  assert.equal(p.data.dateMode, true)
  assert.equal(p.data.dateFrom, chosenRange.from)
  assert.equal(p.data.dateTo, chosenRange.to)
  await p.onStart()
  assert.match(p.data.error, /升级云函数/)
  assert.equal(storage.get(keyA).info, undefined)
  nextSnapshot = { ...info, dateRange: chosenRange }
  await p.onStart()
  assert.deepEqual(structuredClone(lastStart), dateRequest)
  assert.deepEqual(storage.get(keyA).info.dateRange, chosenRange)
  console.log('PASS: old cloud cannot open date mode or widen the range, and retries keep the date and request ID')

  storage.clear(); files.clear(); p.onUnload(); p = createPage(); await p.onLoad()
  const batchOne = { ...info, parts: 1, batch: 1, batches: 2, batchId: '1'.repeat(24) }
  const batchTwo = { ...batchOne, batch: 2, batchId: '2'.repeat(24) }
  nextSnapshot = batchOne
  batchName = `${batchOne.batchId}-`
  const beforePlanned = downloads
  await p.onStart()
  assert.equal(lastStart.splitBatches, true)
  assert.equal(p.data.info.batch, 1); assert.equal(p.data.info.batches, 2)
  assert.equal(downloads, beforePlanned)
  assert.equal(actionVisible(p, 'onContinue'), true)
  assert.equal(actionVisible(p, 'onClaimNextBatch'), false)
  p.onUnload(); p = createPage(); await p.onLoad(); await p.onContinue()
  assert.equal(lastExport.batch, 1)
  assert.equal(actionVisible(p, 'onClaimNextBatch'), true)
  assert.equal(actionVisible(p, 'onStartNewBatch'), false)
  legacyCloud = true
  await p.onClaimNextBatch()
  assert.match(p.data.error, /升级云函数/)
  assert.equal(storage.get(keyA).info.batch, 1)
  legacyCloud = false
  let batchClaims = 0
  claimBatch = payload => {
    assert.equal(payload.snapshotFileID, batchOne.snapshotFileID)
    assert.equal(payload.batch, 2)
    if (++batchClaims === 1) throw new Error('synthetic batch reply lost')
    return batchTwo
  }
  await p.onClaimNextBatch(); assert.match(p.data.error, /reply lost/)
  assert.equal(storage.get(keyA).info.batch, 1)
  p.onUnload(); p = createPage(); await p.onLoad()
  await p.onClaimNextBatch()
  assert.equal(batchClaims, 2)
  assert.equal(storage.get(keyA).info.batch, 2)
  assert.equal(downloads, beforePlanned + 1)
  assert.equal(p.data.packages.length, 0)
  p.onUnload(); p = createPage(); await p.onLoad()
  // A response from the wrong batch must not replace or advance this selection.
  await p.onContinue(); assert.match(p.data.error, /回执无效/)
  assert.equal(p.data.nextPart, 0)
  batchName = `${batchTwo.batchId}-`
  await p.onContinue()
  assert.equal(lastExport.batch, 2)
  assert.equal(actionVisible(p, 'onStartNewBatch'), true)
  assert.equal(p.data.localPackages.length, 2)
  assert.equal(new Set(Array.from(p.data.localPackages, item => item.batch)).size, 2)
  nextSnapshot = claimBatch = undefined
  batchName = ''

  // Keep the original until a complete replacement also passes local SHA-256.
  p.onUnload(); storage.clear(); files.clear(); p = createPage(); await p.onLoad()
  const mediaBackup = { ...info, parts: 1, generateUntil: BackupDate.now() + 86400000,
    migration: { textOnly: 0, preview: 1, excluded: [] } }
  nextSnapshot = mediaBackup
  const receipt = (fileID, missing) => ({ ...zipIntegrity, missing, expiresAt: BackupDate.now() + 86400000,
    fileID, name: 'Ours-2026-01-01-1.zip', url: 'https://example.invalid/zip' })
  const initial = receipt('cloud://missing-media', 1)
  exportAtBoundary = () => initial
  const beforePreview = downloads
  await p.onStart()
  assert.equal(downloads, beforePreview)
  await p.onContinue()
  const incompleteVolume = p.data.packages[0]
  const incompletePath = incompleteVolume.path
  const originalZipName = incompletePath.split('/').pop()
  const assertOriginalVolume = () => {
    assert(files.has(originalZipName))
    assert.deepEqual(storage.get(keyA).packages[0], incompleteVolume)
    assert.equal(p.data.localPackages.find(item => item.path === incompletePath).exportBlock, '')
  }
  assert.equal(p.data.canFillMedia, true)
  const fillEvent = { currentTarget: { dataset: { part: 0 } } }
  exportAtBoundary = payload => {
    assert.equal(payload.replaceFileID, initial.fileID)
    return receipt('cloud://still-missing', 1)
  }
  await p.onFillMedia(fillEvent)
  assert.match(p.data.error, /仍缺少/)
  assert.equal(p.data.packages[0].path, incompletePath)
  assertOriginalVolume()
  const attempts = exportsRequested
  await p.onFillMedia(fillEvent)
  assert.equal(exportsRequested, attempts)
  const oldClock = clock
  clock = BackupDate.now() + 60000
  exportAtBoundary = payload => {
    assert.equal(payload.replaceFileID, 'cloud://still-missing')
    return receipt('cloud://complete-media', 0)
  }
  renameError = new Error('synthetic replacement write failed')
  await p.onFillMedia(fillEvent)
  assert.match(p.data.error, /replacement write failed/)
  assertOriginalVolume()
  assert.deepEqual([...files], [originalZipName])
  renameError = undefined
  p.onUnload(); p = createPage(); await p.onLoad()
  assertOriginalVolume()
  const claimsAfterFailedWrite = exportsRequested
  verificationUnavailable = true
  await p.onFillMedia(fillEvent)
  assert.equal(exportsRequested, claimsAfterFailedWrite)
  assertOriginalVolume()
  assert.equal(storage.get(keyA).repairPending.missing, 0)
  p.onUnload(); p = createPage(); await p.onLoad()
  assertOriginalVolume()
  assert.equal(p.data.waitingForVerification, true)
  verificationUnavailable = false
  await p.onRetryProgress()
  assert.equal(p.data.packages[0].missing, 0)
  assert.equal(p.data.packages[0].part, incompleteVolume.part)
  assert.equal(p.data.packages[0].name, incompleteVolume.name)
  assert.notEqual(p.data.packages[0].path, incompletePath)
  assert(files.has(originalZipName))
  assert.equal(p.data.nextPart, 1)
  assert.equal(p.data.canFillMedia, false)
  assert.equal(storage.get(keyA).repairPending, undefined)
  assert.equal(p.data.localPackages.find(item => item.path === incompletePath).exportBlock, 'replaced')
  clock = oldClock
  nextSnapshot = exportAtBoundary = undefined
  console.log('PASS: media replacement retains the original after incomplete results and write failure, then confirms the same part after restart and SHA-256 verification')
  p.onUnload()
  console.log('PASS: split batches are shown before download; lost batch claims recover after reopening and keep previous ZIPs')

  const indivisibleReason = '单条回忆及其互动和附件无法拆分：超过网页版每批 128 卷上限。请检查该记录的附件，或改选其他日期范围。'
  const archiveRecovery = [], recoveredArchiveViews = []
  for (const reentry of ['reopen', 'foreground']) {
    storage.clear(); files.clear()
    const retainedZip = '123-Ours-2026-01-01-1.zip'
    files.add(retainedZip)
    p = createPage(); await p.onLoad()
    const dateRange = reentry === 'reopen' ? chosenRange : undefined
    if (dateRange) {
      await p.onToggleDateMode()
      p.onDateFrom(dateChange(dateRange.from, p.data.dateRevision))
      p.onDateTo(dateChange(dateRange.to, p.data.dateRevision))
    }
    holdStart = {}
    const failedPlan = p.onStart(); await tick()
    const splitRequestId = lastStart.requestId
    assert.equal(lastStart.splitBatches, true)
    assert.deepEqual(structuredClone(lastStart.dateRange), dateRange)
    holdStart.reject(new Error(indivisibleReason)); await failedPlan; holdStart = undefined
    assert.equal(actionVisible(p, 'onStartArchiveOnly'), true)
    assert.equal(p.data.error, indivisibleReason)
    const beforeReentry = starts
    p.onHide()
    if (reentry === 'reopen') {
      p.onUnload(); p = createPage(); await p.onLoad()
    } else await p.onShow()
    assert.equal(starts, beforeReentry)
    assert.equal(storage.get(keyA).requestId, splitRequestId)
    assert.equal(p.data.dateMode, !!dateRange)
    assert.equal(p.data.dateFrom, dateRange?.from ?? '')
    assert.equal(p.data.dateTo, dateRange?.to ?? '')
    assert.deepEqual([...files], [retainedZip])
    assert.equal(p.data.localPackages[0].path, `/data/${retainedZip}`)
    const entry = actionVisible(p, 'onStartArchiveOnly')
    const reason = p.data.error === indivisibleReason
    recoveredArchiveViews.push(structuredClone(p.data))
    if (entry && reentry === 'reopen') {
      const original = storage.get(keyA)
      for (const replacement of [
        { requestId: 'different-pending-request', dateRange },
        { requestId: splitRequestId, dateRange: { ...dateRange, to: '2024-02-01' } },
      ]) {
        storage.set(keyA, replacement)
        await p.onStartArchiveOnly()
        assert.equal(starts, beforeReentry, 'a stale option must not switch a different request or date range')
        assert.deepEqual(storage.get(keyA), replacement)
        assert.deepEqual([...files], [retainedZip])
        storage.set(keyA, original)
        await p.onShow()
        assert.equal(actionVisible(p, 'onStartArchiveOnly'), true)
      }
    }
    holdStart = {}
    const pendingArchive = entry && p.onStartArchiveOnly(); await tick()
    archiveRecovery.push({ reentry, entry, reason, requests: starts - beforeReentry })
    if (!entry) { holdStart = undefined; p.onUnload(); continue }
    const archiveRequestId = lastStart.requestId
    assert.notEqual(archiveRequestId, splitRequestId)
    assert.equal(lastStart.splitBatches, false)
    assert.deepEqual(structuredClone(lastStart.dateRange), dateRange)
    holdStart.reject(new Error('synthetic archive reply lost')); await pendingArchive; holdStart = undefined
    p.onUnload(); p = createPage(); await p.onLoad()
    assert.equal(actionVisible(p, 'onStartArchiveOnly'), false)
    assert.equal(p.data.error, '')
    nextSnapshot = { ...info, dateRange }
    await p.onStart()
    assert.equal(lastStart.requestId, archiveRequestId)
    assert.equal(lastStart.splitBatches, false)
    assert.deepEqual(structuredClone(lastStart.dateRange), dateRange)
    assert.equal(p.data.info.archiveOnly, true)
    assert.equal(p.data.nextPart, 0)
    await p.onContinue()
    assert.equal(p.data.nextPart, 1)
    assert.ok(files.has(retainedZip))
    nextSnapshot = undefined
    p.onUnload()
  }
  console.log('Archive option recovery:', JSON.stringify(archiveRecovery))
  assert.deepEqual(archiveRecovery, ['reopen', 'foreground'].map(reentry => ({ reentry, entry: true, reason: true, requests: 1 })))
  console.log('PASS: an indivisible web backup can still be downloaded using the recoverable archive-only request')

  for (const replaceRequest of [false, true]) {
    storage.clear(); files.clear(); p = createPage(); await p.onLoad()
    holdStart = {}
    const failedAfterExit = p.onStart(); await tick()
    const original = storage.get(keyA)
    const replacement = { requestId: 'different-pending-request' }
    p.onUnload(); p.setData = () => assert.fail('late split failure updated the unloaded page')
    if (replaceRequest) storage.set(keyA, replacement)
    holdStart.reject(new Error(indivisibleReason)); await failedAfterExit; holdStart = undefined
    p = createPage(); await p.onLoad()
    assert.deepEqual(storage.get(keyA), replaceRequest ? replacement : { ...original, archiveFallbackReason: indivisibleReason })
    assert.equal(actionVisible(p, 'onStartArchiveOnly'), !replaceRequest)
    assert.equal(p.data.error, replaceRequest ? '' : indivisibleReason)
    p.onUnload()
  }

  // Missing confirmation is recovered by part number and a replaced file stays blocked after abandoning the batch.
  storage.clear(); files.clear(); p = createPage(); await p.onLoad()
  const originalPath = `/data/${info.createdAt}-Ours-2026-01-01-1.zip`
  files.add(originalPath.split('/').pop())
  storage.set(keyA, { info, nextPart: 1, packages: [] })
  await p.onShow()
  assert.deepEqual(Array.from(p.data.missingParts), [0])
  await p.onRepair()
  assert.deepEqual(Array.from(p.data.missingParts), [])
  const replacementPath = p.data.packages[0].path
  assert.notEqual(replacementPath, originalPath)
  assert.deepEqual(storage.get('OURS_BACKUP_LOCAL_REJECTIONS_V1'), [{ path: originalPath, status: 'replaced' }])
  await answer(p.onAbandon())
  p.onUnload(); p = createPage(); await p.onLoad()
  assert.equal(p.data.localPackages.find(item => item.path === originalPath).exportBlock, 'replaced')
  assert.equal(p.data.localPackages.find(item => item.path === replacementPath).exportBlock, '')
  console.log('PASS: missing volume recovers by part and the exact replaced ZIP stays blocked after reentry and batch abandonment')

  // An unavailable digest API keeps the ZIP and its receipt for a local retry, including after reload.
  storage.clear(); files.clear(); p = createPage(); await p.onLoad()
  const beforeUnavailable = { downloads, cloudDownloads, exportsRequested }
  verificationUnavailable = true
  await p.onStart()
  const waitingJournal = storage.get(keyA)
  const waitingPath = waitingJournal.pending.path
  assert.match(p.data.error, /暂时无法校验/)
  assert.equal(p.data.waitingForVerification, true)
  assert.equal(p.data.nextPart, 0)
  assert.equal(waitingJournal.receipts[0].result.retry, undefined)
  assert.equal(cloudDownloads, beforeUnavailable.cloudDownloads)
  assert.equal(p.data.localPackages.find(item => item.path === waitingPath).exportBlock, 'unavailable')
  assert.deepEqual(storage.get('OURS_BACKUP_LOCAL_REJECTIONS_V1'), [{ path: waitingPath, status: 'unavailable' }])
  p.onUnload(); p = createPage(); await p.onLoad()
  assert.equal(p.data.waitingForVerification, true)
  assert.equal(p.data.localPackages.find(item => item.path === waitingPath).exportBlock, 'unavailable')
  await p.onRetryProgress()
  assert.equal(p.data.nextPart, 0)
  verificationUnavailable = false
  await p.onRetryProgress()
  assert.equal(p.data.waitingForVerification, false)
  assert.equal(p.data.packages[0].path, waitingPath)
  assert.equal(p.data.localPackages.find(item => item.path === waitingPath).exportBlock, '')
  assert.equal(downloads, beforeUnavailable.downloads + 1)
  assert.equal(exportsRequested, beforeUnavailable.exportsRequested + 1)
  console.log('PASS: unavailable SHA-256 persists the local ZIP and retries verification without another download or replacement')

  // HTTP 200 and matching length are insufficient. Both native download paths verify the digest.
  storage.clear(); files.clear(); p = createPage(); await p.onLoad()
  const beforeBad = renameAttempts
  badHTTP = badCloud = true; cloudError = undefined
  await p.onStart()
  assert.match(p.data.error, /内容校验失败/)
  assert.equal(renameAttempts, beforeBad)
  assert.equal(storage.get(keyA).nextPart, 0)
  const badReceipt = storage.get(keyA).receipts[0].result
  assert.equal(badReceipt.retry, 'file')
  assert.equal(badReceipt.checksumMismatch, true)
  p.onUnload(); p = createPage(); await p.onLoad()
  assert.match(p.data.error, /内容校验失败/)
  assert.equal(p.data.waitingForVerification, false)
  assert.ok([...files].every(name => !name.endsWith('.zip')))
  badHTTP = false; badCloud = false; cloudError = unavailableCloud
  await p.onContinue()
  assert.equal(lastExport.replaceFileID, badReceipt.fileID)
  assert.equal(p.data.nextPart, 1)
  console.log('PASS: confirmed SHA-256 mismatch leaves progress unconfirmed and reclaims a replacement receipt')

  // An existing pending filename with the wrong bytes, including an unverifiable old journal, cannot advance.
  for (const legacyPending of [false, true]) {
    storage.clear(); files.clear(); p = createPage()
    holdRename = {}; const request = p.onStart(); await tick()
    p.onUnload(); holdRename.run(); await request; holdRename = null
    const saved = storage.get(keyA), original = saved.pending.path.split('/').pop()
    if (legacyPending) {
      delete saved.pending.bytes; delete saved.pending.sha256
      storage.set(keyA, saved)
    } else badFiles.add(original)
    p = createPage(); await p.onLoad()
    assert.match(p.data.error, legacyPending ? /缺少校验信息/ : /内容校验失败/)
    assert.equal(p.data.nextPart, 0); assert.equal(storage.get(keyA).nextPart, 0)
    await p.onContinue()
    assert.equal(p.data.nextPart, 1)
    assert.notEqual(p.data.packages[0].path, saved.pending.path)
    assert.ok(files.has(original), 'recovery does not overwrite an existing file')
    badFiles.delete(original)
  }

  // Recovery can pass more than one occupied filename without changing the existing ZIPs.
  storage.clear(); files.clear(); p = createPage(); await p.onStart()
  const firstSaved = storage.get(keyA), canonical = firstSaved.packages[0]
  const alternate = { ...canonical, path: canonical.path.replace(/\.zip$/, '-earlier.zip') }
  const alternateName = alternate.path.split('/').pop()
  files.add(alternateName); badFiles.add(alternateName)
  storage.set(keyA, { ...firstSaved, nextPart: 0, packages: [], pending: alternate })
  const occupied = [...files], beforeAlternateRecovery = [downloads, cloudDownloads, exportsRequested]
  p = createPage(); await p.onLoad()
  assert.match(p.data.error, /内容校验失败/)
  await p.onContinue()
  assert.equal(p.data.nextPart, 1)
  assert.ok(occupied.every(name => files.has(name)))
  assert.ok(!occupied.includes(p.data.packages[0].path.split('/').pop()))
  assert.deepEqual([downloads, cloudDownloads, exportsRequested], [beforeAlternateRecovery[0] + 1, ...beforeAlternateRecovery.slice(1)])
  badFiles.delete(alternateName)

  // A stale download button can refresh the view without claiming a different volume.
  storage.clear(); files.clear(); p = createPage()
  downloadError = { errMsg: 'downloadFile:fail ENOSPC' }
  await p.onStart(); downloadError = undefined
  const stalePage = createPage(); await stalePage.onLoad()
  assert.equal(stalePage.data.nextPart, 0)
  assert.equal(actionVisible(stalePage, 'onContinue'), true)
  await p.onContinue(); assert.equal(p.data.nextPart, 1)
  const beforeStaleTap = [downloads, cloudDownloads, exportsRequested]
  await stalePage.onContinue()
  assert.equal(stalePage.data.nextPart, 1)
  assert.deepEqual([downloads, cloudDownloads, exportsRequested], beforeStaleTap)
  assert.equal(actionVisible(stalePage, 'onContinue'), true)
  await stalePage.onContinue()
  assert.equal(stalePage.data.nextPart, 2)
  assert.deepEqual([downloads, cloudDownloads, exportsRequested], [beforeStaleTap[0] + 1, beforeStaleTap[1], beforeStaleTap[2] + 1])

  // A completed rename remains exportable while progress writes fail repeatedly, including on reopen.
  storage.clear(); files.clear(); p = createPage(); holdRename = {}
  const starting = p.onStart(); await tick()
  failStorage = true; holdRename.run(); await starting; holdRename = null
  const waiting = storage.get(keyA).pending
  assert.equal(p.data.progressIssue, 'write')
  assert.match(p.data.error, /ZIP 已下载并保留/)
  assert.equal(p.data.localPackages[0].path, waiting.path)
  assert.equal(actionVisible(p, 'onRetryProgress'), true)
  assert.equal(actionVisible(p, 'onContinue'), false)
  const beforeRetry = [downloads, exportsRequested]
  p = createPage(); await p.onLoad()
  assert.equal(p.data.progressIssue, 'write')
  assert.equal(p.data.nextPart, 0)
  failStorage = false
  await p.reloadProgress()
  assert.equal(p.data.progressIssue, '')
  assert.equal(p.data.nextPart, 1)
  assert.equal(p.data.packages[0].path, waiting.path)
  assert.equal(storage.get(keyA).pending, undefined)
  assert.deepEqual([downloads, exportsRequested], beforeRetry)

  // A second page cannot sweep while a download owns the operation lock, and sweeps are bounded.
  storage.clear(); files.clear(); p = createPage(); holdDownload = {}
  const active = p.onStart(); await tick()
  const live = [...files].find(name => name.endsWith('.tmp'))
  const now = Date.now(), stale = now - 2 * 86400000
  const expiredNames = Array.from({ length: 20 }, (_, index) => `.ours-backup-${stale + index}-tok.tmp`)
  for (const name of expiredNames) {
    files.add(name); tempStats.set(name, { isFile: () => true, lastModifiedTime: Math.floor(stale / 1000) })
  }
  const stillFresh = `.ours-backup-${stale + 50}-fresh.tmp`, dir = `.ours-backup-${stale + 51}-directory.tmp`
  files.add(stillFresh); tempStats.set(stillFresh, { isFile: () => true, lastModifiedTime: now })
  files.add(dir); tempStats.set(dir, { isFile: () => false, lastModifiedTime: stale })
  const otherTemp = 'other.tmp', legacyZIP = '123-Ours-2026-01-01-1.zip'
  files.add(otherTemp); files.add(legacyZIP); undeletableTemps.add(expiredNames[0])
  const secondPage = createPage(); await secondPage.onShow()
  assert.equal(tempRemovals.length, 0)
  assert.ok(files.has(live))
  holdDownload.run(); await active; holdDownload = null; await tick()
  assert.equal(tempRemovals.length, 16)
  assert.ok(files.has(expiredNames[0])); assert.ok(files.has(expiredNames[19]))
  await secondPage.onShow()
  assert.equal(expiredNames.filter(name => files.has(name)).length, 1)
  undeletableTemps.clear(); await secondPage.onShow()
  assert.equal(expiredNames.filter(name => files.has(name)).length, 0)
  for (const name of [stillFresh, dir, otherTemp, legacyZIP]) assert.ok(files.has(name), name)

  // A large volume remains retryable through the cloud route and can retain a stable new-style name.
  storage.clear(); files.clear(); files.add(legacyZIP); p = createPage()
  zipIntegrity.bytes = 210 * 1024 ** 2
  batchName = `${'a'.repeat(24)}-`
  const beforeLarge = [downloads, cloudDownloads]
  cloudError = unavailableCloud
  await p.onStart()
  assert.match(p.data.error, /大卷下载失败（210.0 MiB）/)
  assert.deepEqual([downloads, cloudDownloads], [beforeLarge[0], beforeLarge[1] + 1])
  cloudError = null
  await p.onContinue()
  const currentVolume = p.data.packages[0]
  assert.equal(currentVolume.name, `Ours-2026-01-01-${batchName}1.zip`)
  assert.equal(p.data.localPackages.length, 2)
  assert.equal(downloads, beforeLarge[0])

  // Share preflight selects only supported APIs. A native size refusal preserves the ZIP and exposes the desktop action.
  const diskSaves = []
  let shareEnabled = false
  wx.canIUse = name => name !== 'shareFileMessage' || shareEnabled
  wx.getDeviceInfo = () => ({ platform: 'mac' })
  wx.saveFileToDisk = options => diskSaves.push(options)
  await p.onShow()
  assert.equal(p.data.chatExportAvailable, false)
  assert.equal(p.data.desktopExportAvailable, true)
  const currentEvent = packageEvent(currentVolume.path)
  p.onSaveToDisk(currentEvent)
  assert.equal(diskSaves[0].filePath, currentVolume.path)
  assert.equal(p.data.exportPath, currentVolume.path)
  assert.match(p.data.exportStatus, /等待微信保存结果/)
  diskSaves[0].success()
  assert.equal(p.data.exportStatus, '已保存到电脑。请在保存时选择的位置查找。')
  shareEnabled = true; await p.onShow()
  p.onSave(currentEvent)
  assert.equal(shares.at(-1).fileName, currentVolume.name)
  shares.at(-1).fail({ errMsg: 'shareFileMessage:fail file too large' })
  assert.match(p.data.exportError, /限制了此文件的大小.*210.0 MiB.*保存到电脑/)
  assert.ok(files.has(currentVolume.path.split('/').pop()))
  p.onSaveToDisk(currentEvent); diskSaves[1].fail({ errMsg: 'saveFileToDisk:fail user cancel' })
  assert.equal(p.data.exportError, '')
  assert.match(p.data.exportStatus, /已取消导出，文件仍在本机/)
  p.onSave(currentEvent); shares.at(-1).success()
  assert.equal(p.data.exportStatus, '微信已反馈发送成功，请确认聊天中的文件已保存。')
  const beforeCleanup = unlinks
  const cleanup = p.onDeleteLocal(currentEvent)
  assert.match(modal.content, /请确认已在聊天或其他位置妥善保存此包，或确定无需保留/)
  assert.equal(unlinks, beforeCleanup)
  await answer(cleanup, false)
  assert.equal(unlinks, beforeCleanup)
  assert.ok(files.has(currentVolume.path.split('/').pop()))
  wx.getDeviceInfo = () => ({ platform: 'ios' }); shareEnabled = false; await p.onShow()
  assert.equal(p.data.desktopExportAvailable, false)
  assert.equal(p.data.chatExportAvailable, false)
  p.onSaveLocal(packageEvent(`/data/${legacyZIP}`))
  assert.match(p.data.exportError, /ZIP 已保留/)
  assert.equal(diskSaves.length, 2)

  // Starting another batch takes one action, keeps both prior ZIPs, and retains lookup by batch and volume.
  storage.clear(); files.clear(); batchName = ''; p = createPage(); await p.onLoad(); await p.onStart(); await p.onContinue()
  assert.equal(actionVisible(p, 'onStartNewBatch'), true)
  assert.equal(actionVisible(p, 'onAbandon'), false)
  const oldPaths = Array.from(p.data.packages, item => item.path)
  const beforeReloadReads = directoryReads
  await p.onShow()
  assert.equal(directoryReads - beforeReloadReads, 1, 'restore and local history share a single directory read')
  const originalFiles = [...files]
  const previousBatch = structuredClone(storage.get(keyA))
  failStorage = true; await p.onStartNewBatch(); failStorage = false
  assert.deepEqual(storage.get(keyA), previousBatch)
  assert.deepEqual([...files], originalFiles)
  assert.equal(p.data.batchComplete, true)
  const beforeNewStart = starts, beforeNewUnlinks = unlinks
  let scroll
  wx.pageScrollTo = options => { scroll = options }
  p.onFindLocal()
  assert.equal(scroll.selector, '#local-backups')
  assert.match(template, /id="local-backups"/)
  const newer = { ...info, snapshotFileID: 'cloud://new-batch', createdAt: info.createdAt + 500 }
  nextSnapshot = newer; modal = null
  await p.onStartNewBatch()
  assert.equal(modal, null)
  assert.equal(starts, beforeNewStart + 1)
  assert.equal(unlinks, beforeNewUnlinks)
  assert.equal(p.data.info.snapshotFileID, newer.snapshotFileID)
  assert.equal(p.data.nextPart, 1)
  assert.equal(actionVisible(p, 'onStartNewBatch'), false)
  assert.deepEqual(Array.from(p.data.localPackages, item => item.volume), [1, 1, 2])
  for (const path of oldPaths) assert.ok(p.data.localPackages.some(item => item.path === path))
  const [newLabel, oldLabel, secondOldLabel] = Array.from(p.data.localPackages, item => item.batch)
  assert.equal(oldLabel, secondOldLabel)
  assert.notEqual(newLabel, oldLabel, 'two batches created in the same second need distinct labels')
  assert.equal(newLabel.slice(0, 19), oldLabel.slice(0, 19))
  nextSnapshot = undefined

  // A ZIP removed while the page is open must disappear from both export lists when tapped.
  const missingPath = oldPaths[0]
  const missingName = missingPath.split('/').pop()
  storage.set(keyA, previousBatch)
  wx.getDeviceInfo = () => ({ platform: 'mac' })
  shareEnabled = true
  for (const handler of ['onSave', 'onSaveLocal', 'onSaveToDisk']) {
    files.add(missingName)
    await p.onShow()
    assert.ok(p.data.packages.some(item => item.path === missingPath))
    assert.ok(p.data.localPackages.some(item => item.path === missingPath))
    files.delete(missingName)
    const before = [shares.length, diskSaves.length]
    await p[handler](packageEvent(missingPath))
    assert.deepEqual([shares.length, diskSaves.length], before, handler)
    assert.equal(p.data.exportStatus, '')
    assert.match(toasts.pop(), /备份包不可用/)
    assert.ok(!p.data.packages.some(item => item.path === missingPath))
    assert.ok(!p.data.localPackages.some(item => item.path === missingPath))
    assert.equal(actionVisible(p, 'onRepair'), true)
    assert.deepEqual(storage.get(keyA), previousBatch)
  }
  files.add(missingName)

  // A directory occupying a ZIP path is neither exportable nor a saved volume.
  await p.onShow()
  tempStats.set(missingName, { isFile: () => false })
  const beforeNonFile = [shares.length, diskSaves.length, unlinks]
  await p.onSaveToDisk(packageEvent(missingPath))
  assert.match(toasts.pop(), /备份包不可用/)
  assert.equal(p.data.packages.some(item => item.path === missingPath), false)
  assert.equal(p.data.localPackages.some(item => item.path === missingPath), false)
  assert.equal(actionVisible(p, 'onRepair'), true)
  assert.deepEqual([shares.length, diskSaves.length, unlinks], beforeNonFile)
  assert.ok(files.has(missingName))
  assert.deepEqual(storage.get(keyA), previousBatch)
  tempStats.delete(missingName)

  // Revalidation catches a missing ZIP before starting even if the completion button was visible.
  storage.set(keyA, previousBatch)
  await p.onShow()
  assert.equal(actionVisible(p, 'onStartNewBatch'), true)
  files.delete(oldPaths[0].split('/').pop())
  const beforeStaleStart = starts
  await p.onStartNewBatch()
  assert.equal(starts, beforeStaleStart)
  assert.equal(actionVisible(p, 'onRepair'), true)

  // A return to this page during a transfer must reload the new space once the old transfer settles.
  zipIntegrity.bytes = 128
  storage.clear(); files.clear(); p = createPage(); await p.onLoad(); await p.onStart()
  const nextSpaceKey = 'OURS_BACKUP_PROGRESS_V1:other:a'
  const nextSpaceInfo = { ...info, snapshotFileID: 'cloud://other-space', createdAt: info.createdAt + 2000 }
  storage.set(nextSpaceKey, { info: nextSpaceInfo, nextPart: 0, packages: [] })
  holdDownload = {}; const previousSpaceDownload = p.onContinue(); await tick()
  switchSession('a', 'other')
  await p.onShow(); await p.onShow()
  holdDownload.run(); await previousSpaceDownload; holdDownload = null
  await tick()
  assert.equal(p.data.info.snapshotFileID, 'cloud://other-space', 'Foreground left the previous space’s snapshot on screen')
  assert.equal(p.data.nextPart, 0)
  assert.equal(p.data.error, '')
  assert.equal(storage.get(keyA).nextPart, 1)
  assert.equal(storage.get(nextSpaceKey).nextPart, 0)

  holdDownload = {}; const signingOut = p.onContinue(); await tick()
  missingSession = true
  await p.onShow()
  holdDownload.run(); await signingOut; holdDownload = null
  await tick()
  assert.equal(p.data.progressOwner, '')
  assert.equal(p.data.info, null)
  assert.equal(p.data.nextPart, 0)
  assert.equal(p.data.progressIssue, 'read')
  assert.equal(storage.get(nextSpaceKey).nextPart, 0)
  missingSession = false
  switchSession('a', 'space')

  // Returning to the same storage key does not make the old session's rename callback current.
  storage.clear(); files.clear(); p = createPage(); await p.onLoad(); await p.onStart()
  const firstVolumePath = p.data.packages[0].path
  holdDownload = {}; holdRename = {}
  const finishingBatch = p.onContinue(); await tick()
  const staleTransfer = holdDownload
  staleTransfer.emit({ progress: 42 })
  staleTransfer.run(); await tick()
  const journal = storage.get(keyA).pending
  const beforeRecovery = [downloads, exportsRequested, renameAttempts, unlinks]
  p.onHide()
  switchSession('a', 'other'); switchSession('a', 'space')
  await p.onShow(); await p.onShow()
  staleTransfer.emit({ progress: 99 })
  assert.match(p.data.hint, /保存备份 2\/2/)
  holdRename.run(); await finishingBatch; await tick()
  holdDownload = holdRename = null
  assert.equal(p.data.nextPart, 2, 'Foreground must recover the journal even after returning to the same storage key')
  assert.equal(p.data.batchComplete, true)
  assert.equal(p.data.error, '')
  assert.equal(storage.get(keyA).pending, undefined)
  assert.deepEqual(Array.from(p.data.packages, item => item.path), [firstVolumePath, journal.path])
  assert.deepEqual(files, new Set([firstVolumePath, journal.path].map(path => path.split('/').pop())))
  assert.deepEqual([downloads, exportsRequested, renameAttempts, unlinks], beforeRecovery)

  // Intra-volume progress stays visible across onShow and stops at the next download phase.
  storage.clear(); files.clear(); p = createPage(); await p.onLoad()
  holdDownload = {}; holdRename = {}
  clock = Date.now()
  const progressUpdates = []
  const applyProgressUpdate = p.setData
  p.setData = patch => {
    if (patch.hint?.endsWith('%')) progressUpdates.push(patch.hint.match(/\d+%$/)[0])
    applyProgressUpdate(patch)
  }
  const firstTransfer = p.onStart(); await tick()
  holdDownload.emit({ progress: 38 })
  await p.onShow()
  assert.match(p.data.hint, /下载备份 1\/2.*38%/)
  clock += 249
  for (let progress = 39; progress <= 98; progress++) holdDownload.emit({ progress })
  holdDownload.emit({ progress: 30 })
  clock++
  holdDownload.emit({ progress: 97 })
  holdDownload.emit({ progress: 99 })
  holdDownload.emit({ progress: 100 })
  holdDownload.emit({ progress: 100 })
  assert.deepEqual(progressUpdates, ['38%', '99%', '100%'])
  assert.match(p.data.hint, /100%/)
  clock = undefined
  assert.equal(p.data.nextPart, 0)
  holdDownload.run(); await tick()
  assert.equal(holdDownload.detached, true)
  assert.match(p.data.hint, /保存备份 1\/2/)
  holdDownload.emit({ progress: 99 })
  assert.match(p.data.hint, /保存备份 1\/2/)
  assert.equal(p.data.nextPart, 0)
  holdRename.run(); await firstTransfer
  assert.equal(p.data.nextPart, 1)
  assert.equal(p.data.hint, '')

  holdDownload = {}; holdRename = null; holdCloudDownload = {}; downloadStatus = 403
  cloudError = unavailableCloud
  const secondVolume = p.onContinue(); await tick()
  holdDownload.emit({ progress: 25 })
  assert.match(p.data.hint, /下载备份 2\/2.*25%/)
  holdDownload.run(); await tick()
  assert.equal(holdDownload.detached, true)
  assert.match(p.data.hint, /通过云存储下载备份 2\/2/)
  holdDownload.emit({ progress: 100 })
  assert.doesNotMatch(p.data.hint, /%/)
  await p.onShow()
  holdCloudDownload.run(); await secondVolume
  assert.equal(p.data.hint, '')
  assert.equal(p.data.nextPart, 1)
  assert.match(p.data.error, /cloud download failed/)
  holdDownload = holdCloudDownload = null; downloadStatus = 200

  storage.clear(); files.clear(); timers.clear()
  clock = Date.now()
  const generateUntil = clock + 61_000
  storage.set(keyA, { info: { ...info, generateUntil }, nextPart: 0, packages: [] })
  const beforeCountdown = [downloads, exportsRequested]
  p = createPage(); await p.onLoad()
  assert.match(template, /wx:if="{{generationStatus}}"[^>]*>{{generationStatus}}/)
  assert.match(p.data.generationStatus, /还可生成新卷约 1 分钟/)
  assert.equal(timers.size, 1)
  const [id, update] = timers.entries().next().value
  assert.equal(update.at, clock + 1001)
  clock = update.at; timers.delete(id); update.callback()
  assert.match(p.data.generationStatus, /还可生成新卷不足 1 分钟/)
  assert.equal(timers.size, 1)
  p.onHide(); assert.equal(timers.size, 0)
  clock = generateUntil - 500
  await p.onShow()
  const [expiryId, expiry] = timers.entries().next().value
  assert.equal(expiry.at, generateUntil)
  clock = expiry.at; timers.delete(expiryId); expiry.callback()
  assert.match(p.data.generationStatus, /已过期.*仍可尝试领取/)
  p.onHide(); await p.onShow()
  assert.match(p.data.generationStatus, /已过期.*仍可尝试领取/)
  assert.equal(actionVisible(p, 'onContinue'), true)
  assert.equal(timers.size, 0)
  assert.deepEqual([downloads, exportsRequested], beforeCountdown)
  clock = generateUntil - 10_000
  await p.onContinue(); await p.onContinue()
  assert.equal(p.data.batchComplete, true)
  assert.equal(p.data.generationStatus, '')
  for (const legacyFields of [{}, { generateUntil: null }, { generateUntil: 'unknown' }]) {
    storage.set(keyA, { info: { ...info, createdAt: clock, ...legacyFields }, nextPart: 0, packages: [] })
    await p.onShow(); assert.match(p.data.generationStatus, /24 小时/)
    assert.equal(timers.size, 1)
  }
  p.onUnload(); assert.equal(timers.size, 0)

  // The server can return an existing ZIP after the snapshot deadline but cannot build a new one.
  // Keep server and device clocks separate to exercise an authoritative rejection during a countdown.
  const day = 86_400_000
  const boundaryInfo = { ...info, createdAt: generateUntil - day - 1, generateUntil }
  const oldZip = {
    ...zipIntegrity, fileID: 'cloud://old-zip', url: 'https://example.invalid/old-zip',
    name: 'Ours-2026-01-01-1.zip', missing: 0, expiresAt: generateUntil + 60_000,
  }
  let serverClock = generateUntil - 1
  exportAtBoundary = ({ part }) => {
    if (part === 0 && serverClock < oldZip.expiresAt) return oldZip
    if (serverClock >= boundaryInfo.generateUntil) throw new Error('备份快照已过期，无法生成新卷')
    assert.fail('the scenario should never request a new build before expiry')
  }
  files.clear()
  const savedBoundary = { info: boundaryInfo, nextPart: 0, packages: [] }
  storage.set(keyA, savedBoundary)
  clock = serverClock
  p = createPage(); await p.onLoad()
  assert.match(p.data.generationStatus, /不足 1 分钟/)
  p.onHide(); assert.equal(timers.size, 0)
  clock = serverClock = generateUntil
  const beforeResume = [downloads, exportsRequested, starts]
  await p.onShow()
  assert.deepEqual([downloads, exportsRequested, starts], beforeResume)
  assert.equal(timers.size, 0)
  assert.equal(actionVisible(p, 'onContinue'), true)
  await p.onContinue()
  assert.equal(lastUrl, oldZip.url)
  assert.equal(p.data.nextPart, 1)
  const oldPath = p.data.packages[0].path
  const beforeReject = [downloads, unlinks]
  // A slow device can still show a countdown when the server has already stopped generation.
  p.onHide(); clock = generateUntil - 500; await p.onShow()
  assert.match(p.data.generationStatus, /还可生成/)
  await p.onContinue()
  assert.match(p.data.error, /无法生成新卷/)
  assert.match(p.data.generationStatus, /已过期.*无法生成新卷.*已生成/)
  assert.equal(timers.size, 0)
  assert.equal(p.data.nextPart, 1)
  assert.deepEqual([downloads, unlinks], beforeReject)
  assert.ok(files.has(oldPath.split('/').pop()))
  p.onHide(); await p.onShow()
  assert.match(p.data.generationStatus, /已过期/)
  const receipts = storage.get(keyA).receipts
  storage.set(keyA, { ...savedBoundary, info: { ...boundaryInfo, snapshotFileID: 'cloud://new-snapshot', createdAt: clock, generateUntil: clock + day } })
  await p.onShow()
  assert.match(p.data.generationStatus, /还可生成新卷约 24 小时/)
  p.onUnload(); assert.equal(timers.size, 0)

  // The saved ZIP receipt and snapshot deadline expire independently, with an exclusive end.
  storage.set(keyA, { ...savedBoundary, receipts })
  clock = serverClock = oldZip.expiresAt
  p = createPage(); await p.onLoad()
  const beforeExpiredReceipt = exportsRequested
  await p.onContinue()
  assert.equal(exportsRequested, beforeExpiredReceipt + 1)
  assert.deepEqual([downloads, unlinks], beforeReject)
  assert.match(p.data.error, /无法生成新卷/)
  assert.equal(p.data.nextPart, 0)
  assert.ok(files.has(oldPath.split('/').pop()))
  p.onUnload()
  exportAtBoundary = undefined
  clock = undefined

  // Repeated failures are throttled across app reentry, even when the server replaces the volume.
  delete wx.shareFileMessage
  wx.getDeviceInfo = () => ({ platform: 'windows' })
  for (const statusCode of [404, 410, 403, 503, undefined]) {
    storage.clear(); files.clear(); files.add(legacyZIP)
    const legacyThrottle = statusCode === 410
    clock = Date.now()
    omitUrl = false
    downloadStatus = 403
    downloadError = statusCode ? undefined : { errMsg: 'downloadFile:fail network offline' }
    cloudError = statusCode ? undefined : { errMsg: 'cloud.downloadFile:fail network offline' }
    cloudDownloadResult = statusCode ? { statusCode } : undefined
    let servedFileID
    const claims = []
    exportAtBoundary = payload => {
      assert.equal(payload.coupleId, space)
      assert.equal(payload.snapshotFileID, info.snapshotFileID)
      assert.equal(payload.part, 0)
      claims.push(payload.replaceFileID)
      if (!servedFileID || payload.replaceFileID === servedFileID) servedFileID = `cloud://zip-${exportsRequested}`
      return {
        ...zipIntegrity, expiresAt: clock + 86400000, fileID: servedFileID,
        url: `https://example.invalid/${servedFileID.slice('cloud://'.length)}`,
        name: 'Ours-2026-01-01-1.zip', missing: 0,
      }
    }
    p = createPage(); await p.onLoad()
    const beforeFailure = [exportsRequested, renameAttempts, unlinks]
    const beforeSave = diskSaves.length
    await p.onStart()
    const failedFileID = lastFileID
    const receipt = () => storage.get(keyA).receipts[0].result
    const expectedError = statusCode ? new RegExp(`云存储下载失败.*${statusCode}`) : /network offline/
    const recovery = [404, 410].includes(statusCode) ? 'file' : statusCode ? 'url' : undefined
    assert.equal(receipt().retry, recovery)
    assert.match(p.data.error, expectedError)
    assert.equal(p.data.hint, '')
    assert.equal(p.data.nextPart, 0)
    assert.deepEqual([exportsRequested, renameAttempts, unlinks], [beforeFailure[0] + 1, ...beforeFailure.slice(1)])
    assert.deepEqual([...files], [legacyZIP])
    assert.equal(actionVisible(p, 'onSaveLocal'), false)
    assert.equal(actionVisible(p, 'onSaveToDisk'), true)
    p.onSaveToDisk(packageEvent(`/data/${legacyZIP}`))
    assert.equal(diskSaves[beforeSave].filePath, `/data/${legacyZIP}`)
    diskSaves[beforeSave].fail({ errMsg: 'saveFileToDisk:fail user cancel' })
    assert.match(p.data.exportStatus, /已取消导出，文件仍在本机/)
    p.onUnload()

    const expectedClaims = recovery ? [undefined, recovery === 'file' ? failedFileID : undefined] : [undefined]
    const beforeRetries = cloudDownloads
    for (let attempt = 0; attempt < 4; attempt++) {
      p = createPage(); await p.onLoad(); await p.onShow()
      assert.deepEqual(claims, attempt === 0 ? [undefined] : expectedClaims)
      await p.onContinue()
      assert.match(p.data.error, expectedError)
      assert.equal(p.data.nextPart, 0)
      assert.deepEqual(claims, expectedClaims)
      p.onUnload()
    }
    assert.equal(cloudDownloads, beforeRetries + 4)
    assert.equal(receipt().fileID === failedFileID, recovery !== 'file')
    assert.deepEqual([renameAttempts, unlinks], beforeFailure.slice(1))
    assert.deepEqual([...files], [legacyZIP])
    const cachedFileID = receipt().fileID
    const cachedExpiry = receipt().expiresAt

    cloudDownloadResult = cloudError = downloadError = undefined
    if (recovery === 'file') {
      servedFileID = 'cloud://zip-published-elsewhere'
      cloudDownloadAtBoundary = fileID => fileID === servedFileID ? undefined : { statusCode }
      if (legacyThrottle) {
        // Older progress used a boolean and omitted retry after a failed recovery.
        receipt().attemptedRecovery = { file: true }
        delete receipt().retry
      }
      clock += 59_999
      p = createPage(); await p.onLoad(); await p.onShow(); await p.onContinue()
      assert.equal(lastFileID, cachedFileID)
      assert.match(p.data.error, expectedError)
      assert.deepEqual(claims, expectedClaims)
      assert.deepEqual([...files], [legacyZIP])
      p.onUnload()
      clock++
      assert.ok(clock < cachedExpiry)
    } else {
      downloadStatus = 200
    }
    p = createPage(); await p.onLoad(); await p.onShow()
    assert.deepEqual(claims, expectedClaims)
    await p.onContinue()
    assert.equal(p.data.nextPart, 1)
    assert.equal(p.data.error, '')
    assert.deepEqual(claims, recovery === 'file' ? [...expectedClaims, cachedFileID] : expectedClaims)
    assert.equal(receipt().fileID, recovery === 'file' ? servedFileID : cachedFileID)
    if (recovery === 'file') {
      assert.equal(lastFileID, servedFileID)
      assert.ok(receipt().expiresAt > cachedExpiry)
      cloudDownloadAtBoundary = undefined
    }
    assert.equal(receipt().attemptedRecovery, undefined)
    assert.equal(receipt().retry, undefined)
    assert.equal(storage.get(keyA).pending, undefined)
    assert.equal(renameAttempts, beforeFailure[1] + 1)
    assert.equal(p.data.packages[0].bytes, receipt().bytes)
    assert.equal(p.data.packages[0].sha256, receipt().sha256)
    const recoveredPath = p.data.packages[0].path
    p.onSaveToDisk(packageEvent(recoveredPath))
    assert.equal(diskSaves[beforeSave + 1].filePath, recoveredPath)
    diskSaves[beforeSave + 1].success({ errMsg: 'saveFileToDisk:ok' })
    assert.match(p.data.exportStatus, /保存时选择的位置/)
    assert.ok(files.has(legacyZIP) && files.has(recoveredPath.split('/').pop()))
    assert.equal(unlinks, beforeFailure[2])
    p.onUnload()
  }

  // A large volume's receipt can expire while a failed replacement is cooling down.
  for (const statusCode of [404, 410]) {
    storage.clear(); files.clear(); files.add(legacyZIP)
    clock = Date.now()
    const attemptedAt = clock
    zipIntegrity.bytes = 210 * 1024 ** 2
    const unavailableFileID = 'cloud://unavailable-large-zip'
    const recoveredFileID = 'cloud://recovered-large-zip'
    const claims = []
    const before = [downloads, cloudDownloads, renameAttempts, unlinks, removeAttempts.length]
    cloudDownloadAtBoundary = fileID => fileID === unavailableFileID ? { statusCode } : undefined
    exportAtBoundary = payload => {
      assert.equal(payload.part, 0)
      claims.push(payload.replaceFileID)
      if (claims.length === 2) throw new Error('合成领取超时')
      const initial = claims.length === 1
      return {
        ...zipIntegrity, expiresAt: clock + (initial ? 1_000 : 86_400_000),
        fileID: initial ? unavailableFileID : recoveredFileID,
        url: 'https://example.invalid/large', name: 'Ours-2026-01-01-1.zip', missing: 0,
      }
    }
    p = createPage(); await p.onLoad(); await p.onStart()
    assert.match(p.data.error, new RegExp(`大卷下载失败（210\\.0 MiB）.*${statusCode}.*云端备份卷已不可用.*再次点击`))
    assert.doesNotMatch(p.data.error, /检查网络|本地空间/)
    await p.onContinue()
    assert.match(p.data.error, /合成领取超时/)
    const saved = structuredClone(storage.get(keyA))
    assert.equal(saved.receipts[0].result.retry, 'file')
    assert.equal(saved.receipts[0].result.attemptedRecovery.file, attemptedAt)

    clock = attemptedAt + 999
    await p.onContinue()
    assert.match(p.data.error, /云端备份卷已不可用.*约 60 秒后再试重领/)
    assert.deepEqual(claims, [undefined, unavailableFileID])
    p.onUnload()

    clock = attemptedAt + 59_999
    p = createPage(); await p.onLoad(); await p.onShow()
    for (let attempt = 0; attempt < 2; attempt++) {
      await p.onContinue()
      assert.match(p.data.error, /领取回执已过期.*约 1 秒后再试重领/)
    }
    assert.equal(p.data.nextPart, 0)
    assert.equal(p.data.working, false)
    assert.equal(p.data.hint, '')
    assert.deepEqual(claims, [undefined, unavailableFileID])
    assert.deepEqual(storage.get(keyA), saved)
    assert.deepEqual([...files], [legacyZIP])
    assert.deepEqual([downloads, cloudDownloads, renameAttempts, unlinks, removeAttempts.length],
      [before[0], before[1] + 2, ...before.slice(2)])

    clock++
    await p.onContinue()
    const recovered = storage.get(keyA)
    assert.deepEqual(claims, [undefined, unavailableFileID, unavailableFileID])
    assert.equal(lastFileID, recoveredFileID)
    assert.equal(p.data.nextPart, 1)
    assert.equal(p.data.error, '')
    assert.equal(recovered.receipts[0].result.fileID, recoveredFileID)
    assert.equal(recovered.receipts[0].result.retry, undefined)
    assert.equal(recovered.receipts[0].result.attemptedRecovery, undefined)
    assert.equal(recovered.pending, undefined)
    assert.equal(p.data.packages[0].bytes, zipIntegrity.bytes)
    assert.equal(p.data.packages[0].sha256, zipIntegrity.sha256)
    assert.ok(files.has(legacyZIP) && files.has(p.data.packages[0].path.split('/').pop()))
    assert.deepEqual([downloads, cloudDownloads, renameAttempts, unlinks, removeAttempts.length],
      [before[0], before[1] + 3, before[2] + 1, ...before.slice(3)])
    p.onUnload()
    console.log(`PASS: 210 MiB cloud ${statusCode}, expired receipt stays throttled at 59,999 ms and recovers at 60,000 ms`)
  }

  // Retry through the local-list error must reconcile both views of an interrupted batch.
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ours-backup-retry-'))
  const originalFileSystem = wx.getFileSystemManager
  const originalUserDataPath = wx.env.USER_DATA_PATH
  try {
    const localDir = path.join(fixture, 'data')
    fs.mkdirSync(localDir)
    const name = 'Ours-2026-01-01-1.zip'
    const localName = `${info.createdAt}-${name}`
    const zipPath = path.join(localDir, localName)
    const fixtureContent = JSON.stringify({ fixture: 'synthetic backup volume 1' })
    fs.writeFileSync(path.join(fixture, 'records.json'), fixtureContent)
    execFileSync('zip', ['-q', zipPath, 'records.json'], { cwd: fixture })
    const bytes = fs.readFileSync(zipPath)
    const saved = { info, nextPart: 1, packages: [
      { part: 0, name, path: zipPath, missing: 0, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
    ] }
    storage.set(keyA, saved)
    wx.env.USER_DATA_PATH = localDir
    let failDirectoryRead = true
    wx.getFileSystemManager = () => ({
      readdirSync: dir => {
        if (failDirectoryRead) throw new Error('local directory temporarily unavailable')
        return fs.readdirSync(dir)
      },
      statSync: wechatStat,
    })
    const render = compileBackupTemplate(fixture)
    const control = label => nodes(render(p.data)).find(node => node.attr?.bindtap && node.children.includes(label))
    const assertNativeControl = (node, label, disabled) => {
      assert.equal(node?.tag, 'wx-button', label)
      assert.equal(node.attr.ariaLabel ?? node.children[0], label)
      assert.equal(node.attr.disabled, disabled, label)
    }
    const retryLocalList = () => {
      const label = '重读本机备份'
      const retry = control(label)
      assertNativeControl(retry, label, false)
      for (const busy of [{ working: true }, { exporting: true }]) {
        const busyRetry = nodes(render({ ...p.data, ...busy })).find(node => node.children.includes(label))
        assertNativeControl(busyRetry, label, true)
      }
      return p[retry.attr.bindtap]({ type: 'tap' })
    }
    const compatibilityText = data => nodes(render(data))
      .flatMap(node => node.children.filter(child => typeof child === 'string')).join(' ')
    for (const data of recoveredArchiveViews) {
      const archiveControl = nodes(render(data)).find(node => node.attr?.bindtap === 'onStartArchiveOnly')
      assertNativeControl(archiveControl, '仅生成留存用 ZIP', false)
      for (const error of [data.error, '网络较慢，请稍后重试']) {
        assert.equal(compatibilityText({ ...data, error }).split(indivisibleReason).length - 1, 1)
      }
    }
    const helpCopy = /全部 ZIP.*128 卷.*媒体缺失.*拒绝导入.*按日期筛选.*同一天的回忆也可拆分/
    assert.doesNotMatch(compatibilityText({ ...p.data, info: null }), helpCopy)
    const helpButton = control('备份说明')
    assert.equal(helpButton?.attr.bindtap, 'onOpenHelp')
    p[helpButton.attr.bindtap]()
    const sheet = nodes(render(p.data)).find(node => node.tag === 'wx-bottom-sheet')
    assert.equal(sheet?.attr.title, '备份与导入说明')
    assert.match(compatibilityText({ ...p.data, info: null }), helpCopy)
    const atWebLimit = compatibilityText({ ...p.data, info: { ...info, parts: 128 } })
    assert.match(atWebLimit, /领取后.*128 卷.*backup-status\.json/)
    assert.doesNotMatch(atWebLimit, /旧快照超过网页版/)
    p.onCloseHelp()
    assert.doesNotMatch(compatibilityText(p.data), helpCopy)
    const overWebLimit = compatibilityText({ ...p.data, info: { ...info, parts: 129 } })
    assert.match(overWebLimit, /旧快照超过网页版的 128 卷上限.*重新生成可拆分的备份/)
    const splitText = compatibilityText({ ...p.data, info: { ...info, batch: 2, batches: 4 }, nextPart: 0 })
    assert.match(splitText, /第 2 \/ 4 批.*还有 2 批待领取/)
    const excluded = [
      ['kind', '系统记录', 1], ['voice', '含语音', 2], ['live', '含实况照片', 3], ['count', '媒体超过 9 个', 4],
      ['size', '单个媒体超过 100 MiB', 5], ['text', '文字超过 10000 字', 6],
      ['shape', '文字或媒体引用格式无效', 7], ['empty', '没有可迁移的文字或媒体', 8],
    ].map(([key, label, count]) => ({ key, label, count }))
    const estimate = compatibilityText({ ...p.data, info: { ...info, migration: { textOnly: 9, preview: 10, excluded } } })
    assert.match(estimate, /9 条纯文字预计可迁移，10 条需在网页预览确认媒体或记录格式。ZIP 保留原始记录和可读媒体/)
    for (const { count, label } of excluded) assert.ok(estimate.includes(`预计跳过 ${count} 条 · ${label}`), label)
    console.log('PASS: compiled WXML explains ZIP compatibility, warns at 129 volumes, and shows each migration exclusion count')
    const beforeRetry = [starts, exportsRequested, downloads, cloudDownloads, renameAttempts, unlinks]
    p = createPage(); await p.onLoad()
    assert.equal(p.data.progressIssue, 'read')
    assert.equal(control('下载第 2 卷'), undefined)
    failDirectoryRead = false
    await retryLocalList()
    assert.equal(p.data.progressIssue, '')
    assert.equal(p.data.cleanupError, '')
    assert.equal(p.data.packages[0].path, zipPath)
    assert.equal(p.data.localPackages[0].path, zipPath)
    assert.equal(p.data.nextPart, 1)
    assert.equal(control('下载第 2 卷')?.attr.bindtap, 'onContinue')
    assert.equal(control('补领第 1 卷'), undefined)
    assert.equal(execFileSync('unzip', ['-p', zipPath, 'records.json'], { encoding: 'utf8' }), fixtureContent)
    assert.deepEqual(fs.readFileSync(zipPath), bytes)

    fs.renameSync(zipPath, path.join(fixture, localName))
    await p.onShow()
    assert.equal(control('补领第 1 卷')?.attr.bindtap, 'onRepair')
    failDirectoryRead = true
    await p.onShow()
    assert.equal(p.data.progressIssue, 'read')
    assert.equal(control('补领第 1 卷'), undefined)
    failDirectoryRead = false
    await retryLocalList()
    assert.equal(p.data.progressIssue, '')
    assert.equal(p.data.cleanupError, '')
    assert.deepEqual(Array.from(p.data.missingParts), [0])
    assert.equal(p.data.localPackages.length, 0)
    assert.equal(p.data.packages.length, 0)
    assert.equal(control('补领第 1 卷')?.attr.bindtap, 'onRepair')
    assert.equal(control('下载第 2 卷'), undefined)
    const abandon = control('放弃进度并重新开始')
    assert.equal(abandon?.attr.bindtap, 'onAbandon')
    modal = null
    const pendingCancel = p[abandon.attr.bindtap]()
    assert.equal(modal?.title, '放弃本次备份进度？')
    assert.notEqual(modal.showCancel, false)
    await answer(pendingCancel, false)
    assert.equal(control('补领第 1 卷')?.attr.bindtap, 'onRepair')
    assert.deepEqual(storage.get(keyA), saved)
    assert.deepEqual([starts, exportsRequested, downloads, cloudDownloads, renameAttempts, unlinks], beforeRetry)
    verifyBackupLayout(render, fixture, p.data)
    p.onUnload()
    console.log('PASS: WXML local-list retry restores download or repair; native modal cancellation preserves the missing-volume action and journal')

    // Reuse the same ZIP for native chat export and for recovery while returning to the page.
    fs.renameSync(path.join(fixture, localName), zipPath)
    const otherName = 'Ours-2026-01-01-2.zip'
    const otherPath = path.join(localDir, `${info.createdAt}-${otherName}`)
    fs.copyFileSync(zipPath, otherPath)
    let verifiedPath
    const fileSystem = wx.getFileSystemManager()
    fileSystem.getFileInfo = ({ filePath, digestAlgorithm, success }) => {
      assert.equal(digestAlgorithm, 'sha256')
      verifiedPath = filePath
      const data = fs.readFileSync(filePath)
      success({ size: data.length, digest: createHash('sha256').update(data).digest('hex') })
    }
    wx.getFileSystemManager = () => fileSystem
    const nativeShare = wx.shareFileMessage, canIUse = wx.canIUse, scrollTo = wx.pageScrollTo
    wx.shareFileMessage = options => { shares.push(options) }
    wx.canIUse = api => api === 'shareFileMessage'
    const tap = node => {
      assert.ok(node?.attr.bindtap, 'expected a rendered WXML tap binding')
      const dataset = Object.fromEntries(Object.entries(node.attr)
        .filter(([name]) => name.startsWith('data-'))
        .map(([name, value]) => [name.slice(5).replace(/-([a-z])/g, (_, char) => char.toUpperCase()), value]))
      return p[node.attr.bindtap]({ type: 'tap', currentTarget: { dataset } })
    }
    const button = (binding, filePath) => nodes(render(p.data)).find(node =>
      node.attr?.bindtap === binding && node.attr['data-path'] === filePath)
    const rowText = (binding, filePath) => {
      const row = nodes(render(p.data)).find(node => node.attr?.class?.split(/\s+/).includes('package') && nodes(node).some(child =>
        child.attr?.bindtap === binding && child.attr['data-path'] === filePath))
      assert.ok(row, 'expected a rendered export row for the ZIP')
      return nodes(row).flatMap(node => node.children.filter(child => typeof child === 'string')).join(' ')
    }
    const nativeOperations = () => [starts, exportsRequested, downloads, cloudDownloads, renameAttempts, unlinks]
    const beforeExport = nativeOperations()
    try {
      p = createPage(); await p.onLoad()
      wx.canIUse = () => false
      await p.onShow()
      const localOnlyText = nodes(render(p.data)).flatMap(node => node.children.filter(child => typeof child === 'string')).join(' ')
      assert.match(localOnlyText, /ZIP 只能留存在本机小程序内/)
      assert.ok(!nodes(render(p.data)).some(node => node.attr?.bindtap === 'onSaveLocal'))
      console.log('PASS: compiled WXML explains local-only retention and hides unavailable export actions')
      wx.canIUse = api => api === 'shareFileMessage'
      await p.onShow()
      wx.pageScrollTo = options => assert.equal(options.selector, '#local-backups')
      tap(control('查看本机备份'))
      const beforeShare = shares.length
      tap(button('onSaveLocal', zipPath))
      assert.equal(shares.length, beforeShare)
      assert.match(p.data.exportStatus, /校验通过，请再次轻点发到聊天/)
      tap(button('onSaveLocal', zipPath))
      assert.equal(button('onSaveLocal', otherPath).attr.disabled, true)
      assert.equal(button('onDeleteLocal', zipPath).attr.disabled, true)
      assert.equal(control('放弃进度并重新开始').attr.disabled, true)
      tap(button('onSaveLocal', otherPath))
      await tap(button('onDeleteLocal', zipPath))
      assert.equal(shares.length, beforeShare + 1, 'a second tap must not replace the native request in flight')
      assert.equal(shares.at(-1).filePath, zipPath)
      assert.equal(shares.at(-1).fileName, name)
      p.onHide()
      storage.set(keyA, { info, nextPart: 0, packages: [], pending: saved.packages[0] })
      await p.onShow()
      assert.equal(verifiedPath, zipPath)
      assert.equal(p.data.nextPart, 1)
      assert.equal(p.data.packages[0].path, zipPath)
      assert.equal(storage.get(keyA).pending, undefined)
      shares.at(-1).success()
      assert.match(rowText('onSaveLocal', zipPath), /微信已反馈发送成功/)
      assert.doesNotMatch(rowText('onSaveLocal', otherPath), /微信已反馈发送成功/)
      const recovered = structuredClone(storage.get(keyA))

      for (const [account, spaceId, foregroundBeforeReply] of [['b', 'space', true], ['a', 'other-space', false]]) {
        const otherKey = `OURS_BACKUP_PROGRESS_V1:${spaceId}:${account}`
        const otherProgress = { info, nextPart: 2, packages: [
          { ...saved.packages[0], name: otherName, path: otherPath, part: 1 },
        ], deletedParts: [0] }
        storage.set(otherKey, otherProgress)
        tap(button('onSave', zipPath))
        const outgoing = shares.at(-1)
        assert.equal(outgoing.filePath, zipPath)
        p.onHide(); switchSession(account, spaceId)
        if (foregroundBeforeReply) await p.onShow()
        const beforeLateToast = toasts.length
        outgoing.fail({ errMsg: 'shareFileMessage:fail unavailable' })
        assert.doesNotMatch(rowText('onSaveLocal', zipPath), /微信发送失败|等待微信发送结果/, 'old export feedback must disappear after a scope change')
        assert.equal(toasts.length, beforeLateToast, 'a late failure must not interrupt the current scope')
        if (!foregroundBeforeReply) await p.onShow()
        assert.equal(p.data.packages[0].path, otherPath)
        const beforeOtherShare = shares.length
        tap(button('onSave', otherPath))
        if (shares.length === beforeOtherShare) {
          assert.match(p.data.exportStatus, /校验通过，请再次轻点发到聊天/)
          tap(button('onSave', otherPath))
        }
        assert.equal(shares.length, beforeOtherShare + 1)
        assert.equal(shares.at(-1).filePath, otherPath)
        outgoing.success()
        assert.match(rowText('onSave', otherPath), /等待微信发送结果/)
        shares.at(-1).fail({ errMsg: 'shareFileMessage:fail unavailable' })
        assert.match(rowText('onSave', otherPath), /微信发送失败/)
        assert.doesNotMatch(rowText('onSaveLocal', zipPath), /微信发送失败/)
        assert.deepEqual(storage.get(otherKey), otherProgress)
        p.onHide(); switchSession('a', 'space'); await p.onShow()
        assert.doesNotMatch(rowText('onSaveLocal', otherPath), /微信发送失败/)
        assert.equal(p.data.packages[0].path, zipPath)
        assert.equal(control('下载第 2 卷')?.attr.bindtap, 'onContinue')
        assert.deepEqual(storage.get(keyA), recovered)
      }
      assert.deepEqual(fs.readFileSync(zipPath), bytes)
      assert.deepEqual(fs.readFileSync(otherPath), bytes)
      assert.deepEqual(nativeOperations(), beforeExport)
      console.log('PASS: WXML chat export keeps callbacks on the current scope and exact ZIP, and resumes verified progress without new downloads')

      // Reuse the same ZIP bytes to reconcile multiple volumes after leaving the local list.
      p.onUnload()
      const multiInfo = { ...info, snapshotFileID: 'cloud://synthetic-multi-volume', parts: 5 }
      const volumes = Array.from({ length: 4 }, (_, part) => {
        const name = `Ours-2026-01-01-${part + 1}.zip`
        return { ...saved.packages[0], part, name, path: path.join(localDir, `${info.createdAt}-${name}`) }
      })
      for (const volume of volumes.slice(2)) fs.copyFileSync(zipPath, volume.path)
      storage.set(keyA, { info: multiInfo, nextPart: 4, packages: [volumes[0], volumes[1], volumes[3]], repairPending: volumes[2] })
      const pageText = () => nodes(render(p.data)).flatMap(node => node.children.filter(child => typeof child === 'string')).join('')
      const beforeReturn = nativeOperations()
      p = createPage(); await p.onLoad()
      assert.equal(verifiedPath, volumes[2].path)
      assert.equal(storage.get(keyA).repairPending, undefined)
      const verifiedProgress = structuredClone(storage.get(keyA))
      assert.equal(p.data.packages.length, 4)
      assert.equal(control('下载第 5 卷')?.attr.bindtap, 'onContinue')
      tap(control('查看本机备份'))
      p.onHide()
      const moved = [volumes[1], volumes[3]].map(volume => ({ ...volume, outside: path.join(fixture, volume.name) }))
      for (const volume of moved) fs.renameSync(volume.path, volume.outside)
      await p.onShow()
      assert.deepEqual(nativeOperations(), beforeReturn)
      assert.deepEqual(Array.from(p.data.missingParts), [1, 3])
      assert.deepEqual(Array.from(p.data.localPackages, volume => volume.volume).sort(), [1, 3])
      assert.equal(p.data.nextPart, 4)
      assert.equal(control('下载第 5 卷'), undefined)
      const olderInfo = { ...info, snapshotFileID: 'cloud://synthetic-downloaded-batch', createdAt: info.createdAt - 1000, parts: 1 }
      const olderVolume = { ...volumes[0], path: path.join(localDir, `${olderInfo.createdAt}-${volumes[0].name}`) }
      const olderProgress = { info: olderInfo, nextPart: 1, packages: [olderVolume] }
      const olderKey = 'OURS_BACKUP_PROGRESS_V1:other-space:a'
      fs.copyFileSync(zipPath, olderVolume.path)
      storage.set(olderKey, olderProgress)
      await p.onShow()
      const repair = control('补领第 2 卷')
      assert.equal(repair?.attr.bindtap, 'onRepair')

      const originalExportAtBoundary = exportAtBoundary
      const claimError = '合成卷领取暂不可用'
      holdExport = {}
      exportAtBoundary = () => { throw new Error(claimError) }
      const claiming = tap(repair)
      try {
        await tick()
        assert.equal(p.data.working, true)
        assert.match(pageText(), /领取备份 2\/5/)
      } finally {
        holdExport.resolve()
        await claiming
        holdExport = undefined
        exportAtBoundary = originalExportAtBoundary
      }
      assert.deepEqual({ ...lastExport }, { coupleId: 'space', snapshotFileID: multiInfo.snapshotFileID, part: 1 })
      const afterClaim = [beforeReturn[0], beforeReturn[1] + 1, ...beforeReturn.slice(2)]
      assert.deepEqual(nativeOperations(), afterClaim)
      assert.deepEqual(storage.get(keyA), verifiedProgress)
      assert.equal(p.data.hint, '')
      assert.equal(p.data.working, false)
      assert.match(pageText(), new RegExp(claimError))
      assert.match(pageText(), /缺少 2 卷：第 2 卷、第 4 卷。/, 'a claim error must leave all missing volumes visible')

      // While this batch is missing volumes, an unrelated local deletion can fail.
      fileSystem.unlink = ({ filePath, fail }) => {
        assert.equal(filePath, olderVolume.path)
        fail({ errMsg: 'unlink:fail synthetic' })
      }
      await answer(tap(button('onDeleteLocal', olderVolume.path)))
      assert.match(pageText(), /删除失败，请重试，点击重试/)
      assert.equal(control('补领第 2 卷')?.attr.bindtap, 'onRepair')

      p.onHide(); switchSession('a', 'other-space'); await p.onShow()
      tap(control('查看本机备份'))
      assert.match(pageText(), /本批次已处理完/)
      assert.doesNotMatch(pageText(), /缺少 \d+ 卷|领取备份 2\/5|合成卷领取暂不可用/)
      assert.doesNotMatch(pageText(), /删除失败，请重试，点击重试/, 'the local list must clear the old error on the first reload into the downloaded batch')
      assert.equal(control('生成新批次')?.attr.bindtap, 'onStartNewBatch')
      assert.equal(control('补领第 2 卷'), undefined)
      const beforeOlderShare = shares.length
      tap(button('onSaveLocal', olderVolume.path))
      assert.equal(shares.length, beforeOlderShare)
      assert.match(p.data.exportStatus, /校验通过，请再次轻点发到聊天/)
      tap(button('onSaveLocal', olderVolume.path))
      assert.equal(shares.at(-1).filePath, olderVolume.path)
      shares.at(-1).fail({ errMsg: 'shareFileMessage:fail cancel' })
      assert.match(rowText('onSaveLocal', olderVolume.path), /已取消导出/)
      assert.doesNotMatch(rowText('onSaveLocal', zipPath), /已取消导出/)
      assert.deepEqual(storage.get(olderKey), olderProgress)
      assert.deepEqual(fs.readFileSync(olderVolume.path), bytes)
      assert.deepEqual(nativeOperations(), afterClaim)

      p.onHide(); switchSession('a', 'space'); await p.onShow()
      assert.doesNotMatch(pageText(), /本批次已处理完|已取消导出/)
      assert.match(pageText(), /缺少 2 卷：第 2 卷、第 4 卷。/)
      await answer(tap(button('onDeleteLocal', olderVolume.path)))
      assert.match(pageText(), /删除失败，请重试，点击重试/)

      for (const [index, volume] of moved.entries()) {
        p.onHide(); fs.renameSync(volume.outside, volume.path); await p.onShow()
        assert.doesNotMatch(pageText(), new RegExp(claimError))
        assert.deepEqual(nativeOperations(), afterClaim)
        assert.deepEqual(storage.get(keyA), verifiedProgress)
        assert.deepEqual(fs.readFileSync(volume.path), bytes)
        if (index === 0) {
          assert.match(pageText(), /缺少 1 卷：第 4 卷。/)
          assert.equal(control('补领第 4 卷')?.attr.bindtap, 'onRepair')
          assert.equal(control('下载第 5 卷'), undefined)
        }
      }
      assert.doesNotMatch(pageText(), /缺少 \d+ 卷|删除失败，请重试，点击重试/)
      assert.equal(control('补领第 4 卷'), undefined)
      assert.equal(control('下载第 5 卷')?.attr.bindtap, 'onContinue')
      console.log('PASS: WXML keeps missing volumes visible after a failed claim, clears old feedback when switching batches, and restores the current download action')

      // Measure continuation of a legacy 129-volume snapshot with existing local integrity records.
      p.onUnload()
      {
        const manyDir = path.join(fixture, 'many-volumes')
        fs.mkdirSync(manyDir)
        const manyInfo = { ...info, snapshotFileID: 'cloud://synthetic-many-volumes', parts: 129 }
        const manyVolumes = Array.from({ length: manyInfo.parts }, (_, part) => {
          const name = `Ours-2026-01-01-${part + 1}.zip`
          return { ...saved.packages[0], part, name, path: path.join(manyDir, `${manyInfo.createdAt}-${name}`) }
        })
        const confirmed = manyVolumes.slice(0, 127)
        const [volume128, volume129] = manyVolumes.slice(confirmed.length)
        const integrityKey = file => `OURS_BACKUP_LOCAL_INTEGRITY_V1:${file}`
        const manyStorage = new Map([[keyA, { info: manyInfo, nextPart: confirmed.length, packages: confirmed }]])
        for (const { path: file, bytes, sha256 } of confirmed) {
          fs.copyFileSync(zipPath, file)
          manyStorage.set(integrityKey(file), { bytes, sha256, verified: true })
        }
        const expiresAt = Date.now() + 86400000
        const receipts = new Map([volume128, volume129].map(({ part, name, bytes, sha256, missing }) => [part, {
          name, bytes, sha256, missing, expiresAt,
          fileID: `cloud://many-volumes-${part + 1}`, url: `https://example.invalid/many-volumes-${part + 1}`,
        }]))
        const receipt128 = receipts.get(volume128.part)
        const receipt129 = receipts.get(volume129.part)
        const operations = []
        const filesystemCalls = { readdirSync: 0, statSync: 0 }
        const conflict = Buffer.from('synthetic conflicting file')
        let addConflict = false
        const previousWx = {
          getFileSystemManager: wx.getFileSystemManager, downloadFile: wx.downloadFile,
          getStorageSync: wx.getStorageSync, setStorageSync: wx.setStorageSync, removeStorageSync: wx.removeStorageSync,
        }
        const previousCloudDownload = wx.cloud.downloadFile
        const previousExportAtBoundary = exportAtBoundary
        try {
          wx.env.USER_DATA_PATH = manyDir
          let integrityReads = 0
          wx.getStorageSync = key => {
            if (key.startsWith('OURS_BACKUP_LOCAL_INTEGRITY_V1:')) integrityReads++
            return manyStorage.get(key)
          }
          wx.setStorageSync = (key, value) => manyStorage.set(key, structuredClone(value))
          wx.removeStorageSync = key => manyStorage.delete(key)
          exportAtBoundary = ({ coupleId, snapshotFileID, part }) => {
            operations.push(['claim', part + 1])
            assert.equal(coupleId, 'space')
            assert.equal(snapshotFileID, manyInfo.snapshotFileID)
            assert.ok(receipts.has(part), 'expected a synthetic claim for volume 128 or 129')
            return receipts.get(part)
          }
          wx.downloadFile = ({ url, filePath, success }) => {
            operations.push(['download', url])
            fs.copyFileSync(zipPath, filePath)
            if (addConflict) fs.writeFileSync(volume129.path, conflict, { flag: 'wx' })
            success({ statusCode: 200 })
          }
          wx.cloud.downloadFile = async ({ fileID }) => {
            operations.push(['cloud download', fileID])
            throw new Error('Unexpected cloud fallback')
          }
          wx.getFileSystemManager = () => ({
            readdirSync(dir) { filesystemCalls.readdirSync++; return fs.readdirSync(dir) },
            statSync(file) { filesystemCalls.statSync++; return wechatStat(file) },
            unlinkSync: file => fs.unlinkSync(file),
            getFileInfo({ filePath, digestAlgorithm, success }) {
              operations.push(['verify', digestAlgorithm])
              assert.equal(digestAlgorithm, 'sha256')
              const data = fs.readFileSync(filePath)
              success({ size: data.length, digest: createHash('sha256').update(data).digest('hex') })
            },
            rename({ oldPath, newPath, success }) {
              operations.push(['rename', newPath])
              assert.equal(fs.existsSync(newPath), false, 'saving must preserve the conflicting file')
              fs.renameSync(oldPath, newPath)
              success()
            },
          })

          p = createPage(); await p.onLoad()
          assert.match(pageText(), /已处理 127 \/ 129 卷，本机保留 127 个已确认卷/)
          const download128 = control('下载第 128 卷')
          assertNativeControl(download128, '下载第 128 卷', false)
          const before = { ...filesystemCalls }
          await tap(download128)
          const measured = {
            readdirSync: filesystemCalls.readdirSync - before.readdirSync,
            statSync: filesystemCalls.statSync - before.statSync,
          }
          assert.deepEqual(measured, { readdirSync: 4, statSync: 384 }) // One stat binds the new digest receipt to the temporary ZIP.
          assert.deepEqual(operations.splice(0), [
            ['claim', 128], ['download', receipt128.url], ['verify', 'sha256'], ['rename', volume128.path],
          ])
          const progress128 = manyStorage.get(keyA)
          assert.equal(progress128.nextPart, 128)
          assert.equal(progress128.pending, undefined)
          assert.deepEqual(progress128.packages, manyVolumes.slice(0, 128))
          assert.deepEqual(progress128.receipts[volume128.part].result, receipt128)
          assert.deepEqual(fs.readFileSync(volume128.path), bytes)
          assert.match(pageText(), /已处理 128 \/ 129 卷，本机保留 128 个已确认卷/)
          console.log(`PASS: compiled WXML volume 128/129, readdirSync=${measured.readdirSync}, statSync=${measured.statSync}, claim/download/verify/rename=1/1/1/1, confirmed=128`)

          for (const phase of ['首开', '回前台']) {
            const beforeInventory = { ...filesystemCalls, integrityReads }
            if (phase === '首开') {
              p.onUnload()
              p = createPage()
              await p.onLoad()
            } else {
              p.onHide()
              await p.onShow()
            }
            const inventory = {
              directory: filesystemCalls.readdirSync - beforeInventory.readdirSync,
              stat: filesystemCalls.statSync - beforeInventory.statSync,
              integrity: integrityReads - beforeInventory.integrityReads,
              rows: p.data.localPackages.length,
            }
            assert.deepEqual(inventory, { directory: 1, stat: 128, integrity: 128, rows: 128 })
            assert.deepEqual(operations, [])
            console.log(`PASS: 128 卷${phase} ${JSON.stringify(inventory)}`)
          }

          const firstVolume = confirmed[0]
          const download129 = control('下载第 129 卷')
          fs.unlinkSync(firstVolume.path)
          await tap(download129)
          assert.deepEqual(operations.splice(0), [])
          assert.deepEqual(manyStorage.get(keyA), progress128)
          assert.equal(manyStorage.has(integrityKey(firstVolume.path)), false)
          assert.deepEqual(Array.from(p.data.missingParts), [0])
          assert.equal(control('下载第 129 卷'), undefined)
          assertNativeControl(control('补领第 1 卷'), '补领第 1 卷', false)
          fs.copyFileSync(zipPath, firstVolume.path)
          await p.onShow()
          assert.deepEqual(manyStorage.get(integrityKey(firstVolume.path)), {
            bytes: firstVolume.bytes, sha256: firstVolume.sha256, verified: true,
          })

          addConflict = true
          await tap(control('下载第 129 卷'))
          assert.deepEqual(operations.splice(0), [['claim', 129], ['download', receipt129.url], ['verify', 'sha256']])
          assert.match(pageText(), /备份包已存在/)
          assert.deepEqual(fs.readFileSync(volume129.path), conflict)
          const blocked = manyStorage.get(keyA)
          assert.equal(blocked.nextPart, 128)
          assert.deepEqual(blocked.pending, volume129)
          assert.deepEqual(blocked.receipts[volume129.part].result, receipt129)

          fs.unlinkSync(volume129.path)
          addConflict = false
          await tap(control('下载第 129 卷'))
          assert.deepEqual(operations, [['download', receipt129.url], ['verify', 'sha256'], ['rename', volume129.path]])
          const complete = manyStorage.get(keyA)
          assert.equal(complete.nextPart, 129)
          assert.equal(complete.pending, undefined)
          assert.deepEqual(complete.packages, manyVolumes)
          assert.deepEqual(complete.receipts, blocked.receipts)
          assert.deepEqual(fs.readFileSync(volume129.path), bytes)
          assert.equal(p.data.batchComplete, true)
          console.log('PASS: compiled WXML missing volume 1 blocks the next claim; a late conflict preserves the file and receipt; retry confirms volume 129 with zero additional claims')
        } finally {
          p.onUnload()
          wx.env.USER_DATA_PATH = localDir
          Object.assign(wx, previousWx)
          wx.cloud.downloadFile = previousCloudDownload
          exportAtBoundary = previousExportAtBoundary
        }
      }

      // Start a new synthetic batch and follow the compiled controls through claim loss and local recovery.
      storage.delete(keyA)
      const continuityDir = path.join(fixture, 'continuity')
      fs.mkdirSync(continuityDir)
      wx.env.USER_DATA_PATH = continuityDir
      const continuityInfo = { ...info, snapshotFileID: 'cloud://synthetic-continuity', parts: 4 }
      const fixtures = Array.from({ length: continuityInfo.parts }, (_, part) => {
        const name = `Ours-2026-01-01-${part + 1}.zip`
        const sourcePath = path.join(fixture, `continuity-${name}`)
        const content = JSON.stringify({ fixture: 'synthetic continuity', volume: part + 1 })
        fs.writeFileSync(path.join(fixture, 'records.json'), content)
        execFileSync('zip', ['-q', sourcePath, 'records.json'], { cwd: fixture })
        const data = fs.readFileSync(sourcePath)
        return {
          content, sourcePath, data,
          receipt: {
            name, fileID: `cloud://continuity-${part + 1}`, url: `https://example.invalid/continuity-${part + 1}`,
            bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'),
            missing: 0, expiresAt: Date.now() + 86400000,
          },
          localPath: path.join(continuityDir, `${continuityInfo.createdAt}-${name}`),
        }
      })
      const claims = [], transfers = [], downloadPaths = [], checked = []
      const originalDownload = wx.downloadFile
      const originalCloudDownload = wx.cloud.downloadFile
      const originalNextSnapshot = nextSnapshot
      let directoryScans = 0, finishRename
      const tapControl = label => tap(control(label))
      const assertProgress = (processed, retained) => {
        assert.match(pageText(), new RegExp(`已处理 ${processed} / 4 卷，本机保留 ${retained.length} 个已确认卷`))
        assert.deepEqual(Array.from(p.data.localPackages, item => item.volume), retained)
        for (const number of retained) {
          const { receipt, localPath, data, content } = fixtures[number - 1]
          assert.ok(nodes(render(p.data)).some(node => node.attr?.class?.split(/\s+/).includes('volume-label') &&
            node.children.includes(`第 ${number} 卷`)), `local volume ${number} must be labeled`)
          assert.ok(pageText().includes(receipt.name), `volume ${number} must render its filename`)
          assert.deepEqual(fs.readFileSync(localPath), data)
          assert.equal(execFileSync('unzip', ['-p', localPath, 'records.json'], { encoding: 'utf8' }), content)
          const savedVolume = storage.get(keyA).packages.find(item => item.part === number - 1)
          assert.equal(savedVolume.path, localPath)
          assert.equal(savedVolume.bytes, receipt.bytes)
          assert.equal(savedVolume.sha256, receipt.sha256)
        }
      }
      try {
        nextSnapshot = continuityInfo
        exportAtBoundary = ({ snapshotFileID, part }) => {
          assert.equal(snapshotFileID, continuityInfo.snapshotFileID)
          claims.push(part + 1)
          if (part === 1 && claims.filter(number => number === 2).length === 1) throw new Error('合成第 2 卷领取回包丢失')
          return fixtures[part].receipt
        }
        wx.downloadFile = ({ url, filePath, success }) => {
          const part = fixtures.findIndex(item => item.receipt.url === url)
          assert.notEqual(part, -1, 'downloads must use a synthetic receipt')
          transfers.push(part + 1)
          downloadPaths.push(filePath)
          fs.copyFileSync(fixtures[part].sourcePath, filePath)
          success({ statusCode: 200 })
        }
        wx.cloud.downloadFile = async ({ fileID }) => { transfers.push(fileID); throw new Error('Unexpected cloud fallback') }
        wx.getFileSystemManager = () => ({
          readdirSync(dir) { directoryScans++; return fs.readdirSync(dir) },
          statSync: wechatStat,
          unlinkSync: filename => fs.unlinkSync(filename),
          getFileInfo({ filePath, digestAlgorithm, success }) {
            assert.equal(digestAlgorithm, 'sha256')
            checked.push(filePath)
            const data = fs.readFileSync(filePath)
            success({ size: data.length, digest: createHash('sha256').update(data).digest('hex') })
          },
          rename({ oldPath, newPath, success }) {
            assert.equal(fs.existsSync(newPath), false, 'saving must preserve any existing ZIP')
            fs.renameSync(oldPath, newPath)
            if (newPath === fixtures[1].localPath && transfers.length === 2) finishRename = success
            else success()
          },
        })

        p = createPage(); await p.onLoad()
        await tapControl('生成备份')
        assertProgress(1, [1])
        await tapControl('下载第 2 卷')
        assert.match(pageText(), /合成第 2 卷领取回包丢失/)
        assert.deepEqual(claims, [1, 2]); assert.deepEqual(transfers, [1])
        p.onHide(); p.onUnload()

        p = createPage(); await p.onLoad()
        assertProgress(1, [1])
        const saving = tapControl('下载第 2 卷')
        await tick()
        assert.equal(typeof finishRename, 'function')
        assert.equal(storage.get(keyA).pending.path, fixtures[1].localPath)
        assert.equal(storage.get(keyA).nextPart, 1)
        p.onHide(); p.onUnload()
        finishRename(); await saving
        const beforeReadback = [directoryScans, reads, checked.length]

        p = createPage(); await p.onLoad()
        assert.ok(directoryScans > beforeReadback[0] && reads > beforeReadback[1], 'reopen must read both inventory and progress')
        assert.deepEqual(checked.slice(beforeReadback[2]), [fixtures[1].localPath])
        assert.equal(storage.get(keyA).pending, undefined)
        assert.deepEqual(claims, [1, 2, 2]); assert.deepEqual(transfers, [1, 2])
        assertProgress(2, [1, 2])
        await tapControl('下载第 3 卷')
        assertProgress(3, [1, 2, 3])

        p.onHide(); fs.unlinkSync(fixtures[1].localPath); await p.onShow()
        assertProgress(3, [1, 3])
        assert.match(pageText(), /缺少 1 卷：第 2 卷。/)
        assert.equal(control('下载第 4 卷'), undefined)
        assert.deepEqual(transfers, [1, 2, 3])
        await tapControl('补领第 2 卷')
        assertProgress(3, [1, 2, 3])
        assert.equal(control('补领第 2 卷'), undefined)
        await tapControl('下载第 4 卷')
        p.onUnload()
        p = createPage(); await p.onLoad()
        assertProgress(4, [1, 2, 3, 4])
        assert.equal(control('下载第 4 卷'), undefined)
        assert.deepEqual(claims, [1, 2, 2, 3, 4])
        assert.deepEqual(transfers, [1, 2, 3, 2, 4])
        assert.deepEqual(checked, [...downloadPaths.slice(0, 2), fixtures[1].localPath, ...downloadPaths.slice(2)])
        assert.deepEqual(fs.readdirSync(continuityDir).sort(), fixtures.map(item => path.basename(item.localPath)).sort())
        console.log('PASS: compiled WXML four-ZIP continuity, claims 1/2/2/3/4, downloads 1/2/3/2/4; only the removed ZIP was downloaded twice')

        // Reuse the same ZIPs across native operations that never respond until explicitly released.
        p.onUnload()
        for (const { localPath } of fixtures) fs.unlinkSync(localPath)
        storage.delete(keyA)
        const getFileSystem = wx.getFileSystemManager
        const download = wx.downloadFile
        const cloudDownload = wx.cloud.downloadFile
        const { saveFileToDisk, getDeviceInfo, canIUse, setStorageSync } = wx
        try {
          let stalledDownload, releaseRead, releaseSave
          let holdRead = false, holdSave = false, useCloud = false, aborts = 0, detached = false
          const diskRequests = [], savePaths = []
          let progressWrites = 0
          wx.setStorageSync = (key, value) => {
            if (key === keyA) progressWrites++
            setStorageSync(key, value)
          }
          const deliverLateRead = async callback => {
            const before = [progressWrites, savePaths.length]
            callback()
            await tick()
            assert.deepEqual([progressWrites, savePaths.length], before, 'a late checksum must not write progress or a ZIP')
          }
          wx.canIUse = api => api === 'shareFileMessage' || api === 'saveFileToDisk'
          wx.getDeviceInfo = () => ({ platform: 'mac' })
          wx.saveFileToDisk = options => diskRequests.push(options)
          wx.cloud.downloadFile = async ({ fileID }) => {
            if (!useCloud) return cloudDownload({ fileID })
            assert.equal(fileID, fixtures[3].receipt.fileID)
            transfers.push('cloud-4')
            return cloudTemporaryCopy(fixtures[3].sourcePath)
          }
          wx.downloadFile = options => {
            if (useCloud && options.url === fixtures[3].receipt.url) return options.success({ statusCode: 503 })
            if (options.url !== fixtures[1].receipt.url || stalledDownload) return download(options)
            transfers.push(2)
            downloadPaths.push(options.filePath)
            fs.writeFileSync(options.filePath, 'partial ZIP')
            stalledDownload = options
            return {
              onProgressUpdate(listener) { stalledDownload.progress = listener },
              offProgressUpdate(listener) { assert.equal(listener, stalledDownload.progress); detached = true },
              abort() { aborts++ }, // Deliberately delivers neither success nor fail.
            }
          }
          wx.getFileSystemManager = () => {
            const manager = getFileSystem()
            return {
              ...manager,
              copyFile({ srcPath, destPath, success }) {
                fs.copyFileSync(srcPath, destPath)
                success()
              },
              getFileInfo(options) {
                if (holdRead) {
                  manager.getFileInfo({ ...options, success: result => {
                    releaseRead = { filePath: options.filePath, success: () => options.success(result), fail: options.fail }
                  } })
                  return
                }
                manager.getFileInfo(options)
              },
              rename(options) {
                if (!options.newPath.endsWith('.zip')) return manager.rename(options)
                savePaths.push(options.newPath)
                if (holdSave) {
                  fs.renameSync(options.oldPath, options.newPath)
                  releaseSave = options.success
                  return
                }
                manager.rename(options)
              },
            }
          }
          p = createPage(); await p.onLoad()
          await tapControl('生成备份'); assertProgress(1, [1])
          const transfer = tapControl('下载第 2 卷'); await tick()
          assert.ok(stalledDownload)
          const journal = structuredClone(storage.get(keyA))
          const transferCount = transfers.length
          const claimCount = claims.length
          const unloaded = p
          const modalBefore = modal
          stalledDownload.progress({ progress: 68 })
          p.onHide(); await p.onShow()
          assert.equal(aborts, 0, 'backgrounding must preserve a progressing transfer')
          assert.match(pageText(), /68%/)
          assert.match(control('处理中…').attr.class, /is-disabled/)
          await tapControl('处理中…')
          await tapControl('放弃进度并重新开始')
          assert.equal(modal, modalBefore)
          tapControl('查看本机备份')
          assert.equal(transfers.length, transferCount)

          p.onUnload()
          unloaded.setData = () => assert.fail('unloaded transfer updated its page')
          p = createPage()
          let reopened = false
          const load = p.onLoad().then(() => { reopened = true })
          await tick()
          assert.equal(reopened, true, 'return and reopen must recover even when abort has no callback')
          await load; await transfer
          assert.equal(aborts, 1); assert.equal(detached, true)
          assert.equal(fs.existsSync(stalledDownload.filePath), false)
          assert.deepEqual(storage.get(keyA), journal)
          assertProgress(1, [1])
          await tapControl('下载第 2 卷'); assertProgress(2, [1, 2])
          assert.deepEqual(transfers.slice(transferCount), [2])
          assert.equal(claims.length, claimCount, 'retry must reuse the current receipt')
          const afterRetry = structuredClone(storage.get(keyA))
          fs.copyFileSync(fixtures[1].sourcePath, stalledDownload.filePath)
          stalledDownload.success({ statusCode: 200 }); await tick()
          assert.equal(fs.existsSync(stalledDownload.filePath), false)
          assert.deepEqual(storage.get(keyA), afterRetry)
          assertProgress(2, [1, 2])

          holdRead = true
          const reading = tapControl('下载第 3 卷'); await tick()
          const abandonedRead = releaseRead
          assert.equal(typeof abandonedRead?.success, 'function')
          assert.deepEqual(fs.readFileSync(abandonedRead.filePath), fixtures[2].data)
          const readJournal = structuredClone(storage.get(keyA))
          const readClaims = claims.length
          const readTransfers = transfers.length
          const readSaves = savePaths.length
          const readPage = p
          p.onHide()
          // Fire any timers due after several minutes to model a slow checksum.
          clock = BackupDate.now() + 5 * 60_000
          try {
            for (const [id, timer] of [...timers]) {
              if (timer.at <= clock && timers.delete(id)) timer.callback()
            }
            await p.onShow()
            assert.match(pageText(), /校验备份 3\/4/)
            assert.match(control('处理中…').attr.class, /is-disabled/)
            await tapControl('处理中…')
            assertProgress(2, [1, 2])
            assert.deepEqual([claims.length, transfers.length, savePaths.length], [readClaims, readTransfers, readSaves])
            assert.deepEqual(storage.get(keyA), readJournal)
          } finally { clock = undefined }
          p.onUnload()
          readPage.setData = () => assert.fail('unloaded checksum updated its page')
          p = createPage(); reopened = false
          const readLoad = p.onLoad().then(() => { reopened = true })
          await tick(); assert.equal(reopened, true, 'reopening must recover without the checksum callback')
          await reading; await readLoad
          assert.equal(fs.existsSync(abandonedRead.filePath), false)
          assert.deepEqual(storage.get(keyA), readJournal)
          assertProgress(2, [1, 2])
          await deliverLateRead(abandonedRead.success)
          assert.equal(fs.existsSync(fixtures[2].localPath), false)
          assert.deepEqual([claims.length, transfers.length, savePaths.length], [readClaims, readTransfers, readSaves])
          assert.deepEqual(storage.get(keyA), readJournal)

          holdRead = false
          holdSave = true
          const savingWithoutCallback = tapControl('下载第 3 卷'); await tick()
          assert.equal(typeof releaseSave, 'function')
          p.onHide(); await p.onShow()
          assert.match(pageText(), /保存备份 3\/4/)
          assert.match(control('处理中…').attr.class, /is-disabled/)
          assertProgress(2, [1, 2])
          assert.deepEqual(fs.readFileSync(fixtures[2].localPath), fixtures[2].data)
          p.onUnload()
          p = createPage(); reopened = false
          const saveLoad = p.onLoad().then(() => { reopened = true })
          await tick(); assert.equal(reopened, false, 'reopening still waits for a stalled rename')
          const saveJournal = structuredClone(storage.get(keyA))
          const saveTransfers = transfers.length
          assert.equal(savePaths.length, readSaves + 1)
          await tapControl('生成备份')
          assert.deepEqual(storage.get(keyA), saveJournal)
          assert.equal(transfers.length, saveTransfers)
          assert.equal(savePaths.length, readSaves + 1)

          holdRead = true; holdSave = false; releaseSave()
          await savingWithoutCallback; await tick()
          assert.equal(reopened, false, 'the new page must verify the renamed ZIP before restoring progress')
          const abandonedRecovery = releaseRead
          assert.equal(abandonedRecovery.filePath, fixtures[2].localPath)
          assert.deepEqual(storage.get(keyA), saveJournal)
          const recoveryPage = p
          p.onUnload()
          recoveryPage.setData = () => assert.fail('unloaded recovery updated its page')
          holdRead = false
          p = createPage(); reopened = false
          const recoveryLoad = p.onLoad().then(() => { reopened = true })
          await tick(); assert.equal(reopened, true, 'an abandoned recovery read must release the new page')
          await saveLoad; await recoveryLoad
          assertProgress(3, [1, 2, 3])
          const recoveredJournal = structuredClone(storage.get(keyA))
          await deliverLateRead(abandonedRecovery.success)
          assert.deepEqual(storage.get(keyA), recoveredJournal)
          assert.equal(savePaths.length, readSaves + 1)
          assertProgress(3, [1, 2, 3])
          assert.equal(claims.length, readClaims, 'retry must reuse the checksum-verified receipt')
          assert.deepEqual(transfers.slice(transferCount), [2, 3, 3])

          const desktopPath = fixtures[2].localPath
          tap(button('onSaveToDisk', desktopPath))
          p.onHide(); await p.onShow()
          assert.match(rowText('onSaveToDisk', desktopPath), /等待微信保存结果/)
          tap(button('onSaveToDisk', desktopPath))
          assert.equal(diskRequests.length, 1)
          p.onUnload()
          p = createPage(); await p.onLoad()
          assertProgress(3, [1, 2, 3])
          tap(button('onSaveToDisk', desktopPath))
          assert.equal(diskRequests.length, 2)
          assert.equal(diskRequests[1].filePath, desktopPath)
          diskRequests[0].success(); await tick()
          assert.match(rowText('onSaveToDisk', desktopPath), /等待微信保存结果/)
          diskRequests[1].success()

          useCloud = true; holdRead = true
          const cloudReading = tapControl('下载第 4 卷'); await tick()
          const abandonedCloudRead = releaseRead
          assert.equal(transfers.at(-1), 'cloud-4')
          assert.deepEqual(fs.readFileSync(abandonedCloudRead.filePath), fixtures[3].data)
          const cloudJournal = structuredClone(storage.get(keyA))
          const cloudPage = p
          p.onUnload()
          cloudPage.setData = () => assert.fail('unloaded cloud checksum updated its page')
          holdRead = false
          p = createPage(); reopened = false
          const cloudLoad = p.onLoad().then(() => { reopened = true })
          await tick(); assert.equal(reopened, true, 'reopening must recover from a stalled cloud checksum')
          await cloudReading; await cloudLoad
          assert.equal(fs.existsSync(abandonedCloudRead.filePath), false)
          assert.deepEqual(storage.get(keyA), cloudJournal)
          assertProgress(3, [1, 2, 3])
          await tapControl('下载第 4 卷')
          assertProgress(4, [1, 2, 3, 4])
          const finishedJournal = structuredClone(storage.get(keyA))
          await deliverLateRead(() => abandonedCloudRead.fail({ errMsg: 'getFileInfo:fail no such file or directory' }))
          assert.deepEqual(storage.get(keyA), finishedJournal)
          assert.deepEqual(savePaths, fixtures.map(item => item.localPath))
          assert.deepEqual(fs.readdirSync(continuityDir).sort(), fixtures.map(item => path.basename(item.localPath)).sort())
          console.log('PASS: compiled WXML and four ZIPs cover HTTPS abort, detached checksums, rename serialization, and desktop save reentry')

          const cancellationResults = []
          const { downloadFile: downloadBeforeCancellation, getFileSystemManager: fsBeforeCancellation } = wx
          const cloudBeforeCancellation = wx.cloud.downloadFile
          const exportBeforeCancellation = exportAtBoundary
          p.onUnload()
          try {
            for (const [route, late] of [['cloud', 'success'], ['cloud', 'failure'], ['fallback', 'success'], ['fallback', 'failure'], ['https', 'success']]) {
              const transferDir = path.join(fixture, `cancel-${route}-${late}`)
              fs.mkdirSync(transferDir)
              wx.env.USER_DATA_PATH = transferDir
              const volume = fixtures[0]
              const receipt = { ...volume.receipt, ...(route === 'cloud' ? { url: undefined } : {}) }
              const priorClaims = exportsRequested
              storage.set(keyA, { info: continuityInfo, nextPart: 0, packages: [] })
              exportAtBoundary = ({ snapshotFileID, part }) => {
                assert.equal(snapshotFileID, continuityInfo.snapshotFileID)
                assert.equal(part, 0)
                return receipt
              }
              let httpsRequests = 0, cloudRequests = 0, copies = 0, renames = 0, aborts = 0, progressDetached = false, releaseOld
              let lateTempPath, cloudMoves = 0
              wx.cloud.downloadFile = ({ fileID }) => {
                assert.equal(fileID, receipt.fileID)
                if (++cloudRequests !== 1) return Promise.resolve(cloudTemporaryCopy(volume.sourcePath))
                return new Promise((resolve, reject) => {
                  releaseOld = () => {
                    if (late !== 'success') return reject({ errCode: -503003, errMsg: 'STORAGE_FILE_NONEXIST' })
                    const cloudResult = cloudTemporaryCopy(volume.sourcePath)
                    lateTempPath = cloudResult.tempFilePath
                    resolve(cloudResult)
                  }
                })
              }
              wx.downloadFile = ({ url, filePath, success }) => {
                assert.equal(url, receipt.url)
                httpsRequests++
                if (route === 'fallback') return success({ statusCode: 403 })
                const complete = () => {
                  fs.copyFileSync(volume.sourcePath, filePath)
                  success({ statusCode: 200 })
                }
                if (httpsRequests !== 1) return complete()
                releaseOld = complete
                return { abort() { aborts++ }, offProgressUpdate() { progressDetached = true } }
              }
              wx.getFileSystemManager = () => {
                const manager = fsBeforeCancellation()
                return {
                  ...manager,
                  copyFile(options) { copies++; manager.copyFile(options) },
                  rename({ oldPath, newPath, success }) {
                    if (newPath.endsWith('.zip')) renames++
                    else cloudMoves++
                    fs.renameSync(oldPath, newPath)
                    success()
                  },
                }
              }
              p = createPage(); await p.onLoad()
              const oldPage = p
              const pendingTransfer = tapControl('下载第 1 卷'); await tick()
              assert.equal(typeof releaseOld, 'function')
              const beforeExit = structuredClone(storage.get(keyA))
              assert.equal(beforeExit.receipts[0].result.fileID, receipt.fileID)
              assert.deepEqual([httpsRequests, cloudRequests], [route === 'cloud' ? 0 : 1, route === 'https' ? 0 : 1])
              oldPage.onHide(); oldPage.onUnload()
              oldPage.setData = () => assert.fail('cancelled download updated its old page')
              p = createPage()
              let opened = false
              const reopening = p.onLoad().then(() => { opened = true })
              await tick()
              const retriedBeforeOldReply = opened
              assert.deepEqual([copies, renames], [0, 0])
              assert.deepEqual(storage.get(keyA), beforeExit)
              if (retriedBeforeOldReply) {
                await tapControl('下载第 1 卷')
                assert.equal(renames, 1, 'the new page saves volume 1 while the old reply is still held')
                assert.equal(p.data.nextPart, 1)
              }
              const beforeLateReply = [copies, renames, progressWrites]
              releaseOld(); await pendingTransfer; await reopening; await tick()
              const oldRenames = renames - beforeLateReply[1]
              assert.deepEqual([copies, renames], beforeLateReply.slice(0, 2), 'late callbacks must not copy or rename an old ZIP')
              assert.equal(progressWrites, beforeLateReply[2], 'late callbacks must not write old progress')
              if (!retriedBeforeOldReply) await tapControl('下载第 1 卷')
              assert.deepEqual([aborts, progressDetached], route === 'https' ? [1, true] : [0, false])
              assert.deepEqual([copies, cloudMoves], [0, route === 'https' ? 0 : 1])
              if (lateTempPath) assert.equal(fs.existsSync(lateTempPath), false)
              assert.match(pageText(), /已处理 1 \/ 4 卷，本机保留 1 个已确认卷/)
              const savedName = path.basename(volume.localPath)
              assert.deepEqual(fs.readdirSync(transferDir), [savedName])
              assert.deepEqual(fs.readFileSync(path.join(transferDir, savedName)), volume.data)
              assert.deepEqual(fs.readFileSync(volume.sourcePath), volume.data, 'a late cloud response must preserve the source fixture')
              cancellationResults.push({ route, late, retriedBeforeOldReply, oldRenames, claims: exportsRequested - priorClaims, saved: renames })
              p.onUnload()
            }
            console.log('Download cancellation:', JSON.stringify(cancellationResults))
            for (const { route, late, ...counts } of cancellationResults) {
              assert.deepEqual(counts, { retriedBeforeOldReply: true, oldRenames: 0, claims: 1, saved: 1 }, `${route} ${late}`)
            }
          } finally {
            wx.env.USER_DATA_PATH = continuityDir
            wx.downloadFile = downloadBeforeCancellation
            wx.cloud.downloadFile = cloudBeforeCancellation
            wx.getFileSystemManager = fsBeforeCancellation
            exportAtBoundary = exportBeforeCancellation
          }

          // Model a pending rename whose ZIP exists, but whose verified digest belongs to a different volume.
          p.onUnload()
          const third = fixtures[2]
          const oldPath = third.localPath
          const olderPath = path.join(continuityDir, `${continuityInfo.createdAt - 1}-${third.receipt.name}`)
          const unknownSibling = oldPath.replace(/\.zip$/, '-history.zip')
          const diskRows = () => nodes(render(p.data)).filter(node => node.attr?.bindtap === 'onDeleteLocal')
            .map(node => path.basename(node.attr['data-path'])).sort()
          const assertInventory = count => {
            const names = fs.readdirSync(continuityDir).filter(name => name.endsWith('.zip')).sort()
            assert.equal(names.length, count)
            assert.ok(pageText().includes(`本机共有 ${count} 个 ZIP 文件`))
            assert.deepEqual(diskRows(), names, 'compiled local rows match the actual ZIP inventory')
          }
          const assertExportBlocked = async (filePath, message) => {
            assert.match(rowText('onDeleteLocal', filePath), message)
            for (const binding of ['onSaveLocal', 'onSaveToDisk', 'onSave']) assert.equal(button(binding, filePath), undefined)
            const before = [shares.length, diskRequests.length]
            for (const binding of ['onSaveLocal', 'onSaveToDisk', 'onSave']) await p[binding](packageEvent(filePath))
            assert.deepEqual([shares.length, diskRequests.length], before, 'a stale/direct tap must issue zero native export callbacks')
          }
          const rejected = finishedJournal.packages.find(item => item.part === 2)
          fs.copyFileSync(fixtures[1].sourcePath, oldPath)
          assert.equal(fs.statSync(oldPath).size, rejected.bytes)
          assert.notEqual(createHash('sha256').update(fs.readFileSync(oldPath)).digest('hex'), rejected.sha256)
          storage.delete(keyA)
          storage.delete(`OURS_BACKUP_LOCAL_INTEGRITY_V1:${oldPath}`)
          for (const item of fixtures.filter(item => item !== third)) fs.unlinkSync(item.localPath)
          p = createPage(); await p.onLoad()
          assertInventory(1)
          const legacyShare = shares.length
          tap(button('onSaveLocal', oldPath))
          assert.equal(shares.length - legacyShare, 1, 'a single historical ZIP without integrity metadata remains exportable')
          assert.equal(shares.at(-1).fileName, third.receipt.name)
          shares.at(-1).success()
          p.onUnload()

          for (const item of fixtures.filter(item => item !== third)) fs.copyFileSync(item.sourcePath, item.localPath)
          storage.set(keyA, { ...finishedJournal, packages: finishedJournal.packages.filter(item => item.part !== 2), repairPending: rejected })
          p = createPage(); await p.onLoad()
          assertInventory(4)
          assert.match(pageText(), /已处理 4 \/ 4 卷，本机保留 3 个已确认卷/)
          assert.match(pageText(), /缺少 1 卷：第 3 卷/)
          await assertExportBlocked(oldPath, /校验失败，无法导出/)
          const repairsBefore = transfers.length
          await tapControl('补领第 3 卷')
          assert.deepEqual(transfers.slice(repairsBefore), [3])
          assertInventory(5)
          assert.match(pageText(), /已处理 4 \/ 4 卷，本机保留 4 个已确认卷/)
          const repaired = storage.get(keyA)
          const newPath = repaired.packages.find(item => item.part === 2).path
          assert.notEqual(newPath, oldPath)
          assert.deepEqual(fs.readFileSync(oldPath), fixtures[1].data)
          assert.deepEqual(fs.readFileSync(newPath), third.data)
          await assertExportBlocked(oldPath, /校验失败，无法导出/)

          fs.copyFileSync(third.sourcePath, olderPath)
          fs.copyFileSync(third.sourcePath, unknownSibling)
          p.onUnload()
          const previousPage = page
          vm.runInNewContext(source, { ...context, exports: {} })
          try {
            p = createPage(); await p.onLoad()
            assertInventory(7)
            await assertExportBlocked(oldPath, /校验失败，无法导出/)
            for (const filePath of [newPath, olderPath, unknownSibling, fixtures[0].localPath]) {
              assert.ok(button('onSaveLocal', filePath))
              assert.ok(button('onSaveToDisk', filePath))
            }
            for (const binding of ['onSave', 'onSaveLocal']) {
              const before = shares.length
              tap(button(binding, newPath))
              assert.equal(shares.length - before, 1)
              assert.equal(shares.at(-1).filePath, newPath)
              assert.equal(shares.at(-1).fileName, third.receipt.name)
              shares.at(-1).success()
            }
            const volumeLabel = third.receipt.name
            const localLabel = path.basename(newPath)
            const assertExportControls = (data, disabled) => {
              const controls = nodes(render(data)).filter(node => node.attr?.['data-path'] === newPath)
              assert.deepEqual(controls.map(node => node.attr.bindtap), [
                'onSave', 'onSaveToDisk', 'onSaveLocal', 'onSaveToDisk', 'onDeleteLocal',
              ])
              const labels = [`发到聊天：${volumeLabel}`, `保存到电脑：${volumeLabel}`,
                `发到聊天：${localLabel}`, `保存到电脑：${localLabel}`, `删除：${localLabel}`]
              controls.forEach((node, index) => assertNativeControl(node, labels[index], disabled))
              return controls
            }
            const idleControls = assertExportControls(p.data, false)
            assertExportControls({ ...p.data, working: true }, true)
            const beforeBusyExports = [shares.length, diskRequests.length]
            tap(idleControls[1])
            const busyControls = assertExportControls(p.data, true)
            for (const node of busyControls) await tap(node)
            assert.deepEqual([shares.length, diskRequests.length], [beforeBusyExports[0], beforeBusyExports[1] + 1])
            diskRequests.at(-1).success()
            assertExportControls(p.data, false)
            console.log('PASS: five native ZIP actions have per-file labels, are disabled during work and export, and reenable after the native callback')
            const beforeDisk = diskRequests.length
            for (const buttonNode of nodes(render(p.data)).filter(node =>
              node.attr?.bindtap === 'onSaveToDisk' && node.attr['data-path'] === newPath)) {
              tap(buttonNode)
              assert.equal(diskRequests.at(-1).filePath, newPath)
              diskRequests.at(-1).success()
            }
            assert.equal(diskRequests.length - beforeDisk, 2)

            // A pre-fix finished journal has the verified suffixed path but no rejected-path entry.
            const rejectionKey = 'OURS_BACKUP_LOCAL_REJECTIONS_V1'
            const { rejectedPaths, replacedPaths, ...previousFormat } = repaired
            assert.deepEqual(rejectedPaths, [oldPath])
            p.onUnload()
            storage.delete(rejectionKey)
            storage.set(keyA, previousFormat)
            p = createPage(); await p.onLoad()
            await assertExportBlocked(oldPath, /此批次已有确认卷/)
            assert.ok(button('onSaveLocal', unknownSibling), 'an unverified historical sibling is not established as replaced')
            tap(button('onSaveLocal', newPath))
            const outgoing = shares.at(-1)
            const otherSpaceProgress = {
              info: { ...continuityInfo, createdAt: continuityInfo.createdAt - 1 }, nextPart: 3,
              packages: [{ ...rejected, path: olderPath }], deletedParts: [0, 1],
            }
            switchSession('a', 'other-space')
            const otherKey = p.progressKey()
            storage.set(otherKey, otherSpaceProgress)
            await p.onShow()
            assert.equal(p.data.progressOwner, otherKey)
            assert.ok(button('onSave', olderPath))
            assert.ok(button('onSaveLocal', olderPath))
            const beforeLateToast = toasts.length
            outgoing.fail({ errMsg: 'shareFileMessage:fail late callback' })
            assert.equal(toasts.length, beforeLateToast)
            assert.equal(p.data.exportPath, '')
            assert.deepEqual(storage.get(otherKey), otherSpaceProgress)
            assert.deepEqual(storage.get(keyA), previousFormat)
            switchSession('a', 'space'); await p.onShow()
            await assertExportBlocked(oldPath, /此批次已有确认卷/)
            assertInventory(7)
            const fileSystemWithRepair = wx.getFileSystemManager
            wx.getFileSystemManager = () => ({
              ...fileSystemWithRepair(),
              unlink({ filePath, success }) {
                assert.equal(filePath, oldPath)
                fs.unlinkSync(filePath)
                success()
              },
            })
            try {
              await answer(tap(button('onDeleteLocal', oldPath)), false)
              assertInventory(7)
              await answer(tap(button('onDeleteLocal', oldPath)))
              assertInventory(6)
              assert.deepEqual(storage.get(keyA), previousFormat, 'manual removal of the old ZIP must not affect the confirmed volume')
              assert.deepEqual(fs.readFileSync(newPath), third.data)
            } finally { wx.getFileSystemManager = fileSystemWithRepair }
            console.log('PASS: compiled WXML local ZIP rows match disk 1/4/5/7/6; old ZIP share callbacks 1 without metadata, 0 on rejection and replacement; new volume shares and saves from both lists')

            const attemptLocalExports = filePath => {
              const results = {}
              for (const [binding, requests] of [['onSaveLocal', shares], ['onSaveToDisk', diskRequests]]) {
                const before = requests.length
                const action = button(binding, filePath)
                if (action) tap(action)
                if (binding === 'onSaveLocal' && requests.length === before && /校验通过，请再次轻点发到聊天/.test(p.data.exportStatus)) {
                  tap(button(binding, filePath))
                }
                if (requests.length !== before) {
                  const request = requests.at(-1)
                  assert.equal(request.filePath, filePath)
                  if (binding === 'onSaveLocal') assert.equal(request.fileName, third.receipt.name)
                  request.success()
                }
                results[binding] = { visible: !!action, callbacks: requests.length - before }
              }
              return results
            }
            const reopen = async () => {
              p.onUnload()
              vm.runInNewContext(source, { ...context, exports: {} })
              p = createPage(); await p.onLoad()
            }
            const openMismatch = async () => {
              fs.copyFileSync(fixtures[1].sourcePath, oldPath)
              storage.set(keyA, { ...finishedJournal, packages: finishedJournal.packages.filter(item => item.part !== 2), repairPending: rejected })
              await reopen()
              await assertExportBlocked(oldPath, /校验失败，无法导出/)
            }
            const observed = {}
            const allowed = { onSaveLocal: { visible: true, callbacks: 1 }, onSaveToDisk: { visible: true, callbacks: 1 } }
            await openMismatch()
            await answer(tapControl('放弃进度并重新开始'))
            assert.equal(storage.has(keyA), false)
            observed.abandoned = attemptLocalExports(oldPath)
            await reopen()
            observed.abandonedReopened = attemptLocalExports(oldPath)
            assert.deepEqual(fs.readFileSync(oldPath), fixtures[1].data)

            await openMismatch()
            await tapControl('补领第 3 卷')
            assert.equal(p.data.batchComplete, true)
            const beforeNewBatch = nextSnapshot, beforeNewExport = exportAtBoundary
            try {
              nextSnapshot = { ...continuityInfo, createdAt: continuityInfo.createdAt + 1000, snapshotFileID: 'cloud://synthetic-next-batch' }
              exportAtBoundary = ({ snapshotFileID, part }) => {
                assert.equal(snapshotFileID, nextSnapshot.snapshotFileID)
                return fixtures[part].receipt
              }
              await tapControl('生成新批次')
              assert.equal(storage.get(keyA).info.snapshotFileID, nextSnapshot.snapshotFileID)
              assert.equal(p.data.nextPart, 1)
              observed.newBatch = attemptLocalExports(oldPath)
              await reopen()
              observed.newBatchReopened = attemptLocalExports(oldPath)
            } finally {
              nextSnapshot = beforeNewBatch
              exportAtBoundary = beforeNewExport
            }
            assert.deepEqual(fs.readFileSync(oldPath), fixtures[1].data)
            const blocked = { onSaveLocal: { visible: false, callbacks: 0 }, onSaveToDisk: { visible: false, callbacks: 0 } }
            console.log('WXML old ZIP export after dropping progress:', JSON.stringify(observed))
            assert.deepEqual(observed, { abandoned: blocked, abandonedReopened: blocked, newBatch: blocked, newBatchReopened: blocked })
            assert.deepEqual(storage.get(rejectionKey), [oldPath])
            await assertExportBlocked(oldPath, /校验失败，无法导出/)
            assert.deepEqual(attemptLocalExports(newPath), allowed)
            assert.deepEqual(attemptLocalExports(unknownSibling), allowed)

            // The list is device-local even with another space's legacy progress pointing at the old path.
            switchSession('a', 'other-space')
            storage.set(otherKey, { ...finishedJournal, packages: [{ ...rejected, bytes: undefined, sha256: undefined }], deletedParts: [0, 1, 3] })
            await p.onShow()
            assert.equal(p.data.progressOwner, otherKey)
            await assertExportBlocked(oldPath, /校验失败，无法导出/)
            assert.deepEqual(attemptLocalExports(olderPath), allowed)
            switchSession('a', 'space'); await p.onShow()
            assert.equal(p.data.progressOwner, keyA)
            await assertExportBlocked(oldPath, /校验失败，无法导出/)

            const fileSystemBeforeDelete = wx.getFileSystemManager
            wx.getFileSystemManager = () => ({
              ...fileSystemBeforeDelete(),
              unlink({ filePath, success }) {
                assert.equal(filePath, oldPath)
                fs.unlinkSync(filePath)
                success()
              },
            })
            try {
              await answer(tap(button('onDeleteLocal', oldPath)), false)
              assert.deepEqual(storage.get(rejectionKey), [oldPath])
              await answer(tap(button('onDeleteLocal', oldPath)))
              assert.equal(fs.existsSync(oldPath), false)
              assert.equal(diskRows().includes(path.basename(oldPath)), false)
              assert.deepEqual(storage.get(rejectionKey), [])
            } finally { wx.getFileSystemManager = fileSystemBeforeDelete }
            fs.copyFileSync(third.sourcePath, oldPath)
            await reopen()
            assert.deepEqual(attemptLocalExports(oldPath), allowed, 'reusing a manually deleted path must not inherit the mark')

            // A size-only mismatch is recorded, and an absent file is pruned without touching other ZIPs.
            fs.writeFileSync(oldPath, Buffer.concat([third.data, Buffer.from([0])]))
            storage.set(keyA, { ...finishedJournal, packages: finishedJournal.packages.filter(item => item.part !== 2),
              repairPending: { ...rejected, sha256: createHash('sha256').update(fs.readFileSync(oldPath)).digest('hex') } })
            await reopen()
            await assertExportBlocked(oldPath, /校验失败，无法导出/)
            assert.deepEqual(storage.get(rejectionKey), [oldPath])
            fs.unlinkSync(oldPath)
            await p.onShow()
            assert.deepEqual(storage.get(rejectionKey), [])
            assert.deepEqual(fs.readFileSync(newPath), third.data)

            // Upgrade from progress that already recorded the explicit mismatch in the previous version.
            fs.copyFileSync(fixtures[1].sourcePath, oldPath)
            storage.set(keyA, repaired)
            await reopen()
            await assertExportBlocked(oldPath, /校验失败，无法导出/)
            assert.deepEqual(storage.get(rejectionKey), [oldPath])
            fs.unlinkSync(oldPath)
            await p.onShow()
            assert.deepEqual(storage.get(rejectionKey), [])
            assert.deepEqual(storage.get(keyA).rejectedPaths, [])

            // An old journal carrying only a collision inference must never populate the device list.
            fs.copyFileSync(third.sourcePath, oldPath)
            storage.set(keyA, previousFormat)
            await reopen()
            await assertExportBlocked(oldPath, /此批次已有确认卷/)
            assert.deepEqual(storage.get(rejectionKey), [])
            storage.delete(keyA)
            for (const empty of [[], '', undefined]) {
              if (empty === undefined) storage.delete(rejectionKey)
              else storage.set(rejectionKey, empty)
              await reopen()
              assert.equal(control('重读本机校验状态'), undefined)
              assert.deepEqual(attemptLocalExports(oldPath), allowed)
            }

            // Inject failures for the rejection cache only. Current progress remains usable.
            const getStorage = wx.getStorageSync, setStorage = wx.setStorageSync
            let failCacheRead = true, failedCacheWrites = 0, allowCacheWrite = false
            const storageReads = []
            wx.getStorageSync = key => {
              storageReads.push(key)
              if (key === rejectionKey && failCacheRead) throw new Error('synthetic cache read failure')
              return getStorage(key)
            }
            wx.setStorageSync = (key, value) => {
              if (key === rejectionKey && !allowCacheWrite) {
                failedCacheWrites++
                throw new Error('synthetic cache write failure')
              }
              setStorage(key, value)
            }
            try {
              await openMismatch()
              await assertExportBlocked(unknownSibling, /校验状态未知，暂无法导出/)
              assert.equal(p.data.progressIssue, '')
              failCacheRead = false
              await tapControl('重读本机校验状态')
              assert.deepEqual(attemptLocalExports(unknownSibling), allowed)
              const mismatchJournal = storage.get(keyA)
              await answer(tapControl('放弃进度并重新开始'))
              assert.ok(failedCacheWrites > 0)
              assert.equal(storage.get(keyA), mismatchJournal)
              assert.match(pageText(), /无法保存本机校验或替换状态/)
              await assertExportBlocked(oldPath, /校验失败，无法导出/)
              switchSession('a', 'other-space')
              storage.set(otherKey, { ...finishedJournal, nextPart: 0, packages: [] })
              await p.onShow()
              assert.equal(p.data.progressIssue, '')
              assert.deepEqual(attemptLocalExports(olderPath), allowed)
              await answer(tapControl('放弃进度并重新开始'))
              assert.equal(storage.has(otherKey), false, 'an unrelated batch can discard its progress during a cache failure')
              await assertExportBlocked(oldPath, /校验失败，无法导出/)
              switchSession('a', 'space'); await p.onShow()
              await tapControl('补领第 3 卷')
              assert.equal(p.data.batchComplete, true, 'repair can finish while the cache write is failing')
              const completedDuringCacheFailure = storage.get(keyA), startsBeforeRetry = starts
              await tapControl('生成新批次')
              assert.equal(starts, startsBeforeRetry)
              assert.equal(storage.get(keyA), completedDuringCacheFailure)
              assert.match(pageText(), /无法保存本机校验或替换状态/)
              await assertExportBlocked(oldPath, /校验失败，无法导出/)

              await openMismatch()
              allowCacheWrite = true
              await answer(tapControl('放弃进度并重新开始'))
              assert.equal(storage.has(keyA), false)
              assert.deepEqual(storage.get(rejectionKey), [oldPath])
              failCacheRead = true
              await p.onShow()
              await assertExportBlocked(oldPath, /校验失败，无法导出/)
              const operationsBeforeReadFailure = [...nativeOperations(), transfers.length, progressWrites]
              await reopen()
              assert.equal(storage.has(keyA), false, 'cold start has no original batch journal')
              const coldExports = [attemptLocalExports(oldPath), attemptLocalExports(unknownSibling)]
              console.log('WXML cold-start exports with rejection cache read failure:', JSON.stringify(coldExports))
              assert.deepEqual(coldExports, [blocked, blocked])
              assert.match(pageText(), /无法读取本机校验状态/)
              await assertExportBlocked(oldPath, /暂时无法校验/)
              await assertExportBlocked(unknownSibling, /校验状态未知，暂无法导出/)
              const readsBeforeRetry = storageReads.length
              await tapControl('重读本机校验状态')
              assert.match(pageText(), /无法读取本机校验状态/)
              failCacheRead = false
              await tapControl('重读本机校验状态')
              assert.deepEqual(storageReads.slice(readsBeforeRetry).filter(key => key === rejectionKey), [rejectionKey, rejectionKey])
              assert.equal(control('重读本机校验状态'), undefined)
              await assertExportBlocked(oldPath, /校验失败，无法导出/)
              assert.deepEqual(attemptLocalExports(unknownSibling), allowed)
              assert.deepEqual(fs.readFileSync(oldPath), fixtures[1].data)
              assert.equal(storage.has(keyA), false)

              const current = completedDuringCacheFailure.packages.find(item => item.part === 2)
              const legacy = completedDuringCacheFailure.packages.find(item => item.part === 0)
              storage.delete(`OURS_BACKUP_LOCAL_INTEGRITY_V1:${legacy.path}`)
              const mixedProgress = { ...completedDuringCacheFailure, packages: completedDuringCacheFailure.packages.map(item =>
                item === legacy ? { ...item, bytes: undefined, sha256: undefined } : item) }
              storage.set(keyA, mixedProgress)
              failCacheRead = true
              await reopen()
              assert.ok(current && current.path !== oldPath)
              await assertExportBlocked(legacy.path, /校验状态未知，暂无法导出/)
              assert.match(pageText(), /无法读取本机校验状态/)
              assert.deepEqual(attemptLocalExports(current.path), allowed)
              const beforeCurrentShare = shares.length
              tap(button('onSave', current.path))
              assert.equal(shares.length - beforeCurrentShare, 1)
              assert.equal(shares.at(-1).filePath, current.path)
              assert.equal(shares.at(-1).fileName, current.name)
              shares.at(-1).success()
              await assertExportBlocked(unknownSibling, /校验状态未知，暂无法导出/)
              assert.deepEqual([...nativeOperations(), transfers.length, progressWrites], operationsBeforeReadFailure)

              const manager = wx.getFileSystemManager
              wx.getFileSystemManager = () => ({
                ...manager(),
                unlink({ filePath, success }) {
                  assert.equal(filePath, unknownSibling)
                  fs.unlinkSync(filePath)
                  success()
                },
              })
              try {
                await answer(tap(button('onDeleteLocal', unknownSibling)), false)
                assert.equal(fs.existsSync(unknownSibling), true)
                await answer(tap(button('onDeleteLocal', unknownSibling)))
                assert.equal(fs.existsSync(unknownSibling), false)
                assert.equal(button('onDeleteLocal', unknownSibling), undefined)
              } finally { wx.getFileSystemManager = manager }
              assert.equal(storage.get(keyA), mixedProgress)
              assert.deepEqual(storage.get(rejectionKey), [oldPath])
              assert.deepEqual([...nativeOperations(), transfers.length, progressWrites], operationsBeforeReadFailure)
            } finally {
              wx.getStorageSync = getStorage
              wx.setStorageSync = setStorage
            }
            console.log('PASS: WXML exact-path rejections survive batch changes and restart, allow unknown/correct ZIPs, and retry cache failures without blocking unrelated progress')
          } finally {
            p.onUnload()
            page = previousPage
            switchSession('a', 'space')
          }
        } finally {
          wx.downloadFile = download
          wx.cloud.downloadFile = cloudDownload
          wx.getFileSystemManager = getFileSystem
          Object.assign(wx, { saveFileToDisk, getDeviceInfo, canIUse, setStorageSync })
        }

        // T1:B1 fault injection uses actual ZIP bytes and a fresh module for each cold reopen.
        const savedPage = page
        const faultManager = wx.getFileSystemManager
        const faultRead = wx.getStorageSync, faultWrite = wx.setStorageSync
        const { canIUse: faultCanIUse, getDeviceInfo: faultDeviceInfo, saveFileToDisk: faultSaveToDisk } = wx
        const statusKey = 'OURS_BACKUP_LOCAL_REJECTIONS_V1'
        const integrityKey = file => `OURS_BACKUP_LOCAL_INTEGRITY_V1:${file}`
        const digestRequests = [], diskExports = []
        const batchId = createHash('sha256').update('synthetic T1:R1 batch').digest('hex').slice(0, 24)
        const batchedName = `Ours-2026-01-01-${batchId}-1.zip`
        let noDigest = false, noProgressRead = false, noAdvance = false, noStatusWrite = false
        let noIntegrityWrite = false, noIntegrityRead = false, unavailableStat = '', holdUnlink, holdExportDigest
        let unlinkCalls = 0
        const continuityReceipt = exportAtBoundary
        const coldOpen = async () => {
          p.onUnload()
          vm.runInNewContext(source, { ...context, exports: {} })
          p = createPage(); await p.onLoad()
        }
        const markLegacyReceipt = file => {
          const { bytes, sha256, verified } = storage.get(integrityKey(file))
          storage.set(integrityKey(file), { bytes, sha256, verified })
        }
        const local = file => p.data.localPackages.find(item => item.path === file)
        const faultButton = (binding, file) => nodes(render(p.data)).find(node => node.attr?.bindtap === binding && node.attr['data-path'] === file)
        const checkShare = (file, allowed, handler = 'onSaveLocal') => {
          const before = shares.length
          p[handler](packageEvent(file))
          assert.equal(shares.length - before, allowed ? 1 : 0)
          if (allowed) {
            assert.equal(shares.at(-1).filePath, file)
            shares.at(-1).success()
          }
        }
        const setScenario = async label => {
          noDigest = noProgressRead = noAdvance = noStatusWrite = noIntegrityWrite = noIntegrityRead = false
          unavailableStat = ''
          exportAtBoundary = continuityReceipt
          wx.env.USER_DATA_PATH = fs.mkdtempSync(path.join(fixture, `${label}-`))
          storage.delete(keyA)
          nextSnapshot = { ...continuityInfo, parts: 2 }
          await coldOpen()
          return path.join(wx.env.USER_DATA_PATH, path.basename(fixtures[0].localPath))
        }
        const downloadBatchedVolume = async label => {
          await setScenario(label)
          nextSnapshot = { ...nextSnapshot, batch: 1, batches: 1, batchId }
          exportAtBoundary = payload => ({ ...continuityReceipt(payload), name: batchedName })
          await p.onStart()
          await p.onContinue()
          const volume = p.data.packages[0]
          assert.equal(volume.name, batchedName)
          assert.equal(local(volume.path).batchId, batchId)
          assert.deepEqual(fs.readFileSync(volume.path), fixtures[0].data)
          return volume
        }
        wx.getStorageSync = key => {
          if ((noProgressRead && key === keyA) || (noIntegrityRead && key.startsWith(integrityKey('')))) throw new Error('synthetic storage read failure')
          return faultRead(key)
        }
        wx.setStorageSync = (key, value) => {
          if ((noAdvance && key === keyA && value.nextPart > 0) || (noStatusWrite && key === statusKey) ||
              (noIntegrityWrite && key.startsWith(integrityKey('')))) throw new Error('synthetic storage write failure')
          faultWrite(key, value)
        }
        wx.getFileSystemManager = () => ({
          ...faultManager(),
          statSync(file) {
            if (file === unavailableStat) throw new Error('synthetic EIO getting file attributes')
            return wechatStat(file)
          },
          getFileInfo({ filePath, digestAlgorithm, success, fail }) {
            assert.equal(digestAlgorithm, 'sha256')
            digestRequests.push(filePath)
            if (noDigest) return fail({ errMsg: 'synthetic digest unavailable' })
            const data = fs.readFileSync(filePath)
            const digest = createHash('sha256').update(data).digest('hex')
            const complete = () => success({ size: data.length, digest })
            if (holdExportDigest) {
              holdExportDigest.complete = complete
              holdExportDigest = undefined
            } else complete()
          },
          unlink({ filePath, success }) {
            unlinkCalls++
            fs.unlinkSync(filePath)
            if (holdUnlink) holdUnlink.success = success
            else success()
          },
        })
        try {
          let file = await setScenario('confirmed-damage')
          await p.onStart()
          assert.equal(p.data.nextPart, 1)
          noDigest = true
          const checksBeforeVerifiedShare = digestRequests.length
          checkShare(file, true, 'onSave')
          assert.equal(digestRequests.length, checksBeforeVerifiedShare, '未变化的已校验备份必须在点击时直接分享')
          markLegacyReceipt(file)
          checkShare(file, false, 'onSave')
          assert.equal(local(file).canRecheck, true)
          noDigest = false
          await p.onRecheckLocal(packageEvent(file))
          checkShare(file, true)
          const damaged = Buffer.from(fixtures[0].data)
          damaged[damaged.length - 1] ^= 1
          fs.writeFileSync(file, damaged)
          const modified = new Date(storage.get(integrityKey(file)).modified + 10_000)
          fs.utimesSync(file, modified, modified)
          await coldOpen()
          checkShare(file, false, 'onSave')
          await tick()
          assert.equal(local(file).exportBlock, 'mismatch')
          assert.deepEqual(Array.from(p.data.missingParts), [0])
          await p.onRepair()
          const repairedPath = p.data.packages[0].path
          assert.notEqual(repairedPath, file)
          assert.deepEqual(fs.readFileSync(file), damaged)
          checkShare(repairedPath, true)
          console.log('PASS T1:B1 15: confirmed ZIP export rechecks disk bytes and digest, recovers transient failure and repairs a same-size corrupt ZIP')

          file = await setScenario('pending-status-write')
          noDigest = noStatusWrite = true
          await p.onStart()
          const waiting = structuredClone(storage.get(keyA))
          assert.equal(waiting.pending.path, file)
          assert.equal(storage.get(integrityKey(file)).verified, false)
          noProgressRead = true
          await coldOpen()
          assert.equal(p.data.progressIssue, 'read')
          assert.equal(local(file).exportBlock, 'unavailable')
          checkShare(file, false)
          noIntegrityRead = true
          await coldOpen()
          assert.equal(local(file).exportBlock, 'unreadable')
          checkShare(file, false)
          noProgressRead = noIntegrityRead = noDigest = false
          await p.onRetryProgress()
          noProgressRead = true
          await coldOpen()
          checkShare(file, true)
          console.log('PASS T1:B1 16: failed unavailable write, cold progress read failure and independent read failure issue zero exports; verified evidence survives')

          file = await setScenario('abandon-pending')
          noDigest = true
          await p.onStart()
          await answer(p.onAbandon())
          assert.equal(storage.has(keyA), false)
          assert.deepEqual(storage.get(integrityKey(file)), { bytes: fixtures[0].receipt.bytes, sha256: fixtures[0].receipt.sha256, verified: false })
          await coldOpen()
          assert.equal(local(file).canRecheck, true)
          assert.ok(faultButton('onRecheckLocal', file))
          checkShare(file, false)
          noDigest = false
          noIntegrityWrite = true
          await p.onRecheckLocal(packageEvent(file))
          assert.match(p.data.exportStatus, /校验结果无法保存/)
          checkShare(file, true)
          await coldOpen()
          checkShare(file, false)
          noIntegrityWrite = false
          await p.onRecheckLocal(packageEvent(file))
          await coldOpen()
          checkShare(file, true)
          console.log('PASS T1:B1 17: abandon preserves expected bytes and digest; per-file retry restores export, with safe current-page recovery when storage cannot write')

          file = await setScenario('verified-progress-write')
          noDigest = true
          await p.onStart()
          noDigest = false
          noAdvance = true
          await p.onRetryProgress()
          assert.equal(p.data.progressIssue, 'write')
          assert.equal(storage.get(keyA).nextPart, 0)
          assert.equal(storage.get(integrityKey(file)).verified, true)
          checkShare(file, true)
          await coldOpen()
          assert.equal(p.data.progressIssue, 'write')
          checkShare(file, true)
          console.log('PASS T1:B1 18a: retry verifies the ZIP and native export works despite repeated batch progress write failure')

          file = await setScenario('stale-unavailable')
          nextSnapshot = { ...nextSnapshot, parts: 1 }
          noDigest = true
          await p.onStart()
          assert.ok(storage.get(statusKey).some(entry => entry.path === file && entry.status === 'unavailable'))
          noDigest = false
          noStatusWrite = true
          await p.onRetryProgress()
          assert.equal(p.data.batchComplete, true)
          nextSnapshot = { ...nextSnapshot, createdAt: continuityInfo.createdAt + 1 }
          await p.onStartNewBatch()
          assert.equal(storage.get(keyA).info.createdAt, continuityInfo.createdAt + 1)
          assert.ok(storage.get(statusKey).some(entry => entry.path === file && entry.status === 'unavailable'))
          await coldOpen()
          checkShare(file, true)
          console.log('PASS T1:B1 18b: new batch and cold reopen keep old verified ZIP exportable with stubborn unavailable cache entry')

          const openConfirmation = (binding, file) => {
            const button = file ? faultButton(binding, file) : control('放弃进度并重新开始')
            assert.equal(button?.attr.bindtap, binding)
            assert.equal(button.attr.disabled, false)
            modal = null
            const action = p[binding](file ? packageEvent(button.attr['data-path']) : { type: 'tap' })
            assert.ok(modal?.success, binding)
            return { action, dialog: modal }
          }
          const confirmationFailures = []
          for (const binding of ['onDeleteLocal', 'onAbandon', 'onRedownloadLocal']) {
            const zip = await setScenario(`hidden-${binding}`)
            noDigest = binding === 'onRedownloadLocal'
            await p.onStart()
            const selectedPath = binding === 'onAbandon' ? undefined : zip
            const journal = structuredClone(storage.get(keyA))
            const initialWork = { clears: removeAttempts.length, claims: claims.length, transfers: transfers.length, unlinks: unlinkCalls }
            const stale = openConfirmation(binding, selectedPath)
            p.onHide(); await p.onShow(); await tick()
            const blockedOnReturn = p.data.working
            stale.dialog.success({ confirm: true }); await stale.action
            try {
              assert.ok(fs.existsSync(zip), `${binding}: late success deleted the ZIP`)
              assert.deepEqual(storage.get(keyA), journal, `${binding}: late success changed the journal`)
              assert.deepEqual({ clears: removeAttempts.length, claims: claims.length, transfers: transfers.length, unlinks: unlinkCalls },
                initialWork, `${binding}: late success started backup work`)
              assert.equal(blockedOnReturn, false, `${binding}: return stayed locked on the old dialog`)
            } catch (error) {
              confirmationFailures.push(error)
              continue
            }

            const fresh = openConfirmation(binding, selectedPath)
            stale.dialog.fail({ errMsg: 'late modal failure' }); await tick()
            assert.equal(p.data.working, true, `${binding}: stale callback released the new confirmation`)
            fresh.dialog.success({ confirm: true })
            // Hide in the same turn, after native consent but before the handler resumes.
            p.onHide()
            noDigest = false
            await fresh.action; await p.onShow()
            assert.equal(p.data.working, false)
            if (binding === 'onAbandon') {
              assert.equal(storage.has(keyA), false)
              assert.ok(fs.existsSync(zip))
              const generate = control('生成备份')
              assert.equal(generate?.attr.bindtap, 'onStart')
              assert.equal(generate.attr.disabled, false)
              const startCount = starts
              await p[generate.attr.bindtap]({ type: 'tap' })
              assert.equal(starts, startCount + 1)
              assert.ok(storage.has(keyA))
            } else if (binding === 'onDeleteLocal') {
              assert.equal(fs.existsSync(zip), false)
              assert.deepEqual(Array.from(storage.get(keyA).deletedParts), [0])
            } else {
              assert.deepEqual(fs.readFileSync(zip), fixtures[0].data)
              assert.equal(p.data.nextPart, 1)
              assert.equal(p.data.waitingForVerification, false)
              assert.equal(unlinkCalls, initialWork.unlinks + 1)
              assert.deepEqual(transfers.slice(initialWork.transfers), [1])
              assert.equal(claims.length, initialWork.claims, 'redownload must reuse its receipt')
            }
          }
          assert.equal(confirmationFailures.length, 0, confirmationFailures.map(error => error.message).join('\n'))

          const scopedZip = await setScenario('scoped-confirmation')
          await p.onStart()
          const scopedJournal = structuredClone(storage.get(keyA))
          const closed = openConfirmation('onDeleteLocal', scopedZip)
          await coldOpen(); await closed.action
          const backgrounded = openConfirmation('onAbandon')
          p.onHide(); switchSession('confirmation-b', 'space')
          const otherOwner = p.progressKey()
          await p.onShow(); await backgrounded.action; await tick()
          assert.equal(p.data.progressOwner, otherOwner)
          assert.equal(p.data.info, null)
          const current = openConfirmation('onDeleteLocal', scopedZip)
          backgrounded.dialog.success({ confirm: true }); await tick()
          assert.equal(p.data.working, true)
          assert.deepEqual(storage.get(keyA), scopedJournal)
          assert.ok(fs.existsSync(scopedZip))
          current.dialog.success({ confirm: false }); await current.action
          closed.dialog.success({ confirm: true }); await tick()
          assert.equal(p.data.working, false)
          assert.deepEqual(storage.get(keyA), scopedJournal)
          assert.equal(storage.has(otherOwner), false)
          assert.ok(fs.existsSync(scopedZip))
          switchSession('a', 'space'); await p.onShow()
          const resumed = openConfirmation('onAbandon')
          await answer(resumed.action)
          assert.equal(storage.has(keyA), false)
          assert.ok(fs.existsSync(scopedZip))
          console.log('PASS: compiled WXML confirmations distinguish background, unload, and completed consent; stale callbacks preserve ZIPs and journals across a new dialog and account switch')

          file = await setScenario('delete-and-redownload')
          noDigest = true
          await p.onStart()
          const journal = structuredClone(storage.get(keyA))
          const neighbor = file.replace(/\.zip$/, '-neighbor.zip')
          fs.copyFileSync(fixtures[1].sourcePath, neighbor)
          await p.onShow()
          assert.ok(faultButton('onRedownloadLocal', file))
          assert.equal(faultButton('onRedownloadLocal', neighbor), undefined)
          await answer(p.onRedownloadLocal(packageEvent(file)), false)
          assert.ok(fs.existsSync(file))
          holdUnlink = {}
          modal = null
          const deleting = p.onRedownloadLocal(packageEvent(file))
          modal.success({ confirm: true }); await tick()
          assert.equal(fs.existsSync(file), false)
          p.onUnload(); holdUnlink.success(); holdUnlink = undefined
          await deleting
          await coldOpen()
          assert.deepEqual(storage.get(keyA), journal)
          assert.equal(p.data.waitingForVerification, false)
          noDigest = false
          const beforeClaim = claims.length
          await p.onContinue()
          assert.equal(claims.length, beforeClaim, 'reuse the valid receipt')
          assert.equal(p.data.packages[0].part, 0)
          assert.deepEqual(fs.readFileSync(file), fixtures[0].data)
          assert.deepEqual(fs.readFileSync(neighbor), fixtures[1].data)
          console.log('PASS T1:B1 19: exact-path delete survives exit during unlink; next download keeps the part and receipt and preserves the adjacent ZIP')

          const originalDownloadFile = wx.downloadFile
          const originalCloudDownloadFile = wx.cloud.downloadFile
          try {
            for (const closeDuringUnlink of [false, true]) {
              const original = await setScenario(`redownload-media-${closeDuringUnlink}`)
              const partial = { ...fixtures[0].receipt, missing: 1 }
              const complete = { ...fixtures[1].receipt, name: partial.name }
              const transfers = [], requestedParts = []
              let failReplacement = false
              exportAtBoundary = ({ part, replaceFileID }) => {
                requestedParts.push(part)
                assert.equal(part, 0)
                if (!replaceFileID) return partial
                assert.equal(replaceFileID, partial.fileID)
                return complete
              }
              wx.downloadFile = ({ url, filePath, success, fail }) => {
                transfers.push(url)
                if (url === partial.url) fs.copyFileSync(fixtures[0].sourcePath, filePath)
                else {
                  assert.equal(url, complete.url)
                  if (failReplacement) return fail(new Error('synthetic media HTTPS failure'))
                  fs.copyFileSync(fixtures[1].sourcePath, filePath)
                }
                success({ statusCode: 200 })
              }
              wx.cloud.downloadFile = async ({ fileID }) => {
                assert.equal(fileID, complete.fileID)
                throw new Error('synthetic media cloud download failure')
              }
              await p.onStart()
              assert.equal(p.data.packages[0].path, original)
              const fill = () => p.onFillMedia({ currentTarget: { dataset: { part: 0 } } })
              noDigest = true
              await fill()
              const waiting = p.data.waitingPath
              assert.ok(waiting && waiting !== original)
              assert.deepEqual(fs.readFileSync(waiting), fixtures[1].data)
              assert.ok(faultButton('onRedownloadLocal', waiting))
              assert.equal(faultButton('onRedownloadLocal', original), undefined)
              assert.deepEqual(Array.from(p.data.missingParts), [])
              noDigest = false
              failReplacement = true
              if (closeDuringUnlink) {
                holdUnlink = {}
                const deleting = p.onRedownloadLocal(packageEvent(waiting))
                modal.success({ confirm: true }); await tick()
                assert.equal(fs.existsSync(waiting), false)
                p.onUnload(); holdUnlink.success(); holdUnlink = undefined
                await deleting
                await coldOpen()
                assert.equal(p.data.mediaRetryPart, 0)
                assert.equal(transfers.length, 2)
                await fill()
              } else {
                await answer(p.onRedownloadLocal(packageEvent(waiting)))
              }
              assert.match(p.data.error, /synthetic media cloud download failure/)
              assert.equal(transfers.length, 3, 'redownload must attempt the same volume even with no missing parts')
              assert.equal(fs.existsSync(waiting), false)
              const progress = storage.get(keyA)
              assert.equal(progress.repairPending.part, 0)
              assert.equal(progress.receipts[0].result.fileID, complete.fileID)
              storage.set(keyA, { ...progress, info: { ...progress.info, generateUntil: BackupDate.now() - 1 } })
              await coldOpen()
              assert.equal(p.data.mediaRetryPart, 0)
              assert.equal(p.data.canFillMedia, false, 'the existing ZIP receipt outlives snapshot generation')
              assert.match(pageText(), /重下此卷补齐媒体/)
              assert.deepEqual(Array.from(p.data.missingParts), [])
              assert.equal(p.data.nextPart, 1)
              assert.deepEqual(fs.readFileSync(original), fixtures[0].data)
              const beforeOriginalCheck = digestRequests.length
              checkShare(original, true)
              assert.deepEqual(digestRequests.slice(beforeOriginalCheck), [])
              failReplacement = false
              noDigest = true
              await fill()
              const reloaded = p.data.waitingPath
              assert.notEqual(reloaded, original)
              checkShare(reloaded, false)
              assert.equal(p.data.packages[0].path, original)
              noDigest = false
              const beforeReplacementCheck = digestRequests.length
              await p.onRetryProgress()
              assert.deepEqual(digestRequests.slice(beforeReplacementCheck), [reloaded])
              assert.equal(p.data.packages[0].part, 0)
              assert.equal(p.data.packages[0].missing, 0)
              assert.equal(p.data.packages[0].path, reloaded)
              assert.equal(p.data.nextPart, 1)
              assert.equal(storage.get(keyA).repairPending, undefined)
              assert.deepEqual(requestedParts, [0, 0], 'retry must reuse the valid complete receipt')
              assert.deepEqual(transfers, [partial.url, complete.url, complete.url, complete.url])
              assert.deepEqual(fs.readFileSync(original), fixtures[0].data)
              assert.deepEqual(fs.readFileSync(reloaded), fixtures[1].data)
            }
          } finally {
            wx.downloadFile = originalDownloadFile
            wx.cloud.downloadFile = originalCloudDownloadFile
          }
          console.log('PASS: deleting a pending media replacement resumes the same part after failure or cold reopen, with independent SHA-256 checks')

          file = await setScenario('file-attributes')
          await p.onStart()
          unavailableStat = file
          await coldOpen()
          assert.equal(local(file).exportBlock, 'file-unreadable')
          assert.deepEqual(Array.from(p.data.missingParts), [])
          checkShare(file, false)
          unavailableStat = ''
          await p.onRetryProgress()
          checkShare(file, true)
          fs.unlinkSync(file)
          await p.onRetryProgress()
          assert.equal(local(file), undefined)
          assert.deepEqual(Array.from(p.data.missingParts), [0])
          console.log('PASS T1:B1 20: stat failure retains ZIP and progress; confirmed file absence enables repair')

          wx.canIUse = api => api === 'shareFileMessage' || api === 'saveFileToDisk'
          wx.getDeviceInfo = () => ({ platform: 'mac' })
          wx.saveFileToDisk = options => diskExports.push(options)
          const round33Failures = []
          let round33Passed = 0
          for (const [api, handler, requests, waiting, succeeded, failed] of [
            ['shareFileMessage', 'onSaveLocal', shares, /等待微信发送结果/, /微信已反馈发送成功/, /微信发送失败/],
            ['saveFileToDisk', 'onSaveToDisk', diskExports, /等待微信保存结果/, /已保存到电脑/, /保存到电脑失败/],
          ]) {
            const round33 = async (label, run) => {
              const name = `round 33 ${api}: ${label}`
              try {
                const volume = await downloadBatchedVolume(`native-export-${api}`)
                const file = volume.path
                const progress = structuredClone(storage.get(keyA))
                const count = requests.length
                const control = () => faultButton(handler, file)
                const start = () => {
                  assert.ok(control())
                  assert.ok(!control().attr.disabled, 'compiled export button must be enabled')
                  const before = requests.length
                  tap(control())
                  assert.equal(requests.length, before + 1)
                  assert.equal(requests.at(-1).filePath, file)
                  assert.equal(p.data.exporting, true)
                  assert.ok(control().attr.disabled, 'compiled export button must be disabled')
                  assert.match(p.data.exportStatus, waiting)
                  return requests.at(-1)
                }
                await run({ file, control, start, count })
                assert.deepEqual(fs.readFileSync(file), fixtures[0].data)
                assert.deepEqual(storage.get(keyA), progress)
                round33Passed++
                console.log(`PASS ${name}`)
              } catch (error) {
                round33Failures.push(error)
                console.error(`FAIL ${name}: ${error.message}`)
              } finally {
                if (user !== 'a') { switchSession('a', 'space'); await p.onShow() }
              }
            }
            await round33('complete only releases the button and permits retry', ({ start, control, count }) => {
              const first = start()
              const hasComplete = typeof first.complete === 'function'
              first.complete?.({})
              if (!hasComplete) {
                tap(control())
                assert.fail(`complete callback absent, exporting=${p.data.exporting}, disabled=${Boolean(control().attr.disabled)}, native calls after retry=${requests.length - count}, status=${p.data.exportStatus}`)
              }
              assert.equal(p.data.exporting, false)
              assert.ok(!control().attr.disabled)
              assert.match(p.data.exportStatus, /未收到.*结果.*文件仍在本机/)
              assert.equal(p.data.exportError, '')
              const second = start()
              first.complete({ errMsg: `${api}:fail cancel` })
              first.success()
              first.fail({ errMsg: `${api}:fail unavailable` })
              assert.match(p.data.exportStatus, waiting)
              assert.equal(p.data.exporting, true)
              second.success()
              assert.match(p.data.exportStatus, succeeded)
            })
            await round33('complete only with explicit cancel preserves the ZIP', ({ start }) => {
              const outgoing = start()
              const toastCount = toasts.length
              outgoing.complete?.({ errMsg: `${api}:fail cancel` })
              assert.equal(p.data.exporting, false)
              assert.match(p.data.exportStatus, /已取消导出，文件仍在本机/)
              assert.equal(toasts.length, toastCount)
            })
            await round33('success and fail keep their rendered result after complete', ({ file, start }) => {
              const first = start()
              const toastCount = toasts.length
              first.success()
              first.complete?.({ errMsg: `${api}:ok` })
              assert.equal(p.data.exporting, false)
              assert.match(p.data.exportStatus, succeeded)
              const second = start()
              second.fail({ errMsg: `${api}:fail unavailable` })
              second.complete?.({ errMsg: `${api}:fail unavailable` })
              assert.equal(p.data.exporting, false)
              assert.match(rowText(handler, file), failed)
              assert.doesNotMatch(rowText(handler, file), waiting)
              assert.equal(toasts.length, toastCount + 1)
            })
            await round33('onShow alone preserves a pending native request', async ({ start, control, count }) => {
              const outgoing = start()
              p.onHide(); await p.onShow()
              assert.equal(p.data.exporting, true)
              assert.match(p.data.exportStatus, waiting)
              assert.ok(control().attr.disabled)
              tap(control())
              assert.equal(requests.length, count + 1)
              outgoing.success()
              assert.match(p.data.exportStatus, succeeded)
            })
            await round33('onShow alone preserves an in-flight ZIP check', async ({ file, control, count }) => {
              if (handler === 'onSaveLocal') markLegacyReceipt(file)
              const held = holdExportDigest = {}
              tap(control())
              assert.equal(typeof held.complete, 'function')
              await p.onShow()
              assert.equal(p.data.exporting, true)
              assert.match(p.data.exportStatus, /正在校验备份卷/)
              assert.ok(control().attr.disabled)
              assert.equal(requests.length, count)
              held.complete()
              if (handler === 'onSaveLocal') {
                assert.equal(requests.length, count)
                assert.match(p.data.exportStatus, /校验通过，请再次轻点发到聊天/)
                tap(control())
              }
              assert.equal(requests.length, count + 1)
              requests.at(-1).success()
              assert.match(p.data.exportStatus, succeeded)
            })
            await round33('complete from an old session releases its lock without feedback', async ({ start }) => {
              const outgoing = start()
              const toastCount = toasts.length
              p.onHide(); switchSession('b', 'space'); await p.onShow()
              outgoing.complete?.({ errMsg: `${api}:fail cancel` })
              assert.equal(p.data.exporting, false)
              assert.equal(p.data.exportPath, '')
              assert.equal(p.data.exportStatus, '')
              assert.equal(p.data.exportError, '')
              assert.equal(toasts.length, toastCount)
              switchSession('a', 'space'); await p.onShow()
              const current = start()
              outgoing.complete({})
              assert.match(p.data.exportStatus, waiting)
              assert.equal(p.data.exporting, true)
              current.success()
              assert.match(p.data.exportStatus, succeeded)
            })
            await round33('complete after unload cannot touch either page or release a newer lock', async ({ start }) => {
              const old = start()
              const unloaded = p
              p.onUnload()
              const oldData = structuredClone(unloaded.data)
              p = createPage(); await p.onLoad()
              const current = start()
              old.complete?.({ errMsg: `${api}:fail cancel` })
              assert.deepEqual(structuredClone(unloaded.data), oldData)
              assert.match(p.data.exportStatus, waiting)
              assert.equal(p.data.exporting, true)
              current.success()
              assert.match(p.data.exportStatus, succeeded)
            })
          }
          console.log(`Round 33 export: ${round33Passed} passed, ${round33Failures.length} failed, 0 skipped`)
          if (round33Failures.length) throw new AggregateError(round33Failures, 'Round 33 native export regressions')

          for (const handler of ['onSaveLocal', 'onSaveToDisk']) {
            const volume = await downloadBatchedVolume(`stale-digest-${handler}`)
            const { path: batchedPath } = volume
            if (handler === 'onSaveLocal') markLegacyReceipt(batchedPath)
            const beforeExports = [shares.length, diskExports.length]
            const beforeDigests = digestRequests.length
            const held = holdExportDigest = {}
            tap(faultButton(handler, batchedPath))
            assert.equal(typeof held.complete, 'function')
            assert.equal(p.data.exporting, true)
            assert.deepEqual([shares.length, diskExports.length], beforeExports)

            fs.writeFileSync(batchedPath, damaged)
            storage.set(keyA, { ...storage.get(keyA), nextPart: 0, packages: [], pending: volume })
            await p.onShow()
            assert.deepEqual(digestRequests.slice(beforeDigests), [batchedPath, batchedPath])
            assert.equal(local(batchedPath).exportBlock, 'mismatch')
            assert.ok(storage.get(statusKey).includes(batchedPath))
            held.complete()
            assert.deepEqual([shares.length, diskExports.length], beforeExports, `${handler} must recheck the current ZIP state`)
            assert.equal(p.data.exporting, false)
            assert.equal(p.data.exportStatus, '')
          }
          console.log('PASS T1:R1 stale SHA-256 success: same-session onShow mismatch blocks chat and desktop export')

          const round34Failures = []
          let round34Passed = 0
          for (const handler of ['onSave', 'onSaveLocal', 'onSaveToDisk']) {
            const desktop = handler === 'onSaveToDisk'
            for (const timing of ['while hidden', 'after onShow', 'during retry after onShow']) {
              const name = `round 34 ${handler}: old digest ${timing}`
              try {
                const { path: file } = await downloadBatchedVolume(`hidden-export-${handler}`)
                if (!desktop) markLegacyReceipt(file)
                await p.onShow()
                const progress = structuredClone(storage.get(keyA))
                const operations = () => [...nativeOperations(), claims.length, transfers.length, unlinkCalls]
                const beforeOperations = operations()
                const beforeToasts = toasts.length
                const nativeCounts = () => [shares.length, diskExports.length]
                const callsSince = before => nativeCounts().map((count, index) => count - before[index])
                const control = () => faultButton(handler, file)
                const check = () => {
                  assert.equal(control()?.attr.disabled, false)
                  const before = digestRequests.length
                  const held = holdExportDigest = {}
                  tap(control())
                  assert.deepEqual(digestRequests.slice(before), [file])
                  assert.equal(typeof held.complete, 'function')
                  assert.equal(control().attr.disabled, true)
                  assert.match(p.data.exportStatus, /正在校验备份卷/)
                  return held
                }
                const initialCalls = nativeCounts()
                const old = check()
                assert.deepEqual(callsSince(initialCalls), [0, 0])

                p.onHide()
                if (timing === 'while hidden') old.complete()
                await p.onShow()
                const readyOnReturn = control()?.attr.disabled === false
                const feedbackOnReturn = [p.data.exportStatus, p.data.exportError]
                let retry
                if (timing === 'during retry after onShow' && readyOnReturn) retry = check()
                if (timing !== 'while hidden') old.complete()
                const staleCalls = callsSince(initialCalls)
                const checkingAfterStale = control()?.attr.disabled === true && /正在校验备份卷/.test(p.data.exportStatus)
                if (!retry && control()?.attr.disabled === false) retry = check()
                const beforeRetryDigest = nativeCounts()
                retry?.complete()
                if (!desktop) {
                  assert.deepEqual(callsSince(beforeRetryDigest), [0, 0])
                  assert.match(p.data.exportStatus, /校验通过，请再次轻点发到聊天/)
                  tap(control())
                }
                const retryCalls = callsSince(beforeRetryDigest)
                console.log(`${name}: stale shareFileMessage=${staleCalls[0]} saveFileToDisk=${staleCalls[1]}; retry shareFileMessage=${retryCalls[0]} saveFileToDisk=${retryCalls[1]}`)

                assert.deepEqual(staleCalls, [0, 0], 'the old digest must not open a native window')
                assert.equal(readyOnReturn, true)
                assert.deepEqual(feedbackOnReturn, ['', ''])
                if (timing === 'during retry after onShow') {
                  assert.equal(checkingAfterStale, true, 'the retry must still own its pending ZIP check')
                }
                assert.deepEqual(retryCalls, desktop ? [0, 1] : [1, 0])
                assert.match(p.data.exportStatus, desktop ? /等待微信保存结果/ : /等待微信发送结果/)
                const outgoing = (desktop ? diskExports : shares).at(-1)
                assert.equal(outgoing.filePath, file)
                outgoing.success()
                assert.match(p.data.exportStatus, desktop ? /已保存到电脑/ : /微信已反馈发送成功/)
                assert.equal(control().attr.disabled, false)
                assert.deepEqual(fs.readFileSync(file), fixtures[0].data)
                assert.deepEqual(storage.get(keyA), progress)
                assert.deepEqual(operations(), beforeOperations)
                assert.equal(toasts.length, beforeToasts)
                round34Passed++
              } catch (error) {
                round34Failures.push(error)
                console.error(`FAIL ${name}: ${error.message}`)
              } finally { holdExportDigest = undefined }
            }
          }
          console.log(`Round 34 export: ${round34Passed} passed, ${round34Failures.length} failed, 0 skipped`)
          if (round34Failures.length) throw new AggregateError(round34Failures, 'Round 34 hidden export regressions')

          const round35Failures = []
          let round35Passed = 0
          const recoveryButton = () => faultButton('onRecoverExportWait', undefined)
          const returnFromBackground = async () => { p.onHide(); await p.onShow() }
          const round35 = async (handler, label, run) => {
            const name = `round 35 ${handler}: ${label}`
            try {
              const { path: file } = await downloadBatchedVolume(`missing-export-${handler}`)
              const requests = handler === 'onSaveToDisk' ? diskExports : shares
              const nativeCounts = () => [shares.length, diskExports.length]
              const control = () => faultButton(handler, file)
              const start = () => {
                const before = requests.length
                assert.equal(control()?.attr.disabled, false)
                tap(control())
                assert.equal(requests.length, before + 1)
                assert.equal(requests.at(-1).filePath, file)
                return requests.at(-1)
              }
              const progress = structuredClone(storage.get(keyA))
              const operations = () => [...nativeOperations(), claims.length, transfers.length, unlinkCalls]
              const beforeOperations = operations()
              const beforeToasts = toasts.length
              await run({ file, control, start, nativeCounts })
              assert.deepEqual(fs.readFileSync(file), fixtures[0].data)
              assert.deepEqual(storage.get(keyA), progress)
              assert.deepEqual(operations(), beforeOperations)
              assert.equal(toasts.length, beforeToasts)
              round35Passed++
              console.log(`PASS ${name}`)
            } catch (error) {
              round35Failures.push(error)
              console.error(`FAIL ${name}: ${error.message}`)
            } finally {
              holdExportDigest = undefined
              switchSession('a', 'space')
            }
          }
          for (const handler of ['onSave', 'onSaveLocal', 'onSaveToDisk']) {
            await round35(handler, 'two returns, explicit confirmation and a separate retry', async ({ file, control, start, nativeCounts }) => {
              const before = nativeCounts()
              const old = start()
              const afterStart = nativeCounts()
              assert.equal(recoveryButton(), undefined)
              await p.onShow()
              assert.equal(recoveryButton(), undefined, 'onShow without onHide cannot offer recovery')
              await returnFromBackground()
              await returnFromBackground()
              assert.equal(p.data.exporting, true)
              assert.equal(control().attr.disabled, true)
              tap(control())
              assert.deepEqual(nativeCounts(), afterStart)
              assert.ok(recoveryButton(), `after two returns: exporting=${p.data.exporting}, disabled=${control().attr.disabled}, native share/save delta=${afterStart.map((count, i) => count - before[i]).join('/')}, recovery entry missing`)
              assert.match(pageText(), /先关闭微信.*窗口.*核对/)
              const confirmation = tap(recoveryButton())
              const firstModal = modal
              assert.match(firstModal.content, /先关闭微信.*窗口.*核对.*避免重复/)
              await tap(recoveryButton())
              assert.equal(modal, firstModal, 'repeat taps must not open another confirmation')
              await answer(confirmation, false)
              assert.equal(control().attr.disabled, true)
              assert.deepEqual(nativeCounts(), afterStart)

              const beforeRecovery = structuredClone([...storage])
              const beforeDigest = digestRequests.length
              await answer(tap(recoveryButton()))
              assert.equal(recoveryButton(), undefined)
              assert.equal(control().attr.disabled, false)
              assert.match(p.data.exportStatus, /已解除等待/)
              assert.deepEqual(nativeCounts(), afterStart)
              assert.deepEqual([...storage], beforeRecovery)
              assert.equal(digestRequests.length, beforeDigest)
              const current = start()
              assert.deepEqual(digestRequests.slice(beforeDigest), handler === 'onSaveToDisk' ? [file] : [])
              old.success()
              old.fail({ errMsg: 'late native error' })
              old.complete({})
              assert.equal(control().attr.disabled, true)
              assert.match(p.data.exportStatus, /等待微信.*结果/)
              current.success()
              assert.match(p.data.exportStatus, /已反馈发送成功|已保存到电脑/)
              assert.equal(control().attr.disabled, false)
              console.log(`${handler}: after two returns native delta=${afterStart.map((count, i) => count - before[i]).join('/')}; recovery opened 0 windows; manual retry opened 1`)
            })
          }
          await round35('onSaveLocal', 'ZIP validation cannot be recovered as a native wait', async ({ file, control, nativeCounts }) => {
            markLegacyReceipt(file)
            const before = nativeCounts()
            const held = holdExportDigest = {}
            tap(control())
            assert.match(p.data.exportStatus, /正在校验备份卷/)
            await p.onShow()
            assert.equal(recoveryButton(), undefined)
            await returnFromBackground()
            held.complete()
            assert.equal(recoveryButton(), undefined)
            assert.equal(control().attr.disabled, false)
            assert.deepEqual(nativeCounts(), before)
          })
          await round35('onSaveLocal', 'native result wins over late confirmation and protects the new wait', async ({ control, start }) => {
            const old = start()
            await returnFromBackground()
            const confirmation = tap(recoveryButton())
            const oldModal = modal
            old.success()
            assert.equal(recoveryButton(), undefined)
            assert.match(p.data.exportStatus, /已反馈发送成功/)
            const current = start()
            await returnFromBackground()
            oldModal.success({ confirm: true })
            await confirmation
            assert.equal(control().attr.disabled, true)
            assert.ok(recoveryButton())
            current.complete({})
            assert.equal(recoveryButton(), undefined)
            assert.match(p.data.exportStatus, /未收到微信发送结果/)
          })
          await round35('onSaveLocal', 'session round trip invalidates a pending confirmation', async ({ control, start, nativeCounts }) => {
            const outgoing = start()
            await returnFromBackground()
            const confirmation = tap(recoveryButton())
            const afterStart = nativeCounts()
            switchSession('b', 'space'); switchSession('a', 'space')
            await answer(confirmation)
            assert.equal(control().attr.disabled, true)
            assert.deepEqual(nativeCounts(), afterStart)
            await returnFromBackground()
            await answer(tap(recoveryButton()))
            assert.equal(control().attr.disabled, false)
            assert.deepEqual(nativeCounts(), afterStart)
            const current = start()
            outgoing.complete({ errMsg: 'old session cancel' })
            assert.match(p.data.exportStatus, /等待微信发送结果/)
            current.success()
          })
          await round35('onSaveToDisk', 'hiding invalidates confirmation without losing the native wait', async ({ control, start }) => {
            const outgoing = start()
            await returnFromBackground()
            const confirmation = tap(recoveryButton())
            const oldModal = modal
            await returnFromBackground()
            oldModal.success({ confirm: true })
            await confirmation
            assert.equal(control().attr.disabled, true)
            assert.ok(recoveryButton())
            outgoing.complete({})
            assert.equal(recoveryButton(), undefined)
          })
          console.log(`Round 35 export: ${round35Passed} passed, ${round35Failures.length} failed, 0 skipped`)
          if (round35Failures.length) throw new AggregateError(round35Failures, 'Round 35 manual export recovery regressions')

          const round36Failures = []
          let round36Passed = 0
          for (const [binding, ending, exportBinding] of [
            ['onDeleteLocal', 'complete-only'],
            ['onAbandon', 'complete-only'],
            ['onRecoverExportWait', 'complete-only', 'onSave'],
            ['onRecoverExportWait', 'complete-only', 'onSaveLocal'],
            ['onDeleteLocal', 'hide'],
            ['onAbandon', 'unload'],
            ['onRecoverExportWait', 'hide', 'onSaveLocal'],
            ['onRecoverExportWait', 'unload', 'onSaveToDisk'],
          ]) {
            const name = `round 36 ${binding} ${ending}${exportBinding ? ` via ${exportBinding}` : ''}`
            const deleting = binding === 'onDeleteLocal'
            const recovering = binding === 'onRecoverExportWait'
            try {
              await setScenario(`modal-${binding}`)
              await p.onStart()
              const { path: file } = p.data.packages[0]
              assert.equal(p.data.nextPart, 1)
              const exportButton = () => faultButton(exportBinding, file)
              const startNativeWait = async () => {
                const requests = exportBinding === 'onSaveToDisk' ? diskExports : shares
                const before = requests.length
                assert.equal(exportButton()?.attr.disabled, false)
                tap(exportButton())
                assert.equal(requests.length, before + 1)
                assert.equal(requests.at(-1).filePath, file)
                await returnFromBackground()
                assert.equal(recoveryButton()?.tag, 'wx-button')
              }
              if (recovering) await startNativeWait()
              const confirmationButton = () => faultButton(binding, deleting ? file : undefined)
              const open = () => {
                const button = confirmationButton()
                if (button?.tag !== 'wx-button' || button.attr.disabled) return
                modal = null
                const action = tap(button)
                const observed = { dialog: modal, result: 'pending' }
                assert.equal(typeof action?.then, 'function')
                // Observe settlement across a turn without awaiting a possibly orphaned handler.
                action.then(() => { observed.result = 'fulfilled' }, error => { observed.result = String(error) })
                return observed
              }
              const saved = structuredClone([...storage])
              const beforeFiles = fs.readdirSync(wx.env.USER_DATA_PATH).sort()
              const operations = () => [...nativeOperations(), claims.length, transfers.length, digestRequests.length,
                shares.length, diskExports.length, toasts.length]
              const beforeOperations = operations()
              const beforeUnlinks = unlinkCalls
              const beforeRemovals = removeAttempts.length
              const assertPreserved = () => {
                assert.deepEqual([...storage], saved)
                assert.deepEqual(fs.readdirSync(wx.env.USER_DATA_PATH).sort(), beforeFiles)
                assert.deepEqual(fs.readFileSync(file), fixtures[0].data)
                assert.equal(unlinkCalls, beforeUnlinks)
                assert.equal(removeAttempts.length, beforeRemovals)
                assert.deepEqual(operations(), beforeOperations)
              }
              const old = open()
              assert.equal(old?.dialog?.title, deleting ? '删除小程序内的备份包？' : recovering ? '解除导出等待？' : '放弃本次备份进度？')
              const closed = { errMsg: 'showModal:ok', confirm: true }
              if (ending === 'hide') p.onHide()
              if (ending === 'unload') p.onUnload()
              const oldPageData = ending === 'unload' ? structuredClone(p.data) : undefined
              const hasComplete = typeof old.dialog.complete === 'function'
              old.dialog.complete?.(closed)
              await tick()
              const { working, exporting } = p.data
              if (ending === 'hide') await p.onShow()
              assertPreserved()
              if (ending === 'unload') {
                assert.equal(old.result, 'fulfilled')
                assert.deepEqual(structuredClone(p.data), oldPageData)
                p = createPage(); await p.onLoad()
                if (recovering) await startNativeWait()
              }
              const retry = open()
              console.log(`${name}: complete=${hasComplete}, action=${old.result}, working=${working}, exporting=${exporting}, retryDialogs=${Number(!!retry?.dialog)}, unlinks=${unlinkCalls - beforeUnlinks}, progressRemovals=${removeAttempts.slice(beforeRemovals).filter(key => key === keyA).length}`)
              assert.equal(old.result, 'fulfilled', 'the first handler must settle before retry or cleanup')
              if (ending !== 'unload') {
                assert.equal(working, false)
                assert.equal(exporting, recovering)
              }
              assert.ok(retry?.dialog, 'retry must open a new confirmation')
              assert.notEqual(retry.dialog, old.dialog)
              const dataBeforeLateCallbacks = structuredClone(p.data)
              old.dialog.success({ confirm: true })
              old.dialog.complete?.(closed)
              await tick()
              assert.equal(retry.result, 'pending', 'late callbacks must leave the new confirmation pending')
              assert.deepEqual(structuredClone(p.data), dataBeforeLateCallbacks)
              if (ending !== 'unload') assertPreserved()

              const beforeConfirmation = operations()
              const storageBeforeConfirmation = structuredClone([...storage])
              retry.dialog.success({ confirm: true })
              retry.dialog.complete?.(closed)
              await tick()
              assert.equal(retry.result, 'fulfilled')
              assert.equal(p.data.working, false)
              assert.deepEqual(operations(), beforeConfirmation)
              if (deleting) {
                assert.equal(unlinkCalls, beforeUnlinks + 1)
                assert.equal(fs.existsSync(file), false)
                assert.equal(storage.get(keyA).nextPart, 1)
                assert.deepEqual(Array.from(storage.get(keyA).deletedParts), [0])
              } else if (recovering) {
                assert.match(p.data.exportStatus, /已解除等待/)
                assert.equal(recoveryButton(), undefined)
                assert.equal(exportButton()?.attr.disabled, false)
                assert.deepEqual([...storage], storageBeforeConfirmation)
                assert.deepEqual(fs.readFileSync(file), fixtures[0].data)
                assert.equal(unlinkCalls, beforeUnlinks)
              } else {
                assert.equal(storage.has(keyA), false)
                assert.deepEqual(removeAttempts.slice(beforeRemovals), [keyA])
                assert.equal(control('生成备份')?.attr.disabled, false)
                assert.deepEqual(fs.readFileSync(file), fixtures[0].data)
                assert.equal(unlinkCalls, beforeUnlinks)
              }
              round36Passed++
              console.log(`PASS ${name}`)
            } catch (error) {
              round36Failures.push(error)
              console.error(`FAIL ${name}: ${error.message}`)
            } finally {
              p.onUnload()
              await tick()
            }
          }
          console.log(`Round 36 confirmation: ${round36Passed} passed, ${round36Failures.length} failed, 0 skipped`)
          if (round36Failures.length) throw new AggregateError(round36Failures, 'Round 36 modal confirmation regressions')

          const round159Failures = []
          let round159Passed = 0
          const round159 = async (label, run) => {
            const { getFileSystemManager, pageScrollTo } = wx
            try {
              await run()
              round159Passed++
              console.log(`PASS round 159 ${label}`)
            } catch (error) {
              round159Failures.push(error)
              console.error(`FAIL round 159 ${label}: ${error.message}`)
            } finally {
              p.onUnload()
              await tick()
              switchSession('a', 'space')
              Object.assign(wx, { getFileSystemManager, pageScrollTo })
            }
          }
          const seedDownloadedVolumes = async (label, pending = false, count = 3) => {
            await setScenario(label)
            const volumes = fixtures.slice(0, count).map(({ receipt, sourcePath }, part) => {
              const { name, missing, bytes, sha256 } = receipt
              const file = path.join(wx.env.USER_DATA_PATH, `${continuityInfo.createdAt}-${name}`)
              fs.copyFileSync(sourcePath, file)
              return { path: file, name, part, missing, bytes, sha256 }
            })
            const nextPart = pending ? count - 1 : count
            const progress = { info: continuityInfo, nextPart, packages: volumes.slice(0, nextPart), ...(pending ? { pending: volumes[nextPart] } : {}) }
            storage.set(keyA, progress)
            return { volumes, progress }
          }
          const localDiskButton = file => nodes(render(p.data)).filter(node => node.attr?.class?.split(/\s+/).includes('package'))
            .map(row => nodes(row)).find(children => children.some(node => node.attr?.bindtap === 'onDeleteLocal' && node.attr['data-path'] === file))
            ?.find(node => node.attr?.bindtap === 'onSaveToDisk' && node.attr['data-path'] === file)
          const startDiskSave = file => {
            const button = localDiskButton(file)
            assert.equal(button?.attr.disabled, false)
            tap(button)
          }
          const savedRowCount = file => nodes(render(p.data)).filter(node => node.attr?.class?.split(/\s+/).includes('package'))
            .map(row => nodes(row)).filter(children => children.some(node => node.attr?.['data-path'] === file) &&
              children.some(node => node.children.some(child => typeof child === 'string' && child.includes('已保存到电脑')))).length
          const counts = () => [...nativeOperations(), claims.length, transfers.length, unlinkCalls]
          const holdZipChecks = () => {
            const getManager = wx.getFileSystemManager
            const requests = []
            wx.getFileSystemManager = () => ({ ...getManager(), getFileInfo: options => requests.push(options) })
            return requests
          }
          const checkedZip = (request, volume) => {
            assert.equal(request.filePath, volume.path)
            assert.equal(request.digestAlgorithm, 'sha256')
            const data = fs.readFileSync(request.filePath)
            request.success({ size: data.length, digest: createHash('sha256').update(data).digest('hex') })
          }
          const hashComplete = request => request.complete?.({ errMsg: 'getFileInfo:ok' })

          await round159('sequential desktop saves retain earlier volume receipts', async () => {
            const { volumes, progress } = await seedDownloadedVolumes('sequential-desktop')
            await coldOpen()
            const scrolls = []
            wx.pageScrollTo = options => scrolls.push(options.selector)
            tap(control('查看本机备份'))
            assert.deepEqual(scrolls, ['#local-backups'])
            assert.match(pageText(), /本机共有 3 个 ZIP 文件/)
            const beforeDisk = diskExports.length
            const beforeOps = counts()
            startDiskSave(volumes[0].path)
            diskExports.at(-1).success()
            assert.equal(savedRowCount(volumes[0].path), 2)
            startDiskSave(volumes[1].path)
            p.onHide(); await p.onShow()
            diskExports[beforeDisk].fail({ errMsg: 'saveFileToDisk:fail late' })
            assert.match(pageText(), /等待微信保存结果/)
            const firstDuringSecond = savedRowCount(volumes[0].path)
            diskExports.at(-1).success()
            startDiskSave(volumes[2].path)
            diskExports.at(-1).success()
            const afterAll = volumes.map(volume => savedRowCount(volume.path))
            console.log(`round 159 desktop rows: during volume 2, volume 1=${firstDuringSecond}; after volume 3=${afterAll.join('/')}; native saves=${diskExports.length - beforeDisk}`)
            assert.deepEqual(diskExports.slice(beforeDisk).map(request => request.filePath), volumes.map(volume => volume.path))
            assert.deepEqual(counts(), beforeOps)
            assert.deepEqual(storage.get(keyA), progress)
            assert.equal(control('下载第 4 卷')?.attr.disabled, false)
            assert.equal(firstDuringSecond, 2)
            assert.deepEqual(afterAll, [2, 2, 2])
          })

          await round159('cancellation and account change clear only the appropriate feedback', async () => {
            const { volumes: [first, second] } = await seedDownloadedVolumes('cancel-desktop')
            await coldOpen()
            startDiskSave(first.path)
            const cancelled = diskExports.at(-1)
            cancelled.fail({ errMsg: 'saveFileToDisk:fail user cancel' })
            assert.match(pageText(), /已取消导出，文件仍在本机/)
            startDiskSave(second.path)
            cancelled.success()
            assert.equal(savedRowCount(first.path), 0)
            assert.match(pageText(), /等待微信保存结果/)
            diskExports.at(-1).success()
            assert.equal(savedRowCount(second.path), 2)
            p.onHide(); switchSession('b', 'space'); await p.onShow()
            assert.equal(savedRowCount(second.path), 0)
            p.onHide(); switchSession('a', 'space'); await p.onShow()
            assert.equal(savedRowCount(second.path), 0)
            assert.equal(localDiskButton(second.path).attr.disabled, false)
          })

          await round159('a deleted path does not carry a receipt to a later file', async () => {
            const { volumes: [first, second] } = await seedDownloadedVolumes('removed-desktop')
            await coldOpen()
            startDiskSave(first.path)
            diskExports.at(-1).success()
            startDiskSave(second.path)
            diskExports.at(-1).success()
            await answer(tap(faultButton('onDeleteLocal', first.path)))
            assert.equal(fs.existsSync(first.path), false)
            fs.copyFileSync(fixtures[0].sourcePath, first.path)
            p.onHide(); await p.onShow()
            assert.ok(localDiskButton(first.path))
            assert.equal(savedRowCount(first.path), 0)
            assert.equal(savedRowCount(second.path), 2)
            assert.deepEqual(storage.get(keyA).deletedParts, [0])
          })

          await round159('cold reopen of a journaled ZIP with only a checksum complete callback', async () => {
            const { volumes, progress } = await seedDownloadedVolumes('pending-complete', true)
            const pending = volumes[2]
            const beforeOps = counts()
            const digests = holdZipChecks()
            const opening = coldOpen()
            await tick()
            assert.deepEqual(digests.map(request => request.filePath), [pending.path])
            hashComplete(digests[0])
            await tick()
            const retryButton = control('重试校验此卷')
            console.log(`round 159 reopen: working=${p.data.working}; retry=${retryButton?.attr.disabled === false}; confirmed=${p.data.packages.length}`)
            assert.equal(p.data.working, false)
            await opening
            assert.equal(retryButton?.attr.disabled, false)
            assert.deepEqual(storage.get(keyA), progress)
            assert.match(pageText(), /暂时无法校验备份卷，ZIP 已留在本机/)
            const retry = tap(retryButton)
            await tick()
            assert.deepEqual(digests.map(request => request.filePath), [pending.path, pending.path])
            checkedZip(digests[0], pending)
            await tick()
            assert.equal(p.data.working, true)
            assert.deepEqual(storage.get(keyA), progress)
            checkedZip(digests[1], pending)
            hashComplete(digests[1])
            await retry
            assert.equal(storage.get(keyA).pending, undefined)
            assert.deepEqual(storage.get(keyA).packages, volumes)
            assert.equal(control('下载第 4 卷')?.attr.disabled, false)
            assert.deepEqual(counts(), beforeOps)
            assert.deepEqual(fs.readFileSync(pending.path), fixtures[2].data)
          })

          await round159('desktop checksum complete alone makes the same ZIP retryable', async () => {
            const { volumes: [first, second], progress } = await seedDownloadedVolumes('desktop-complete')
            await coldOpen()
            const beforeOps = counts()
            const beforeDisk = diskExports.length
            const digests = holdZipChecks()
            startDiskSave(first.path)
            hashComplete(digests[0])
            const recheck = faultButton('onRecheckLocal', first.path)
            console.log(`round 159 desktop checksum: exporting=${p.data.exporting}; recheck=${recheck?.attr.disabled === false}; native saves=${diskExports.length - beforeDisk}`)
            assert.equal(p.data.exporting, false)
            assert.equal(recheck?.attr.disabled, false)
            assert.equal(localDiskButton(first.path), undefined)
            assert.equal(localDiskButton(second.path)?.attr.disabled, false)
            assert.equal(diskExports.length, beforeDisk)
            const retry = tap(recheck)
            checkedZip(digests[0], first)
            assert.equal(p.data.working, true)
            assert.equal(diskExports.length, beforeDisk)
            checkedZip(digests[1], first)
            hashComplete(digests[1])
            await retry
            startDiskSave(first.path)
            checkedZip(digests[2], first)
            hashComplete(digests[2])
            assert.equal(diskExports.length, beforeDisk + 1)
            assert.equal(diskExports.at(-1).filePath, first.path)
            diskExports.at(-1).success()
            assert.equal(savedRowCount(first.path), 2)
            assert.deepEqual(storage.get(keyA), progress)
            assert.deepEqual(fs.readFileSync(first.path), fixtures[0].data)
            assert.deepEqual(counts(), beforeOps)
          })
          console.log(`Round 159 local backup: ${round159Passed} passed, ${round159Failures.length} failed, 0 skipped`)
          if (round159Failures.length) throw new AggregateError(round159Failures, 'Round 159 local backup regressions')

          const round162Failures = []
          let round162Passed = 0
          const round162 = async (label, run) => {
            const { downloadFile } = wx
            const cloudDownload = wx.cloud.downloadFile
            const previousClock = clock
            try {
              await run()
              round162Passed++
              console.log(`PASS round 162 ${label}`)
            } catch (error) {
              round162Failures.push(error)
              console.error(`FAIL round 162 ${label}: ${error.message}`)
            } finally {
              p.onUnload()
              wx.downloadFile = downloadFile
              wx.cloud.downloadFile = cloudDownload
              exportAtBoundary = continuityReceipt
              clock = previousClock
            }
          }
          const tapVolume = label => {
            const node = control(label)
            assert.equal(node?.attr.disabled, false, label)
            return tap(node)
          }

          for (const repair of [false, true]) {
            await round162(`late ${repair ? 'repair' : 'download'} tap cannot target the next volume`, async () => {
              const { volumes } = await seedDownloadedVolumes(`stale-volume-${repair}`, false, repair ? 3 : 2)
              if (repair) for (const volume of volumes.slice(0, 2)) fs.unlinkSync(volume.path)
              await coldOpen()
              const oldLabel = repair ? '补领第 1 卷' : '下载第 3 卷'
              const old = control(oldLabel)
              assert.equal(old?.attr.disabled, false)
              const before = claims.length
              await tap(old)
              const nextLabel = repair ? '补领第 2 卷' : '下载第 4 卷'
              assert.equal(control(nextLabel)?.attr.disabled, false)
              const afterFirst = counts()
              const saved = structuredClone(storage.get(keyA))
              await tap(old)
              assert.deepEqual(counts(), afterFirst, 'the delayed tap must not make any file or cloud requests')
              assert.deepEqual(storage.get(keyA), saved)
              await tapVolume(nextLabel)
              if (repair) await tapVolume('下载第 4 卷')
              assert.deepEqual(claims.slice(before), repair ? [1, 2, 4] : [3, 4])
              assert.equal(storage.get(keyA).nextPart, 4)
            })
          }

          for (const foreground of [false, true]) {
            await round162(`same-path repair after ${foreground ? 'foreground refresh' : 'continue'} discards only the old ZIP receipt`, async () => {
              const { volumes: [first, second] } = await seedDownloadedVolumes(`repair-desktop-${foreground}`, false, 2)
              await coldOpen()
              const beforeSaves = diskExports.length
              for (const volume of [second, first]) {
                startDiskSave(volume.path)
                diskExports.at(-1).success()
                assert.equal(savedRowCount(volume.path), 2)
              }
              exportAtBoundary = request => {
                assert.equal(request.part, 0)
                continuityReceipt(request)
                return { ...fixtures[3].receipt, name: first.name }
              }
              fs.unlinkSync(first.path)
              const before = counts()
              if (foreground) { p.onHide(); await p.onShow() }
              else await tapVolume('下载第 3 卷')
              assert.deepEqual(counts(), before)
              await tapVolume('补领第 1 卷')
              const progress = storage.get(keyA)
              assert.equal(progress.packages[0].path, first.path)
              assert.notEqual(progress.packages[0].sha256, first.sha256)
              assert.deepEqual(fs.readFileSync(first.path), fixtures[3].data)
              assert.deepEqual(fs.readFileSync(second.path), fixtures[1].data)
              assert.equal(control('下载第 3 卷')?.attr.disabled, false)
              assert.equal(diskExports.length, beforeSaves + 2)
              assert.equal(savedRowCount(first.path), 0)
              assert.equal(savedRowCount(second.path), 2)
              startDiskSave(first.path)
              assert.equal(diskExports.length, beforeSaves + 3)
              assert.equal(diskExports.at(-1).filePath, first.path)
              diskExports.at(-1).success()
              assert.equal(savedRowCount(first.path), 2)
              assert.equal(savedRowCount(second.path), 2)
            })
          }

          await round162('an unchanged ZIP can be explicitly exported again after continuing the batch', async () => {
            const { volumes: [first, second] } = await seedDownloadedVolumes('repeat-desktop', false, 2)
            await coldOpen()
            const beforeSaves = diskExports.length
            for (const volume of [second, first]) {
              startDiskSave(volume.path)
              diskExports.at(-1).success()
            }
            await tapVolume('下载第 3 卷')
            assert.deepEqual(fs.readFileSync(first.path), fixtures[0].data)
            assert.equal(savedRowCount(first.path), 2)
            const before = counts()
            const beforeDigests = digestRequests.length
            startDiskSave(first.path)
            assert.equal(diskExports.length, beforeSaves + 3)
            assert.equal(diskExports.at(-1).filePath, first.path)
            assert.deepEqual(digestRequests.slice(beforeDigests), [first.path])
            assert.equal(savedRowCount(second.path), 2)
            diskExports.at(-1).success()
            assert.equal(savedRowCount(first.path), 2)
            assert.deepEqual(counts(), before)
          })

          for (const route of ['missing URL', 'rejected URL', 'cloud restored', 'fresh URL']) {
            await round162(`URL recovery after cold reopen: ${route}`, async () => {
              const { volumes } = await seedDownloadedVolumes('resume-signed-url', false, 2)
              const fixture = fixtures[2]
              const { receipt } = fixture
              const freshURL = `${receipt.url}-refreshed`
              const refreshed = { ...receipt, url: route === 'fresh URL' ? freshURL : route === 'rejected URL' ? receipt.url : undefined }
              const requests = [], https = [], cloud = []
              let cloudRestored = false
              clock = Date.now()
              exportAtBoundary = request => {
                requests.push({ ...request })
                return requests.length === 1 ? receipt : requests.length === 2 ? refreshed : { ...receipt, url: freshURL }
              }
              wx.downloadFile = ({ url, filePath, success }) => {
                https.push(url)
                if (url !== freshURL) { success({ statusCode: 403 }); return }
                fs.copyFileSync(fixture.sourcePath, filePath)
                success({ statusCode: 200 })
              }
              wx.cloud.downloadFile = async ({ fileID }) => {
                cloud.push(fileID)
                return cloudRestored ? cloudTemporaryCopy(fixture.sourcePath) : { statusCode: 503 }
              }
              const getManager = wx.getFileSystemManager
              wx.getFileSystemManager = () => ({ ...getManager(), copyFile({ srcPath, destPath, success }) {
                fs.copyFileSync(srcPath, destPath)
                success()
              } })
              try {
                await coldOpen()
                const result = () => storage.get(keyA).receipts[2].result
                const beforeDigests = digestRequests.length
                await tapVolume('下载第 3 卷')
                assert.equal(result().retry, 'url')
                await coldOpen()
                await tapVolume('下载第 3 卷')
                if (route !== 'fresh URL') {
                  const attemptedAt = result().attemptedRecovery.url
                  assert.equal(storage.get(keyA).nextPart, 2)
                  assert.equal(https.length, route === 'rejected URL' ? 2 : 1)
                  clock = attemptedAt + 59_999
                  await coldOpen()
                  cloudRestored = route === 'cloud restored'
                  await tapVolume('下载第 3 卷')
                  assert.equal(requests.length, 2, 'do not claim again inside the recovery cooldown')
                  if (!cloudRestored) {
                    assert.equal(storage.get(keyA).nextPart, 2)
                    clock++
                    await tapVolume('下载第 3 卷')
                  }
                }
                const progress = storage.get(keyA)
                const usedFreshURL = route !== 'cloud restored'
                const expectedClaims = route === 'fresh URL' || cloudRestored ? 2 : 3
                const expectedOldHTTPS = route === 'rejected URL' ? 3 : 1
                assert.equal(progress.nextPart, 3)
                assert.equal(progress.pending, undefined)
                assert.equal(result().retry, undefined)
                assert.equal(result().attemptedRecovery, undefined)
                assert.deepEqual(requests, Array.from({ length: expectedClaims }, () => ({ coupleId: 'space', snapshotFileID: continuityInfo.snapshotFileID, part: 2 })))
                assert.deepEqual(https, [...Array(expectedOldHTTPS).fill(receipt.url), ...(usedFreshURL ? [freshURL] : [])])
                assert.deepEqual(cloud, Array(route === 'fresh URL' ? 1 : 3).fill(receipt.fileID))
                assert.equal(digestRequests.length - beforeDigests, 1)
                for (const volume of [...volumes, progress.packages[2]]) {
                  assert.deepEqual(fs.readFileSync(volume.path), fixtures[volume.part].data)
                }
                assert.equal(control('下载第 4 卷')?.attr.disabled, false)
              } finally { wx.getFileSystemManager = getManager }
            })
          }
          await round162('repairing an earlier ZIP preserves the next volume’s cloud recovery', async () => {
            const { volumes, progress } = await seedDownloadedVolumes('adjacent-volume-recovery', false, 2)
            const third = fixtures[2].receipt
            const requests = []
            exportAtBoundary = request => {
              requests.push({ ...request })
              if (request.part === 0) return fixtures[0].receipt
              return request.replaceFileID ? { ...fixtures[3].receipt, name: third.name } : third
            }
            const download = wx.downloadFile
            wx.downloadFile = options => options.url === third.url ? options.success({ statusCode: 403 }) : download(options)
            wx.cloud.downloadFile = async ({ fileID }) => {
              assert.equal(fileID, third.fileID)
              return { statusCode: 404 }
            }
            await coldOpen()
            await tapVolume('下载第 3 卷')
            const interrupted = structuredClone(storage.get(keyA))
            assert.equal(interrupted.receipts[2].result.retry, 'file')
            fs.unlinkSync(volumes[0].path)
            await coldOpen()
            await tapVolume('补领第 1 卷')
            const repaired = storage.get(keyA)
            assert.equal(repaired.nextPart, 2)
            assert.equal(repaired.repairPending, undefined)
            assert.deepEqual(repaired.pending, interrupted.pending)
            assert.deepEqual(repaired.receipts[2], interrupted.receipts[2])
            await tapVolume('下载第 3 卷')
            const resumed = storage.get(keyA)
            assert.equal(resumed.nextPart, 3)
            assert.equal(resumed.pending, undefined)
            assert.equal(resumed.receipts[2].result.retry, undefined)
            assert.equal(resumed.receipts[2].result.fileID, fixtures[3].receipt.fileID)
            assert.deepEqual(requests, [
              { coupleId: 'space', snapshotFileID: progress.info.snapshotFileID, part: 2 },
              { coupleId: 'space', snapshotFileID: progress.info.snapshotFileID, part: 0 },
              { coupleId: 'space', snapshotFileID: progress.info.snapshotFileID, part: 2, replaceFileID: third.fileID },
            ])
            assert.deepEqual(fs.readFileSync(volumes[0].path), fixtures[0].data)
            assert.deepEqual(fs.readFileSync(volumes[1].path), fixtures[1].data)
            assert.deepEqual(fs.readFileSync(resumed.packages[2].path), fixtures[3].data)
          })
          console.log(`Round 162 local backup: ${round162Passed} passed, ${round162Failures.length} failed, 0 skipped`)
          if (round162Failures.length) throw new AggregateError(round162Failures, 'Round 162 backup continuation regressions')

          const round165Failures = []
          let round165Passed = 0
          const round165 = async (label, run) => {
            const { getFileSystemManager, downloadFile } = wx
            try {
              await run()
              round165Passed++
              console.log(`PASS round 165 ${label}`)
            } catch (error) {
              round165Failures.push(error)
              console.error(`FAIL round 165 ${label}: ${error.message}`)
            } finally {
              p.onUnload()
              Object.assign(wx, { getFileSystemManager, downloadFile })
              noDigest = false
            }
          }
          const confirmRename = request => {
            fs.renameSync(request.oldPath, request.newPath)
            request.success()
            request.complete?.({ errMsg: 'rename:ok' })
          }
          const watchBackupWrites = () => {
            const manager = wx.getFileSystemManager
            const writes = { renames: [], unlinks: [], unreadablePath: '', unreadableDirectory: false, autoRename: false }
            wx.getFileSystemManager = () => ({
              ...manager(),
              readdirSync(dir) {
                if (writes.unreadableDirectory) throw new Error('synthetic directory read failure')
                return fs.readdirSync(dir)
              },
              statSync(file) {
                if (file === writes.unreadablePath) throw new Error('synthetic stat failure')
                return wechatStat(file)
              },
              rename(request) {
                assert.equal(fs.existsSync(request.newPath), false)
                writes.renames.push(request)
                if (writes.autoRename) confirmRename(request)
              },
              unlink(request) { writes.unlinks.push(request) },
            })
            wx.downloadFile = ({ url, filePath, success }) => {
              const part = fixtures.findIndex(({ receipt }) => receipt.url === url)
              assert.ok(part >= 0, `expected fixture URL, got ${url}`)
              transfers.push(part + 1)
              fs.copyFileSync(fixtures[part].sourcePath, filePath)
              success({ statusCode: 200 })
            }
            return writes
          }
          const completeOnly = async (request, action, api, wroteFile) => {
            // Give complete a contradictory message so only the disk state can settle the write.
            const result = { errMsg: `${api}:${wroteFile ? 'fail synthetic' : 'ok'}` }
            request.complete?.(result)
            const settled = await Promise.race([action.then(() => true), tick().then(() => false)])
            if (!settled && !request.complete) {
              // Release the original implementation's pending action after recording the failure.
              if (wroteFile) request.success()
              else request.fail(result)
              await action
            }
            assert.equal(settled, true, `${api} complete alone must settle the action`)
          }
          const lateWriteCallbacks = request => {
            request.success()
            request.fail({ errMsg: 'late synthetic failure' })
            request.complete?.({ errMsg: 'late synthetic complete' })
          }
          const reopenDuringWrite = async () => {
            const old = p
            old.onUnload()
            old.setData = () => assert.fail('a file callback updated an unloaded backup page')
            p = createPage()
            const opened = p.onLoad()
            await tick()
            assert.equal(p.loading, true, 'the new page must wait for the native writer')
            return { opened }
          }
          const assertVolumeBytes = (volume, part) => assert.deepEqual(fs.readFileSync(volume.path), fixtures[part].data)

          for (const outcome of ['written', 'missing', 'stat failure', 'directory failure', 'digest unavailable', 'name collision', 'reopen']) {
            await round165(`rename complete only: ${outcome}`, async () => {
              const { volumes } = await seedDownloadedVolumes('r165-rename', false, 2)
              await coldOpen()
              const writes = watchBackupWrites()
              const beforeClaims = claims.length, beforeTransfers = transfers.length
              const { length: beforeDigests } = digestRequests
              const downloadThird = control('下载第 3 卷')
              assert.equal(downloadThird?.attr.disabled, false)
              const action = tap(downloadThird)
              await tick()
              assert.equal(writes.renames.length, 1)
              const [request] = writes.renames
              const journal = structuredClone(storage.get(keyA))
              assert.equal(journal.pending.path, request.newPath)
              assert.equal(journal.nextPart, 2)
              const written = ['written', 'stat failure', 'digest unavailable', 'reopen'].includes(outcome)
              if (written) fs.renameSync(request.oldPath, request.newPath)
              if (outcome === 'name collision') fs.copyFileSync(fixtures[3].sourcePath, request.newPath)
              if (outcome === 'stat failure') writes.unreadablePath = request.newPath
              if (outcome === 'directory failure') writes.unreadableDirectory = true
              if (outcome === 'digest unavailable') noDigest = true
              await tap(downloadThird)
              assert.equal(writes.renames.length, 1)
              let settled = action
              if (outcome === 'reopen') {
                const { opened } = await reopenDuringWrite()
                await p.onContinue()
                settled = Promise.all([action, opened])
              } else {
                p.onHide(); await p.onShow()
                assert.equal(p.data.working, true)
              }
              await completeOnly(request, settled, 'rename', written)
              assert.equal(p.data.working, false)
              assert.deepEqual(claims.slice(beforeClaims), [3])
              assert.deepEqual(transfers.slice(beforeTransfers), [3])
              assert.equal(writes.renames.length, 1)
              assert.equal(writes.unlinks.length, 0)
              volumes.forEach(assertVolumeBytes)

              if (outcome === 'written' || outcome === 'reopen') {
                assert.equal(control('下载第 4 卷')?.attr.disabled, false)
                assert.equal(storage.get(keyA).pending, undefined)
                assert.equal(storage.get(keyA).nextPart, 3)
                assertVolumeBytes(storage.get(keyA).packages[2], 2)
                assert.ok(digestRequests.slice(beforeDigests).includes(request.newPath))
                const recovered = structuredClone(storage.get(keyA))
                lateWriteCallbacks(request)
                await tap(downloadThird)
                await coldOpen()
                assert.deepEqual(storage.get(keyA), recovered)
              } else {
                assert.equal(storage.get(keyA).nextPart, 2)
                assert.deepEqual(storage.get(keyA).pending, journal.pending)
                assert.equal(control('下载第 4 卷'), undefined)
              }

              if (outcome === 'stat failure' || outcome === 'digest unavailable' || outcome === 'directory failure') {
                const retry = outcome === 'directory failure' ? '重读本机备份' : '重试校验此卷'
                assert.equal(control('下载第 3 卷'), undefined)
                await tapVolume(retry)
                assert.equal(storage.get(keyA).nextPart, 2)
                assert.equal(writes.renames.length, 1)
                assert.deepEqual(transfers.slice(beforeTransfers), [3])
                assert.equal(fs.existsSync(request.oldPath), outcome === 'directory failure')
                writes.unreadablePath = ''
                writes.unreadableDirectory = noDigest = false
                lateWriteCallbacks(request)
                await coldOpen()
                assert.equal(control(written ? '下载第 4 卷' : '下载第 3 卷')?.attr.disabled, false)
                if (written) assertVolumeBytes(storage.get(keyA).packages[2], 2)
              }

              if (outcome === 'name collision') {
                assert.deepEqual(fs.readFileSync(request.newPath), fixtures[3].data)
                assert.equal(local(request.newPath).exportBlock, 'mismatch')
              }
              if (outcome === 'missing' || outcome === 'name collision') {
                assert.equal(fs.existsSync(request.oldPath), false)
                const retry = tapVolume('下载第 3 卷')
                await tick()
                assert.equal(writes.renames.length, 2)
                const fresh = writes.renames[1]
                assert.equal(fresh.newPath === request.newPath, outcome === 'missing')
                lateWriteCallbacks(request)
                await tick()
                assert.equal(p.data.working, true)
                assert.equal(storage.get(keyA).nextPart, 2)
                confirmRename(fresh)
                await retry
                assert.deepEqual(claims.slice(beforeClaims), [3])
                assert.deepEqual(transfers.slice(beforeTransfers), [3, 3])
                assertVolumeBytes(storage.get(keyA).packages[2], 2)
                if (outcome === 'name collision') assert.deepEqual(fs.readFileSync(request.newPath), fixtures[3].data)
              }
            })
          }

          for (const outcome of ['removed', 'retained', 'stat failure', 'directory failure', 'reopen']) {
            await round165(`unlink complete only: ${outcome}`, async () => {
              const { volumes: [first, second], progress } = await seedDownloadedVolumes('r165-unlink', false, 2)
              await coldOpen()
              const before = counts()
              const writes = watchBackupWrites()
              const button = faultButton('onDeleteLocal', first.path)
              assert.equal(button?.attr.disabled, false)
              const deleting = tap(button)
              const dialog = modal
              dialog.success({ confirm: true })
              await tick()
              assert.deepEqual(writes.unlinks.map(request => request.filePath), [first.path])
              const [request] = writes.unlinks
              const removed = ['removed', 'directory failure', 'reopen'].includes(outcome)
              if (removed) fs.unlinkSync(first.path)
              if (outcome === 'stat failure') writes.unreadablePath = first.path
              if (outcome === 'directory failure') writes.unreadableDirectory = true
              await tap(button)
              assert.equal(modal, dialog)
              let settled = deleting
              if (outcome === 'reopen') {
                const { opened } = await reopenDuringWrite()
                settled = Promise.all([deleting, opened])
              } else {
                p.onHide(); await p.onShow()
              }
              await completeOnly(request, settled, 'unlink', removed)
              assert.equal(p.data.working, false)
              assert.deepEqual(counts(), before)
              assertVolumeBytes(second, 1)
              assert.equal(fs.existsSync(first.path), !removed)
              assert.equal(storage.get(keyA).nextPart, 2)
              assert.equal(writes.unlinks.length, 1)

              if (outcome === 'removed' || outcome === 'reopen') {
                assert.deepEqual(storage.get(keyA).deletedParts, [0])
                assert.deepEqual(storage.get(keyA).packages, [second])
                assert.equal(faultButton('onDeleteLocal', first.path), undefined)
                lateWriteCallbacks(request)
                await tap(button)
                await coldOpen()
                assert.equal(control('下载第 3 卷')?.attr.disabled, false)
                assert.deepEqual(storage.get(keyA).deletedParts, [0])
                assert.equal(writes.unlinks.length, 1)
              } else {
                assert.deepEqual(storage.get(keyA), progress)
                assert.match(p.data.cleanupError, outcome === 'retained' ? /删除失败/ : /无法核实删除结果/)
              }

              if (outcome === 'directory failure') {
                assert.equal(control('下载第 3 卷'), undefined)
                await tapVolume('重读本机备份')
                assert.deepEqual(storage.get(keyA), progress)
                lateWriteCallbacks(request)
                writes.unreadableDirectory = false
                await coldOpen()
                assert.equal(control('补领第 1 卷')?.attr.disabled, false)
                assert.deepEqual(storage.get(keyA), progress)
                assert.equal(writes.unlinks.length, 1)
              }
              if (outcome === 'stat failure') {
                assert.equal(faultButton('onDeleteLocal', first.path), undefined)
                await tap(button)
                assert.equal(modal, dialog)
                assert.equal(writes.unlinks.length, 1)
                assertVolumeBytes(first, 0)
                writes.unreadablePath = ''
                await tapVolume('重读文件属性')
              }
              if (outcome === 'retained' || outcome === 'stat failure') {
                const retry = tap(faultButton('onDeleteLocal', first.path))
                assert.notEqual(modal, dialog)
                modal.success({ confirm: true })
                await tick()
                assert.equal(writes.unlinks.length, 2)
                lateWriteCallbacks(request)
                await tick()
                assert.equal(p.data.working, true)
                assert.deepEqual(storage.get(keyA), progress)
                assertVolumeBytes(first, 0)
                fs.unlinkSync(first.path)
                writes.unlinks[1].success()
                writes.unlinks[1].complete?.({ errMsg: 'unlink:ok' })
                await retry
                assert.deepEqual(storage.get(keyA).deletedParts, [0])
                assertVolumeBytes(second, 1)
              }
            })
          }

          await round165('unlink complete only: redownload the same pending volume once', async () => {
            const { volumes } = await seedDownloadedVolumes('r165-redownload', true, 3)
            const pending = volumes[2]
            noDigest = true
            await coldOpen()
            noDigest = false
            const writes = watchBackupWrites()
            writes.autoRename = true
            exportAtBoundary = ({ part }) => {
              assert.equal(part, 2)
              claims.push(part + 1)
              return fixtures[part].receipt
            }
            const beforeClaims = claims.length, beforeTransfers = transfers.length
            try {
              const deleting = tap(faultButton('onRedownloadLocal', pending.path))
              modal.success({ confirm: true })
              await tick()
              assert.deepEqual(writes.unlinks.map(request => request.filePath), [pending.path])
              fs.unlinkSync(pending.path)
              await completeOnly(writes.unlinks[0], deleting, 'unlink', true)
              lateWriteCallbacks(writes.unlinks[0])
              await coldOpen()
              assert.deepEqual(claims.slice(beforeClaims), [3])
              assert.deepEqual(transfers.slice(beforeTransfers), [3])
              assert.equal(writes.renames.length, 1)
              assert.equal(writes.unlinks.length, 1)
              assert.deepEqual(storage.get(keyA).deletedParts, [])
              assert.equal(storage.get(keyA).pending, undefined)
              assert.equal(control('下载第 4 卷')?.attr.disabled, false)
              volumes.forEach(assertVolumeBytes)
            } finally { exportAtBoundary = continuityReceipt }
          })

          for (const reply of ['success', 'fail', 'complete', 'idle']) {
            await round165(`foreground notices missing volume 2 after ${reply}`, async () => {
              const { volumes: [first, second] } = await seedDownloadedVolumes('r165-return', false, 2)
              await coldOpen()
              const writes = watchBackupWrites()
              const before = counts()
              const continueThird = control('下载第 3 卷')
              assert.equal(continueThird?.attr.disabled, false)
              const deleting = reply === 'idle' ? undefined : tap(faultButton('onDeleteLocal', first.path))
              if (deleting) modal.success({ confirm: true })
              await tick()
              p.onHide()
              fs.unlinkSync(second.path)
              await p.onShow()
              const removed = reply === 'success' || reply === 'complete'
              if (deleting) {
                const [request] = writes.unlinks
                assert.equal(request?.filePath, first.path)
                if (removed) fs.unlinkSync(first.path)
                if (reply === 'complete') await completeOnly(request, deleting, 'unlink', true)
                else {
                  if (removed) request.success()
                  else request.fail({ errMsg: 'unlink:fail synthetic' })
                  await deleting
                }
              }
              await tick()
              assert.deepEqual(Array.from(p.data.packages, item => item.part), removed ? [] : [0])
              assert.deepEqual(Array.from(p.data.localPackages, item => item.volume), removed ? [] : [1])
              assert.deepEqual(Array.from(p.data.missingParts), [1])
              assert.deepEqual(storage.get(keyA).deletedParts ?? [], removed ? [0] : [])
              assert.equal(control('下载第 3 卷'), undefined)
              assert.equal(control('补领第 2 卷')?.attr.disabled, false)
              await tap(continueThird)
              assert.deepEqual(counts(), before)
              assert.equal(writes.renames.length, 0)
              assert.equal(writes.unlinks.length, reply === 'idle' ? 0 : 1)
            })
          }
          console.log(`Round 165 local filesystem: ${round165Passed} passed, ${round165Failures.length} failed, 0 skipped`)
          if (round165Failures.length) throw new AggregateError(round165Failures, 'Round 165 local backup filesystem regressions')

          const volume = await downloadBatchedVolume('abandon-batched-without-integrity')
          const { path: batchedPath } = volume
          await answer(p.onAbandon())
          assert.equal(storage.has(keyA), false)
          assert.equal(storage.get(integrityKey(batchedPath)).verified, true)
          storage.delete(integrityKey(batchedPath))
          storage.delete(statusKey)
          const legacyPath = batchedPath.replace(`-${batchId}`, '')
          fs.copyFileSync(batchedPath, legacyPath)
          const beforeDigests = digestRequests.length
          await coldOpen()
          assert.equal(local(batchedPath).batchId, batchId)
          assert.equal(local(batchedPath).exportBlock, 'unreadable')
          assert.match(pageText(), /校验状态未知，暂无法导出/)
          assert.equal(faultButton('onRecheckLocal', batchedPath), undefined)
          const beforeExports = [shares.length, diskExports.length]
          for (const handler of ['onSaveLocal', 'onSaveToDisk']) {
            assert.equal(faultButton(handler, batchedPath), undefined)
            p[handler](packageEvent(batchedPath))
          }
          assert.deepEqual([shares.length, diskExports.length], beforeExports)
          assert.deepEqual(fs.readFileSync(batchedPath), fixtures[0].data)
          assert.equal(local(legacyPath).batchId, '')
          tap(faultButton('onSaveLocal', legacyPath))
          assert.equal(shares.length, beforeExports[0] + 1)
          assert.equal(shares.at(-1).filePath, legacyPath)
          shares.at(-1).success()
          tap(faultButton('onSaveToDisk', legacyPath))
          assert.equal(diskExports.length, beforeExports[1] + 1)
          assert.equal(diskExports.at(-1).filePath, legacyPath)
          diskExports.at(-1).success()
          assert.equal(digestRequests.length, beforeDigests)
          console.log('PASS T1:R1 batched ZIP without integrity: cold reopen blocks both exports with zero digest requests and keeps legacy ZIP exportable')
        } finally {
          p.onUnload()
          page = savedPage
          wx.getFileSystemManager = faultManager
          wx.getStorageSync = faultRead
          wx.setStorageSync = faultWrite
          Object.assign(wx, { canIUse: faultCanIUse, getDeviceInfo: faultDeviceInfo, saveFileToDisk: faultSaveToDisk })
          wx.env.USER_DATA_PATH = continuityDir
        }
      } finally {
        nextSnapshot = originalNextSnapshot
        exportAtBoundary = originalExportAtBoundary
        wx.downloadFile = originalDownload
        wx.cloud.downloadFile = originalCloudDownload
      }
    } finally {
      p.onUnload()
      wx.shareFileMessage = nativeShare
      wx.canIUse = canIUse
      wx.pageScrollTo = scrollTo
    }
  } finally {
    wx.getFileSystemManager = originalFileSystem
    wx.env.USER_DATA_PATH = originalUserDataPath
    fs.rmSync(fixture, { recursive: true, force: true })
  }

  await verifyBackupRangeAndReturn()
  await verifyLocalInventoryRecovery()
  passed = true
  console.log('PASS: backup lifecycle, ZIP integrity, batch labels, generation countdown, local cleanup and export fallback')
})().catch(error => { console.error(error); process.exitCode = 1 })
