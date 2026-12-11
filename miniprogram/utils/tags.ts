import { MomentTag } from '../services/types'

export const MOMENT_TAG_POST: { key: Exclude<MomentTag, ''>; label: string }[] = [
  { key: 'daily', label: '日常' },
  { key: 'travel', label: '旅行' },
  { key: 'rant', label: '吐槽' },
  { key: 'food', label: '美食' },
  { key: 'date', label: '约会' },
  { key: 'walk', label: '散步' },
  { key: 'festival', label: '节日' },
]

export const MOMENT_TAG_FILTERS: { key: MomentTag; label: string }[] = [
  { key: '', label: '全部' },
  ...MOMENT_TAG_POST,
]

export function tagLabel(tag?: MomentTag | ''): string {
  if (!tag) return ''
  const found = MOMENT_TAG_POST.find(t => t.key === tag)
  return found?.label ?? ''
}
