// utils/avatar.ts — 选择本地头像

function normalizePickerError(error: unknown): unknown {
  const message = typeof error === 'string' ? error
    : (error as { errMsg?: string; message?: string } | null)?.errMsg || (error as Error | null)?.message
  return /cancel/i.test(message ?? '') ? new Error('cancel') : error
}

function pickWithChooseImage(sourceType: ('album' | 'camera')[]): Promise<string> {
  return new Promise((resolve, reject) => {
    wx.chooseImage({
      count: 1,
      sizeType: ['compressed'],
      sourceType,
      success: res => {
        const path = res.tempFilePaths?.[0]
        if (path) resolve(path)
        else reject(new Error('未选到图片'))
      },
      fail: reject,
    })
  })
}

function pickWithChooseMedia(sourceType: ('album' | 'camera')[]): Promise<string> {
  return new Promise((resolve, reject) => {
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sizeType: ['compressed'],
      sourceType,
      success: res => {
        const path = res.tempFiles?.[0]?.tempFilePath
        if (path) resolve(path)
        else reject(new Error('未选到图片'))
      },
      fail: reject,
    })
  })
}

export function pickLocalAvatar(): Promise<string> {
  return new Promise((resolve, reject) => {
    wx.showActionSheet({
      itemList: ['从相册选择', '拍照'],
      success: async sheet => {
        if (sheet.tapIndex == null || sheet.tapIndex < 0) {
          reject(new Error('cancel'))
          return
        }
        const sourceType: ('album' | 'camera')[] = sheet.tapIndex === 1 ? ['camera'] : ['album']
        try {
          if (typeof wx.chooseMedia === 'function') {
            resolve(await pickWithChooseMedia(sourceType))
            return
          }
        } catch (error) {
          const failure = normalizePickerError(error)
          if (failure instanceof Error && failure.message === 'cancel') {
            reject(failure)
            return
          }
        }
        try {
          resolve(await pickWithChooseImage(sourceType))
        } catch (err) {
          reject(normalizePickerError(err))
        }
      },
      fail: err => reject(normalizePickerError(err)),
    })
  })
}

export function canEditAvatarSlot(slot: 'A' | 'B', myRole: 'A' | 'B'): boolean {
  return slot === myRole
}
