type LazyLoadError = WechatMiniprogram.OnLazyLoadErrorCallback
interface PendingSheet {
  attempt: number
  timer: ReturnType<typeof setTimeout>
  loadingTimer: ReturnType<typeof setTimeout>
  loadingShown: boolean
  onError: LazyLoadError
  close: () => void
}

const pending = new WeakMap<object, PendingSheet>()
let attempt = 0

export function cancelCuratedSheet(page: object, dismiss = false) {
  const sheet = pending.get(page)
  if (!sheet) return
  pending.delete(page)
  clearTimeout(sheet.timer)
  clearTimeout(sheet.loadingTimer)
  if (sheet.loadingShown) wx.hideLoading?.()
  wx.offLazyLoadError?.(sheet.onError)
  if (dismiss) sheet.close()
}

export function openCuratedSheet(page: object, close: PendingSheet['close']) {
  cancelCuratedSheet(page, true)
  const id = ++attempt
  const fail = () => {
    if (pending.get(page)?.attempt !== id) return
    cancelCuratedSheet(page, true)
    wx.showToast?.({ title: '加载失败，请重试', icon: 'none' })
  }
  const onError: LazyLoadError = event => {
    const matches = (value: unknown) => typeof value === 'string' && /^\/?(?:subpages\/)?curated(?:\/|$)/.test(value)
    if (event.type === 'subpackage' && [event.subpackage].flat().some(item =>
      typeof item === 'string' ? matches(item) : matches(item?.name) || matches(item?.root))) fail()
  }
  const loadingTimer = setTimeout(() => {
    const sheet = pending.get(page)
    if (sheet?.attempt !== id || typeof wx.showLoading !== 'function') return
    sheet.loadingShown = true
    wx.showLoading({ title: '正在准备…', mask: false })
  }, 250)
  pending.set(page, { attempt: id, timer: setTimeout(fail, 8000), loadingTimer, loadingShown: false, onError, close })
  if (typeof wx.offLazyLoadError === 'function') wx.onLazyLoadError?.(onError)
  return id
}

export function onCuratedSheetReady(this: object, event: WechatMiniprogram.CustomEvent<{ attempt: number }>) {
  if (pending.get(this)?.attempt === event.detail.attempt) cancelCuratedSheet(this)
}
