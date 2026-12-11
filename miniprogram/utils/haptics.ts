function vibrateShort(type: 'light' | 'medium'): void {
  try {
    if (typeof wx !== 'undefined') wx.vibrateShort?.({ type, fail() {} })
  } catch {
    // Feedback is optional on older runtimes and devices.
  }
}

export function lightHaptic(): void {
  vibrateShort('light')
}

export function mediumHaptic(): void {
  vibrateShort('medium')
}
