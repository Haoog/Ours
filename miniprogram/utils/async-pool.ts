export async function asyncPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!items.length) return []
  const limit = Math.max(1, Math.min(concurrency, items.length))
  const results: R[] = new Array(items.length)
  let next = 0
  let failure: unknown
  const runner = async () => {
    while (true) {
      if (failure) return
      const i = next++
      if (i >= items.length) break
      try { results[i] = await worker(items[i], i) } catch (error) {
        failure = error
        return
      }
    }
  }
  await Promise.all(Array.from({ length: limit }, () => runner()))
  if (failure) throw failure
  return results
}
