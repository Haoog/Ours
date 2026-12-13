// Bounded per-space references. Source text is resolved on read and never stored here.
const MAX_BOOKS = 32
const MAX_ENTRIES = 80
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value)
const todayKey = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
const lockedCapsule = (row, today) => Boolean(row?.unlockDate && today < row.unlockDate)
const available = (row, coupleId, today = todayKey()) => row && row.coupleId === coupleId &&
  (!row.kind || row.kind === 'post') && row.systemKind !== 'checkin' && !lockedCapsule(row, today)

const coverFields = { images: true, 'livePhotos.cover': true, videoCover: true }
const mediaFields = { images: true, 'livePhotos.cover': true, 'voices.fileID': true, videos: true }

function curatedCoverSource(row) {
  const hasSource = value => typeof value === 'string' && Boolean(value.trim())
  const image = Array.isArray(row.images) ? row.images.find(hasSource) : ''
  const live = Array.isArray(row.livePhotos) ? row.livePhotos.find(photo => hasSource(photo?.cover)) : undefined
  return image || live?.cover || (hasSource(row.videoCover) ? row.videoCover : '')
}
function mediaSummary(row) {
  const kinds = [row.images?.length && '照片', row.livePhotos?.length && '实况', row.videos?.length && '视频', row.voices?.length && '语音'].filter(Boolean)
  return { ...(row.images?.length || row.livePhotos?.length ? { hasPhoto: true } : {}), ...(kinds.length ? { mediaLabel: kinds.join(' · ') } : {}) }
}

// Only a single book needs playback metadata. The picker shares mediaFields and mediaSummary.
function playbackFields(row) {
  const firstVoice = Array.isArray(row.voices) && row.voices.find(voice =>
    typeof voice?.fileID === 'string' && voice.fileID.trim())
  const duration = Number.isFinite(firstVoice?.duration) && firstVoice.duration > 0 ? firstVoice.duration : 0
  const name = typeof row.location?.name === 'string' ? row.location.name.trim() : ''
  const address = typeof row.location?.address === 'string' ? row.location.address.trim() : ''
  return {
    mood: row.mood || '', voices: firstVoice ? [{ fileID: firstVoice.fileID, duration }] : [],
    ...(name || address ? { location: { name, address } } : {}),
  }
}

