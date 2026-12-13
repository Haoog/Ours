const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')
const { loadCuratedSheet } = require('./curated-sheet-fixture.cjs')
const { render, nodes, text, button, tap, cardMenuAction, memoryEntry } = require('./verify-anniversaries-page.cjs')

const pagePath = path.join(__dirname, '../miniprogram/subpages/anniversaries/anniversaries.ts')
const source = ts.transpileModule(fs.readFileSync(pagePath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText

function mountAnniversaries() {
  const today = '2026-12-31'
  const rows = [
    { id: 'leap', title: '合成闰日纪念', date: '2024-02-29', yearly: true },
    { id: 'today', title: '合成跨年纪念', date: '2024-12-31', yearly: true },
  ]
  const session = { openid: 'fixture-user', coupleId: 'fixture-space', role: 'A' }
  const clipboard = []
  const reads = []
  const wx = { setClipboardData: ({ data }) => clipboard.push(data) }
  let page
  const services = {
    '../../services/store': {
      getAnniversaryScope: () => 'fixture-scope',
      listMomentsPage: async ({ dayMemoryDate }) => {
        reads.push(`original:${dayMemoryDate}`)
        return { matchedDate: dayMemoryDate, timelineVersion: 1, items: [], hasMore: false }
      },
      isAnniversaryDate: date => /^\d{4}-\d{2}-\d{2}$/.test(date) &&
        Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date,
    },
    './anniversary-store': {
      readAnniversaryListCache: () => null,
      readPendingAnniversaryAdd: () => null,
      readPendingAnniversaryEdit: () => null,
      cacheAnniversaryList: () => 1,
      listAnniversaries: async () => {
        reads.push('list')
        return rows
      },
    },
    '../../services/cloud-api': {
      callOurs: async (action, { date, historyMonthDay }) => {
        assert.equal(action, 'getOnThisDay')
        reads.push(`history:${historyMonthDay ?? date}`)
        return { date, historyMonthDay, timelineVersion: 1, items: [] }
      },
    },
    '../../services/session': { captureCoupleWriteSession: () => ({ ...session, getCurrent: () => session }) },
    '../../services/page-boot': { ensureCloudReady: async () => true },
    '../../services/date': { todayKey: () => today },
    '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
    '../../utils/haptics': { lightHaptic() {} },
    '../../utils/curated-sheet': loadCuratedSheet(wx),
    '../../utils/partner-note-hints': { readPartnerNoteHints: async () => [] },
    '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
  }
  vm.runInNewContext(source, {
    exports: {},
    Page: definition => { page = definition },
    require: id => services[id],
    setTimeout: () => 1,
    clearTimeout() {},
    wx,
  }, { filename: pagePath })
  page.setData = (patch, done) => { Object.assign(page.data, patch); done?.() }
  const card = id => nodes(render(page.data)).find(node => node.attr?.id === `anniversary-card-${id}`)
  return { page, card, clipboard, reads }
}

test('第414轮独立纪念日：复制回看日期保留面板显示的日期语义', async t => {
  const { page, card, clipboard, reads } = mountAnniversaries()
  try {
    await page.onShow()
    assert.deepEqual(reads, ['list'])
    const cases = [
      ['leap', '看本次同日回忆', 'history:02-28', '本次同日 · 2 月 28 日'],
      ['leap', '往年同日', 'history:02-29', '往年同日 · 2 月 29 日'],
      ['leap', '这一天的回忆', 'original:2024-02-29', '原始日期 2024-02-29'],
      ['today', '往年今天', 'history:2026-12-31', '往年今天 · 12 月 31 日'],
    ]
    for (const [id, openLabel, request, expected] of cases) {
      await t.test(expected, async t => {
        const beforeOpen = reads.length
        const control = openLabel === '看本次同日回忆' ? cardMenuAction(page, id, 'occurrence')
          : memoryEntry(page, id, openLabel !== '这一天的回忆')
        await tap(page, control)
        assert.deepEqual(reads.slice(beforeOpen), [request])
        const panel = nodes(card(id)).find(node => node.attr?.id === 'anniversary-day-memories')
        const title = nodes(panel).find(node => node.attr?.class === 'day-memories__date')
        assert.equal(text(title), expected)

        const beforeCopy = [clipboard.length, reads.length]
        tap(page, button(panel, '复制回看日期'))
        assert.deepEqual([clipboard.length, reads.length], [beforeCopy[0] + 1, beforeCopy[1]])
        t.diagnostic(`面板「${text(title)}」，剪贴板「${clipboard.at(-1)}」，复制额外读取 ${reads.length - beforeCopy[1]} 次`)
        assert.equal(clipboard.at(-1), expected)
      })
    }
  } finally {
    page.onUnload()
  }
})
