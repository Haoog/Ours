const { randomUUID } = require('crypto')

const MAX_PICKS = 120
const CATEGORIES = ['food', 'place', 'movie']
const EMPTY_FIELDS = { title: '', address: '', latitude: null, longitude: null, photoFileId: '', note: '' }

function pickFields(payload, photoAllowed) {
  const fields = {}
  if (payload.category !== undefined) {
    if (!CATEGORIES.includes(payload.category)) throw new Error('签筒分类无效')
    fields.category = payload.category
  }
  for (const [key, max, name] of [['title', 50, '名称'], ['address', 120, '地址'], ['note', 120, '备注']]) {
    if (payload[key] === undefined) continue
    if (typeof payload[key] !== 'string') throw new Error(`${name}格式无效`)
    const text = payload[key].trim()
    if (Array.from(text).length > max) throw new Error(`${name}最多 ${max} 个字`)
    fields[key] = text
  }
  for (const [key, max] of [['latitude', 90], ['longitude', 180]]) {
    const value = payload[key]
    if (value === undefined) continue
    if (value !== null && (!Number.isFinite(value) || Math.abs(value) > max)) throw new Error('经纬度无效')
    fields[key] = value
  }
  if (payload.photoFileId !== undefined) {
    if (payload.photoFileId !== '' && !photoAllowed(payload.photoFileId)) throw new Error('签筒照片路径无效')
    fields.photoFileId = payload.photoFileId
  }
  return fields
}

function publicPick({ photoBytes, ...item }) {
  return item
}

