export type AmbientSound = 'rain' | 'vinyl'

const sampleRate = 8000
const sampleCount = sampleRate * 3
const headerBytes = 44
const wavBytes = headerBytes + sampleCount * 2

export function createAmbientWav(sound: AmbientSound): ArrayBuffer {
  const buffer = new ArrayBuffer(wavBytes)
  const wav = new DataView(buffer)
  const writeTag = (offset: number, tag: string) => {
    for (let i = 0; i < tag.length; i++) wav.setUint8(offset + i, tag.charCodeAt(i))
  }
  writeTag(0, 'RIFF')
  wav.setUint32(4, buffer.byteLength - 8, true)
  writeTag(8, 'WAVE')
  writeTag(12, 'fmt ')
  wav.setUint32(16, 16, true)
  wav.setUint16(20, 1, true)
  wav.setUint16(22, 1, true)
  wav.setUint32(24, sampleRate, true)
  wav.setUint32(28, sampleRate * 2, true)
  wav.setUint16(32, 2, true)
  wav.setUint16(34, 16, true)
  writeTag(36, 'data')
  wav.setUint32(40, sampleCount * 2, true)

  const rain = sound === 'rain'
  const noise = new Float32Array(sampleCount)
  let seed = rain ? 7319 : 2837
  for (let i = 0; i < sampleCount; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    noise[i] = seed / 0x80000000 - 1
  }
  if (!rain) {
    for (const start of [1470, 4790, 6320, 11690, 17770, 20730]) {
      // Give each tick a soft attack and decay before the same low-pass as the bed.
      for (let step = 0; step < 40; step++) {
        const i = (start + step) % sampleCount
        noise[i] += Math.sin(step * Math.PI / 40) ** 2 * Math.sin(step * 0.61) * 1.25
      }
    }
  }
  let first = 0
  let second = 0
  const smoothing = rain ? 0.29 : 0.24
  // Warm the filters on the same period so the join has the same continuity as the middle.
  for (let i = -sampleCount; i < sampleCount; i++) {
    first += smoothing * (noise[(i + sampleCount) % sampleCount] - first)
    second += smoothing * (first - second)
    if (i < 0) continue
    const swell = Math.sin(2 * Math.PI * i / sampleCount)
    const sample = rain ? second * (0.44 + 0.048 * swell) : second * 0.21
    wav.setInt16(headerBytes + i * 2, Math.round(sample * 32767), true)
  }
  // Blend the last and first samples over 4 ms on each side of the loop seam.
  const firstSample = wav.getInt16(headerBytes, true)
  const lastSample = wav.getInt16(buffer.byteLength - 2, true)
  const join = (firstSample + lastSample) / 2
  const blendSamples = 32
  for (let i = 0; i < blendSamples; i++) {
    const weight = (1 + Math.cos(i * Math.PI / blendSamples)) / 2
    for (const offset of [headerBytes + i * 2, buffer.byteLength - 2 - i * 2]) {
      const sample = wav.getInt16(offset, true)
      wav.setInt16(offset, Math.round(sample + (join - sample) * weight), true)
    }
  }
  return buffer
}

export function ensureAmbientAudio(sound: AmbientSound): string | undefined {
  try {
    const directory = wx.env?.USER_DATA_PATH
    const fs = wx.getFileSystemManager?.()
    if (!directory || !fs) return undefined
    const path = `${directory}/ours-ambient-v1-${sound}.wav`
    try {
      const stat = fs.statSync(path)
      if (!Array.isArray(stat) && stat.size === wavBytes) {
        const header = fs.readFileSync(path, undefined, 0, 12)
        if (typeof header !== 'string' && header.byteLength >= 12) {
          const view = new DataView(header)
          if (view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57415645) return path // RIFF … WAVE
        }
      }
    } catch {
      // Missing or unreadable cache entries are rebuilt below.
    }
    try { fs.unlinkSync(path) } catch {}
    fs.writeFileSync(path, createAmbientWav(sound))
    return path
  } catch {
    return undefined
  }
}