function curatedService({ db, requireMember, optionalDoc, assertSpaceWriteMember, assertTextSafe, assertReadSucceeded, momentTextPreview,
  todayKey: currentDate = todayKey }) {
  async function read(openid, { coupleId, bookId }) {
    const { couple } = await requireMember(openid, coupleId, ['curatedBooks'])
    const books = couple.curatedBooks || []
    const today = currentDate()
    if (!bookId) {
      const ids = [...new Set(books.flatMap(book => book.ids))]
      const coverIds = new Set()
      const availableIds = new Set()
      const batches = Array.from({ length: Math.ceil(ids.length / 100) }, (_, i) => ids.slice(i * 100, (i + 1) * 100))
      for (let start = 0; start < batches.length; start += 4) {
        const pages = await Promise.all(batches.slice(start, start + 4).map(batch =>
          db.collection('moments').where({ coupleId, _id: db.command.in(batch) })
            .field({ _id: true, coupleId: true, kind: true, systemKind: true, unlockDate: true, ...coverFields }).limit(batch.length).get()))
        for (const { data } of pages) {
          for (const row of data) {
            if (!available(row, coupleId, today)) continue
            availableIds.add(row._id)
            if (curatedCoverSource(row)) coverIds.add(row._id)
          }
        }
      }
      return books.map(book => {
        const coverId = book.ids.find(id => coverIds.has(id))
        return {
          id: book.id,
          title: book.title,
          count: book.ids.length,
          version: book.version || 1,
          updatedAt: book.updatedAt || 0,
          coverId: coverId || book.ids.find(id => availableIds.has(id)) || '',
          coverHasPhoto: Boolean(coverId),
        }
      })
    }
    const book = books.find(item => item.id === bookId)
    if (!book) throw new Error('合辑不存在')
    const rows = new Map()
    for (let i = 0; i < book.ids.length; i += 100) {
      const ids = book.ids.slice(i, i + 100)
      const result = await db.collection('moments').where({ coupleId, _id: db.command.in(ids) })
        .field({ _id: true, coupleId: true, kind: true, systemKind: true, unlockDate: true, authorRole: true, content: true, momentDate: true,
          ...mediaFields, mood: true, 'voices.duration': true, 'location.name': true, 'location.address': true }).limit(ids.length).get()
      for (const row of result.data) if (available(row, coupleId, today)) rows.set(row._id, row)
    }
    const items = book.ids.map(id => {
      const row = rows.get(id)
      return row ? { ...momentTextPreview(row), authorRole: row.authorRole, ...mediaSummary(row), ...playbackFields(row) } : { id, unavailable: true }
    })
    return { id: book.id, title: book.title, version: book.version, items }
  }

  async function write(openid, { coupleId, bookId, op, title, momentId, version }) {
    if (!validId(bookId)) throw new Error('合辑编号无效')
    if (op === 'create' || op === 'rename') {
      title = typeof title === 'string' ? title.trim() : ''
      if (!title || title.length > 32) throw new Error('合辑名称需为 1 至 32 个字')
    } else if (op !== 'removeEmpty' && op !== 'removeBook' &&
      (!['add', 'remove', 'up', 'down'].includes(op) || typeof momentId !== 'string' || !momentId.trim() || momentId.length > 160)) {
      throw new Error('合辑操作无效')
    }
    const titleEdit = op === 'rename' ? JSON.stringify([openid, version, op, title]) : null
    if (op === 'create' || op === 'rename') {
      const { couple } = await requireMember(openid, coupleId, ['curatedBooks', 'spaceGate'])
      assertSpaceWriteMember(openid, couple)
      const previous = couple.curatedBooks?.find(item => item.id === bookId)
      if (previous && previous.title === title && (op === 'create' || previous.lastEdit === titleEdit)) return bookId
      await assertTextSafe(openid, title, '合辑名称')
    }
    return db.runTransaction(async tx => {
      const spaces = tx.collection('couples')
      const couple = await optionalDoc(spaces, coupleId)
      assertSpaceWriteMember(openid, couple)
      const books = couple.curatedBooks || []
      const book = books.find(item => item.id === bookId)
      if (op === 'create') {
        if (book && book.title === title) return book.id
        if (book) throw new Error('合辑编号已使用')
        if (books.length >= MAX_BOOKS) throw new Error(`最多可建 ${MAX_BOOKS} 本合辑`)
        books.unshift({ id: bookId, title, ids: [], version: 1, updatedAt: Date.now() })
      } else if (op === 'removeEmpty' || op === 'removeBook') {
        if (!book) return bookId
        if (op === 'removeEmpty' && (book.version !== version || book.ids.length)) throw new Error('合辑已有更新，只有空合辑可以删除')
        if (book.version !== version) throw new Error('合辑已有更新，请刷新后再试')
        books.splice(books.indexOf(book), 1)
      } else if (op === 'rename') {
        if (!book) throw new Error('合辑不存在')
        if (book.title === title && book.lastEdit === titleEdit) return book.id
        if (version !== book.version) throw new Error('合辑已有更新，请刷新后再试')
        book.title = title
        book.lastEdit = titleEdit
        book.version++
        book.updatedAt = Date.now()
      } else {
        if (!book) throw new Error('合辑不存在')
        const editKey = JSON.stringify([openid, version, op, momentId])
        if (book.lastEdit === editKey) return book.id
        if (version !== book.version) throw new Error('合辑已有更新，请按最新顺序再试')
        const ids = book.ids
        const index = ids.indexOf(momentId)
        if (op === 'add') {
          const row = await optionalDoc(tx.collection('moments'), momentId)
          const today = currentDate()
          if (row?.coupleId === coupleId && lockedCapsule(row, today)) throw new Error('未拆封的时光胶囊暂时不能收入合辑')
          if (index >= 0) return book.id
          if (ids.length >= MAX_ENTRIES) throw new Error(`每本最多收录 ${MAX_ENTRIES} 条回忆`)
          if (!available(row, coupleId, today)) throw new Error('这条回忆已不可用')
          ids.push(momentId)
        } else {
          if (index < 0) throw new Error('回忆已移出')
          if (op === 'remove') ids.splice(index, 1)
          else {
            const next = index + (op === 'up' ? -1 : 1)
            if (next < 0 || next >= ids.length) return book.id
            ;[ids[index], ids[next]] = [ids[next], ids[index]]
          }
        }
        book.lastEdit = editKey
        book.version++
        book.updatedAt = Date.now()
      }
      assertReadSucceeded(await spaces.doc(coupleId).update({ data: { curatedBooks: books } }), 'couples')
      return bookId
    })
  }
  return { read, write }
}
module.exports = { available, curatedService, curatedCoverSource, coverFields, mediaFields, mediaSummary }