function picksService({ db, requireMember, optionalDoc, roleOf, assertAccessActive, assertSpaceWriteMember, assertTextSafe,
  assertReadSucceeded, cloudFileInPath, resolveSpaceMediaUrls, addMediaCleanupToUpdate,
  acquireSpaceLease, safelyReleaseSpaceLease, assertExclusiveLease,
  measureCloudFileBytes, rebuildUsage, usageOf, usageVersion, normalizeQuota }) {
  const fieldsToRead = ['picks', 'pickVersion']
  const photoInSpace = (fileId, coupleId) => cloudFileInPath(fileId, `moments/${coupleId}/picks/`)

  async function listPicks(openid, { coupleId }) {
    const { couple } = await requireMember(openid, coupleId, fieldsToRead)
    const items = couple.picks || []
    const photos = items.map(item => item.photoFileId).filter(id => photoInSpace(id, coupleId))
    const urls = await resolveSpaceMediaUrls(coupleId, couple, photos)
    const counts = { food: 0, place: 0, movie: 0, total: items.length }
    for (const item of items) if (CATEGORIES.includes(item.category)) counts[item.category]++
    return { items: items.map(item => ({ ...publicPick(item), photoUrl: urls[item.photoFileId] || '' })),
      version: couple.pickVersion || 0, counts }
  }

  async function measurePhotoChange(coupleId, initial, current, nextFileId) {
    const oldFileId = photoInSpace(current?.photoFileId, coupleId) ? current.photoFileId : ''
    if (oldFileId === nextFileId) return null
    const [oldBytes, newBytes] = await Promise.all([
      !oldFileId ? 0 : Number.isSafeInteger(current.photoBytes) && current.photoBytes > 0
        ? current.photoBytes : measureCloudFileBytes([oldFileId]).catch(() => null),
      nextFileId ? measureCloudFileBytes([nextFileId]) : 0,
    ])
    // The exclusive lease keeps the other records stable while rebuilding without the old photo.
    const remainingUsage = oldBytes === null || Number(initial.usageVersion) !== usageVersion
      ? await rebuildUsage(coupleId, { excludePickId: current?.id }) : null
    return { oldFileId, nextFileId, oldBytes, newBytes, remainingUsage }
  }

  async function write(openid, payload, action) {
    const { coupleId, version, pickId } = payload
    const adding = action === 'addPick'
    const deleting = action === 'deletePick'
    const drawing = action === 'recordPickDraw'
    const id = adding && pickId === undefined ? randomUUID() : pickId
    if (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id)) throw new Error('签筒编号无效')
    if (!adding && !drawing && (!Number.isSafeInteger(version) || version < 0)) throw new Error('签筒版本无效')
    const canChangePhoto = deleting || (!drawing && payload.photoFileId !== undefined)
    const initial = drawing ? undefined : (await requireMember(openid, coupleId,
      !adding || pickId !== undefined || canChangePhoto ? fieldsToRead : [])).couple
    const previous = initial?.picks?.find(item => item.id === id)
    if (adding && previous) return { item: publicPick(previous), version: initial.pickVersion || 0 }

    const fields = deleting || drawing ? {} : pickFields(payload, fileId => photoInSpace(fileId, coupleId))
    if (adding && !fields.category) throw new Error('签筒分类无效')
    if (!adding && !drawing) {
      if (version !== (initial.pickVersion || 0)) throw new Error('签筒版本冲突，请刷新后再试')
      if (!previous) throw new Error('签筒选项不存在')
    }
    if (adding && (initial.picks?.length || 0) >= MAX_PICKS) throw new Error(`最多可添加 ${MAX_PICKS} 项签筒选项`)
    if (!drawing && !deleting) {
      const candidate = { ...previous, ...fields }
      if (!candidate.title && !candidate.address && !candidate.photoFileId) {
        throw new Error('请至少填写名称、地址或照片中的一项')
      }
    }
    for (const [key, name] of [['title', '签筒名称'], ['address', '签筒地址'], ['note', '签筒备注']]) {
      if (fields[key]) await assertTextSafe(openid, fields[key], name)
    }

    const save = (photoChange, lease) => db.runTransaction(async tx => {
      const spaces = tx.collection('couples')
      const couple = await optionalDoc(spaces, coupleId)
      const role = lease ? roleOf(openid, couple) : assertSpaceWriteMember(openid, couple)
      if (lease) {
        if (!role) throw new Error('无权访问该空间')
        assertAccessActive(couple)
        assertExclusiveLease(couple, lease)
      }
      const items = [...(couple.picks || [])]
      const currentVersion = couple.pickVersion || 0
      const index = items.findIndex(item => item.id === id)
      const current = items[index]
      const now = Date.now()
      let item
      if (adding) {
        if (current) return { item: publicPick(current), version: currentVersion }
        if (items.length >= MAX_PICKS) throw new Error(`最多可添加 ${MAX_PICKS} 项签筒选项`)
        item = { ...EMPTY_FIELDS, ...fields, id, pickedCount: 0, lastPickedAt: null,
          createdBy: role, createdAt: now, updatedAt: now }
        items.unshift(item)
      } else {
        if (!drawing && version !== currentVersion) throw new Error('签筒版本冲突，请刷新后再试')
        if (!current) throw new Error('签筒选项不存在')
        if (deleting) items.splice(index, 1)
        else {
          item = drawing
            ? { ...current, pickedCount: (Number.isFinite(current.pickedCount) ? current.pickedCount : 0) + 1,
              lastPickedAt: now, updatedAt: now }
            : { ...current, ...fields, updatedAt: now }
          items[index] = item
        }
      }
      if (!drawing && item && !item.title && !item.address && !item.photoFileId) {
        throw new Error('请至少填写名称、地址或照片中的一项')
      }
      const nextVersion = currentVersion + 1
      const data = { pickVersion: nextVersion }
      if (photoChange) {
        const { oldFileId, nextFileId, oldBytes, newBytes, remainingUsage } = photoChange
        const oldCount = Number(!!oldFileId)
        const newCount = Number(!!nextFileId)
        const usage = remainingUsage || usageOf(couple)
        const mediaItems = Math.max(0, usage.mediaItems - (remainingUsage ? 0 : oldCount)) + newCount
        const storageBytes = Math.max(0, usage.storageBytes - (remainingUsage ? 0 : oldBytes)) + newBytes
        const quota = normalizeQuota(couple.quota || {})
        if (newCount > oldCount && mediaItems > quota.maxMediaItems) {
          throw new Error('已达到媒体数量额度，请联系管理员')
        }
        if (nextFileId && (oldBytes === null || newBytes > oldBytes) && storageBytes > quota.maxStorageBytes) {
          throw new Error('已达到存储空间额度，请联系管理员')
        }
        data.usage = { momentCount: usage.momentCount, mediaItems, storageBytes }
        data.usageVersion = usageVersion
        if (item) {
          if (nextFileId) item.photoBytes = newBytes
          else delete item.photoBytes
        }
        if (oldFileId) addMediaCleanupToUpdate(data, couple, [oldFileId], now + 3600000, 'pick-photo')
      }
      data.picks = db.command.set(items)
      assertReadSucceeded(await spaces.doc(coupleId).update({ data }), 'couples')
      return deleting ? { ok: true, version: nextVersion } : { item: publicPick(item), version: nextVersion }
    })

    const oldPhoto = photoInSpace(previous?.photoFileId, coupleId) ? previous.photoFileId : ''
    const nextPhoto = fields.photoFileId || ''
    if (!canChangePhoto || oldPhoto === nextPhoto) return save(null)

    const lease = await acquireSpaceLease(openid, coupleId, { exclusive: true })
    try {
      const { couple: locked } = await requireMember(openid, coupleId, fieldsToRead)
      const current = locked.picks?.find(item => item.id === id)
      if (adding && current) return { item: publicPick(current), version: locked.pickVersion || 0 }
      if (!adding && version !== (locked.pickVersion || 0)) throw new Error('签筒版本冲突，请刷新后再试')
      if (adding && (locked.picks?.length || 0) >= MAX_PICKS) throw new Error(`最多可添加 ${MAX_PICKS} 项签筒选项`)
      const photoChange = await measurePhotoChange(coupleId, locked, current, nextPhoto)
      return await save(photoChange, lease)
    } finally {
      await safelyReleaseSpaceLease(lease)
    }
  }

  return { listPicks, write }
}

module.exports = { picksService }
