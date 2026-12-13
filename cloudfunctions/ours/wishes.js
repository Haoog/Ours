const { randomUUID } = require('crypto')

const MAX_WISHES = 120
const CATEGORIES = ['travel', 'food', 'home', 'ritual']

function wishId(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw new Error('心愿编号无效')
  return value
}

function wishText(value, min, max, label) {
  if (typeof value !== 'string') throw new Error(`${label}格式无效`)
  const text = value.trim()
  const length = Array.from(text).length
  if (length < min || length > max) throw new Error(`${label}需为 ${min} 至 ${max} 个字`)
  return text
}

function availableMoment(row, coupleId) {
  return row?.coupleId === coupleId && (!row.kind || row.kind === 'post') &&
    !row.archived && !row.archivedAt && !row.deletedRequestScope && row.systemKind !== 'checkin'
}

function wishesService({ db, requireMember, optionalDoc, assertSpaceWriteMember, assertTextSafe,
  assertReadSucceeded, assertValidDateKey, todayKey, isLockedCapsule, pickCoverFileID, cloudFileInPath, resolveFileUrls }) {
  async function listWishes(openid, { coupleId, openOnly = false }) {
    const { couple } = await requireMember(openid, coupleId, ['wishes'])
    const items = couple.wishes || []
    const done = items.filter(item => item.fulfilled)
    const open = items.filter(item => !item.fulfilled)
    if (openOnly === true) {
      return {
        items: open,
        version: couple.wishVersion || 0,
        counts: { total: items.length, open: open.length, done: done.length },
      }
    }
    const ids = [...new Set(done.map(item => item.momentId).filter(Boolean))]
    const today = todayKey()
    const sources = new Map()
    const existing = new Set()
    const batches = []
    for (let i = 0; i < ids.length; i += 50) batches.push(ids.slice(i, i + 50))
    const pages = await Promise.all(batches.map(async batch => {
      const res = await db.collection('moments').where({ coupleId, _id: db.command.in(batch) }).field({
        _id: true, coupleId: true, kind: true, systemKind: true, archived: true, archivedAt: true, deletedRequestScope: true,
        unlockDate: true, images: true, 'livePhotos.cover': true, videoCover: true, imagePreviews: true,
      }).limit(batch.length).get()
      assertReadSucceeded(res, 'moments')
      return res.data
    }))
    for (const row of pages.flat()) {
      if (row.deletedRequestScope) continue
      existing.add(row._id)
      if (!availableMoment(row, coupleId) || isLockedCapsule(row, today)) continue
      const cover = pickCoverFileID(row)
      if (typeof cover === 'string' && (/^https?:\/\//.test(cover) || cloudFileInPath(cover, `moments/${coupleId}/`))) {
        sources.set(row._id, cover)
      }
    }
    const urls = await resolveFileUrls([...sources.values()], 3000)
    return {
      items: items.map(({ coverUrl: storedCover, ...item }) => {
        if (item.fulfilled && item.momentId && !existing.has(item.momentId)) return { ...item, momentId: '' }
        const source = item.fulfilled && sources.get(item.momentId)
        const coverUrl = source && (source.startsWith('cloud://') ? urls[source] : source)
        return coverUrl ? { ...item, coverUrl } : item
      }),
      version: couple.wishVersion || 0,
      counts: { total: items.length, open: items.length - done.length, done: done.length },
    }
  }

  async function write(openid, payload, action) {
    const { coupleId, version, momentId, fulfilledDate, fulfilled = true } = payload
    const adding = action === 'addWish'
    const id = adding && payload.wishId === undefined ? randomUUID() : wishId(payload.wishId)
    const fields = {}
    if (adding || action === 'updateWish') {
      if (adding || payload.title !== undefined) fields.title = wishText(payload.title, 1, 60, '心愿标题')
      if (adding || payload.category !== undefined) {
        if (!CATEGORIES.includes(payload.category)) throw new Error('心愿分类无效')
        fields.category = payload.category
      }
      if (payload.note !== undefined) fields.note = wishText(payload.note, 0, 140, '心愿备注')
      else if (adding) fields.note = ''
    }
    if (action === 'fulfillWish') {
      if (typeof fulfilled !== 'boolean') throw new Error('心愿实现状态无效')
      if (momentId !== undefined && (typeof momentId !== 'string' || !momentId || momentId.length > 160)) {
        throw new Error('关联回忆编号无效')
      }
      if (fulfilledDate !== undefined) {
        if (typeof fulfilledDate !== 'string') throw new Error('实现日期格式不正确')
        assertValidDateKey(fulfilledDate, '实现日期')
      }
    }
    if (!adding && (!Number.isSafeInteger(version) || version < 0)) throw new Error('心愿清单版本无效')

    if (fields.title || fields.note) {
      const { couple } = await requireMember(openid, coupleId, adding ? ['spaceGate', 'wishes'] : ['spaceGate'])
      assertSpaceWriteMember(openid, couple)
      const previous = adding && couple.wishes?.find(item => item.id === id)
      if (previous) return { item: previous, version: couple.wishVersion || 0 }
      await Promise.all([
        fields.title && assertTextSafe(openid, fields.title, '心愿标题'),
        fields.note && assertTextSafe(openid, fields.note, '心愿备注'),
      ])
    }
    return db.runTransaction(async tx => {
      const spaces = tx.collection('couples')
      const couple = await optionalDoc(spaces, coupleId)
      const role = assertSpaceWriteMember(openid, couple)
      const items = [...(couple.wishes || [])]
      const currentVersion = couple.wishVersion || 0
      const index = items.findIndex(item => item.id === id)
      const current = items[index]
      const now = Date.now()
      let item
      if (adding) {
        if (current) return { item: current, version: currentVersion }
        if (items.length >= MAX_WISHES) throw new Error(`最多可添加 ${MAX_WISHES} 条心愿`)
        item = { id, ...fields, fulfilled: false, createdAt: now, createdByRole: role, updatedAt: now }
        items.unshift(item)
      } else {
        if (action === 'deleteWish' && !current) return { ok: true, version: currentVersion }
        if (!current) throw new Error('心愿不存在')
        if (action === 'fulfillWish') {
          if (momentId !== undefined) {
            const row = await optionalDoc(tx.collection('moments'), momentId)
            if (!availableMoment(row, coupleId) || isLockedCapsule(row, todayKey())) {
              throw new Error('关联回忆不可用或不属于当前空间')
            }
          }
          if (current.fulfilled === fulfilled && (!fulfilled ||
              ((momentId === undefined || current.momentId === momentId) &&
               (fulfilledDate === undefined || current.fulfilledDate === fulfilledDate)))) {
            return { item: current, version: currentVersion, applied: false }
          }
        }
        if (version !== currentVersion) throw new Error('心愿清单版本冲突，请刷新后再试')
        if (action === 'deleteWish') items.splice(index, 1)
        else {
          const { fulfilledAt, fulfilledByRole, fulfilledDate: previousDate, momentId: previousMoment, ...unfulfilled } = current
          if (action === 'updateWish') item = { ...current, ...fields, updatedAt: now }
          else if (!fulfilled) item = { ...unfulfilled, fulfilled: false, updatedAt: now }
          else {
            const linkedMoment = momentId ?? previousMoment
            item = { ...current, fulfilled: true, fulfilledAt: fulfilledAt ?? now,
              fulfilledDate: fulfilledDate ?? previousDate ?? todayKey(), fulfilledByRole: fulfilledByRole ?? role,
              ...(linkedMoment !== undefined && { momentId: linkedMoment }), updatedAt: now }
          }
          items[index] = item
        }
      }
      const nextVersion = currentVersion + 1
      const result = await spaces.doc(coupleId).update({ data: { wishes: db.command.set(items), wishVersion: nextVersion } })
      assertReadSucceeded(result, 'couples')
      if (action === 'fulfillWish') return { item, version: nextVersion, applied: true }
      return item ? { item, version: nextVersion } : { ok: true, version: nextVersion }
    })
  }

  return { listWishes, write }
}

module.exports = { wishesService }
