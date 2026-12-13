const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')

const mini = path.join(__dirname, '../miniprogram')
const template = './subpages/anniversaries/anniversaries.wxml'
const installed = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
const bundled = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }
const wcc = process.env.WXML_COMPILER || (fs.existsSync(installed) ? installed : require.resolve('miniprogram-compiler/bin/' + bundled[process.platform]))
const context = { window: {}, console }
vm.runInNewContext(execFileSync(wcc, [template], { cwd: mini, encoding: 'utf8' }), context)
const render = context.$gwx(template)
const nodes = node => typeof node === 'object' && node ? [node, ...(node.children || []).flatMap(nodes)] : []
const text = node => typeof node === 'string' ? node : (node.children || []).map(text).join('')

for (const count of [0, 1, 2]) {
  test(`一周内有 ${count} 个纪念日，零条隐藏，正数只显示一次`, () => {
    const list = ['a', 'b'].map(id => ({ id, title: id, groupKey: 'upcoming', groupTitle: '即将到来' }))
    const tree = render({ empty: false, list, upcomingWeekCount: count, groupShortcuts: [], dayMemories: {} })
    assert.match(text(tree), /即将到来/)
    const summaries = nodes(tree).filter(row => row.attr?.class?.includes('list__upcoming-summary'))
    assert.deepEqual(summaries.map(text), count ? [`从今天起 7 天内有 ${count} 个纪念日`] : [])
    if (!count) assert.doesNotMatch(text(tree), /从今天起 7 天内/)
  })
}
