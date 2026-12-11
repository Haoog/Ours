const assert = require('node:assert/strict')

const exitBinding = 'onDraftExitOptions'
const saveAndExit = '保存草稿并退出'
const discardDraft = '舍弃草稿'
const sheets = new WeakMap()

function mockComposeExitSheets(page, wx, NativePromise = Promise) {
  sheets.set(page, { wx, NativePromise })
}

function chooseComposeExit(page, node, choice = saveAndExit, options = {}) {
  assert.equal(node?.attr?.bindtap, exitBinding)
  assert.ok(Object.hasOwn(node.attr, 'data-recovery'), 'use the rendered exit control recovery token')
  const fixture = sheets.get(page)
  assert.ok(fixture, 'compose exit sheet mock is installed')
  const { wx, NativePromise } = fixture
  const original = wx.showActionSheet
  let items
  wx.showActionSheet = ({ itemList }) => {
    items = Array.from(itemList)
    if (options.cancel) return NativePromise.reject(new Error('showActionSheet:fail cancel'))
    return NativePromise.resolve({ tapIndex: items.indexOf(choice) })
  }
  let dispatched
  try {
    dispatched = page[exitBinding]({ currentTarget: { dataset: { recovery: node.attr['data-recovery'] } } })
  } finally {
    if (original === undefined) delete wx.showActionSheet
    else wx.showActionSheet = original
  }
  if (items || options.items) {
    assert.ok(items, 'expected the native exit sheet')
    assert.deepEqual(items, options.items || (items.length === 1 ? [saveAndExit] : [saveAndExit, discardDraft]))
    assert.ok(items.includes(choice), `missing exit choice ${choice}`)
  }
  return dispatched
}

module.exports = { chooseComposeExit, discardDraft, exitBinding, mockComposeExitSheets, saveAndExit }
