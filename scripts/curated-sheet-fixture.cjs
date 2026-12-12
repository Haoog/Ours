const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

const source = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../miniprogram/utils/curated-sheet.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText

function loadCuratedSheet(wx, timers = {
  setTimeout: (callback, delay) => setTimeout(callback, delay).unref(),
  clearTimeout,
}) {
  const exports = {}
  vm.runInNewContext(source, { exports, wx, ...timers })
  return exports
}

module.exports = { loadCuratedSheet }
