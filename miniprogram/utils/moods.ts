import type { MomentMood } from '../services/types'

export const MOOD_OPTIONS: ReadonlyArray<{ key: Exclude<MomentMood, ''>; label: string; icon: string }> = [
  { key: 'sunny', label: '晴', icon: 'sun' },
  { key: 'rainy', label: '小雨', icon: 'cloud-rain' },
  { key: 'snowy', label: '落雪', icon: 'snowflake' },
  { key: 'sunset', label: '晚霞', icon: 'sunset' },
  { key: 'cozy', label: '慵懒', icon: 'coffee' },
  { key: 'tipsy', label: '微醺', icon: 'wine' },
  { key: 'heart', label: '心动', icon: 'heart' },
  { key: 'healing', label: '治愈', icon: 'sparkles' },
]

export function moodLabel(mood?: string): string {
  return MOOD_OPTIONS.find(option => option.key === mood)?.label ?? ''
}

export function moodIcon(mood?: string): string {
  return MOOD_OPTIONS.find(option => option.key === mood)?.icon ?? ''
}

export function isValidMood(mood?: string): mood is MomentMood {
  return mood === '' || MOOD_OPTIONS.some(option => option.key === mood)
}
