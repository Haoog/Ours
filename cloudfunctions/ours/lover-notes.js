const { randomUUID } = require('crypto')

const MAX_NOTES = 120
const CATEGORIES = ['taste', 'size', 'wishlist', 'habit']

function text(value, max, label) {
  if (typeof value !== 'string') throw new Error(`${label}格式无效`)
  const trimmed = value.trim()
  if (!trimmed || Array.from(trimmed).length > max) throw new Error(`${label}需为 1 至 ${max} 个字`)
  return trimmed
}

function loverNotesService({ db, requireMember, optionalDoc, assertSpaceWriteMember, assertTextSafe, assertReadSucceeded }) {
  const fieldsToRead = ['loverNotes', 'loverNoteVersion']

  async function listLoverNotes(openid, { coupleId }) {
    const { couple } = await requireMember(openid, coupleId, fieldsToRead)
    return { items: couple.loverNotes || [], version: couple.loverNoteVersion || 0 }
  }

  async function write(openid, payload, action) {
    const { coupleId, version, noteId, aboutRole, category, label, value, pinned } = payload
    const adding = action === 'addLoverNote'
    const deleting = action === 'deleteLoverNote'
    const id = adding && noteId === undefined ? randomUUID() : noteId
    if (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id)) throw new Error('偏爱编号无效')
    if (!adding && (!Number.isSafeInteger(version) || version < 0)) throw new Error('偏爱手账版本无效')
    const reviewedFields = async () => {
      const fields = {}
      if (deleting) return fields
      if (adding || aboutRole !== undefined) {
        if (aboutRole !== 'A' && aboutRole !== 'B') throw new Error('偏爱对象无效')
        fields.aboutRole = aboutRole
      }
      if (adding || category !== undefined) {
        if (!CATEGORIES.includes(category)) throw new Error('偏爱分类无效')
        fields.category = category
      }
      if (adding || label !== undefined) fields.label = text(label, 24, '偏爱标签')
      if (adding || value !== undefined) fields.value = text(value, 140, '偏爱内容')
      if (pinned !== undefined) {
        if (typeof pinned !== 'boolean') throw new Error('置顶状态无效')
        fields.pinned = pinned
      }
      await Promise.all([
        fields.label && assertTextSafe(openid, fields.label, '偏爱标签'),
        fields.value && assertTextSafe(openid, fields.value, '偏爱内容'),
      ])
      return fields
    }

    let review
    return db.runTransaction(async tx => {
      const spaces = tx.collection('couples')
      const couple = await optionalDoc(spaces, coupleId)
      const role = assertSpaceWriteMember(openid, couple)
      const items = [...(couple.loverNotes || [])]
      const currentVersion = couple.loverNoteVersion || 0
      const index = items.findIndex(item => item.id === id)
      const current = items[index]
      if (adding) {
        if (current) return { item: current, version: currentVersion }
        if (items.length >= MAX_NOTES) throw new Error(`最多可添加 ${MAX_NOTES} 条偏爱`)
      } else {
        if (version !== currentVersion) throw new Error('偏爱手账版本冲突，请刷新后再试')
        if (!current) throw new Error('偏爱记录不存在')
      }
      const fields = await (review ??= reviewedFields())
      const now = Date.now()
      let item
      if (adding) {
        item = { id, pinned: false, ...fields, updatedBy: role, createdAt: now, updatedAt: now }
        items.unshift(item)
      } else if (deleting) {
        items.splice(index, 1)
      } else {
        item = { ...current, ...fields, updatedBy: role, updatedAt: now }
        items[index] = item
      }
      const nextVersion = currentVersion + 1
      assertReadSucceeded(await spaces.doc(coupleId).update({ data: {
        loverNotes: db.command.set(items), loverNoteVersion: nextVersion,
      } }), 'couples')
      return deleting ? { ok: true, version: nextVersion } : { item, version: nextVersion }
    })
  }

  return { listLoverNotes, write }
}

module.exports = { loverNotesService }
