type GraphemeSegmenter = { segment(text: string): Iterable<{ segment: string }> }
type GraphemeSegmenterConstructor = new (locale?: string, options?: { granularity: 'grapheme' }) => GraphemeSegmenter

const Segmenter = typeof Intl === 'undefined' ? undefined :
  (Intl as typeof Intl & { Segmenter?: GraphemeSegmenterConstructor }).Segmenter
const segmenter = Segmenter ? new Segmenter(undefined, { granularity: 'grapheme' }) : undefined

const regionalIndicator = /^[\u{1F1E6}-\u{1F1FF}]$/u
const extendsCharacter = /^[\p{Grapheme_Extend}\p{Spacing_Mark}\p{Emoji_Modifier}\u200D]$/u
const pictograph = /^\p{Extended_Pictographic}$/u
const control = /^[\p{Control}\u2028\u2029]$/u
const hangulLead = /^[\u1100-\u115F\uA960-\uA97C]$/u
const hangulVowel = /^[\u1160-\u11A7\uD7B0-\uD7C6]$/u
const hangulTail = /^[\u11A8-\u11FF\uD7CB-\uD7FB]$/u

function joinsHangul(previous: string, current: string): boolean {
  const syllable = previous.charCodeAt(0) - 0xAC00
  const followingSyllable = current.charCodeAt(0) - 0xAC00
  const vowel = hangulVowel.test(current)
  const tail = hangulTail.test(current)
  if (hangulLead.test(previous)) return hangulLead.test(current) || vowel || (followingSyllable >= 0 && followingSyllable < 11172)
  if (syllable >= 0 && syllable < 11172) return syllable % 28 === 0 ? vowel || tail : tail
  return (hangulVowel.test(previous) && (vowel || tail)) || (hangulTail.test(previous) && tail)
}

function truncateWithoutSegmenter(text: string, limit: number, suffix: string): string {
  let previous = '', prefix = '', count = 0, indicators = 0
  for (const current of text) {
    const indicator = regionalIndicator.test(current)
    const joined = previous === '\r' && current === '\n' ||
      (previous !== '' && !control.test(previous) && !control.test(current) &&
        (extendsCharacter.test(current) || (previous === '\u200D' && pictograph.test(current)) ||
          (indicator && indicators % 2 === 1) || joinsHangul(previous, current)))
    if (!joined && count++ === limit) return prefix + suffix
    indicators = indicator ? indicators + 1 : 0
    prefix += current
    previous = current
  }
  return text
}

export function truncateText(text: string, limit: number, suffix = ''): string {
  if (!segmenter) return truncateWithoutSegmenter(text, limit, suffix)
  let prefix = ''
  let count = 0
  for (const { segment } of segmenter.segment(text)) {
    if (count === limit) return prefix + suffix
    prefix += segment
    count++
  }
  return text
}
