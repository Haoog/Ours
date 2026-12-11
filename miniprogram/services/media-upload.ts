export function fileExt(path: string, fallback: string): string {
  const m = /\.(\w+)(\?|$)/.exec(path)
  return m ? m[1] : fallback
}

// Avatar and compose uploads share native task tracking.
export const momentUploadTasks = {
  trackingUploads: false,
  activeUploadTasks: [] as { abort: () => void }[],
  uploadAborted: false,
}

export function uploadOne(
  filePath: string,
  cloudPath: string,
  onFileProgress?: (percent: number) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false
    const task = wx.cloud.uploadFile({
      cloudPath,
      filePath,
      success: res => {
        settled = true
        resolve(res.fileID)
      },
      fail: err => {
        settled = true
        reject(err)
      },
    })
    if (momentUploadTasks.trackingUploads && task && typeof task.abort === 'function') {
      momentUploadTasks.activeUploadTasks.push(task)
    }
    if (onFileProgress && task && typeof task.onProgressUpdate === 'function') {
      task.onProgressUpdate(res => {
        if (!settled && !momentUploadTasks.uploadAborted) onFileProgress(res.progress)
      })
    }
  })
}
