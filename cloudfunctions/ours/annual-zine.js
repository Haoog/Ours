const YEAR_SCAN_FIELDS = {
  momentDate: true, createdAt: true, sortAt: true, time: true,
  kind: true, systemKind: true, archived: true, archivedAt: true, unlockDate: true,
}
const LOCKED_MEDIA_FIELDS = {
  images: true, livePhotos: true, imagePreviews: true, voices: true, videos: true, videoCover: true,
}
const MOMENT_FIELDS = {
  momentDate: true, createdAt: true, sortAt: true, time: true, authorOpenid: true, authorRole: true,
  kind: true, systemKind: true, archived: true, archivedAt: true, unlockDate: true,
  content: true, location: true, mood: true, images: true, livePhotos: true, imagePreviews: true,
  voices: true, videos: true, videoCover: true,
}
const HIGHLIGHT_LIMIT = 6
const CACHE_LIMIT = 48
const CACHE_MS = 60_000

function tally(counts, key) {
  if (key) counts.set(key, (counts.get(key) || 0) + 1)
}

function top(counts, key) {
  return [...counts.entries()].sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .slice(0, 3).map(([name, count]) => ({ [key]: name, count }))
}

function mediaCount(values) {
  return Array.isArray(values) ? values.filter(Boolean).length : 0
}

function chooseHighlights(candidates) {
  const byMonth = new Map()
  candidates.sort((a, b) => b.score - a.score || b.date.localeCompare(a.date) || a.id.localeCompare(b.id))
  for (const item of candidates) {
    const month = item.date.slice(0, 7)
    if (!byMonth.has(month)) byMonth.set(month, item)
  }
  const monthly = [...byMonth.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, item]) => item)
  if (monthly.length > HIGHLIGHT_LIMIT) {
    return Array.from({ length: HIGHLIGHT_LIMIT }, (_, index) =>
      monthly[Math.round(index * (monthly.length - 1) / (HIGHLIGHT_LIMIT - 1))])
  }
  const chosen = new Set(monthly)
  for (const item of candidates) {
    if (chosen.size >= HIGHLIGHT_LIMIT) break
    chosen.add(item)
  }
  return [...chosen].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
}

