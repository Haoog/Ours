import { writeWish, type WishWriteResult } from '../../services/store'
import type { WishCategory } from '../../services/types'

export function addWish(input: { title: string; category: WishCategory; note?: string; wishId?: string }): Promise<WishWriteResult> {
  return writeWish('addWish', input)
}

export function updateWish(input: { wishId: string; title?: string; category?: WishCategory; note?: string; version: number }): Promise<WishWriteResult> {
  return writeWish('updateWish', input)
}

export function deleteWish(wishId: string, version: number): Promise<{ ok: boolean; version: number }> {
  return writeWish('deleteWish', { wishId, version })
}
