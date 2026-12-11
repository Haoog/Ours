import type { MapPlace } from '../../services/types'

export function labelMapPlaces<T extends MapPlace>(rawPlaces: T[]): (T & { chipAddress: string })[] {
  const places = rawPlaces.map(place => {
    const name = typeof place.name === 'string' ? place.name.trim() : ''
    const address = typeof place.address === 'string' ? place.address.trim() : ''
    return { ...place, name: name || address || `未命名地点（${place.id}）`, address: name ? address : '' }
  })
  const names = new Map<string, Map<string, number>>()
  for (const { name, address } of places) {
    const addresses = names.get(name) ?? new Map<string, number>()
    addresses.set(address, (addresses.get(address) ?? 0) + 1)
    names.set(name, addresses)
  }
  return places.map(place => {
    const { id, name, address, latitude, longitude } = place
    const addresses = names.get(name)
    const addressCount = addresses?.get(address) ?? 0
    if (addresses?.size === 1 && addressCount === 1) return { ...place, chipAddress: '' }
    const hasCoordinates = Number.isFinite(latitude) && Math.abs(latitude) <= 90 &&
      Number.isFinite(longitude) && Math.abs(longitude) <= 180
    const chipAddress = address && addressCount === 1 ? address : hasCoordinates
      ? `坐标 ${latitude.toFixed(4)}，${longitude.toFixed(4)}` : `${address ? `${address} · ` : ''}${id}`
    return { ...place, chipAddress }
  })
}