function annualZineService({ db, requireMember, getAllByWhere, isAnniversaryCollectionMissing, todayKey,
  dateKeyEpoch, daysBetween, normalizeMomentFields, momentTimestamp, isLockedCapsule, mapCity, roleOf,
  collectStoredMedia, cloudFileInPath, resolveFileUrls, aggregationRows, momentLikesAggregation }) {
  const cache = new Map()

  async function signHighlights(result) {
    const urls = await resolveFileUrls(result.highlightMoments.map(item => item.coverFileId), 3000)
    return { ...result, highlightMoments: result.highlightMoments.map(item => ({
      ...item, coverUrl: urls[item.coverFileId] || '',
    })) }
  }

  async function interactionCounts(coupleId, couple) {
    const agg = db.command.aggregate
    // Pack only IDs and counts so the result does not hit the aggregate row limit.
    const countsFrom = async (name, build) => {
      try {
        const [row] = await aggregationRows(build().group({ _id: null, counts: agg.push({ id: '$_id', count: '$count' }) }))
        return new Map((row?.counts || []).map(({ id, count }) => [id, count]))
      } catch (error) {
        console.warn(`annual zine ${name}`, error.message)
        return null
      }
    }
    return Promise.all([
      countsFrom('comments', () => db.collection('moment_comments').aggregate().match({ coupleId })
        .group({ _id: '$momentId', count: agg.sum(1) })),
      countsFrom('likes', () => momentLikesAggregation({ coupleId }, couple)
        .group({ _id: { momentId: '$momentId', role: '$resolvedRole' },
          lastTrue: agg.max(agg.cond([agg.eq(['$liked', true]), '$_id', null])),
          lastFalse: agg.max(agg.cond([agg.eq(['$liked', false]), '$_id', null])),
        }).group({ _id: '$_id.momentId', count: agg.sum(agg.cond([
          agg.or([agg.eq(['$lastFalse', null]), agg.gt(['$lastTrue', '$lastFalse'])]), 1, 0,
        ])) })),
    ])
  }

  return async function getAnnualZine(openid, { coupleId, year }) {
    const { couple } = await requireMember(openid, coupleId, ['wishes'])
    const today = todayKey()
    const currentYear = Number(today.slice(0, 4))
    if (year === undefined) year = currentYear
    if (year !== 'all' && (!Number.isInteger(year) || year < 1970 || year > 2100)) {
      throw new Error('年份须在 1970 至 2100 之间，或选择全部时光')
    }
    const startDate = couple.startDate || ''
    const memberAName = couple.memberA?.nickname || ''
    const memberBName = couple.memberB?.nickname || ''
    const key = JSON.stringify([coupleId, year, couple.timelineVersion || 0, couple.wishVersion || 0,
      couple.anniversaryRevision || '', today, startDate, couple.memberA?.openid, couple.memberB?.openid, memberAName, memberBName])
    const cached = cache.get(key)
    if (cached) {
      cache.delete(key)
      if (cached.expiresAt > Date.now()) {
        cache.set(key, cached)
        return signHighlights(cached.result)
      }
    }

    const yearScoped = year !== 'all'
    const [firstMoments, secondMoments, anniversaries, [commentCounts, likeCounts]] = await Promise.all([
      yearScoped
        ? getAllByWhere('moments', { coupleId }, { field: YEAR_SCAN_FIELDS })
        : getAllByWhere('moments', { coupleId, kind: 'post' }, { field: MOMENT_FIELDS }),
      yearScoped
        ? getAllByWhere('moments', { coupleId, momentDate: db.command.gte(`${year}-01-01`).and(db.command.lte(`${year}-12-31`)) }, { field: MOMENT_FIELDS })
        : getAllByWhere('moments', { coupleId, kind: db.command.exists(false) }, { field: MOMENT_FIELDS }),
      getAllByWhere('anniversaries', { coupleId }, { field: { date: true, yearly: true } }).catch(error => {
        if (isAnniversaryCollectionMissing(error)) return []
        throw error
      }),
      interactionCounts(coupleId, couple),
    ])
    const availableYears = new Set([currentYear])
    const days = new Set()
    const months = new Set()
    const moods = new Map(), places = new Map(), cities = new Map()
    const authors = { A: { count: 0, chars: 0, night: 0 }, B: { count: 0, chars: 0, night: 0 } }
    const summary = { momentCount: 0, totalChars: 0, photoCount: 0, voiceCount: 0, videoCount: 0,
      activeDays: 0, activeMonths: 0, wishesFulfilled: 0, anniversaryCount: 0, unlockedCapsuleCount: 0, pendingCapsuleCount: 0 }
    const yearOf = date => Number.isFinite(dateKeyEpoch(date)) ? Number(date.slice(0, 4)) : null
    const inYear = value => year === 'all' || value === year
    const addYear = value => { if (value >= 1970 && value <= currentYear) availableYears.add(value) }
    const protectedFiles = new Set()
    const candidates = []
    let first, latest
    const compare = (a, b) => a.date.localeCompare(b.date) || a.sortAt - b.sortAt || a.id.localeCompare(b.id)

    let detailRows
    if (yearScoped) {
      const byId = new Map(secondMoments.map(row => [row._id, row]))
      const missingYearIds = []
      const extraLockedIds = []
      for (const row of firstMoments) {
        if ((row.kind && row.kind !== 'post') || row.systemKind || row.archived || row.archivedAt) continue
        const { momentDate: date } = normalizeMomentFields(row)
        const recordYear = yearOf(date)
        addYear(recordYear)
        if (isLockedCapsule(row, today)) {
          if (inYear(recordYear)) summary.pendingCapsuleCount++
          if (!byId.has(row._id)) extraLockedIds.push(row._id)
          continue
        }
        const unlockYear = yearOf(row.unlockDate)
        if (unlockYear !== null) {
          addYear(unlockYear)
          if (inYear(unlockYear)) summary.unlockedCapsuleCount++
        }
        if (inYear(recordYear) && !byId.has(row._id)) missingYearIds.push(row._id)
      }
      const fetchByIds = async (ids, field) => {
        const rows = []
        for (let i = 0; i < ids.length; i += 50) {
          const batch = ids.slice(i, i + 50)
          rows.push(...await getAllByWhere('moments', { coupleId, _id: db.command.in(batch) }, { field }))
        }
        return rows
      }
      const [extraYearRows, extraLockedRows] = await Promise.all([
        missingYearIds.length ? fetchByIds(missingYearIds, MOMENT_FIELDS) : [],
        extraLockedIds.length ? fetchByIds(extraLockedIds, LOCKED_MEDIA_FIELDS) : [],
      ])
      for (const row of extraLockedRows) {
        for (const file of collectStoredMedia(row)) protectedFiles.add(file)
      }
      detailRows = [...secondMoments, ...extraYearRows]
    } else {
      detailRows = [...firstMoments, ...secondMoments]
    }

    for (const row of detailRows) {
      if ((row.kind && row.kind !== 'post') || row.systemKind || row.archived || row.archivedAt) continue
      const { momentDate: date, sortAt, createdAt } = normalizeMomentFields(row)
      const recordYear = yearOf(date)
      if (!yearScoped) addYear(recordYear)
      if (isLockedCapsule(row, today)) {
        if (!yearScoped && inYear(recordYear)) summary.pendingCapsuleCount++
        for (const file of collectStoredMedia(row)) protectedFiles.add(file)
        continue
      }
      if (!yearScoped) {
        const unlockYear = yearOf(row.unlockDate)
        if (unlockYear !== null) {
          addYear(unlockYear)
          if (inYear(unlockYear)) summary.unlockedCapsuleCount++
        }
      }
      if (!inYear(recordYear)) continue
      const content = typeof row.content === 'string' ? Array.from(row.content) : []
      const photoCount = mediaCount(row.images) + mediaCount(row.livePhotos)
      summary.momentCount++
      summary.totalChars += content.length
      summary.photoCount += photoCount
      summary.voiceCount += mediaCount(row.voices)
      summary.videoCount += mediaCount(row.videos)
      const role = row.authorOpenid ? roleOf(row.authorOpenid, couple) : row.authorRole
      if (role === 'A' || role === 'B') {
        const author = authors[role]
        author.count++
        author.chars += content.length
        const hour = new Date(createdAt + 8 * 3600000).getUTCHours()
        if (hour >= 22 || hour < 5) author.night++
      }
      const mood = typeof row.mood === 'string' ? row.mood : ''
      const locationName = typeof row.location?.name === 'string' ? row.location.name.trim() : ''
      tally(moods, mood)
      tally(places, locationName)
      if (row.location) tally(cities, mapCity(row.location))
      if (recordYear === null) continue
      days.add(date)
      months.add(date.slice(0, 7))
      const preview = { id: row._id, date, caption: content.slice(0, 80).join('') }
      const dated = { ...preview, sortAt }
      if (!first || compare(dated, first) < 0) first = dated
      if (!latest || compare(dated, latest) > 0) latest = dated
      if (photoCount) {
        const photoSources = [...(row.images || []), ...(row.livePhotos || []).map(photo => photo?.cover)]
        const covers = photoSources.flatMap(file => [row.imagePreviews?.find(preview => preview.image === file)?.fileID, file])
          .filter(id => cloudFileInPath(id, `moments/${coupleId}/`))
        if (covers.length) candidates.push({ ...preview, locationName, mood, covers, photoCount })
      }
    }
    for (const wish of couple.wishes || []) {
      if (!wish.fulfilled) continue
      const fulfilledAt = momentTimestamp(wish.fulfilledAt)
      const fulfilledYear = yearOf(wish.fulfilledDate) ?? (fulfilledAt === undefined ? null : yearOf(todayKey(new Date(fulfilledAt))))
      addYear(fulfilledYear)
      if (inYear(fulfilledYear)) summary.wishesFulfilled++
    }
    const startYear = yearOf(startDate)
    for (const record of anniversaries) {
      const originalYear = yearOf(record.date)
      if (originalYear === null) continue
      if (startYear === null || originalYear >= startYear) addYear(originalYear)
      if (inYear(originalYear) || (record.yearly !== false && originalYear < year)) summary.anniversaryCount++
    }
    summary.activeDays = days.size
    summary.activeMonths = months.size
    const champion = authors.A.night === authors.B.night ? null : authors.A.night > authors.B.night ? 'A' : 'B'
    const visibleCandidates = candidates.flatMap(({ covers, ...item }) => {
      const coverFileId = covers.find(id => !protectedFiles.has(id))
      return coverFileId ? [{ ...item, coverFileId }] : []
    })
    const highlights = chooseHighlights(visibleCandidates.map(({ photoCount, ...item }) => ({
      ...item, score: (likeCounts?.get(item.id) ?? 0) * 3 + (commentCounts?.get(item.id) ?? 0) * 2 + photoCount,
    })))
    const momentPreview = row => row ? { id: row.id, date: row.date, caption: row.caption } : null
    const result = { year, availableYears: [...availableYears].sort((a, b) => b - a),
      couple: { startDate, daysTogether: yearOf(startDate) === null || startDate > today ? 0 : daysBetween(startDate), memberAName, memberBName },
      summary, authorSplit: { aCount: authors.A.count, bCount: authors.B.count, aChars: authors.A.chars, bChars: authors.B.chars,
        lateNightChampion: { role: champion, name: champion === 'A' ? memberAName : champion === 'B' ? memberBName : '',
          count: Math.max(authors.A.night, authors.B.night) } },
      topMoods: top(moods, 'mood'), topPlaces: top(places, 'name'), topCity: top(cities, 'name')[0] || null,
      highlightMoments: highlights.map(({ score, ...item }) => item),
      firstMoment: momentPreview(first), latestMoment: momentPreview(latest),
    }
    if (!visibleCandidates.length || (commentCounts && likeCounts)) {
      if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value)
      cache.set(key, { result, expiresAt: Date.now() + CACHE_MS })
    }
    return signHighlights(result)
  }
}

module.exports = { annualZineService }
