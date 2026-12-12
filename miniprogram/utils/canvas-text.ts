import { truncateText } from './truncate-text'

type Measure = (s: string) => number
const right = /^[ \t]*[。，！？、；：”’」』》】）〉〕…·,.!?;:)\]]/

function prefix(m: Measure, s: string, w: number, end?: string) {
  let line = '', cut = '', fallback = ''
  while (s && s[0] !== '\n') {
    const c = truncateText(s, 1)
    if (m(line + c + (end ?? '')) > w) break
    line += c
    s = s.slice(c.length)
    if (!right.test(s)) {
      fallback = line
      if (!/[（《【「『“‘〈〔(\[]\s*$/.test(line)) cut = line
    }
  }
  return end != null || !s || s[0] === '\n' ? line : cut || fallback
}

export function fitText(m: Measure, s: string, w: number, end = '…') {
  if (m(s) <= w) return s
  return m(end) > w ? '' : prefix(m, s, w, end).trimEnd() + end
}

export function wrapText(m: Measure, s: string, w: number, n: number) {
  const out: string[] = []
  s = s.replace(/\r\n?/g, '\n').trimEnd()
  while (s && n-- > 0) {
    const line = n ? prefix(m, s, w) : ''
    if (!n || (!line && s[0] !== '\n')) {
      const first = s.split('\n', 1)[0]
      out.push(fitText(m, first + (first === s ? '' : '…'), w))
      break
    }
    out.push(line.trimEnd())
    s = s.slice(line.length).replace(/^(\n|[ \t]+)/, '')
  }
  return out
}
