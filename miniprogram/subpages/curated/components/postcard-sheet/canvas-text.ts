import { truncateText } from '../../../../utils/truncate-text'

type Measure = (s: string) => number
const right = /^[ \t]*[。，！？、；：”’」』》】）〉〕·,.!?;:)\]]/
const open = /[（《【「『“‘〈〔(\[]\s*$/
const token = /^(?:[a-zA-Z0-9]+(?:[.:'’/-][a-zA-Z0-9]+)*|…+|—+|\.{2,}|-{2,})(?![\p{M}\u200d])/u

function prefix(m: Measure, s: string, w: number, end = '') {
  let line = '', cut = '', fallback = ''
  let splitting = 0
  while (s && s[0] !== '\n') {
    const unit = splitting ? '' : token.exec(s)?.[0]
    // Keep an overlong word in grapheme mode for the rest of this line.
    if (unit && !/^[….—-]/.test(unit) && m(unit) > w) splitting = unit.length
    const c = unit && !splitting ? unit : truncateText(s, 1)
    splitting = Math.max(0, splitting - c.length)
    if (m(line + c + end) > w) break
    line += c
    s = s.slice(c.length)
    if (!right.test(s)) {
      fallback = line
      if (!open.test(line)) cut = line
    }
  }
  return end || !s || s[0] === '\n' ? line : cut || fallback
}

function ellipsize(m: Measure, s: string, w: number, end: string) {
  if (m(end) > w) return ''
  const line = prefix(m, s, w, end).trimEnd().replace(/[（《【「『“‘〈〔(\[\s]+$/, '')
  return line + end
}

export function fitText(m: Measure, s: string, w: number, end = '…') {
  return m(s) <= w ? s : ellipsize(m, s, w, end)
}

export function wrapText(m: Measure, s: string, w: number, n: number) {
  const out: string[] = []
  s = s.replace(/\r\n?/g, '\n').trimEnd()
  while (s && n-- > 0) {
    const line = n ? prefix(m, s, w) : ''
    if (!n || (!line && s[0] !== '\n')) {
      const first = s.split('\n', 1)[0]
      out.push(first === s ? fitText(m, first, w) : ellipsize(m, first, w, '…'))
      break
    }
    out.push(line.trimEnd())
    s = s.slice(line.length).replace(/^(\n|[ \t]+)/, '')
  }
  return out
}
