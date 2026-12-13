const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')
const { chooseComposeExit, exitBinding, mockComposeExitSheets } = require('./compose-exit-fixture.cjs')

const devTools = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec'
const packaged = { darwin: 'mac', linux: 'linux', win32: 'windows' }[process.platform]
const compiler = process.env.OURS_WECHAT_COMPILER_DIR ||
  (process.platform === 'darwin' && fs.existsSync(devTools)
    ? devTools
    : path.dirname(require.resolve(`miniprogram-compiler/bin/${packaged}/wcc${process.platform === 'win32' ? '.exe' : ''}`)))
const cwd = path.join(__dirname, '../miniprogram')
const detail = 'pages/moment-detail/moment-detail'
const moments = 'pages/moments/moments'
const map = 'subpages/map/map'
const compose = 'pages/compose/compose'
const profile = 'pages/profile/profile'
const footprint = 'subpages/map/components/footprint-map/footprint-map'
const curated = 'subpages/curated/curated'
const collectionCover = 'components/collection-cover/collection-cover'
const yearImprint = 'subpages/zine/components/year-imprint/year-imprint'
const embeddedMap = 'subpages/map/components/embedded-map/embedded-map'
const scopedPages = [moments, detail, curated, collectionCover, yearImprint, embeddedMap]
const templates = [detail, moments, map, compose, profile, footprint, curated, collectionCover, yearImprint, embeddedMap].map(page => `${page}.wxml`)
const styles = ['app.wxss', ...scopedPages.map(page => `${page}.wxss`)]
function compile(tool, args) {
  const executable = path.join(compiler, process.platform === 'win32' ? `${tool}.exe` : tool)
  if (process.platform !== 'win32') {
    const mode = fs.statSync(executable).mode
    if (!(mode & 0o100)) fs.chmodSync(executable, (mode & 0o777) | 0o100)
  }
  return execFileSync(executable, args, { cwd, encoding: 'utf8' })
}
const context = { window: {}, console }
vm.runInNewContext(compile('wcc', ['-d', '-cc', '0', ...templates]), context)
const compiledStyles = compile('wcsc', ['-db', '-pc', String(styles.length), ...styles])
const renderDetail = context.$gwx(templates[0])
const renderMoments = context.$gwx(templates[1])
const renderMap = context.$gwx(templates[2])
const renderCompose = context.$gwx(templates[3])
const renderYearImprint = context.$gwx(templates[8])
const renderEmbeddedMap = context.$gwx(templates[9])

function findByClass(node, name) {
  if (node.attr?.class?.split(/\s+/).includes(name)) return node
  for (const child of node.children || []) {
    const match = findByClass(child, name)
    if (match) return match
  }
}

const nodes = node => node && typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : []
const tapBindings = node => Object.entries(node.attr ?? {}).filter(([name]) => /^(?:capture[-:]?)?(?:bind|catch):?tap$/i.test(name))
function text(node) {
  if (typeof node === 'string') return node
  if (node.tag === 'wx-empty-state') return [node.attr.title, node.attr.subtitle, node.attr.actionText].filter(Boolean).join('')
  return node.children.map(text).join('')
}
const themeStyle = '--c-bg:#ecf6f1;--c-surface:#f2f9f6;--c-text:#243a31;--c-divider:#d3e6dc;--c-accent-rgb:40,112,81;'

test('合辑照片去重不留空行，其他媒体保留清除按钮，原图接管时保留同张缩略图', () => {
  const base = { bootState: 'ready', viewMode: 'timeline', mediaFilter: 'image', photoAlbumMode: true,
    canReturnToCollections: true, timelineFiltersOpen: true, feedActionRevision: 1 }
  const group = renderMoments(base)
  assert.ok(!findByClass(group, 'timeline-current-conditions'))
  assert.ok(nodes(group).some(node => node.attr?.bindtap === 'onTogglePhotos'))
  for (const patch of [{ canReturnToCollections: false }, { mediaFilter: 'voice' }]) {
    const tree = renderMoments({ ...base, ...patch })
    assert.ok(findByClass(tree, 'timeline-current-conditions'))
    assert.ok(nodes(tree).some(node => node.attr?.bindtap === 'onClearTimelineMedia'))
  }
  const viewer = (state, showLoading) => renderMoments({ ...base, albumViewer: { state, showLoading,
    photo: { stored: true, thumbnail: 'thumb' }, url: 'original', attempt: 7, index: 0 } })
  assert.ok(!findByClass(viewer('loading', false), 'album-viewer__loading'))
  assert.ok(findByClass(viewer('loading', true), 'album-viewer__loading'))
  const ready = viewer('ready', true)
  assert.ok(!findByClass(ready, 'album-viewer__loading'))
  assert.match(findByClass(ready, 'album-viewer__thumb').attr.class, /is-hidden/)
  assert.match(findByClass(ready, 'album-viewer__image').attr.class, /is-ready/)
})

test('第372轮 普通时间线编译模板提供实况筛选', () => {
  const tree = renderMoments({
    bootState: 'ready', viewMode: 'timeline', canReturnToRecapAlbum: false,
    mediaFilter: '', feedActionRevision: 7, timelineFiltersOpen: true,
  })
  const controls = nodes(tree).filter(node => node.attr?.bindtap === 'onPickTimelineMedia')
  assert.deepEqual(controls.map(node => node.attr['data-media']), ['voice', 'video', 'live'])
  const live = controls.find(node => node.attr['data-media'] === 'live')
  assert.equal(text(live), '实况')
  assert.equal(live.attr['data-action-revision'], 7)
  assert.equal(Boolean(live.attr.ariaPressed), false)

  const searchField = (patch = {}) => findByClass(renderMoments({
    bootState: 'ready', viewMode: 'timeline', ...patch,
  }), 'search-bar__field')
  assert.equal(searchField().attr.hidden, true)
  assert.equal(searchField({ searchBarOpen: true }).attr.hidden, false)
  assert.equal(searchField({ awaitingSearch: true }).attr.hidden, false)
  assert.equal(searchField({ searchKeyword: '散步', draftKeyword: '散步' }).attr.hidden, false)
  assert.equal(searchField({ draftKeyword: '散步' }).attr.hidden, false)
})

test('月回顾首屏展示画册，日期和月份在索引抽屉内定位', async t => {
  const { timeline, renderTimeline } = placeFixture()
  t.after(() => timeline.onUnload())
  await timeline.onShow()
  const key = '2026-12'
  const days = Array.from({ length: 6 }, (_, i) => ({ date: `2026-12-0${i + 1}` }))
  timeline.setData({
    viewMode: 'recap', recapYear: 2026, recapMonth: 12, recapCanCompose: true,
    recapAlbumMonths: [{ key, year: 2026, month: 12 }], recapAlbumIndex: 0,
    recapAlbumCovers: { [key]: { excerpt: '我们慢慢走回家。', total: 6 } },
    recapMonths: [11, 12], recapMemories: days,
    recapStats: { total: 6, recordedDays: days },
    recapDiaryDays: [{ date: days[0].date, entries: [{ id: 'fixture', content: '我们慢慢走回家。' }] }],
  })
  let frame = nodes(renderTimeline())
  const album = findByClass(renderTimeline(), 'recap-album')
  assert.equal(album.tag, 'wx-swiper')
  assert.ok(frame.findIndex(node => node.attr?.bindtap === 'onTapRecapCover') <
    frame.findIndex(node => node.attr?.bindtap === 'onTapScene'))
  assert.equal(findByClass(renderTimeline(), 'recap-details'), undefined)
  dispatch(timeline, boundNode(renderTimeline(), 'onReturnToRecapMonthPicker'))
  assert.equal(timeline.data.recapIndexTarget, 'recap-month-picker')
  frame = nodes(renderTimeline())
  const sheet = frame.find(node => node.tag === 'wx-bottom-sheet')
  assert.equal(sheet.attr.title, '2026 年 12 月 · 索引')
  assert.ok(nodes(sheet).some(node => node.attr?.id === 'recap-month-picker'))
  dispatch(timeline, nodes(sheet).find(node => node.attr?.['data-section'] === 'recorded-days'))
  assert.equal(timeline.data.recapIndexTarget, 'recap-recorded-days')
  dispatch(timeline, sheet, 'bind:close')
  assert.equal(findByClass(renderTimeline(), 'recap-details'), undefined)
  assert.equal(timeline.data.recapMonth, 12)
})

test('第434轮 时间线读完图文和纯文字长回忆后可回正文开头', async t => {
  const { timeline, rows, card, filters, navigations, wx } = placeFixture()
  t.after(() => timeline.onUnload())
  rows[0].content = `纯文字开头。${'合成段落。'.repeat(120)}纯文字结尾。`
  rows[1].content = `配图正文开头。${'合成段落。'.repeat(120)}配图正文结尾。`
  rows[1].images = ['https://fixture.invalid/photo.jpg']
  await timeline.onShow()
  const ids = [targetId, otherId]
  const controls = id => nodes(card(id)).filter(node => node.attr?.catchtap === 'onReturnToSceneText')
  assert.deepEqual(ids.map(id => controls(id).length), [0, 0])
  for (const id of ids) dispatch(timeline, boundNode(card(id), 'onExpandText', 'catchtap'), 'catchtap')
  t.diagnostic(`展开后正文开头入口数（纯文字、配图）：${ids.map(id => controls(id).length).join('、')}`)
  assert.deepEqual(ids.map(id => controls(id).length), [1, 1])

  const reads = filters.length
  const scrolls = []
  wx.pageScrollTo = options => scrolls.push(options)
  const buttons = ids.map(id => controls(id)[0])
  for (const [index, id] of ids.entries()) {
    assert.equal(text(buttons[index]), '回正文开头')
    dispatch(timeline, buttons[index], 'catchtap')
    const body = nodes(card(id)).find(node => `#${node.attr?.id}` === scrolls.at(-1)?.selector)
    assert.ok(body)
    assert.equal(text(body), rows[index].content)
    assert.equal(timeline.data.expandedTexts[id], true)
  }
  assert.equal(scrolls.length, 2)
  assert.equal(filters.length, reads)
  assert.equal(navigations.length, 0)
  dispatch(timeline, card(targetId))
  assert.equal(navigations.length, 1)
  assert.match(navigations[0].url, new RegExp(targetId))
  timeline.onHide()
  dispatch(timeline, buttons[0], 'catchtap')
  assert.equal(scrolls.length, 2)
  navigations[0].channel.emit('momentDetailClosed')
  await timeline.onShow()
  assert.equal(controls(targetId).length, 1)
  dispatch(timeline, boundNode(card(targetId), 'onExpandText', 'catchtap'), 'catchtap')
  dispatch(timeline, buttons[0], 'catchtap')
  assert.equal(controls(targetId).length, 0)
  assert.equal(scrolls.length, 2)
})

const detailItem = { livePhotos: [], videos: [], imgCount: 0 }
const renderFound = item => renderDetail({ found: true, themeStyle, item: { ...detailItem, ...item } })
const momentsData = { bootState: 'ready', themeStyle, briefStats: { total: 0 }, onThisDay: [] }

test('第219轮 搜索长正文时列表直接显示末尾命中词和上下文', async t => {
  const fixture = placeFixture()
  const { timeline, rows, card, tick } = fixture
  const term = 'A+B'
  const story = `${'合成的无关段落。'.repeat(36)}晚饭后在 A+b 书店碰面。`
  rows[0].content = story
  await timeline.onShow()
  assert.equal(findByClass(card(targetId), 'scene__search-match'), undefined)
  timeline.onSearchInput({ detail: { value: term } })
  timeline.onSearchConfirm()
  await tick()
  const result = card(targetId)
  const snippet = findByClass(result, 'scene__search-match')
  t.diagnostic(`匹配词位于正文第 ${story.indexOf('A+b') + 1} 字，列表独立命中预览 ${Number(Boolean(snippet))} 处`)
  assert.ok(snippet)
  assert.match(text(snippet), /晚饭后在 A\+b 书店碰面/)
  assert.equal(text(findByClass(snippet, 'scene__search-keyword')), 'A+b')
  const expand = findByClass(result, 'text-expand')
  assert.equal(expand.attr.catchtap, 'onExpandText')
  assert.ok(findByClass(result, 'text-collapsed'))
  assert.equal(findByClass(card(otherId), 'scene__search-match'), undefined)
  timeline.onSearchInput({ detail: { value: '新草稿' } })
  assert.equal(text(findByClass(findByClass(card(targetId), 'scene__search-match'), 'scene__search-keyword')), 'A+b')
  timeline.onClearSearch()
  await tick()
  assert.equal(findByClass(card(targetId), 'scene__search-match'), undefined)
  timeline.onUnload()
})

test('第233轮 搜索短正文时原文只显示一次，文字卡和媒体卡均在正文内高亮', async t => {
  const { timeline, rows, card, filters, renderTimeline, holdList, openDetail, tick } = placeFixture()
  t.after(() => timeline.onUnload())
  const keyword = '上海 A+B'
  const phrase = '上海 a+b'
  const story = `合成首行\n到${phrase}书店。\n合成末行`
  rows[0].content = story
  rows[1].content = `另一条到${phrase}书店。`
  rows[1].images = ['https://fixture.invalid/photo.jpg']
  await timeline.onShow()

  const input = boundNode(renderTimeline(), 'onSearchInput', 'bindinput')
  dispatch(timeline, input, 'bindinput', { value: ` ${keyword} ` })
  dispatch(timeline, input, 'bindconfirm', { value: ` ${keyword} ` })
  await tick()
  assert.equal(filters.at(-1).keyword, keyword)

  function assertInlineMatches() {
    const cards = [card(targetId), card(otherId)]
    const copies = cards.map(node => text(node).split(phrase).length - 1)
    t.diagnostic(`文字卡、媒体卡中命中原文的出现次数分别为 ${copies.join('、')}`)
    assert.deepEqual(copies, [1, 1])
    for (const [index, bodyClass] of ['scene__verse-text', 'scene__caption-text'].entries()) {
      const result = cards[index]
      const body = findByClass(result, bodyClass)
      assert.equal(text(body), rows[index].content)
      assert.equal(text(findByClass(body, 'scene__search-keyword')), phrase)
      assert.equal(findByClass(result, 'scene__search-match'), undefined)
      assert.equal(findByClass(result, 'text-expand'), undefined)
    }
  }
  assertInlineMatches()

  dispatch(timeline, boundNode(renderTimeline(), 'onSearchInput', 'bindinput'), 'bindinput', { value: '未提交的新词' })
  const held = holdList()
  const refresh = timeline.onPullDownRefresh()
  const { reject } = await held
  reject(new Error('合成网络超时'))
  await refresh
  await tick()
  assertInlineMatches()
  const retry = boundNode(renderTimeline(), 'onRetry')
  assert.match(text(retry), /重试「上海 A\+B」/)
  await dispatch(timeline, retry)
  await tick()
  assert.equal(filters.at(-1).keyword, keyword)
  assert.equal(boundNode(renderTimeline(), 'onSearchInput', 'bindinput').attr.value, '未提交的新词')
  assertInlineMatches()

  const page = await openDetail(targetId, { keyword })
  assert.equal(page.data.item.content, story)
  assert.ok(text(renderDetail(page.data)).includes(story))
  page.onUnload()
})

test('第267轮 时间线与搜索在同一位置显示附带媒体，点击打开原回忆', async t => {
  const { loadCloud, post } = require('./verify-map-boundaries.cjs')
  const keyword = '合成散步'
  const content = `那天一起${keyword}。`
  const momentDate = '2024-07-23'
  const photos = Array.from({ length: 5 }, (_, index) => `https://fixture.invalid/photo-${index}.jpg`)
  const voices = [{ fileID: 'https://fixture.invalid/voice.mp3', duration: 8 }]
  const videos = ['https://fixture.invalid/video.mp4']
  const videoCover = 'https://fixture.invalid/video-cover.jpg'
  const livePhotos = [{ cover: 'https://fixture.invalid/live.jpg', video: 'https://fixture.invalid/live.mp4', duration: 2 }]
  const samples = [
    ...[1, 2, 5].flatMap(count => [
      { id: `photo-${count}`, labels: [], media: {} },
      { id: `voice-${count}`, labels: ['语音 8″'], media: { voices } },
      { id: `video-${count}`, labels: ['含视频'], media: { videos, videoCover } },
      { id: `live-${count}`, labels: ['实况'], media: { livePhotos } },
    ].map(sample => ({ ...sample, images: photos.slice(0, count) }))),
    { id: 'all-media', images: photos, labels: ['实况', '含视频', '语音 8″'], media: { livePhotos, videos, videoCover, voices } },
    { id: 'video-no-cover', images: [], labels: [], media: { videos }, placeholder: '视频记录' },
    { id: 'video-own-cover', images: [], labels: ['视频'], media: { videos, videoCover }, play: true },
    { id: 'text-only', images: [], labels: [], media: {} },
  ]
  const items = samples.map(({ id, images, media }) => ({ id, content, images, ...media, momentDate, authorRole: 'A', location: null }))
  const cloud = loadCloud(items.map(({ id, ...item }) => post(id, 0, 0, item)))
  const { timeline, rows, card, renderTimeline, filters, detailReads, navigations, openDetail, tick } = placeFixture({ cloud })
  rows.splice(0, rows.length, ...items)
  t.after(() => timeline.onUnload())
  await timeline.onShow()

  const observations = []
  for (const searching of [false, true]) {
    if (searching) {
      const input = boundNode(renderTimeline(), 'onSearchInput', 'bindinput')
      dispatch(timeline, input, 'bindinput', { value: keyword })
      dispatch(timeline, input, 'bindconfirm', { value: keyword })
      await tick()
      assert.match(text(renderTimeline()), /共 16 条结果/)
      assert.ok(cloud.queries.some(query => query.name === 'moments' && query.fields?.voices), '搜索经过实际列表投影')
    }
    assert.equal(filters.length, searching ? 2 : 1)
    assert.equal(filters.at(-1).keyword, searching ? keyword : undefined)
    assert.equal(detailReads.length, searching ? samples.length : 0, '时间线无需读取任何回忆详情来生成标记')
    const mode = searching ? '搜索' : '普通'
    const visibleLabels = []
    const opened = []
    for (const sample of samples) {
      const result = card(sample.id)
      assert.ok(result, sample.id)
      const body = findByClass(result, sample.id === 'text-only' ? 'scene__verse-text' : 'scene__caption-text')
      assert.equal(text(body), content)
      if (searching) assert.equal(text(findByClass(body, 'scene__search-keyword')), keyword)
      assert.equal(text(findByClass(result, 'scene__md')), text(findByClass(card('photo-1'), 'scene__md')))
      const covers = nodes(result).filter(node => node.tag === 'wx-thumbnail-image').map(node => node.attr.src)
      assert.deepEqual(covers, sample.play ? [videoCover] : sample.images)
      const placeholder = findByClass(result, 'scene__cinema-empty')
      assert.equal(placeholder && text(placeholder), sample.placeholder)
      const playIcons = nodes(result).filter(node => node.tag === 'wx-ui-icon' && node.attr.name === 'play')
      assert.equal(playIcons.length, Number(Boolean(sample.play || sample.placeholder)), sample.id)
      assert.doesNotMatch(text(result), /[▶]|•••/)
      const meta = nodes(findByClass(result, 'scene__meta'))
      const labels = nodes(result).filter(node => node.tag === 'wx-text' && /^(实况|含视频|视频|语音(?: \d+″)?)$/.test(text(node)))
      const observed = labels.map(node => [text(node), meta.includes(node) ? '元信息' : '封面'])
      visibleLabels.push(`${sample.id}=${observed.map(([label, area]) => `${label}@${area}`).join('+') || '无'}`)
      observations.push({ mode, sample, observed })

      const before = navigations.length
      const page = await openDetail(sample.id, searching ? { keyword } : {})
      assert.equal(navigations.length, before + 1)
      assert.equal(page.data.item.content, content)
      opened.push(page.data.item.id)
      page.onUnload()
      await timeline.onShow()
    }
    assert.deepEqual(detailReads.slice(-samples.length), opened)
    assert.equal(filters.length, searching ? 2 : 1, '返回时间线后继续使用原列表')
    t.diagnostic(`${mode} ${visibleLabels.join('；')}。打开原回忆 ${opened.length}/${samples.length}。`)
  }
  for (const { mode, sample, observed } of observations) {
    assert.deepEqual(observed, sample.labels.map(label => [label, '元信息']), `${mode} ${sample.id}`)
  }
})

test('那年今日卡片入口和详情翻页绑定经 WXML 编译后保持可用', () => {
  const scene = { id: 'first', content: '一段文字回忆', layout: 'verse', previewImages: [] }
  const timeline = renderMoments({
    ...momentsData, viewMode: 'timeline', onThisDay: [scene, { ...scene, id: 'second' }],
    rows: [{ key: 'first', type: 'moment', scene }],
  })
  const tickets = nodes(timeline).filter(node => node.attr?.class?.split(/\s+/).includes('otd-ticket'))
  assert.deepEqual(tickets.map(ticket => [ticket.attr['data-id'], ticket.attr['data-detail-scope']]), [
    ['first', 'onThisDay'], ['second', 'onThisDay'],
  ])
  for (const ticket of tickets) assert.deepEqual(tapBindings(ticket), [['bindtap', 'onTapScene']])
  assert.equal(findByClass(timeline, 'scene').attr['data-detail-scope'], undefined)
  for (const [navIndex, prevId, nextId] of [[1, '', 'second'], [2, 'first', '']]) {
    const page = renderDetail({ found: true, item: detailItem, hasNeighborContext: true, navIndex, navTotal: 2, prevId, nextId })
    const nav = findByClass(page, 'nav-bar')
    const [prev, next] = nodes(nav).filter(node => node.tag === 'wx-button')
    assert.deepEqual(tapBindings(prev), [['bindtap', 'onTapPrev']])
    assert.deepEqual(tapBindings(next), [['bindtap', 'onTapNext']])
    assert.equal(prev.attr.disabled, !prevId)
    assert.equal(next.attr.disabled, !nextId)
    assert.equal(text(findByClass(nav, 'nav-bar__pos')), `${navIndex} / 2`)
  }
  assert.equal(findByClass(renderDetail({ found: true, item: detailItem, navIndex: 1, navTotal: 1 }), 'nav-bar'), undefined)
})

test('#113 all four detail states render under the current theme', () => {
  assert.match(compiledStyles, /background:\s*var\(--c-surface\);\s*color:\s*var\(--c-text\);[^}]*wxcs_originclass:\s*\.btn-action--ghost;/)
  assert.match(compiledStyles, /pointer-events:\s*none;[^}]*wxcs_originclass:\s*\.grain::after;/)
  for (const [data, stateClass, label] of [
    [{ loading: true }, 'detail-skeleton'],
    [{ loadError: '离线' }, 'empty-stage', '暂时没能加载'],
    [{}, 'empty-stage', '找不到这条了'],
    [{ found: true, item: detailItem }, 'head'],
  ]) {
    const page = renderDetail({ ...data, themeStyle })
    assert.equal(page.children.length, 1)
    const [root] = page.children
    assert.equal(root.attr.class, 'page grain')
    assert.equal(root.attr.style, themeStyle)
    const state = findByClass(root, stateClass)
    assert.ok(state, stateClass)
    if (label) assert.ok(text(state).includes(label))
    const retryTargets = Array.from(nodes(root)).filter(node => tapBindings(node).some(([, handler]) => handler === 'onRetry'))
    if (data.loadError) {
      const retry = findByClass(state, 'detail-load-retry')
      const [button] = retryTargets
      assert.equal(retryTargets.length, 1)
      assert.ok(retry.children.includes(button), 'retry button belongs inside the themed error card')
      assert.equal(button.tag, 'wx-button')
      assert.ok(button.attr.class.split(/\s+/).includes('btn-action--ghost'))
      assert.equal(button.attr.disabled ?? false, false)
      assert.equal(text(button), '重试加载这条回忆')
      assert.deepEqual(tapBindings(button), [['bindtap', 'onRetry']])
      for (const ancestor of [root, state, retry]) assert.deepEqual(tapBindings(ancestor), [])
    } else {
      assert.equal(retryTargets.length, 0)
    }
  }
})

test('#114 detail and timeline layouts retain the same multiline text and wrapping rules', () => {
  const content = `中文 English 第一行\n\nhttps://example.invalid/${'a'.repeat(70)}\n最后一行`
  const timeline = renderMoments({
    ...momentsData, viewMode: 'timeline',
    rows: ['verse', 'cinema', 'collage', 'reel', 'signal'].map(layout => ({
      key: layout, type: 'moment', scene: { id: layout, layout, content, previewImages: [] },
    })),
  })
  assert.equal(text(findByClass(renderFound({ content }), 'caption')), content)
  for (const name of ['scene__verse-text', 'scene__caption-text', 'scene__signal-text']) {
    assert.equal(text(findByClass(timeline, name)), content)
  }
  const wrapping = [...compiledStyles.matchAll(/white-space\s*:\s*pre-wrap;\s*overflow-wrap\s*:\s*break-word;\s*;wxcs_originclass:\s*([^;]+)/g)]
    .flatMap(([, selectors]) => selectors.split(',').map(selector => selector.trim()))
  for (const selector of ['.caption', '.scene__verse-text', '.scene__caption-text', '.scene__signal-text']) {
    assert.ok(wrapping.includes(selector), `missing compiled wrapping rules for ${selector}`)
  }
})

test('#115 photo, video, live photo and voice render without an empty detail caption', () => {
  for (const [className, media] of [
    ['gallery', { imgCount: 1, images: [{ key: 1, src: 'photo.jpg' }] }],
    ['video-wrap', { videos: [{ key: 1, src: 'video.mp4' }], videoCover: { src: '' } }],
    ['live-gallery', { photoCount: 1, livePhotos: [{ cover: { src: 'live.jpg' }, video: 'live.mp4' }] }],
    ['voice-play', { voiceFileID: 'voice.mp3' }],
    ['media-retry', { mediaError: '媒体暂不可用' }],
  ]) {
    const page = media.mediaError
      ? renderDetail({ found: true, item: { ...detailItem, content: '' }, mediaError: media.mediaError })
      : renderFound({ ...media, content: '' })
    assert.ok(findByClass(page, className), className)
    assert.equal(findByClass(page, 'caption'), undefined)
  }
  assert.ok(findByClass(renderFound({ voiceFileID: 'voice.mp3', content: '正文' }), 'caption'))
})

test('recap detail keeps the complete text and location visible during media loading or failure', () => {
  const content = '先在桥头等一等。👩🏽‍🤝‍👩🏻🌙\n\n然后一起走回家。'.repeat(4)
  const location = '一条很长的合成地点名称，在老街尽头的桥附近'
  const item = { ...detailItem, content, location, locationKey: 'fixture-place' }
  for (const [state, message] of [
    [{ mediaLoading: true }, '正在加载媒体…'],
    [{ mediaError: '媒体暂不可用' }, '媒体暂不可用'],
  ]) {
    const page = renderDetail({ found: true, item, themeStyle, ...state })
    assert.equal(text(findByClass(page, 'caption')), content)
    assert.ok(text(findByClass(page, 'detail-location')).includes(location))
    const feedback = findByClass(page, state.mediaError ? 'media-retry' : 'interaction-error')
    assert.equal(text(feedback), message)
    if (state.mediaError) assert.equal(feedback.tag, 'wx-button')
  }
})

test('empty filtered timeline offers one action back to all memories', () => {
  const data = { ...momentsData, viewMode: 'timeline', empty: true, feedLoaded: true, hasActiveFilters: true }
  const action = findByClass(renderMoments(data), 'empty-stage__clear-filters')
  assert.equal(action.tag, 'wx-button')
  assert.equal(action.attr.bindtap, 'onClearAllFilters')
  assert.equal(text(action), '查看全部回忆')
  for (const patch of [{ hasActiveFilters: false }, { loading: true }, { loadError: '离线' }]) {
    assert.equal(findByClass(renderMoments({ ...data, ...patch }), 'empty-stage__clear-filters'), undefined)
  }
})

test('#116 empty footprint renders the compose button and location guidance', () => {
  const data = { active: true, mapEmpty: true }
  const page = renderEmbeddedMap(data)
  const action = findByClass(page, 'map-empty__illustration')
  assert.equal(action.tag, 'wx-empty-state')
  assert.equal(action.attr.illustration, 'map')
  assert.equal(action.attr['bind:action'], 'onTapCompose')
  assert.equal(action.attr.actionText, '记下第一站')
  assert.match(action.attr.subtitle, /选择地点/)
  for (const patch of [{ loading: true }, { loadError: '离线' }]) {
    assert.equal(findByClass(renderEmbeddedMap({ ...data, ...patch }), 'map-empty__illustration'), undefined)
  }
})

const placeKey = '30,121'
const originalPlace = { name: '合成原站', latitude: 30, longitude: 121 }
const otherPlace = { name: '合成另一站', latitude: 31, longitude: 122 }
const targetId = 'place-target'
const otherId = 'place-other'
const testMonth = '2024-07'
const logic = new Map()

function boundNode(tree, action, binding = 'bindtap') {
  const node = nodes(tree).find(node => node.attr?.[binding] === action)
  assert.ok(node, `missing compiled ${binding}=${action}`)
  return node
}

function dispatch(page, node, binding = 'bindtap', detail = {}) {
  const attr = node.attr || {}
  if (!attr[binding] || attr.disabled) return
  const dataset = Object.fromEntries(Object.entries(attr).filter(([key]) => key.startsWith('data-'))
    .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
  const target = { dataset }
  return page[attr[binding]]({ currentTarget: target, target, detail })
}

test('封存胶囊只显示信封，已拆封语音可播放并在离页后释放音频', async t => {
  const { timeline, rows, wx, card, renderTimeline } = placeFixture()
  t.after(() => timeline.onUnload())
  const toasts = []
  wx.showToast = ({ title }) => toasts.push(title)
  let onPlay, destroyed = 0
  wx.createInnerAudioContext = () => ({
    onPlay: callback => { onPlay = callback }, onEnded() {}, onError() {}, onPause() {}, onStop() {},
    play() { onPlay() }, stop() {}, destroy() { destroyed++ },
  })
  Object.assign(rows[0], { capsuleLocked: true, unlockDate: '2030-08-02', capsuleDaysLeft: 5, images: ['hidden.jpg'] })
  Object.assign(rows[1], { capsuleUnlocked: true, mood: 'rainy', voices: [{ fileID: 'voice.mp3', duration: 9 }] })
  await timeline.onShow()
  const envelope = card(targetId)
  assert.ok(findByClass(envelope, 'capsule-envelope'))
  const days = (Date.parse('2030-08-02') - Date.parse(timeline.data.timelineDayEnd)) / 86400000
  assert.ok(text(envelope).includes('还有 ' + days + ' 天拆封2030.08.02 开启'))
  assert.doesNotMatch(text(envelope), /封存于/)
  assert.doesNotMatch(JSON.stringify(envelope), /hidden\.jpg|合成文本/)
  dispatch(timeline, envelope)
  assert.deepEqual(toasts, ['这封信将在 2030.08.02 拆封'])
  const vinyl = card(otherId)
  assert.ok(findByClass(vinyl, 'voice-vinyl-card'))
  assert.match(text(vinyl), /时光胶囊 · 已拆封/)
  assert.match(text(vinyl), /小雨/)
  await dispatch(timeline, boundNode(renderTimeline(), 'onPlayVinyl', 'catchtap'), 'catchtap')
  assert.ok(findByClass(card(otherId), 'voice-vinyl-card__disc--playing'))
  timeline.onHide()
  assert.equal(destroyed, 1)
  assert.equal(timeline.data.vinylPlayingId, '')
})

test('黑胶弱网可取消加载，原位暂停续播，系统暂停或停止复位，错误后换链', async t => {
  const file = 'cloud://synthetic/voice.mp3'
  let release, signing = 0
  const invalidated = [], players = []
  const { timeline, rows, renderTimeline, wx } = placeFixture({
    signReelFiles(ids) {
      assert.deepEqual(Array.from(ids), [file])
      const attempt = ++signing
      return new Promise(resolve => { release = () => resolve({ [file]: `https://example.test/voice-${attempt}.mp3` }) })
    },
    invalidateUrl: id => invalidated.push(id),
  })
  t.after(() => timeline.onUnload())
  wx.createInnerAudioContext = () => {
    const player = {
      onPlay(fn) { this.playing = fn }, onPause(fn) { this.pauseEvent = fn }, onStop(fn) { this.stopEvent = fn },
      onEnded() {}, onError(fn) { this.error = fn }, play() { this.playing() }, stop() { this.stopEvent() },
      pause() { this.pauseEvent() },
      destroy() { this.destroyed = true },
    }
    players.push(player)
    return player
  }
  rows[0].voices = [{ fileID: file, duration: 9 }]
  await timeline.onShow()
  const play = () => dispatch(timeline, boundNode(renderTimeline(), 'onPlayVinyl', 'catchtap'), 'catchtap')
  const first = play()
  assert.equal(timeline.data.vinylLoadingId, targetId)
  const action = () => text(findByClass(renderTimeline(), 'voice-vinyl-card__action'))
  assert.match(action(), /加载中.*取消/)
  assert.equal(signing, 1)
  const stale = boundNode(renderTimeline(), 'onPlayVinyl', 'catchtap')
  timeline.data.feedActionRevision++
  await dispatch(timeline, stale, 'catchtap')
  assert.equal(timeline.data.vinylLoadingId, targetId)
  release()
  await first
  assert.equal(timeline.data.vinylLoadingId, '')
  assert.equal(timeline.data.vinylPlayingId, targetId)
  assert.match(action(), /暂停/)
  await play()
  assert.match(action(), /继续/)
  assert.ok(findByClass(renderTimeline(), 'voice-vinyl-card__disc--paused'))
  assert.ok(!players[0].destroyed)
  timeline.data.feedActionRevision++
  await play()
  assert.equal(players.length, 1)
  assert.equal(signing, 1)
  assert.equal(timeline.data.vinylPlayingId, targetId)
  players[0].pauseEvent()
  assert.equal(timeline.data.vinylPlayingId, '')
  assert.equal(players[0].destroyed, true)

  for (const event of ['stopEvent', 'error']) {
    const pending = play()
    release()
    await pending
    players.at(-1)[event]()
    assert.equal(timeline.data.vinylPlayingId, '')
    assert.equal(players.at(-1).destroyed, true)
  }
  assert.deepEqual(invalidated, [file])
  const retry = play()
  release()
  await retry
  assert.equal(players.at(-1).src, 'https://example.test/voice-4.mp3')
  players[0].error()
  assert.equal(timeline.data.vinylPlayingId, targetId)

  players.at(-1).stopEvent()
  const cancelled = play()
  await play()
  assert.equal(signing, 5)
  assert.equal(timeline.data.vinylLoadingId, '')
  release()
  await cancelled
  assert.equal(players.length, 4)
  assert.equal(timeline.data.vinylPlayingId, '')
  const leaving = play()
  timeline.onHide()
  release()
  await leaving
  assert.equal(timeline.data.vinylLoadingId, '')
  assert.equal(timeline.data.vinylPlayingId, '')
  assert.equal(players.length, 4)
  assert.deepEqual(invalidated, [file])
})

test('黑胶取链前监听系统中断，旧取链和旧监听不影响新播放，离页解绑', async () => {
  const file = 'cloud://synthetic/voice.mp3'
  const listeners = new Set(), players = []
  const pending = []
  const { timeline, rows, renderTimeline, wx } = placeFixture({
    signReelFiles: () => new Promise(resolve => pending.push(() => resolve({ [file]: 'https://example.test/a.mp3' }))),
  })
  wx.onAudioInterruptionBegin = fn => listeners.add(fn)
  wx.offAudioInterruptionBegin = fn => listeners.delete(fn)
  wx.createInnerAudioContext = () => {
    const player = { onPlay(fn) { this.started = fn }, onPause() {}, onStop() {}, onEnded() {}, onError() {},
      play() { this.started() }, stop() {}, destroy() { this.destroyed = true } }
    players.push(player)
    return player
  }
  rows[0].voices = [{ fileID: file, duration: 9 }]
  await timeline.onShow()
  const play = () => dispatch(timeline, boundNode(renderTimeline(), 'onPlayVinyl', 'catchtap'), 'catchtap')
  const first = play()
  assert.equal(listeners.size, 1)
  const [interrupt] = listeners
  interrupt()
  assert.equal(listeners.size, 0)
  assert.equal(timeline.data.vinylLoadingId, '')
  const second = play()
  pending.shift()()
  await first
  assert.equal(players.length, 0)
  assert.equal(timeline.data.vinylLoadingId, targetId)
  pending.shift()()
  await second
  interrupt()
  assert.equal(timeline.data.vinylPlayingId, targetId)
  assert.equal(listeners.size, 1)
  const [stop] = listeners
  stop()
  assert.equal(players[0].destroyed, true)
  assert.equal(timeline.data.vinylPlayingId, '')
  assert.equal(listeners.size, 0)
  for (const leave of ['onHide', 'onUnload']) {
    const loading = play()
    assert.equal(listeners.size, 1)
    timeline[leave]()
    assert.equal(listeners.size, 0)
    pending.shift()()
    await loading
    assert.equal(players.length, 1)
    if (leave === 'onHide') await timeline.onShow()
  }
})

test('年度印记在回顾懒加载，失败后显式重试，闰日可进入同日回忆', async t => {
  const calls = []
  const fixture = placeFixture({ readHeatmap: async (year, options) => {
    calls.push([year, options?.fresh === true])
    if (calls.length === 1) throw new Error('离线')
    return { year, totalMoments: 5, activeDays: 1, longestStreak: 1,
      days: [{ date: `${year}-02-29`, count: 5, level: 4, anniversaryTitle: '相遇' }] }
  } })
  const { timeline, filters, tick } = fixture
  const imprintHost = fixture.mountYearImprint()
  t.after(() => timeline.onUnload())
  await timeline.onShow()
  timeline.switchView('map')
  await tick()
  assert.deepEqual(calls, [])
  timeline.setData({ recapYear: 2024, recapMonth: 7 })
  timeline.updateRecapYears()
  timeline.switchView('recap')
  await tick()
  assert.deepEqual(calls, [[2024, false]])
  await imprintHost.component.loadYearHeatmap(2024)
  assert.equal(calls.length, 1)
  dispatch(imprintHost.component, boundNode(imprintHost.render(), 'onRetryYearHeatmap'))
  await tick()
  assert.deepEqual(calls, [[2024, false], [2024, true]])
  const imprint = findByClass(imprintHost.render(), 'year-imprint')
  assert.equal(nodes(imprint).filter(node => node.attr?.class?.split(/\s+/).includes('year-imprint__cell')).length, 366)
  const day = boundNode(imprint, 'onPickHeatmapDay')
  assert.match(day.attr.ariaLabel, /2024 年 2 月 29 日，5 篇回忆，相遇/)
  dispatch(imprintHost.component, day)
  assert.match(text(findByClass(imprintHost.render(), 'year-imprint__day')), /5 篇回忆 · ★ 相遇/)
  timeline.setData({ capsuleOnly: true, mood: 'rainy' })
  dispatch(imprintHost.component, boundNode(imprintHost.render(), 'onOpenHeatmapDay'))
  await tick()
  assert.equal(timeline.data.viewMode, 'timeline')
  assert.equal(timeline.data.capsuleOnly, false)
  assert.equal(timeline.data.mood, '')
  assert.equal(filters.at(-1).capsuleOnly, undefined)
  assert.equal(filters.at(-1).mood, undefined)
  assert.equal(filters.at(-1).momentDate, '2024-02-29')
  timeline.switchView('recap')
  await tick()
  assert.equal(calls.length, 2)
  await timeline.onPullDownRefresh()
  assert.deepEqual(calls.at(-1), [2024, true])
  assert.equal(calls.length, 3)
  fixture.markListStale()
  timeline.onHide()
  await timeline.onShow()
  await tick()
  assert.equal(calls.length, 4)
  assert.deepEqual(calls.at(-1), [2024, true])
})

test('抽屉五个条件仅提交一次，撤销恢复进入前的整组条件，取消丢弃草稿', async t => {
  const { timeline, renderTimeline, filters } = placeFixture()
  t.after(() => timeline.onUnload())
  timeline.setData({ timelineFiltersOpen: false })
  await timeline.onShow()
  timeline.setData({ authorFilter: 'me', mediaFilter: 'image', photoAlbumMode: true, filterTag: 'travel' })
  await timeline.refresh()
  const before = filters.length
  const original = timeline.timelineFilterSelection()
  openTimelineFilters(timeline)
  const sheet = () => findByClass(renderTimeline(), 'timeline-more-filters')
  const apply = () => boundNode(sheet(), 'onApplyTimelineFilters')
  const pick = (key, value) => dispatch(timeline, nodes(sheet()).find(node => node.attr?.['data-' + key] === value))
  assert.equal(text(apply()), '查看回忆')
  pick('author', 'partner')
  pick('media', 'live')
  pick('ritual', 'rainy')
  pick('ritual', 'capsule')
  pick('key', 'daily')
  assert.equal(text(apply()), '查看回忆 · 已选 5 项')
  assert.equal(filters.length, before)
  assert.deepEqual(timeline.timelineFilterSelection(), original)
  const button = apply()
  const submission = dispatch(timeline, button)
  dispatch(timeline, button)
  await submission
  assert.equal(filters.length, before + 1)
  assert.equal(sheet(), undefined)
  const query = filters.at(-1)
  assert.deepEqual([query.authorFilter, query.mediaFilter, query.mood, query.capsuleOnly, query.tag], ['partner', 'live', 'rainy', true, 'daily'])
  assert.equal(timeline.data.photoAlbumMode, false)
  await dispatch(timeline, boundNode(renderTimeline(), 'onUndoTimelineFilters'))
  assert.deepEqual(timeline.timelineFilterSelection(), original)
  assert.equal(timeline.data.photoAlbumMode, true)
  openTimelineFilters(timeline)
  pick('ritual', 'capsule')
  dispatch(timeline, sheet(), 'bind:close')
  assert.equal(filters.length, before + 2)
  assert.deepEqual(timeline.timelineFilterSelection(), original)
})

test('时间轴可组合胶囊与一种氛围筛选，并全部清除', async t => {
  const { timeline, renderTimeline, filters } = placeFixture()
  t.after(() => timeline.onUnload())
  await timeline.onShow()
  timeline.setData({ timelineFiltersOpen: true })
  const chip = key => nodes(renderTimeline()).find(node => node.attr?.['data-ritual'] === key && !node.attr['data-clear'])
  const moods = nodes(renderTimeline()).filter(node => node.attr?.bindtap === 'onPickTimelineRitual')
  assert.equal(moods.length, 9)
  await dispatch(timeline, chip('capsule'))
  assert.equal(filters.at(-1).capsuleOnly, true)
  await dispatch(timeline, chip('sunset'))
  assert.equal(filters.at(-1).mood, 'sunset')
  await dispatch(timeline, chip('rainy'))
  assert.equal(filters.at(-1).mood, 'rainy')
  await dispatch(timeline, chip('rainy'))
  assert.equal(filters.at(-1).mood, undefined)
  await dispatch(timeline, chip('sunset'))
  await dispatch(timeline, boundNode(renderTimeline(), 'onClearAllFilters'))
  assert.equal(filters.at(-1).mood, undefined)
  assert.equal(filters.at(-1).capsuleOnly, undefined)
})

test('筛选红点、失败范围和空态展示胶囊与氛围，且各自可以清除', async t => {
  const { timeline, rows, renderTimeline, filters } = placeFixture()
  t.after(() => timeline.onUnload())
  rows[0].capsuleUnlocked = true
  await timeline.onShow()
  timeline.setData({ capsuleOnly: true, mood: 'rainy', timelineFiltersOpen: false })
  await timeline.refresh()
  assert.ok(findByClass(renderTimeline(), 'moments-tool__dot'))
  const conditions = findByClass(renderTimeline(), 'timeline-current-conditions')
  assert.match(text(conditions), /时光胶囊.*小雨/)
  assert.equal(timeline.data.searchRelaxation, '取消只看时光胶囊')
  timeline.setData({ loadError: '离线' })
  const scope = findByClass(renderTimeline(), 'failed-filter-scope')
  assert.match(text(scope), /只看时光胶囊.*氛围 · 小雨/)
  assert.ok(boundNode(renderTimeline(), 'onClearAllFilters'))
  timeline.setData({ loadError: '' })
  const clear = label => nodes(renderTimeline()).find(node => node.attr?.bindtap === 'onPickTimelineRitual' &&
    node.attr['data-clear'] && text(node) === label)
  await dispatch(timeline, clear('取消只看时光胶囊'))
  assert.equal(filters.at(-1).capsuleOnly, undefined)
  assert.equal(filters.at(-1).mood, 'rainy')
  assert.equal(timeline.data.searchRelaxation, '不限氛围')
  await dispatch(timeline, clear('不限氛围'))
  assert.equal(filters.at(-1).mood, undefined)
  assert.equal(findByClass(renderTimeline(), 'moments-tool__dot'), undefined)
})

test('年度印记从纪念日页返回即刷新，忽略写入之前的在途回执', async t => {
  let revision = 0, title = '旧纪念日', finishOldRead
  const calls = []
  const fixture = placeFixture({
    getWriteRevision: () => revision,
    readHeatmap(year, options) {
      calls.push([revision, options?.fresh === true])
      const result = { year, totalMoments: 0, activeDays: 0, longestStreak: 0,
        days: title ? [{ date: `${year}-07-10`, count: 0, level: 0, anniversaryTitle: title }] : [] }
      if (calls.length === 3) return new Promise(resolve => { finishOldRead = () => resolve(result) })
      return Promise.resolve(result)
    },
  })
  const { timeline, tick } = fixture
  const imprintHost = fixture.mountYearImprint()
  t.after(() => timeline.onUnload())
  await timeline.onShow()
  timeline.setData({ recapYear: 2024, recapMonth: 7 })
  timeline.switchView('recap')
  await tick()
  const anniversary = () => nodes(imprintHost.render()).find(node => node.attr?.bindtap === 'onPickHeatmapDay')
  assert.match(anniversary().attr.ariaLabel, /旧纪念日/)
  timeline.onHide()
  revision++
  title = '改名纪念日'
  await timeline.onShow()
  await tick()
  assert.deepEqual(calls, [[0, false], [1, true]])
  assert.match(anniversary().attr.ariaLabel, /改名纪念日/)

  timeline.invalidateYearHeatmap(true)
  const late = imprintHost.component.loadYearHeatmap(2024)
  await tick()
  assert.equal(calls.length, 3)
  revision++
  title = ''
  finishOldRead()
  await late
  await tick()
  assert.deepEqual(calls.slice(2), [[1, true], [2, true]])
  assert.equal(anniversary(), undefined)
})

test('浅色精选卡心情文字及图标为白色，原生滚动区和日格有明确尺寸', () => {
  const tree = renderMoments({ bootState: 'ready', viewMode: 'timeline', themeStyle,
    rows: [{ key: 'photo', type: 'moment', editorialFeatured: true, scene: {
      id: 'photo', moodLabel: '小雨', moodIcon: 'rain', coverUrl: 'https://example.test/photo.jpg',
    } }],
  })
  const featured = findByClass(tree, 'scene__cell--featured')
  assert.ok(featured)
  const mood = findByClass(featured, 'scene__mood')
  assert.equal(text(mood), '小雨')
  assert.equal(mood.children.find(node => node.tag === 'wx-ui-icon').attr.color, '#FFFFFF')
  const momentsCss = fs.readFileSync(path.join(cwd, `${moments}.wxss`), 'utf8')
  const detailCss = fs.readFileSync(path.join(cwd, `${detail}.wxss`), 'utf8')
  const scrim = momentsCss.match(/\.scene__cell--featured \.scene__mood\s*\{([^}]+)\}/)[1]
  assert.match(scrim, /color:\s*#fff;/i)
  const opacity = Number(scrim.match(/background:\s*rgba\(var\(--moments-dark-rgb\),\s*([.\d]+)\)/)[1])
  const dark = momentsCss.match(/--moments-dark-rgb:\s*(\d+),\s*(\d+),\s*(\d+)/).slice(1).map(Number)
  const luminance = dark.reduce((sum, component, index) => {
    const background = (255 * (1 - opacity) + component * opacity) / 255
    return sum + [0.2126, 0.7152, 0.0722][index] * ((background + 0.055) / 1.055) ** 2.4
  }, 0)
  assert.ok(1.05 / (luminance + 0.05) >= 7, '白底图片是蒙层最亮的底色')
  const overlay = momentsCss.match(/\.scene__cell--featured \.scene__cinema::after\s*\{([^}]+)\}/)[1]
  const stops = Array.from(overlay.matchAll(/rgba\(20, 18, 16, ([.\d]+)\) (\d+)%/g),
    ([, alpha, at]) => ({ alpha: Number(alpha), at: Number(at) }))
  assert.deepEqual(stops.map(stop => stop.at), [0, 8, 12, 16, 21, 27])
  assert.ok(stops.every((stop, i) => !i || stop.alpha < stops[i - 1].alpha))
  const textBottom = (24 + 24 * 1.35) / 560 * 100
  const above = stops.findIndex(stop => stop.at >= textBottom)
  const a = stops[above - 1], b = stops[above]
  const protection = a.alpha + (b.alpha - a.alpha) * (textBottom - a.at) / (b.at - a.at)
  const whiteWall = [20, 18, 16].reduce((sum, value, index) => {
    const channel = (255 * (1 - protection) + value * protection) / 255
    return sum + [0.2126, 0.7152, 0.0722][index] * ((channel + 0.055) / 1.055) ** 2.4
  }, 0)
  const contrast = 1.05 / (whiteWall + 0.05)
  console.log('精选卡顶部纯白底对比度 ' + contrast.toFixed(3) + ':1')
  assert.ok(contrast >= 5.41, '\u767D\u5899\u9876\u90E8\u767D\u5B57\u5BF9\u6BD4\u5EA6 ' + contrast)
  assert.match(momentsCss, /\.scene__cell--featured \.scene__author\s*\{\s*color: #fff;/)
  assert.match(overlay, /to top, [^;]+\.88\) 0%, [^;]+\.74\) 18%, [^;]+\.12\) 55%/)
  assert.equal(findByClass(tree, 'scene').attr.hoverClass, 'u-press--photo')
  assert.match(momentsCss, /\.view-tabs__indicator::after\s*\{[^}]*width: 32rpx;[^}]*height: 4rpx;[^}]*background: var\(--c-accent\);/)
  assert.equal(momentsCss.match(/\.view-tabs__indicator::after/g).length, 1)
  assert.match(momentsCss, /\.view-tabs--map \.view-tabs__indicator\s*\{\s*transform: translateX\(100%\);\s*\}/)
  for (const name of ['play', 'action']) {
    const rule = momentsCss.split('button.voice-vinyl-card__' + name + ' {')[1]?.split('}')[0] || ''
    assert.match(rule, /\bwidth:\s*auto;/)
    assert.match(rule, /min-width:\s*44px;/)
    assert.match(rule, /min-height:\s*44px;/)
  }
  const yearImprintCss = fs.readFileSync(path.join(cwd, `${yearImprint}.wxss`), 'utf8')
  assert.match(yearImprintCss, /\.year-imprint__slot\s*\{[^}]*min-width:\s*28px;[^}]*min-height:\s*28px;/)
  assert.match(yearImprintCss, /\.year-imprint__cell\s*\{ width: 12px; height: 12px;/)
  assert.match(yearImprintCss, /\.year-imprint__cell--selected[^}]*var\(--c-paper\)[^}]*var\(--c-text\)/)
  assert.match(momentsCss, /\.moments-filter-scroll\s*\{\s*height:\s*calc\(/)
  assert.match(detailCss, /\.detail-sheet\s*\{\s*height:\s*56vh;/)
  assert.match(compile('wcc', scopedPages.map(page => `${page}.wxml`)), /\$gwx/)
})

test('零回忆纪念日按日期跳转纪念日列表或补记', async t => {
  const dateAt = days => new Date(Date.now() + (days * 24 + 8) * 3600000).toISOString().slice(0, 10)
  const dates = [dateAt(1), dateAt(-1)]
  const fixture = placeFixture({ readAnniversaries: async (action, payload) => {
    assert.equal(action, 'listAnniversaries')
    assert.equal(payload.coupleId, 'synthetic-space')
    return [{ id: 'wrong-day', title: '纪念日', daysLeft: 2 }, { id: 'wrong-title', title: '同一天', daysLeft: 1 },
      { id: 'right', title: '纪念日', daysLeft: 1 }]
  }, readHeatmap: async year => ({
    year, totalMoments: 0, activeDays: 0, longestStreak: 0,
    days: dates.filter(date => date.startsWith(String(year))).map(date => ({ date, count: 0, level: 0, anniversaryTitle: '纪念日' })),
  }) })
  const { timeline, navigations, tick } = fixture
  const imprintHost = fixture.mountYearImprint()
  t.after(() => timeline.onUnload())
  await timeline.onShow()
  for (const date of dates) {
    const year = Number(date.slice(0, 4))
    timeline.setData({ viewMode: 'recap', recapYear: year })
    await tick()
    await imprintHost.component.loadYearHeatmap(year)
    const slot = nodes(imprintHost.render()).find(node => node.attr?.bindtap === 'onPickHeatmapDay' && node.attr['data-date'] === date)
    assert.ok(slot?.attr.class.includes('year-imprint__slot'))
    await dispatch(imprintHost.component, slot)
    const action = boundNode(imprintHost.render(), 'onOpenHeatmapDay')
    const future = date > dateAt(0)
    assert.equal(text(action), future ? '去纪念日看看 ›' : '为这一天补记 ›')
    if (!future) await dispatch(imprintHost.component, action)
    else assert.equal(navigations.length, 1, '未来星标首次点击直接定位')
    const url = new URL(navigations.at(-1).url, 'https://mini.test')
    if (future) {
      assert.equal(url.pathname, '/subpages/anniversaries/anniversaries')
      assert.deepEqual(JSON.parse(url.searchParams.get('focus')), { id: 'right', scope: JSON.stringify(['synthetic-a', 'synthetic-space']),
        day: dateAt(0), occurrenceDate: date })
    } else assert.ok(url.searchParams.get('anniversaryDateDraft'))
  }
})

test('放映厅语音签名失败仍显示照片，单帧存原图后暂停，查看原文后按原速度续看', async t => {
  const voice = 'cloud://reel/voice.mp3'
  const image = 'cloud://reel/photo.jpg'
  const signedImage = 'https://example.test/photo.jpg'
  const batches = []
  let showPending
  const { timeline, rows, renderTimeline, tick, wx } = placeFixture({
    schedule(fn, delay) { if (delay === 250) showPending = fn; return 1 },
    signReelFiles: async ids => {
      batches.push(Array.from(ids))
      if (ids.includes(voice)) throw new Error('语音暂时无法签名')
      return { [image]: signedImage }
    },
  })
  t.after(() => timeline.onUnload())
  Object.assign(rows[0], { images: ['https://example.test/first.jpg'] })
  Object.assign(rows[1], { images: [image], voices: [{ fileID: voice, duration: 6 }] })
  await timeline.onShow()
  timeline.setData({ recapYear: 2024, recapMonth: 7 })
  timeline.updateRecapYears()
  timeline.switchView('recap')
  await tick()
  const lazy = new Set()
  let loading = 0
  wx.showLoading = () => loading++
  wx.hideLoading = () => loading--
  wx.onLazyLoadError = fn => lazy.add(fn)
  wx.offLazyLoadError = fn => lazy.delete(fn)
  const open = () => dispatch(timeline, boundNode(renderTimeline(), 'onOpenMemoryReel', 'catchtap'), 'catchtap')
  await open()
  showPending()
  assert.equal(loading, 1)
  const [fail] = lazy
  const failure = { type: 'subpackage', subpackage: 'subpages/curated' }
  fail(failure)
  assert.equal(timeline.data.memoryReel, null)
  assert.equal(timeline.data.reelLoading, false)
  assert.equal(lazy.size, 0)
  assert.equal(loading, 0)
  await open()
  fail(failure)
  assert.equal(nodes(renderTimeline()).find(node => node.tag === 'wx-memory-reel').attr.initialPaused, false)
  assert.equal(timeline.data.memoryReel.slides[1].src, signedImage)
  assert.equal(timeline.data.memoryReel.slides[1].voiceUrl, '')
  assert.deepEqual(batches.slice(-2), [[image], [voice]])
  const slide = timeline.data.memoryReel.slides[1]
  const title = timeline.data.memoryReel.title
  const action = { index: 1, slide, pace: 'brisk', ambient: 'rain' }
  assert.equal(timeline.data.memoryReel.slides.length, 2)
  await dispatch(timeline, boundNode(renderTimeline(), 'onMemoryReelPostcard', 'bind:postcard'), 'bind:postcard', action)
  const postcard = nodes(renderTimeline()).find(node => node.tag === 'wx-postcard-sheet')
  assert.equal(postcard.attr.mode, 'moment')
  assert.equal(postcard.attr.editionLabel, title)
  assert.equal(postcard.attr.imageUrl, image)
  const playback = []
  timeline.selectComponent = id => ({ setPlayback: playing => playback.push([id, playing]) })
  dispatch(timeline, postcard, 'bind:close')
  const reel = () => nodes(renderTimeline()).find(node => node.tag === 'wx-memory-reel')
  const resumed = () => [reel().attr.initialIndex, reel().attr.initialPace, reel().attr.initialAmbient]
  assert.deepEqual(resumed(), [1, 'brisk', 'rain'])
  assert.equal(reel().attr.initialPaused, true)
  showPending()
  dispatch(timeline, reel(), 'bind:sheetready', { attempt: timeline.data.sheetAttempt - 1 })
  assert.deepEqual(playback, [])
  assert.equal(lazy.size, 1, '过期就绪回执不能取消新一轮监听')
  assert.equal(loading, 1)
  dispatch(timeline, reel(), 'bind:sheetready', { attempt: timeline.data.sheetAttempt })
  assert.equal(lazy.size, 0)
  assert.equal(loading, 0)
  assert.deepEqual(playback, [], '首帧直接暂停，无需就绪后补停')
  dispatch(timeline, reel(), 'bind:open', action)
  assert.equal(reel(), undefined)
  timeline.onHide()
  await timeline.onShow()
  const resume = boundNode(renderTimeline(), 'onResumeMemoryReel')
  assert.equal(text(resume), '继续放映 · 2 / 2')
  dispatch(timeline, resume)
  assert.deepEqual(resumed(), [1, 'brisk', 'rain'])
  dispatch(timeline, reel(), 'bind:sheetready', { attempt: timeline.data.sheetAttempt })
  assert.equal(reel().attr.initialPaused, false)
  assert.equal(playback.length, 0)
  timeline.selectComponent = () => ({ data: { index: 0, duration: 5500, ambientMode: 'vinyl' } })
  timeline.onHide()
  await timeline.onShow()
  dispatch(timeline, boundNode(renderTimeline(), 'onResumeMemoryReel'))
  assert.deepEqual(resumed(), [0, 'slow', 'vinyl'])
  dispatch(timeline, reel(), 'bind:close')
  assert.equal(timeline.data.reelResumeLabel, '')
})

test('月刊和合辑放映过滤封存记录，并把当前帧交给明信片', async t => {
  const { timeline, rows, renderTimeline, tick } = placeFixture({ readCollections: async () => ({
    tags: [{ key: 'daily', label: '日常', count: 2, coverId: otherId, coverHasPhoto: true, latestDate: `${testMonth}-20` }], places: [],
  }) })
  t.after(() => timeline.onUnload())
  Object.assign(rows[0], { capsuleLocked: true, images: ['hidden.jpg'] })
  Object.assign(rows[1], { images: ['shown.jpg'], mood: 'sunset', voices: [{ fileID: 'voice.mp3', duration: 6 }] })
  await timeline.onShow()
  timeline.setData({ recapYear: 2024, recapMonth: 7 })
  timeline.updateRecapYears()
  timeline.switchView('recap')
  await tick()
  await dispatch(timeline, boundNode(renderTimeline(), 'onOpenMemoryReel', 'catchtap'), 'catchtap')
  assert.ok(nodes(renderTimeline()).some(node => node.tag === 'wx-memory-reel'))
  const [slide] = timeline.data.memoryReel.slides
  assert.equal(timeline.data.memoryReel.slides.length, 1)
  assert.equal(slide.momentId, otherId)
  assert.equal(slide.moodLabel, '晚霞')
  assert.equal(slide.voiceUrl, 'voice.mp3')
  timeline.onHide()
  assert.equal(timeline.data.memoryReel, null)
  await timeline.onShow()
  timeline.switchView('collections')
  await tick()
  await dispatch(timeline, boundNode(renderTimeline(), 'onOpenMemoryReel'))
  const collectionSlide = timeline.data.memoryReel.slides[0]
  assert.equal(collectionSlide.momentId, otherId)
  timeline.onMemoryReelPostcard({ detail: { index: 0, slide: collectionSlide } })
  assert.equal(timeline.data.memoryReel, null)
  assert.equal(timeline.data.recapPostcard.imageUrl, 'shown.jpg')
  assert.ok(nodes(renderTimeline()).some(node => node.tag === 'wx-postcard-sheet'))
})

function openTimelineFilters(page) {
  if (page.data.timelineFiltersOpen) return
  dispatch(page, boundNode(renderMoments(page.data), 'onToggleTimelineFilters'))
  assert.equal(page.data.timelineFiltersOpen, true)
}

function placeFixture({ schedule = () => 1, now = () => Date.now(), editableNeighbor = false, extraCard = false, idOnlySaveResponse = false, readPlaces,
  readCollections, readHeatmap, readAnniversaries, getWriteRevision, resolveCover = async () => '', cloud, browseCloud, signReelFiles, invalidateUrl, autoMountEmbeddedMap = true } = {}) {
  const session = browseCloud ? { status: 'ready', openid: 'owner', role: 'A', coupleId: 'space' }
    : { status: 'ready', openid: 'synthetic-a', role: 'A', coupleId: 'synthetic-space' }
  const couple = { id: session.coupleId, startDate: '2020-01-01',
    ...(browseCloud ? { memberA: { openid: 'owner' }, memberB: { openid: 'partner' } } : {}) }
  const rows = [
    { id: targetId, authorRole: 'A', momentDate: `${testMonth}-23` },
    { id: otherId, authorRole: editableNeighbor ? 'A' : 'B', momentDate: `${testMonth}-20` },
    ...(extraCard ? [{ id: 'place-untouched', authorRole: 'B', momentDate: `${testMonth}-17` }] : []),
  ].map(item => ({
    ...item, content: `合成文本 ${item.id}`, tag: 'daily', images: [],
    createdAt: Date.parse(`${item.momentDate}T12:00:00Z`), location: originalPlace, locationKey: placeKey,
  }))
  const place = { id: placeKey, ...originalPlace, momentCount: rows.length, latestMomentId: targetId }
  const navigations = []
  const updates = []
  const filters = []
  const detailReads = []
  const modals = []
  let nextList, nextDetailRead, nextDelete, shown, editReturn, saveReturn, chooseLocation
  const scoped = query => rows.filter(row => (!query.locationKey || row.locationKey === query.locationKey) &&
    (!query.tag || row.tag === query.tag) &&
    (!query.capsuleOnly || row.capsuleLocked || row.capsuleUnlocked) &&
    (!query.mood || row.mood === query.mood) &&
    (query.mediaFilter !== 'image' || row.images.length || row.livePhotos?.length) &&
    (!query.year || Number(row.momentDate.slice(0, 4)) === query.year) &&
    (!query.month || Number(row.momentDate.slice(5, 7)) === query.month))
  const store = {
    addMoment: payload => cloud.call('addMoment', payload),
    getIdentity: () => session,
    getCouple: () => couple,
    getOldestRecapYear: async () => 2024,
    getYearHeatmap: readHeatmap,
    getAnniversaryScope: () => JSON.stringify([session.openid, session.coupleId]),
    getMomentsStats: async (year, month) => {
      const matching = scoped({ year, month })
      return { year, month, total: matching.length, countA: matching.filter(row => row.authorRole === 'A').length,
        countB: matching.filter(row => row.authorRole === 'B').length, placeCount: 0 }
    },
    getMomentsBriefStats: async () => ({
      total: rows.length,
      countA: rows.filter(row => row.authorRole === 'A').length,
      countB: rows.filter(row => row.authorRole === 'B').length,
    }),
    getOnThisDayMoments: async () => [],
    listMapPlaces: options => readPlaces ? readPlaces(options, session, place) : Promise.resolve({ places: [place], cities: [] }),
    listMomentCollections: readCollections,
    getSelectedMapPlaceStory: async place => place,
    mapPlaceCoverUrl: () => '',
    rememberMapPlaceCoverFailure: (place, url, previous) => ({
      place, failedUrls: [...new Set([url, ...(previous?.failedUrls ?? [])].filter(Boolean))], retry: false,
    }),
    resolveMapPlaceCover: resolveCover,
    commentDraftKey: id => `synthetic-comment-${id}`,
    listCommentsPage: async () => ({ items: [], nextCursor: null }),
    getMomentLikes: async () => ({ count: 0 }),
    async getMomentNeighbors(id, query) {
      const list = scoped(query || {})
      const index = list.findIndex(row => row.id === id)
      return {
        index: index + 1, total: list.length,
        prevId: index > 0 ? list[index - 1].id : undefined,
        nextId: index >= 0 ? list[index + 1]?.id : undefined,
      }
    },
    async getMoment(id) {
      detailReads.push(id)
      const wait = nextDetailRead
      nextDetailRead = undefined
      if (wait) await wait
      return structuredClone(rows.find(row => row.id === id))
    },
    async updateMoment(id, patch) {
      const item = rows.find(row => row.id === id)
      updates.push({ id, ...structuredClone(patch) })
      Object.assign(item, structuredClone(patch))
      item.locationKey = item.location ? `${item.location.latitude},${item.location.longitude}` : ''
      return idOnlySaveResponse ? { id } : structuredClone(item)
    },
    async deleteMoment(id) {
      await nextDelete
      const index = rows.findIndex(row => row.id === id)
      assert.notEqual(index, -1)
      rows.splice(index, 1)
    },
    async listMomentsPage(query) {
      filters.push(query)
      const wait = nextList
      nextList = undefined
      if (wait) await wait
      if (cloud) return query.keyword
        ? cloud.call('searchMoments', { ...query, searchListProjection: true })
        : cloud.call('listMoments', query)
      const items = structuredClone(scoped(query))
      return { items, total: items.length, hasMore: false, nextCursor: null }
    },
  }
  const modules = new Map(Object.entries({
    'services/store': store,
    'pages/compose/compose-store': { addMoment: store.addMoment, updateMoment: store.updateMoment },
    'services/session': {
      getSession: () => session,
      coupleId: () => session.coupleId,
      captureCoupleWriteSession: () => ({ getCurrent: () => session }),
      captureSessionAccount() {
        const { openid } = session
        return () => session.openid === openid
      },
    },
    'services/page-boot': { ensureCloudReadyState: async () => 'ready' },
    app: {},
    'services/theme': {
      getThemeStyle: () => themeStyle, getThemeId: () => '', syncTheme() {}, THEME_OPTIONS: [{}],
      getMapTheme: () => ({ text: '#000000', accent: '#563F74' }),
    },
    'services/compose-draft': {
      newPublishId: () => 'synthetic-request', captureLateComposeVoice() {}, readComposeDraft() {},
      waitForComposeDraftSave: async () => {}, saveComposeDraft: async () => {}, clearComposeDraft() {},
    },
  }))
  modules.set('pages/compose/compose-draft-writer', modules.get('services/compose-draft'))
  const wx = {
    getStorageSync: () => '',
    ...(browseCloud ? { cloud: { async callFunction({ name, data: { action, payload } }) {
      assert.equal(name, 'ours')
      return { result: await browseCloud.invoke(action, payload) }
    } } } : {}),
    getSystemInfoSync: () => ({ platform: 'ios' }),
    setNavigationBarTitle() {},
    showToast() {},
    showModal(options) { modals.push(options) },
    stopPullDownRefresh() {},
    switchTab({ url, success }) {
      success?.()
      saveReturn?.(url)
      shown = timeline.onShow()
    },
    navigateTo({ url, events, success, complete }) {
      const channel = { on() {}, off() {}, emit: (name, ...args) => events?.[name]?.(...args) }
      navigations.push({ url, channel })
      success?.({ eventChannel: channel })
      complete?.()
    },
    async navigateBack() { await editReturn?.() },
    chooseLocation(options) { chooseLocation = options },
  }
  const RealmDate = class extends Date { static now() { return now() } }
  const runtime = vm.createContext({
    wx, console, Error, Date: RealmDate, setTimeout: schedule, clearTimeout() {},
    Page(definition) {
      runtime.page = definition
      definition.setData = function (patch, callback) {
        for (const [key, value] of Object.entries(patch)) {
          const arrMatch = /^(\w+)\[(\d+)\]$/.exec(key)
          if (arrMatch && Array.isArray(this.data[arrMatch[1]])) this.data[arrMatch[1]][Number(arrMatch[2])] = value
          else if (key.startsWith('expandedTexts.')) this.data.expandedTexts[key.slice('expandedTexts.'.length)] = value
          else this.data[key] = value
        }
        callback?.()
      }
    },
    Component(definition) { runtime.component = definition },
  })
  function load(name) {
    if (modules.has(name)) return modules.get(name)
    if (!logic.has(name)) {
      const { outputText } = ts.transpileModule(fs.readFileSync(path.join(cwd, `${name}.ts`), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
      })
      logic.set(name, new vm.Script(`(function(require, exports) {${outputText}\n})`, { filename: name }))
    }
    const exports = {}
    modules.set(name, exports)
    logic.get(name).runInContext(runtime)(id => load(path.posix.join(path.posix.dirname(name), id)), exports)
    return exports
  }
  if (browseCloud) {
    modules.delete('services/store')
    const client = load('services/store')
    Object.assign(store, {
      listMomentsPage: client.listMomentsPage,
      getMomentNeighbors: load('pages/moment-detail/detail-store').getMomentNeighbors,
      getMoment: client.getMoment,
      listMomentCollections: client.listMomentCollections,
    })
    modules.set('services/store', store)
  }
  modules.set('pages/moment-detail/detail-store', store)
  modules.set('subpages/map/map-store', {
    ...store,
    listMapPlaceVisits: async () => ({ total: 0, recent: [], first: null, timelineVersion: 0 }),
    assertMapTimelineVersion: async () => {},
    MAP_PROTOCOL: 2,
  })
  if (signReelFiles) load('utils/cloud-url-cache').resolveCloudUrls = signReelFiles
  if (invalidateUrl) load('utils/cloud-url-cache').invalidateCachedUrl = invalidateUrl
  if (readAnniversaries) load('services/cloud-api').callOurs = readAnniversaries
  if (getWriteRevision) load('services/cloud-api').getHomeWriteRevision = getWriteRevision
  function openPage(name) {
    modules.delete(name)
    load(name)
    return runtime.page
  }
  const timeline = openPage(moments)
  timeline.setData({ timelineFiltersOpen: true })
  const renderTimeline = () => renderMoments(timeline.data)
  const renderEmbedded = () => renderEmbeddedMap({ ...(timeline.embeddedMap?.properties ?? {}), ...(timeline.embeddedMap?.data ?? {}) })
  function mountEmbeddedMap() {
    let compDef
    const origComponent = runtime.Component
    runtime.Component = def => { compDef = def }
    load(embeddedMap)
    runtime.Component = origComponent
    const comp = {
      properties: Object.fromEntries(Object.entries(compDef.properties).map(([k, v]) => [k, structuredClone(v.value)])),
      data: structuredClone(compDef.data),
      setData(patch, cb) {
        for (const [key, value] of Object.entries(patch)) {
          const arrMatch = /^(\w+)\[(\d+)\]$/.exec(key)
          if (arrMatch && Array.isArray(this.data[arrMatch[1]])) this.data[arrMatch[1]][Number(arrMatch[2])] = value
          else this.data[key] = value
        }
        cb?.()
      },
      triggerEvent(name, detail) {
        const events = {
          ready: 'onEmbeddedMapReady', read: 'onEmbeddedMapRead', placeselect: 'onEmbeddedMapPlaceSelect',
          openfootprint: 'onEmbeddedMapOpenFootprint', openplace: 'onEmbeddedMapOpenPlace',
          openstory: 'onEmbeddedMapOpenStory', recordvisit: 'onEmbeddedMapRecordVisit', compose: 'onTapCompose',
        }
        if (events[name] && typeof timeline[events[name]] === 'function') {
          timeline[events[name]]({ detail })
        }
      },
      ...compDef.methods,
      _attached: false,
      syncFromTimeline() {
        const prev = { ...this.properties }
        this.properties.active = timeline.data.bootState === 'ready' && timeline.data.viewMode === 'map'
        this.properties.themeId = timeline.data.themeId
        this.properties.deletedMoments = timeline.data.deletedMoments
        this.properties.refreshToken = timeline.data.embeddedMapRefreshToken
        this.properties.invalidateToken = timeline.data.embeddedMapInvalidateToken
        this.properties.checkToken = timeline.data.embeddedMapCheckToken
        this.properties.resetToken = timeline.data.embeddedMapResetToken
        this.properties.hideToken = timeline.data.embeddedMapHideToken
        this.properties.restorePlaceId = timeline.data.embeddedMapRestorePlaceId
        this.properties.restoreToken = timeline.data.embeddedMapRestoreToken
        this.properties.mountAttempt = timeline.data.embeddedMapAttempt
        if (timeline.data.embeddedMapState === 'failed' && this._attached) {
          this._attached = false
          compDef.lifetimes.detached.call(this)
          return
        }
        if (!this._attached && timeline.data.embeddedMapActivated && timeline.data.embeddedMapState !== 'failed') {
          this._attached = true
          compDef.lifetimes.attached.call(this)
        } else if (this._attached) {
          if (this.properties.mountAttempt !== prev.mountAttempt) compDef.observers.mountAttempt.call(this, this.properties.mountAttempt)
          if (this.properties.active !== prev.active) compDef.observers.active.call(this, this.properties.active)
          if (this.properties.resetToken !== prev.resetToken) compDef.observers.resetToken.call(this, this.properties.resetToken)
          if (this.properties.invalidateToken !== prev.invalidateToken) compDef.observers.invalidateToken.call(this, this.properties.invalidateToken)
          if (this.properties.checkToken !== prev.checkToken) compDef.observers.checkToken.call(this, this.properties.checkToken)
          if (this.properties.refreshToken !== prev.refreshToken) compDef.observers.refreshToken.call(this, this.properties.refreshToken)
          if (this.properties.hideToken !== prev.hideToken) compDef.observers.hideToken.call(this, this.properties.hideToken)
          if (this.properties.restoreToken !== prev.restoreToken) compDef.observers.restoreToken.call(this, this.properties.restoreToken)
        }
      },
    }
    timeline.embeddedMap = comp
    timeline.selectComponent = selector => selector === '#embedded-map' ? comp : null
    const baseSetData = timeline.setData.bind(timeline)
    timeline.setData = function (patch, cb) {
      baseSetData(patch, () => {
        comp.syncFromTimeline()
        cb?.()
      })
    }
    if (timeline.data.embeddedMapActivated) comp.syncFromTimeline()
    return { definition: compDef, component: comp }
  }
  if (autoMountEmbeddedMap) mountEmbeddedMap()
  const card = id => nodes(renderTimeline()).find(node => node.attr?.['data-id'] === id &&
    (node.attr.class?.split(/\s+/).includes('scene') || node.attr.bindtap === 'onTapAlbumPhoto'))
  const tick = () => new Promise(resolve => setImmediate(resolve))
  async function openOriginal(id) {
    const node = card(id)
    assert.ok(node, `missing rendered memory ${id}`)
    if (node.attr.bindtap === 'onTapAlbumPhoto') {
      await dispatch(timeline, node)
      assert.equal(timeline.data.albumViewer?.photo.id, id)
      return dispatch(timeline, boundNode(renderTimeline(), 'onOpenAlbumOriginal'))
    }
    return dispatch(timeline, node)
  }
  function clickCard(id) {
    const node = card(id)
    assert.ok(node, `missing rendered card ${id}`)
    const before = navigations.length
    dispatch(timeline, node)
    const opened = navigations.length - before
    if (opened) navigations.at(-1).channel.emit('momentDetailClosed')
    return opened
  }
  return {
    timeline, card, clickCard, openOriginal, renderTimeline, renderEmbedded, mountEmbeddedMap, navigations, updates, filters, detailReads, rows, tick, wx,
    holdDelete() {
      return new Promise(resolve => { nextDelete = new Promise(resume => resolve(resume)) })
    },
    confirmDelete: () => modals.at(-1).success({ confirm: true }),
    shown: () => shown,
    session,
    openPage,
    mountYearImprint() {
      const listeners = new Set()
      wx.onLazyLoadError ??= fn => listeners.add(fn)
      wx.offLazyLoadError ??= fn => listeners.delete(fn)
      let component
      const origComponent = runtime.Component
      runtime.Component = definition => {
        const comp = {
          properties: {
            year: 0, years: [], yearIndex: 0, yearPickerRevision: 0, active: false,
            openingZine: false, today: '', timelineVersion: -1, refreshToken: 0,
            invalidateToken: 0, checkToken: 0, mountAttempt: 0,
          },
          data: structuredClone(definition.data),
          setData(patch, cb) { Object.assign(this.data, patch); cb?.() },
          triggerEvent(name, detail) {
            const eventName = name === 'ready' ? 'onYearImprintReady'
              : name === 'pickyear' ? 'onYearImprintPickYear'
              : name === 'openzine' ? 'onYearImprintOpenZine'
              : name === 'openrecapdate' ? 'onYearImprintOpenDate'
              : name === 'opencompose' ? 'onYearImprintOpenCompose' : ''
            if (eventName && typeof timeline[eventName] === 'function') {
              timeline[eventName]({ detail })
            }
          },
          ...definition.methods,
        }
        component = { definition, comp }
      }
      load(yearImprint)
      runtime.Component = origComponent
      const host = component.comp
      const syncFromTimeline = () => {
        const prev = { ...host.properties }
        host.properties.year = timeline.data.recapYear
        host.properties.years = timeline.data.recapYears
        host.properties.yearIndex = timeline.data.recapYearIndex
        host.properties.yearPickerRevision = timeline.data.recapYearPickerRevision
        host.properties.active = timeline.data.bootState === 'ready' && timeline.data.viewMode === 'recap'
        host.properties.openingZine = timeline.data.openingAnnualZine
        host.properties.today = timeline.data.timelineDayEnd
        host.properties.timelineVersion = timeline.data.recapTimelineVersion
        host.properties.refreshToken = timeline.data.yearImprintRefreshToken
        host.properties.invalidateToken = timeline.data.yearImprintInvalidateToken
        host.properties.checkToken = timeline.data.yearImprintCheckToken
        host.properties.mountAttempt = timeline.data.yearImprintAttempt
        if (host.properties.active && !prev.active && host.properties.year) {
          component.definition.lifetimes.attached.call(host)
        } else if (!host.properties.active && prev.active) {
          component.definition.lifetimes.detached.call(host)
        } else {
          if (host.properties.mountAttempt !== prev.mountAttempt) {
            component.definition.observers.mountAttempt.call(host, host.properties.mountAttempt)
          }
          if (host.properties.refreshToken !== prev.refreshToken) {
            component.definition.observers.refreshToken.call(host, host.properties.refreshToken)
          }
          if (host.properties.invalidateToken !== prev.invalidateToken) {
            component.definition.observers.invalidateToken.call(host, host.properties.invalidateToken)
          }
          if (host.properties.checkToken !== prev.checkToken) {
            component.definition.observers.checkToken.call(host, host.properties.checkToken)
          }
          if (host.properties.active !== prev.active || host.properties.year !== prev.year) {
            component.definition.observers['active, year'].call(host, host.properties.active, host.properties.year)
          }
        }
      }
      const origSetData = timeline.setData.bind(timeline)
      timeline.setData = function (patch, cb) {
        origSetData(patch, cb)
        syncFromTimeline()
      }
      return {
        component: host,
        listeners,
        render: () => renderYearImprint({ ...host.properties, ...host.data }),
      }
    },
    async openComposerFromEmptyFootprint() {
      const action = findByClass(renderEmbedded(), 'map-empty__illustration')
      assert.equal(action.attr.actionText, '记下第一站')
      dispatch(timeline.embeddedMap, action, 'bind:action')
      assert.equal(navigations.at(-1).url, '/pages/compose/compose')
      timeline.onHide()
      const editor = openPage(compose)
      saveReturn = url => {
        assert.equal(url, '/pages/moments/moments')
        editor.onUnload()
        saveReturn = undefined
      }
      await editor.onLoad({})
      return editor
    },
    chooseLocation(location) {
      assert.ok(chooseLocation, 'compiled location control invokes wx.chooseLocation')
      chooseLocation.success(location)
    },
    markerTap(page, tree, place) {
      const target = page === timeline ? timeline.embeddedMap : page
      const binding = boundNode(tree, 'onSelectMapPlace', 'bindselect')
      assert.equal(binding.tag, 'wx-footprint-map')
      load(footprint)
      const definition = runtime.component
      const component = {
        properties: { selectedId: binding.attr.selectedId },
        data: { ...definition.data, overview: binding.attr.overview },
        setData(patch) { Object.assign(this.data, patch) },
        triggerEvent(name, detail) { dispatch(target, binding, `bind${name}`, detail) },
        ...definition.methods,
      }
      // The standalone WXML renderer serializes array-valued component props as null.
      // Read the bound property name from WXML and pass its unmodified value to the observer.
      const template = page === timeline ? embeddedMap : map
      const placesBinding = fs.readFileSync(path.join(cwd, `${template}.wxml`), 'utf8')
        .match(/<footprint-map\b[^>]*\bplaces="{{(\w+)}}"/)
      assert.ok(placesBinding)
      definition.observers['places, themeId'].call(component, target.data[placesBinding[1]], binding.attr.themeId)
      const nativeMap = boundNode(context.$gwx(templates[5])(component.data), 'onMarkerTap', 'bindmarkertap')
      assert.match(fs.readFileSync(path.join(cwd, `${footprint}.wxml`), 'utf8'), /markers="{{markers}}"/)
      const markers = component.data.markers
      assert.deepEqual(Array.from(markers, marker => [marker.title, marker.latitude, marker.longitude]),
        [[place.name, place.latitude, place.longitude]])
      dispatch(component, nativeMap, 'bindmarkertap', { markerId: markers[0].id })
    },
    holdDetailRead() {
      let finish
      nextDetailRead = new Promise((resolve, reject) => {
        finish = error => error ? reject(error) : resolve()
      })
      return finish
    },
    markListStale: load('services/moments-list-state').markMomentsListStale,
    switchAccount() { session.openid = 'synthetic-new-account' },
    switchSpace() { session.coupleId = couple.id = 'synthetic-new-space' },
    async enter(entry) {
      await timeline.onShow()
      if (entry === '回忆内足迹') {
        const mapTab = nodes(renderTimeline()).find(node => node.attr?.['data-mode'] === 'map')
        dispatch(timeline, mapTab)
        await tick()
        dispatch(timeline.embeddedMap, boundNode(renderEmbedded(), 'onOpenMapPlace'))
        await tick()
      } else {
        const mapPage = openPage(map)
        timeline.onHide()
        mapPage.onLoad()
        await mapPage.onShow()
        dispatch(mapPage, boundNode(renderMap(mapPage.data), 'onOpenPlace', 'catchtap'), 'catchtap')
        await shown
      }
      await this.pickMonth(testMonth)
      assert.equal(timeline.data.locationKey, placeKey)
      assert.ok(card(targetId))
    },
    pickMonth(value) {
      openTimelineFilters(timeline)
      const picker = boundNode(renderTimeline(), 'onPickPlaceMonth', 'bindchange')
      const picked = dispatch(timeline, picker, 'bindchange', { value })
      if (!timeline.data.filterDraft) return picked
      return dispatch(timeline, boundNode(renderTimeline(), 'onApplyTimelineFilters'))
    },
    holdList() {
      return new Promise(resolve => {
        nextList = new Promise((resume, reject) => resolve({ resume, reject }))
      })
    },
    async openDetail(id = targetId, scope = { locationKey: placeKey, year: 2024, month: 7 }) {
      await openOriginal(id)
      const { url, channel } = navigations.at(-1)
      assert.match(url, /\/pages\/moment-detail\/moment-detail/)
      const params = new URL(url, 'https://fixture.invalid').searchParams
      assert.equal(params.get('id'), id)
      assert.deepEqual(JSON.parse(params.get('filters') ?? '{}'), scope)
      timeline.onHide()
      const page = openPage(detail)
      page.getOpenerEventChannel = () => channel
      await page.onLoad(Object.fromEntries(params))
      assert.equal(page.data.item?.id, id, page.data.loadError || 'detail did not render')
      return page
    },
    async nextDetail(page) {
      await tick()
      const next = boundNode(renderDetail(page.data), 'onTapNext')
      assert.ok(!next.attr.disabled)
      await dispatch(page, next)
      assert.equal(page.data.item?.id, otherId)
    },
    async edit(page, operation, { beforeReturn, waitForDetail = true } = {}) {
      dispatch(page, boundNode(renderDetail(page.data), 'onToggleMore'))
      dispatch(page, boundNode(renderDetail(page.data), 'onTapEdit'))
      const { url, channel } = navigations.at(-1)
      const params = new URL(url, 'https://fixture.invalid').searchParams
      page.onHide()
      const editor = openPage(compose)
      mockComposeExitSheets(editor, wx)
      editor.getOpenerEventChannel = () => channel
      let detailReturn
      editReturn = () => {
        editor.onUnload()
        detailReturn = page.onShow()
        if (waitForDetail) return detailReturn
      }
      await editor.onLoad(Object.fromEntries(params))
      assert.equal(editor.data.editReady ?? editor.editReady, true)
      const renderEdit = () => renderCompose(editor.data)
      if (operation === '改地点') {
        dispatch(editor, boundNode(renderEdit(), 'onPickLocation'))
        chooseLocation.success(otherPlace)
      } else if (operation === '只改正文') {
        dispatch(editor, boundNode(renderEdit(), 'onContentInput', 'bindinput'), 'bindinput', { value: '合成改文' })
      } else {
        dispatch(editor, boundNode(renderEdit(), 'onClearLocation'))
      }
      if (operation === '取消') {
        beforeReturn?.()
        await chooseComposeExit(editor, boundNode(renderEdit(), exitBinding))
      } else {
        await dispatch(editor, boundNode(renderEdit(), 'onSubmit'))
        assert.equal(editor.data.saved, true)
        beforeReturn?.()
        await dispatch(editor, boundNode(renderEdit(), 'onReturnAfterSave'))
      }
      return { detailReturn }
    },
  }
}

test('第167轮 合辑旧主题卡和旧地点行不能重开筛选，当前主题卡仍能打开', async t => {
  const openCollections = async () => {
    const fixture = placeFixture({
      async readCollections() {
        return {
          tags: [{ key: 'daily', label: '合成主题', count: 2 }],
          places: [{ key: placeKey, name: originalPlace.name, count: 2 }],
        }
      },
    })
    const { timeline, renderTimeline, tick } = fixture
    await timeline.onShow()
    dispatch(timeline, nodes(renderTimeline()).find(node => node.attr?.['data-mode'] === 'collections'))
    await tick()
    return fixture
  }
  const counts = async (fixture, node) => {
    const { timeline, filters, tick } = fixture
    const start = filters.length
    dispatch(timeline, node)
    await tick()
    const reads = filters.slice(start)
    return [reads.length, reads.filter(query => query.tag === 'daily').length]
  }
  const results = []
  const stages = ['隐藏后', '返页后', '进入地点筛选后', '账号切换后']
  for (const stage of stages) {
    const fixture = await openCollections()
    const { timeline, renderTimeline, tick } = fixture
    const photoActions = []
    for (const handler of ['onTapCollectionTag', 'onTapCollectionPlace']) {
      if (handler === 'onTapCollectionPlace') await selectCollectionCategory(fixture, 'places')
      await openGroup(fixture, boundNode(renderTimeline(), handler))
      photoActions.push(boundNode(renderTimeline(), 'onTogglePhotos'))
      dispatch(timeline, boundNode(renderTimeline(), 'onReturnToCollections'))
      await tick()
    }
    await selectCollectionCategory(fixture, 'tags')
    const oldTag = boundNode(renderTimeline(), 'onTapCollectionTag')
    await selectCollectionCategory(fixture, 'places')
    const rendered = renderTimeline()
    const oldPlace = boundNode(rendered, 'onTapCollectionPlace')
    assert.equal(nodes(rendered).filter(node => node.attr?.['data-media-filter'] === 'image').length, 0)
    if (stage === '进入地点筛选后') {
      dispatch(timeline, oldPlace)
      await tick()
      assert.equal(timeline.data.locationKey, placeKey)
    } else if (stage === '账号切换后') {
      fixture.switchAccount()
    } else {
      timeline.onHide()
      if (stage === '返页后') await timeline.onShow()
      assert.equal(timeline.data.viewMode, 'collections')
    }
    const scope = () => ['viewMode', 'filterTag', 'locationKey'].map(key => timeline.data[key])
    const before = scope()
    const place = await counts(fixture, oldPlace)
    const tag = await counts(fixture, oldTag)
    const stalePhotoReads = []
    for (const action of photoActions) stalePhotoReads.push((await counts(fixture, action))[0])
    assert.deepEqual(stalePhotoReads, [0, 0], `${stage}的旧照片按钮`)
    t.diagnostic(`${stage}：旧地点行读取 ${place[0]} 次，旧主题卡读取 ${tag[0]} 次，旧照片按钮读取 ${stalePhotoReads.join('/')} 次`)
    results.push({ stage, place, tag, before, after: scope() })
    timeline.onUnload()
  }
  const current = await openCollections()
  const tag = await counts(current, boundNode(current.renderTimeline(), 'onTapCollectionTag'))
  t.diagnostic(`当前主题卡读取 ${tag[0]} 次（tag ${tag[1]} 次）`)
  assert.deepEqual(tag, [1, 1])
  assert.equal(current.timeline.data.viewMode, 'timeline')
  assert.equal(current.timeline.data.filterTag, 'daily')
  current.timeline.onUnload()
  for (const { stage, place, tag, before, after } of results) {
    assert.deepEqual(place, [0, 0], `${stage}的旧地点行`)
    assert.deepEqual(tag, [0, 0], `${stage}的旧主题卡`)
    assert.deepEqual(after, before, `${stage}的当前筛选`)
  }
})

for (const changeAccount of [false, true]) {
  test(`第169轮 合辑返回查找控件在${changeAccount ? '同空间换账号' : '同账号重新显示'}后淘汰旧事件`, async t => {
    const { timeline, renderTimeline, filters, tick, switchAccount } = placeFixture({
      async readCollections() {
        return { tags: [{ key: 'daily', label: '合成主题', count: 2 }], places: [] }
      },
    })
    const button = () => nodes(renderTimeline()).find(node => node.attr?.bindtap === 'onReturnToCollectionSearch')
    const input = () => boundNode(renderTimeline(), 'onSearchInput', 'bindinput')
    await timeline.onShow()
    assert.equal(button(), undefined)
    dispatch(timeline, input(), 'bindinput', { value: ' 未提交合成词 ' })
    dispatch(timeline, nodes(renderTimeline()).find(node => node.attr?.['data-mode'] === 'collections'))
    await tick()
    dispatch(timeline, boundNode(renderTimeline(), 'onTapCollectionTag'))
    await tick()
    const old = button()
    assert.ok(old)
    assert.equal(text(old), '返回上次查找')
    assert.equal(input().attr.value, '')
    timeline.onHide()
    if (changeAccount) switchAccount()
    await timeline.onShow()
    const before = filters.length
    dispatch(timeline, old)
    await tick()
    const current = button()
    const observed = { oldReads: filters.length - before, currentButton: Boolean(current), input: input().attr.value }
    t.diagnostic(JSON.stringify(observed))
    assert.deepEqual(observed, { oldReads: 0, currentButton: !changeAccount, input: '' })
    if (current) {
      timeline.setData({ searchBarOpen: false })
      dispatch(timeline, current)
      await tick()
      assert.equal(button(), undefined)
      assert.equal(timeline.data.searchBarOpen, null)
      assert.equal(input().attr.value, ' 未提交合成词 ')
      assert.deepEqual(filters.slice(before).map(({ keyword, tag }) => [keyword, tag]), [[undefined, undefined]])
    }
    timeline.onUnload()
  })
}

test('第246轮 从足迹空态补记历史月首站，回切和独立地图均可定位', async t => {
  const { loadCloud, post } = require('./verify-map-boundaries.cjs')
  const currentDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())
  const historicalDate = `${testMonth}-01`
  const historicalPlace = { name: '合成历史首站', address: '合成地址', latitude: 32.25, longitude: 118.75 }
  const historicalKey = '32.2500,118.7500'
  const content = '合成历史首条足迹'
  const cloud = loadCloud([
    post('unlocated-history', 0, 0, { momentDate: `${testMonth}-12`, location: null }),
    post('unlocated-current', 0, 0, { momentDate: currentDate, location: null }),
  ])
  const offline = new Error('合成足迹请求失败')
  let failPlaces = false
  let holdPlaces = false
  let rejectPlaces
  let placeReads = 0
  const fixture = placeFixture({ cloud, readPlaces: options => {
    placeReads++
    if (holdPlaces) return new Promise((resolve, reject) => { rejectPlaces = reject })
    if (failPlaces) return Promise.reject(offline)
    return cloud.call('listMapPlaces', options)
  } })
  const { timeline, renderTimeline, renderEmbedded, tick, card, navigations } = fixture
  await timeline.onShow()
  const mapTab = nodes(renderTimeline()).find(node => node.attr?.['data-mode'] === 'map')
  dispatch(timeline, mapTab)
  await tick()
  assert.equal(timeline.embeddedMap.data.mapPlaceCount, 0)
  const editor = await fixture.openComposerFromEmptyFootprint()
  const renderEditor = () => renderCompose(editor.data)
  const picker = boundNode(renderEditor(), 'onPickMomentDate', 'bindchange')
  assert.equal(picker.tag, 'wx-picker')
  assert.equal(picker.attr.mode, 'date')
  assert.equal(picker.attr.value, currentDate)
  assert.ok(picker.attr.start <= historicalDate && historicalDate <= picker.attr.end)
  dispatch(editor, picker, 'bindchange', { value: historicalDate })
  dispatch(editor, boundNode(renderEditor(), 'onContentInput', 'bindinput'), 'bindinput', { value: content })
  dispatch(editor, boundNode(renderEditor(), 'onPickLocation'))
  fixture.chooseLocation(historicalPlace)
  const feed = await fixture.holdList()
  await dispatch(editor, boundNode(renderEditor(), 'onSubmit'))
  assert.match(text(renderEditor()), /回忆已保存/)
  const [persisted] = (await cloud.call('listMapPlaces', { deferCoverUrls: true })).places
  assert.equal(persisted.latestMomentDate, historicalDate)
  assert.equal(persisted.latestMomentContent, content)
  assert.equal(persisted.id, historicalKey)
  failPlaces = holdPlaces = true
  const readsBeforeReturn = placeReads
  await dispatch(editor, boundNode(renderEditor(), 'onReturnAfterSave'))
  await tick()
  const readsWhileFeedPending = placeReads - readsBeforeReturn
  const pendingTree = renderEmbedded()
  const emptyWhilePending = Boolean(findByClass(pendingTree, 'map-empty__illustration'))
  const loadingWhilePending = text(pendingTree).includes('加载足迹…')
  holdPlaces = false
  rejectPlaces?.(offline)
  await tick()
  const errorWhileFeedPending = nodes(renderEmbedded()).some(node => node.attr?.bindtap === 'onRetryMap')
  feed.resume()
  await fixture.shown()
  assert.equal(placeReads - readsBeforeReturn, 1, '时间线完成后不应再读一次足迹')
  assert.equal(timeline.data.viewMode, 'map')
  assert.equal(findByClass(renderEmbedded(), 'map-empty__illustration'), undefined)
  const retry = boundNode(renderEmbedded(), 'onRetryMap')
  assert.match(text(retry), /合成足迹请求失败.*重试/)
  failPlaces = false
  dispatch(timeline.embeddedMap, retry)
  await tick()
  assert.equal(timeline.embeddedMap.data.mapPlaceCount, 1)
  assert.equal(timeline.embeddedMap.data.mapMemoryCount, 1)
  assert.match(text(boundNode(renderEmbedded(), 'onTapMapPlace')), /合成历史首站/)
  fixture.markerTap(timeline, renderEmbedded(), historicalPlace)
  assert.equal(timeline.embeddedMap.data.mapOverview, false)
  assert.match(text(boundNode(renderEmbedded(), 'onTapMapStory')), /2024-07-01/)
  dispatch(timeline.embeddedMap, boundNode(renderEmbedded(), 'onOpenMapPlace'))
  await tick()
  assert.equal(timeline.data.dateYear, 0)
  assert.equal(timeline.data.dateMonth, 0)
  assert.ok(card(persisted.latestMomentId))
  await fixture.pickMonth(testMonth)
  assert.ok(card(persisted.latestMomentId))
  assert.equal(timeline.data.total, 1)
  await fixture.pickMonth(currentDate.slice(0, 7))
  assert.equal(card(persisted.latestMomentId), undefined)
  assert.equal(timeline.data.total, 0)

  timeline.onHide()
  const profilePage = fixture.openPage(profile)
  profilePage.visible = true
  dispatch(profilePage, boundNode(context.$gwx(templates[4])(profilePage.data), 'onTapMap'))
  assert.equal(navigations.at(-1).url, '/subpages/map/map')
  const mapPage = fixture.openPage(map)
  const renderIndependent = () => renderMap(mapPage.data)
  mapPage.onLoad()
  failPlaces = true
  await mapPage.onShow()
  assert.equal(findByClass(renderIndependent(), 'footprint-empty__action'), undefined)
  const independentRetry = boundNode(renderIndependent(), 'refresh')
  assert.match(text(independentRetry), /合成足迹请求失败.*重试/)
  failPlaces = false
  await dispatch(mapPage, independentRetry)
  assert.equal(mapPage.data.placeCount, 1)
  assert.equal(mapPage.data.memoryCount, 1)
  assert.equal(findByClass(renderIndependent(), 'place-chips'), undefined, '单站时由地图标记直接进入')
  fixture.markerTap(mapPage, renderIndependent(), historicalPlace)
  assert.equal(mapPage.data.mapOverview, false)
  assert.match(text(findByClass(renderIndependent(), 'story-card__title')), /合成历史首站/)
  dispatch(mapPage, boundNode(renderIndependent(), 'onOpenMapStory'))
  const story = new URL(navigations.at(-1).url, 'https://fixture.invalid')
  assert.equal(story.pathname, '/pages/moment-detail/moment-detail')
  assert.equal(story.searchParams.get('id'), persisted.latestMomentId)
  assert.deepEqual(JSON.parse(story.searchParams.get('filters')), { locationKey: historicalKey })
  mapPage.onHide()
  await mapPage.onShow()
  dispatch(mapPage, boundNode(renderIndependent(), 'onOpenPlace', 'catchtap'), 'catchtap')
  await fixture.shown()
  assert.equal(timeline.data.locationKey, historicalKey)
  assert.equal(timeline.data.dateMonth, 0)
  assert.ok(card(persisted.latestMomentId))
  await fixture.pickMonth(testMonth)
  assert.ok(card(persisted.latestMomentId))
  await fixture.pickMonth(currentDate.slice(0, 7))
  assert.equal(card(persisted.latestMomentId), undefined)
  t.diagnostic(`保存回切等待时「记下第一站」按钮数 ${Number(emptyWhilePending)}，足迹读取数 ${readsWhileFeedPending}`)
  assert.equal(emptyWhilePending, false, '已保存首站，弱网等待时不应显示「记下第一站」')
  assert.equal(loadingWhilePending, true)
  assert.equal(readsWhileFeedPending, 1)
  assert.equal(errorWhileFeedPending, true, '足迹失败提示不依赖时间线先完成')
})

for (const { label, origin, destination, transition, failures } of [
  { label: '足迹旧横幅不能重试收藏', origin: 'map', destination: 'collections', transition: 'switch', failures: { map: 1, collections: 1 } },
  { label: '收藏旧横幅不能重试足迹', origin: 'collections', destination: 'map', transition: 'switch', failures: { map: 1, collections: 1 } },
  { label: '收藏再次失败后旧横幅失效', origin: 'collections', destination: 'collections', transition: 'retry', failures: { collections: 2 } },
  { label: '返回收藏后只接受当前横幅', origin: 'collections', destination: 'collections', transition: 'return', failures: { collections: 1 } },
]) {
  test(`round 83 ${label}`, async t => {
    const reads = { map: 0, collections: 0 }
    const recordRead = mode => {
      const ordinal = ++reads[mode]
      if (ordinal <= failures[mode]) throw new Error(`合成失败 ${mode} ${ordinal}`)
    }
    const { timeline: page, renderTimeline: render, renderEmbedded, tick } = placeFixture({
      async readPlaces(_options, _session, place) {
        recordRead('map')
        return { places: [place], cities: [] }
      },
      async readCollections() {
        recordRead('collections')
        return { tags: [{ key: 'daily', label: '合成主题', count: 2 }], places: [] }
      },
    })
    const switchTab = mode => dispatch(page, nodes(render()).find(node => node.attr?.['data-mode'] === mode))
    const banner = (targetMode = page.data.viewMode) => nodes(targetMode === 'map' ? renderEmbedded() : render())
      .find(node => node.attr?.bindtap === (targetMode === 'map' ? 'onRetryMap' : 'onRetrySecondary'))
    const dispatchTarget = targetMode => targetMode === 'map' ? page.embeddedMap : page
    await page.onShow()
    switchTab(origin)
    await tick()
    const previous = banner(origin)
    assert.match(text(previous), new RegExp(`合成失败 ${origin} 1`))

    if (transition === 'switch') switchTab(destination)
    if (transition === 'retry') dispatch(dispatchTarget(origin), previous)
    if (transition === 'return') {
      page.onHide()
      await page.onShow()
    }
    await tick()
    const current = banner(destination)
    assert.match(text(current), new RegExp(`合成失败 ${destination} ${failures[destination]}`))
    const before = { ...reads }
    dispatch(dispatchTarget(origin), previous)
    await tick()
    const afterOld = { ...reads }
    const errorAfterOld = banner(destination) ? text(banner(destination)) : ''
    dispatch(dispatchTarget(destination), current)
    await tick()
    const afterCurrent = { ...reads }
    const recoveryAction = destination === 'map' ? 'onTapMapPlace' : 'onTapCollectionTag'
    const recovered = text(boundNode(destination === 'map' ? renderEmbedded() : render(), recoveryAction))
    t.diagnostic(`请求数 起始 ${JSON.stringify(before)}，旧点击后 ${JSON.stringify(afterOld)}，当前点击后 ${JSON.stringify(afterCurrent)}；旧点击后提示「${errorAfterOld}」；恢复「${recovered}」`)
    assert.deepEqual(afterOld, before, '旧横幅不能发起任何读取')
    assert.match(errorAfterOld, new RegExp(`合成失败 ${destination} ${failures[destination]}`))
    assert.deepEqual(afterCurrent, { ...before, [destination]: before[destination] + 1 })
    assert.equal(banner(destination), undefined)
    assert.match(recovered, destination === 'map' ? new RegExp(originalPlace.name) : /合成主题.*2 条回忆/)
  })
}

for (const embedded of [true, false]) {
  test(`round 70 ${embedded ? '回忆内' : '独立'}足迹旧重试按钮不能启动新封面重试`, async t => {
    const urls = ['first', 'second', 'recovered'].map(name => `https://fixture.invalid/${name}.jpg`)
    const failures = []
    const fixture = placeFixture({
      async resolveCover(_place, failedUrls) {
        if (failedUrls !== undefined) failures.push(Array.from(failedUrls))
        return urls[failures.length]
      },
    })
    const page = embedded ? fixture.timeline : fixture.openPage(map)
    const target = embedded ? page.embeddedMap : page
    const render = () => embedded ? fixture.renderEmbedded() : renderMap(page.data)
    if (!embedded) page.onLoad()
    await page.onShow()
    if (embedded) dispatch(page, nodes(fixture.renderTimeline()).find(node => node.attr?.['data-mode'] === 'map'))
    await fixture.tick()
    const image = () => boundNode(render(), embedded ? 'onMapCoverError' : 'onCoverError', 'binderror')
    const retry = () => boundNode(render(), embedded ? 'onRetryMapCover' : 'onRetryCover', 'catchtap')
    assert.equal(image().attr.src, urls[0])
    dispatch(target, image(), 'binderror')
    const oldRetry = retry()
    assert.equal(oldRetry.attr.ariaRole, 'button')
    assert.equal(oldRetry.attr.ariaLabel, '封面加载失败，重试加载封面')
    const styles = fs.readFileSync(path.join(cwd, embedded ? `${embeddedMap}.wxss` : `${map}.wxss`), 'utf8')
    assert.match(styles, embedded
      ? /\.map-story__retry\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/
      : /\.story-card__retry,\s*\.story-card__story-retry\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/)
    dispatch(target, oldRetry, 'catchtap')
    await fixture.tick()
    assert.equal(image().attr.src, urls[1])
    dispatch(target, image(), 'binderror')
    const currentRetry = retry()
    dispatch(target, oldRetry, 'catchtap')
    await fixture.tick()
    const afterLateTap = failures.slice()
    dispatch(target, currentRetry, 'catchtap')
    await fixture.tick()
    t.diagnostic(`迟到点击后请求 ${JSON.stringify(afterLateTap)}；当前点击后请求 ${JSON.stringify(failures)}；封面 ${image().attr.src}`)
    assert.deepEqual(afterLateTap, [[urls[0]]])
    assert.deepEqual(failures, [[urls[0]], [urls[1], urls[0]]])
    assert.equal(image().attr.src, urls[2])
  })
}

test('round 70 回忆内足迹切出再进入，同一快照的旧图片错误不遮掉重建封面', async t => {
  const url = 'https://fixture.invalid/same-cover.jpg'
  let snapshot, reads = 0
  const fixture = placeFixture({
    async readPlaces(_options, _session, place) {
      reads++
      return snapshot ??= { places: [place], cities: [] }
    },
    resolveCover: async () => url,
  })
  const { timeline: page, renderTimeline, renderEmbedded: render } = fixture
  await page.onShow()
  const switchTab = mode => dispatch(page, nodes(renderTimeline()).find(node => node.attr?.['data-mode'] === mode))
  const image = () => nodes(render()).find(node => node.attr?.binderror === 'onMapCoverError')
  switchTab('map')
  await fixture.tick()
  const before = image()
  assert.equal(before.attr.src, url)
  switchTab('timeline')
  assert.equal(image(), undefined)
  switchTab('map')
  await fixture.tick()
  const current = image()
  assert.equal(current.attr.src, url)
  dispatch(page.embeddedMap, before, 'binderror')
  const afterLateError = image()?.attr.src ?? ''
  dispatch(page.embeddedMap, current, 'binderror')
  const afterCurrentError = image()?.attr.src ?? ''
  t.diagnostic(`足迹读取 ${reads} 次；迟到错误后封面 ${afterLateError || '无'}；当前错误后封面 ${afterCurrentError || '无'}`)
  assert.equal(reads, 2)
  assert.equal(afterLateError, url)
  assert.equal(afterCurrentError, '')
  assert.match(text(boundNode(render(), 'onRetryMapCover', 'catchtap')), /封面加载失败/)
})

for (const operation of ['改地点', '清地点']) {
  test(`第220轮 足迹 A→B 后${operation}，重查期间只保护 B`, async t => {
    const fixture = placeFixture({ editableNeighbor: true })
    const { timeline, card, clickCard, updates } = fixture
    await fixture.enter('回忆内足迹')
    const detail = await fixture.openDetail()
    await fixture.nextDetail(detail)
    await fixture.edit(detail, operation)
    assert.deepEqual(updates.map(update => update.id), [otherId])
    const { resume, reject } = await fixture.holdList()
    detail.onUnload()
    const returning = timeline.onShow()
    await fixture.tick()
    assert.equal(timeline.data.loading, true)
    const clicks = [targetId, otherId].map(clickCard)
    t.diagnostic(`挂起重查点击发起导航次数 A=${clicks[0]} B=${clicks[1]}`)
    if (operation === '清地点') reject(new Error('合成网络失败'))
    else resume()
    await returning
    assert.deepEqual(clicks, [1, 0])
    if (operation === '清地点') {
      assert.match(text(card(otherId)), /暂时无法确认/)
      assert.deepEqual([targetId, otherId].map(clickCard), [1, 0])
      const retryList = await fixture.holdList()
      const retry = dispatch(timeline, boundNode(fixture.renderTimeline(), 'onRetry'))
      await fixture.tick()
      assert.match(text(card(otherId)), /正在确认这条回忆/)
      assert.deepEqual([targetId, otherId].map(clickCard), [1, 0])
      retryList.resume()
      await retry
    }
    assert.equal(card(otherId), undefined)
    assert.equal(card(targetId).attr.bindtap, 'onTapScene')
  })
}

for (const detailFailure of ['断线', '悬挂']) {
  for (const listFailure of ['失败', '悬挂']) {
    test(`第221轮 保存 B 改地点成功，详情${detailFailure}、列表${listFailure}时只限制 B`, async t => {
      const fixture = placeFixture({ editableNeighbor: true })
      const { timeline, card, clickCard, updates, detailReads, filters } = fixture
      await fixture.enter('回忆内足迹')
      const detail = await fixture.openDetail()
      await fixture.nextDetail(detail)
      const readsBeforeEdit = detailReads.length
      const listsBeforeEdit = filters.length
      let finishDetail
      const { detailReturn } = await fixture.edit(detail, '改地点', {
        beforeReturn: () => { finishDetail = fixture.holdDetailRead() },
        waitForDetail: false,
      })
      await fixture.tick()
      assert.deepEqual(updates.map(update => update.id), [otherId])
      assert.deepEqual(detailReads.slice(readsBeforeEdit), [otherId, otherId], '编辑加载和返回详情各读一次 B')
      if (detailFailure === '断线') {
        finishDetail(new Error('合成详情断线'))
        await detailReturn
        assert.match(detail.data.loadError, /合成详情断线|暂时|加载/)
      } else {
        assert.equal(detail.data.loading, true)
      }
      const list = await fixture.holdList()
      detail.onUnload()
      const returning = timeline.onShow()
      await fixture.tick()
      assert.equal(timeline.data.loading, true)
      if (listFailure === '失败') {
        list.reject(new Error('合成列表请求失败'))
        await returning
        assert.match(timeline.data.loadError, /合成列表请求失败|暂时|加载/)
      }
      const clicks = [targetId, otherId].map(clickCard)
      const status = text(card(otherId))
      t.diagnostic(`点击发起导航次数 A=${clicks[0]} B=${clicks[1]}`)
      if (listFailure === '悬挂') list.resume()
      if (detailFailure === '悬挂') finishDetail()
      await Promise.all([returning, detailReturn])
      assert.deepEqual(filters.slice(listsBeforeEdit).map(query => query.locationKey),
        [undefined, placeKey], '沿用一次通用预取和一次地点列表重查')
      assert.deepEqual(clicks, [1, 0])
      assert.match(status, listFailure === '失败' ? /暂时无法确认/ : /正在确认这条回忆/)
      if (listFailure === '悬挂') assert.equal(card(otherId), undefined)
    })
  }
}

for (const operation of ['改地点', '只改正文', '取消']) {
  test(`第221轮 详情未读回时的${operation}边界（保存回包仅含 ID）`, async () => {
    const fixture = placeFixture({ editableNeighbor: true, idOnlySaveResponse: true })
    const { timeline, clickCard, updates } = fixture
    await fixture.enter('独立足迹')
    const detail = await fixture.openDetail()
    await fixture.nextDetail(detail)
    let finishDetail
    const holdDetail = () => { finishDetail = fixture.holdDetailRead() }
    if (operation === '取消') fixture.markListStale()
    const { detailReturn } = await fixture.edit(detail, operation, { beforeReturn: holdDetail, waitForDetail: false })
    await fixture.tick()
    assert.deepEqual(updates.map(update => update.id), operation === '取消' ? [] : [otherId])
    if (operation === '只改正文') assert.deepEqual(updates[0], { id: otherId, content: '合成改文' })
    const list = await fixture.holdList()
    detail.onUnload()
    const returning = timeline.onShow()
    await fixture.tick()
    assert.equal(timeline.data.loading, true)
    assert.deepEqual([targetId, otherId].map(clickCard), [1, operation === '改地点' ? 0 : 1])
    list.resume()
    finishDetail()
    await Promise.all([returning, detailReturn])
  })
}

test('第220轮 第一次重查失败后接着改第二条，两个实际条目都继续受保护', async () => {
  const fixture = placeFixture({ editableNeighbor: true, extraCard: true })
  const { timeline, card, clickCard, updates } = fixture
  await fixture.enter('独立足迹')
  const first = await fixture.openDetail()
  await fixture.nextDetail(first)
  await fixture.edit(first, '清地点')
  const firstList = await fixture.holdList()
  first.onUnload()
  const firstReturn = timeline.onShow()
  await fixture.tick()
  firstList.reject(new Error('合成网络失败'))
  await firstReturn

  const second = await fixture.openDetail()
  await fixture.edit(second, '改地点')
  assert.deepEqual(updates.map(update => update.id), [otherId, targetId])
  const secondList = await fixture.holdList()
  second.onUnload()
  const secondReturn = timeline.onShow()
  await fixture.tick()
  assert.deepEqual([targetId, otherId, 'place-untouched'].map(clickCard), [0, 0, 1])
  secondList.resume()
  await secondReturn
  assert.equal(card(targetId), undefined)
  assert.equal(card(otherId), undefined)
  assert.equal(clickCard('place-untouched'), 1)
})

test('第220轮 A→B 未写返回保持原卡，已有列表刷新也不误阻', async () => {
  const fixture = placeFixture()
  const { timeline, clickCard, filters, updates } = fixture
  await fixture.enter('回忆内足迹')
  const initialQueries = filters.length
  const detail = await fixture.openDetail()
  await fixture.nextDetail(detail)
  detail.onUnload()
  await timeline.onShow()
  assert.equal(updates.length, 0)
  assert.equal(filters.length, initialQueries)
  assert.deepEqual([targetId, otherId].map(clickCard), [1, 1])

  const second = await fixture.openDetail()
  await fixture.nextDetail(second)
  fixture.markListStale()
  const { resume } = await fixture.holdList()
  second.onUnload()
  const returning = timeline.onShow()
  await fixture.tick()
  assert.equal(timeline.data.loading, true)
  assert.deepEqual([targetId, otherId].map(clickCard), [1, 1])
  resume()
  await returning
})

test('第220轮 切换账户清除旧保护，旧详情事件不会标记新列表同 ID 卡片', async () => {
  const fixture = placeFixture({ editableNeighbor: true })
  const { timeline, card, clickCard, rows, navigations } = fixture
  await fixture.enter('回忆内足迹')
  const detail = await fixture.openDetail()
  const channel = navigations.at(-1).channel
  await fixture.nextDetail(detail)
  await fixture.edit(detail, '清地点')
  assert.match(text(card(otherId)), /正在确认这条回忆|暂时无法确认/)

  const row = rows.find(row => row.id === otherId)
  row.location = originalPlace
  row.locationKey = placeKey
  fixture.switchAccount()
  detail.onUnload()
  await timeline.onShow()
  assert.deepEqual([targetId, otherId].map(clickCard), [1, 1])
  fixture.markListStale()
  channel.emit('placeMembershipChanged', placeKey, '', otherId)
  assert.deepEqual([targetId, otherId].map(clickCard), [1, 1])
})

for (const entry of ['回忆内足迹', '独立足迹']) {
  for (const operation of ['改地点', '清地点']) {
    test(`第219轮 ${entry} × ${operation}，旧卡不得发起详情跳转`, async () => {
      const fixture = placeFixture()
      const { timeline, card, navigations, updates, filters } = fixture
      await fixture.enter(entry)
      const page = await fixture.openDetail()
      await fixture.edit(page, operation)
      assert.equal(updates.length, 1)
      assert.equal(page.data.item.locationKey, operation === '改地点' ? '31,122' : '')
      const { resume, reject } = await fixture.holdList()
      page.onUnload()
      const returning = timeline.onShow()
      await fixture.tick()
      assert.equal(timeline.data.loading, true)
      assert.equal(filters.at(-1).locationKey, placeKey)
      assert.equal(filters.at(-1).month, 7)
      const staleCard = card(targetId)
      assert.ok(staleCard, 'same-query refresh preserves the visible card until results arrive')
      const before = navigations.length
      dispatch(timeline, staleCard)
      assert.equal(navigations.length - before, 0, 'stale card initiated a detail navigation')
      assert.match(text(staleCard), /正在确认这条回忆/)
      assert.ok(nodes(staleCard).some(node => node.attr?.ariaRole === 'status'))
      timeline.onTapScene({ currentTarget: { dataset: {
        id: targetId, feedSceneRevision: staleCard.attr['data-feed-scene-revision'],
      } } })
      assert.equal(navigations.length, before, 'an already queued tap cannot navigate')
      dispatch(timeline, card(otherId))
      assert.equal(navigations.length, before + 1)
      assert.match(navigations.at(-1).url, /id=place-other/)

      if (operation === '清地点') {
        reject(new Error('合成网络失败'))
        await returning
        const retry = boundNode(fixture.renderTimeline(), 'onRetry')
        assert.equal(retry.attr.ariaRole, 'button')
        assert.match(text(card(targetId)), /暂时无法确认/)
        dispatch(timeline, card(targetId))
        assert.equal(navigations.length, before + 1)
        await dispatch(timeline, retry)
      } else {
        resume()
        await returning
      }
      assert.equal(card(targetId), undefined)
      assert.equal(card(otherId).attr.bindtap, 'onTapScene')
      assert.equal(timeline.data.locationKey, placeKey)
      assert.equal(timeline.data.dateMonth, 7)
    })
  }
}

async function enterFootprintDuringFirstTimelineRead() {
  const reads = []
  const fixture = placeFixture({
    readPlaces(options, session, place) {
      return new Promise((resolve, reject) => {
        reads.push({
          options, space: session.coupleId, owner: session.openid, reject,
          resolve: name => resolve({ places: [{ ...place, name }, { ...place, ...otherPlace, id: '31,122' }], cities: [] }),
        })
      })
    },
  })
  const { timeline, renderTimeline, tick } = fixture
  const switchTab = mode => {
    const tab = nodes(renderTimeline()).find(node => node.attr?.['data-mode'] === mode)
    assert.equal(tab?.attr.bindtap, 'onSwitchView')
    dispatch(timeline, tab)
  }
  const feed = await fixture.holdList()
  const shown = timeline.onShow()
  await tick()
  assert.equal(timeline.data.loading, true)
  assert.equal(fixture.filters.length, 1)
  switchTab('map')
  assert.equal(reads.length, 1, '切到足迹立即读一次地点列表')
  assert.deepEqual({ ...reads[0].options }, { deferCoverUrls: true, independent: true })
  assert.equal(reads[0].space, 'synthetic-space')
  return { ...fixture, reads, feed, shown, switchTab, title: () => findByClass(fixture.renderEmbedded(), 'map-story__title') }
}

test('第223轮 足迹选站后，本站全部回忆入口在最近故事前', async () => {
  const fixture = await enterFootprintDuringFirstTimelineRead()
  const { timeline, reads, feed, shown, tick, renderEmbedded } = fixture
  reads[0].resolve('首读合成地点')
  feed.resume()
  await shown
  await tick()
  const station = nodes(renderEmbedded()).find(node => node.attr?.['data-id'] === '31,122' && node.attr.bindtap === 'onTapMapPlace')
  assert.ok(station)
  dispatch(timeline.embeddedMap, station)
  await tick()
  const frame = renderEmbedded()
  const controls = nodes(frame)
  const actions = controls.filter(node => node.attr?.bindtap === 'onOpenMapPlace')
  assert.equal(actions.length, 1)
  const [all] = actions
  const recent = findByClass(frame, 'map-story')
  assert.ok(recent)
  assert.ok(controls.indexOf(all) < controls.indexOf(recent), '浏览全部回忆不必先越过最新故事')
  assert.match(text(all), /本站.*回忆/)
  assert.equal(all.attr['data-place-id'], '31,122')
  const previousReads = fixture.filters.length
  dispatch(timeline.embeddedMap, all)
  await tick()
  assert.equal(timeline.data.locationKey, '31,122')
  assert.equal(fixture.filters.length, previousReads + 1)
  assert.equal(fixture.filters.at(-1).locationKey, '31,122')
})

async function openRound351Station(t, sourceText) {
  const { loadCloud, post } = require('./verify-map-boundaries.cjs')
  const target = 'station-2022-target'
  const distraction = 'same-name-other-station'
  const station = (id, momentDate, latitude = 30) => post(id, latitude, 121, {
    momentDate, createdAt: Date.parse(`${momentDate}T12:00:00Z`), authorRole: 'A', authorOpenid: 'owner',
    content: id, images: [], locationKey: `${latitude.toFixed(4)},121.0000`,
    location: { name: '合成公园', latitude, longitude: 121, address: latitude === 30 ? '南门' : '北门' },
  })
  const dates = (length, prefix, month) => Array.from({ length }, (_, index) =>
    station(`${prefix}-${index}`, `${month}-${String(index % 28 + 1).padStart(2, '0')}`))
  const cloud = loadCloud([
    ...dates(59, 'recent', '2024-12'), ...dates(22, 'july', '2022-07'),
    station(target, '2022-09-15'), station('before-year', '2021-12-31'),
    station(distraction, '2022-09-16', 31),
  ], [], { sourceText, momentQueryVersion: 1 })
  const listCalls = []
  const fixture = placeFixture({
    browseCloud: { invoke(action, payload) {
      if (action === 'listMoments') listCalls.push(structuredClone(payload))
      return cloud.invoke(action, payload)
    } },
    readPlaces: options => cloud.call('listMapPlaces', options),
  })
  const { timeline, openPage, renderTimeline } = fixture
  const mapPage = openPage(map)
  t.after(() => { mapPage.onUnload(); timeline.onUnload() })
  mapPage.onLoad()
  await mapPage.onShow()
  const stations = nodes(renderMap(mapPage.data)).filter(node => node.attr?.bindtap === 'onTapPlace')
  assert.equal(stations.length, 2)
  assert.ok(stations.every(node => text(node).includes('合成公园')))
  const stationChip = stations.find(node => node.attr['data-id'] === '30.0000,121.0000')
  assert.match(text(stationChip), /南门/)
  dispatch(mapPage, stationChip)
  assert.equal(mapPage.data.selectedPlace.momentCount, 83)
  dispatch(mapPage, boundNode(renderMap(mapPage.data), 'onOpenPlace', 'catchtap'), 'catchtap')
  await fixture.shown()
  assert.equal(timeline.data.locationKey, stationChip.attr['data-id'])
  assert.equal(timeline.data.total, 83)
  assert.equal(fixture.card(target), undefined)
  assert.equal(fixture.card(distraction), undefined)
  const datePicker = handler => {
    openTimelineFilters(timeline)
    return boundNode(renderTimeline(), handler, 'bindchange')
  }
  const pick = (handler, value) => {
    dispatch(timeline, datePicker(handler), 'bindchange', { value })
    return dispatch(timeline, boundNode(renderTimeline(), 'onApplyTimelineFilters'))
  }
  return { ...fixture, cloud, listCalls, target, distraction, pick, datePicker }
}

test('第351轮按月基线：独立足迹进本站后试 1、6、9 月才命中', async t => {
  const { card, cloud, listCalls, target, distraction, pick, timeline } = await openRound351Station(t)
  const fromEntry = listCalls.length
  const before = cloud.queries.length
  const found = []
  const submissions = ['2022-01', '2022-06', '2022-09']
  for (const value of submissions) {
    await pick('onPickPlaceMonth', value)
    found.push(Boolean(card(target)))
    assert.equal(card(distraction), undefined)
  }
  const reads = cloud.queries.slice(before).filter(query => query.name === 'moments').length
  assert.deepEqual(found, [false, false, true])
  assert.equal(listCalls.length - fromEntry, 3)
  assert.deepEqual(listCalls.slice(fromEntry).map(({ locationKey, year, month }) => [locationKey, year, month]),
    [1, 6, 9].map(month => [timeline.data.locationKey, 2022, month]))
  t.diagnostic(`独立足迹进本站列表读取 ${fromEntry} 次；筛选提交 ${submissions.length} 次、列表云请求 ${listCalls.length - fromEntry} 次、moments 数据库查询 ${reads} 次；目标命中 ${found.join(' → ')}`)
})

for (const legacy of [false, true]) {
  test(`第351轮整年：${legacy ? '旧云偏移' : '当前云游标'}保留本站、分页和原文返页`, async t => {
    const sourceText = legacy ? execFileSync('git',
      ['show', `${process.env.OURS_PREVIOUS_CLOUD_REF || '9f75610'}:cloudfunctions/ours/index.js`],
      { cwd: path.join(__dirname, '..'), encoding: 'utf8' }) : undefined
    const { timeline, card, cloud, listCalls, target, distraction, pick, datePicker, openDetail, renderTimeline } =
      await openRound351Station(t, sourceText)
    const key = timeline.data.locationKey
    const yearPicker = () => datePicker('onPickPlaceYear')
    const yearScope = { locationKey: key, year: 2022 }
    const countList = listCalls.length
    const countQueries = cloud.queries.length
    const initialPicker = yearPicker()
    assert.equal(initialPicker.attr.mode, 'date')
    assert.equal(initialPicker.attr.fields, 'year')
    assert.match(text(initialPicker), /按年筛选/)
    await pick('onPickPlaceYear', '1969')
    assert.equal(listCalls.length, countList)
    await pick('onPickPlaceYear', legacy ? '2022-01-01' : '2022')
    assert.equal(listCalls.length - countList, 1)
    const first = listCalls.at(-1)
    const assertYearQuery = query => {
      assert.equal(query.locationKey, key)
      assert.equal(query.year, 2022)
      assert.equal(Object.hasOwn(query, 'month'), false)
    }
    assertYearQuery(first)
    assert.equal(timeline.data.total, 23)
    assert.match(text(yearPicker()), /2022 年全年/)
    assert.equal(datePicker('onPickPlaceMonth').attr.value, '2022-01')
    assert.ok(card(target))
    assert.equal(card(distraction), undefined)
    const reads = cloud.queries.slice(countQueries).filter(query => query.name === 'moments').length
    assert.equal(reads, legacy ? 1 : 2)
    t.diagnostic(`进入本站后只提交 1 次有效年份，列表云请求 1 次、moments 数据库查询 ${reads} 次，首屏显示目标`)

    await dispatch(timeline, initialPicker, 'bindchange', { value: '2021' })
    await pick('onPickPlaceYear', '2022')
    assert.equal(listCalls.length, countList + 1)
    await dispatch(timeline, boundNode(renderTimeline(), 'onRetryMore'))
    const next = listCalls.at(-1)
    assert.equal(listCalls.length, countList + 2)
    assertYearQuery(next)
    if (legacy) {
      assert.equal(next.skip, 20)
      assert.equal(Object.hasOwn(next, 'cursor'), false)
    } else {
      assert.ok(next.cursor?.id)
    }
    const ids = () => Array.from(timeline.data.rows.filter(row => row.type === 'moment'), row => row.scene.id)
    const yearIds = ids()
    assert.equal(yearIds.length, 23)
    assert.equal(new Set(yearIds).size, 23)
    assert.ok(yearIds.every(id => id === target || id.startsWith('july-')))
    assert.equal(timeline.data.hasMore, false)

    const original = await openDetail(target, yearScope)
    // The previous cloud only scopes detail neighbors by tag. The year-scoped list is restored on return.
    if (!legacy) assert.equal(original.data.navTotal, 23)
    original.onHide()
    original.onUnload()
    await timeline.onShow()
    assert.match(text(yearPicker()), /2022 年全年/)
    assert.deepEqual(ids(), yearIds)
    assert.ok(listCalls.slice(countList + 2).every(query => query.year === 2022 && query.locationKey === key && !Object.hasOwn(query, 'month')))

    const clearYear = () => {
      const controls = nodes(renderTimeline()).filter(node => node.attr?.ariaLabel === '清除年份')
      assert.equal(controls.length, 1)
      return controls[0]
    }
    assert.equal(clearYear().attr.bindtap, 'onClearPlaceMonth')
    await pick('onPickPlaceYear', '2023')
    assert.equal(timeline.data.total, 0)
    assert.match(text(renderTimeline()), /没有符合条件的回忆/)
    const beforeClear = listCalls.length
    await dispatch(timeline, clearYear())
    assert.equal(listCalls.length, beforeClear + 1)
    assert.equal(listCalls.at(-1).locationKey, key)
    assert.equal(Object.hasOwn(listCalls.at(-1), 'year'), false)
    assert.equal(Object.hasOwn(listCalls.at(-1), 'month'), false)
    assert.equal(timeline.data.total, 83)
    assert.match(text(yearPicker()), /按年筛选/)
  })
}

test('第225轮 地点和月份共用筛选区且独立清除月份', async () => {
  const fixture = placeFixture()
  const { timeline, renderTimeline, tick } = fixture
  await fixture.enter('回忆内足迹')
  if (timeline.data.timelineFiltersOpen) dispatch(timeline, boundNode(renderTimeline(), 'onToggleTimelineFilters'))
  const beforeOpen = renderTimeline()
  const scope = findByClass(beforeOpen, 'timeline-context-filters')
  assert.ok(findByClass(beforeOpen, 'moments-context'))
  assert.equal(findByClass(beforeOpen, 'timeline-more-filters'), undefined)
  dispatch(timeline, boundNode(beforeOpen, 'onToggleTimelineFilters'))
  const sheet = findByClass(renderTimeline(), 'timeline-more-filters')
  assert.equal(sheet.tag, 'wx-bottom-sheet')
  assert.equal(sheet.attr.title, '筛选回忆')
  const picker = boundNode(sheet, 'onPickPlaceMonth', 'bindchange')
  assert.match(text(picker), /2024 年 7 月/)
  assert.ok(boundNode(scope, 'onClearContext'))
  dispatch(timeline, sheet, 'bind:close')
  const clearMonth = boundNode(scope, 'onClearPlaceMonth')
  const before = fixture.filters.length
  dispatch(timeline, clearMonth)
  await tick()
  assert.equal(timeline.data.locationKey, placeKey)
  assert.equal(timeline.data.dateMonth, 0)
  assert.equal(fixture.filters.length, before + 1)
  openTimelineFilters(timeline)
  assert.match(text(boundNode(findByClass(renderTimeline(), 'timeline-more-filters'), 'onPickPlaceMonth', 'bindchange')), /按月筛选/)
})

test('第225轮 清除地点后仍可浏览同一月份', async () => {
  const fixture = placeFixture()
  const { timeline, renderTimeline, tick } = fixture
  await fixture.enter('回忆内足迹')
  const before = fixture.filters.length
  const scope = findByClass(renderTimeline(), 'timeline-context-filters')
  dispatch(timeline, boundNode(scope, 'onClearContext'))
  await tick()
  assert.equal(timeline.data.locationKey, '')
  assert.equal(timeline.data.locationName, '')
  assert.equal(timeline.data.dateYear, 2024)
  assert.equal(timeline.data.dateMonth, 7)
  assert.equal(fixture.filters.length, before + 1)
  const remaining = findByClass(renderTimeline(), 'timeline-context-filters')
  assert.match(text(remaining), /2024 年 7 月/)
  assert.equal(findByClass(remaining, 'timeline-location-filter'), undefined)
})

test('第227轮 地点筛选无结果时只有一个清除地点入口', async t => {
  const fixture = placeFixture({ extraCard: true })
  const { timeline, renderTimeline, rows, card, tick, filters } = fixture
  t.after(() => timeline.onUnload())
  const august = rows[2]
  Object.assign(august, { location: otherPlace, locationKey: '31,122', momentDate: '2024-08-17' })
  await fixture.enter('独立足迹')
  const clearLocation = tree => nodes(tree).filter(node => node.attr?.bindtap &&
    /^(清除地点 ×|不限地点)$/.test(text(node)))
  assert.equal(clearLocation(renderTimeline()).length, 1, '有结果时筛选区也只有一个入口')
  await fixture.pickMonth('2024-08')
  const tree = renderTimeline()
  const empty = findByClass(tree, 'empty-stage')
  assert.ok(empty)
  assert.equal(clearLocation(tree).length, 1)
  openTimelineFilters(timeline)
  assert.equal(boundNode(renderTimeline(), 'onPickPlaceMonth', 'bindchange').attr.value, '2024-08')
  dispatch(timeline, findByClass(renderTimeline(), 'timeline-more-filters'), 'bind:close')
  const [action] = clearLocation(empty)
  assert.ok(action)
  const before = filters.length
  dispatch(timeline, action)
  await tick()
  assert.equal(filters.length, before + 1)
  assert.equal(filters.at(-1).locationKey, undefined)
  assert.equal(filters.at(-1).month, 8)
  assert.ok(card(august.id))
  assert.equal(card(targetId), undefined)
})

test('第227轮 仅地点的空结果也没有重复放宽入口', async t => {
  const fixture = placeFixture()
  const { timeline, renderTimeline, rows, tick, filters } = fixture
  t.after(() => timeline.onUnload())
  await fixture.enter('独立足迹')
  for (const row of rows) Object.assign(row, { location: otherPlace, locationKey: '31,122' })
  await timeline.onClearPlaceMonth()
  const tree = renderTimeline()
  const empty = findByClass(tree, 'empty-stage')
  assert.ok(empty)
  const actions = nodes(tree).filter(node => node.attr?.bindtap && /^(清除地点 ×|不限地点)$/.test(text(node)))
  assert.equal(actions.length, 1)
  assert.ok(nodes(empty).includes(actions[0]))
  const before = filters.length
  dispatch(timeline, actions[0])
  await tick()
  assert.equal(filters.length, before + 1)
  assert.equal(filters.at(-1).locationKey, undefined)
  assert.equal(findByClass(renderTimeline(), 'empty-stage'), undefined)
})

for (const settlesFirst of [false, true]) {
  test(`第237轮 足迹首次成功${settlesFirst ? '先于' : '晚于'}时间线完成，收尾不追加地点读取`, async t => {
    const fixture = await enterFootprintDuringFirstTimelineRead()
    const { reads, feed, shown, switchTab, title, tick } = fixture
    if (settlesFirst) {
      reads[0].resolve('首读合成地点')
      await tick()
      assert.equal(text(title()), '首读合成地点')
      switchTab('timeline')
      switchTab('map')
      assert.equal(reads.length, 2, '主动回访读取一次')
    }
    const readsBeforeFeed = reads.length
    feed.resume()
    await tick()
    t.diagnostic(`时间线收尾新增地点请求 ${reads.length - readsBeforeFeed} 次`)
    assert.equal(reads.length, readsBeforeFeed, '时间线收尾复用地图已发出的读取')
    reads.at(-1).resolve('首读合成地点')
    await shown
    assert.equal(text(title()), '首读合成地点')
    for (const [id, name] of [['31,122', otherPlace.name], [placeKey, '首读合成地点']]) {
      const chip = nodes(fixture.renderEmbedded()).find(node => node.attr?.['data-id'] === id && node.attr.bindtap === 'onTapMapPlace')
      assert.ok(chip)
      dispatch(fixture.timeline.embeddedMap, chip)
      await tick()
      assert.equal(text(title()), name)
    }
    for (let visit = 0; visit < 2; visit++) {
      const beforeReturn = reads.length
      switchTab('timeline')
      switchTab('map')
      assert.equal(reads.length, beforeReturn + 1)
      assert.equal(text(title()), '首读合成地点')
      reads.at(-1).resolve('首读合成地点')
      await tick()
    }
  })
}

for (const retryBeforeFeedFinishes of [false, true]) {
  test(`第237轮 首读失败后在时间线收尾${retryBeforeFeedFinishes ? '前' : '后'}点 WXML 重试，恰好新增一次读取并恢复`, async () => {
    const { timeline, renderEmbedded, reads, feed, shown, title, tick } = await enterFootprintDuringFirstTimelineRead()
    reads[0].reject(new Error('合成地点读取失败'))
    await tick()
    assert.match(text(boundNode(renderEmbedded(), 'onRetryMap')), /合成地点读取失败.*重试/)
    if (!retryBeforeFeedFinishes) {
      feed.resume()
      await tick()
      assert.equal(reads.length, 1, '时间线收尾保留已有失败状态')
      await shown
    }
    dispatch(timeline.embeddedMap, boundNode(renderEmbedded(), 'onRetryMap'))
    assert.equal(reads.length, 2, '一次点击只新增一次地点列表请求')
    if (retryBeforeFeedFinishes) {
      feed.resume()
      await tick()
      assert.equal(reads.length, 2, '时间线收尾承接人工重试')
    }
    reads[1].resolve('人工重试后的合成地点')
    await shown
    await tick()
    assert.equal(reads.length, 2)
    assert.equal(text(title()), '人工重试后的合成地点')
    assert.ok(!nodes(renderEmbedded()).some(node => node.attr?.bindtap === 'onRetryMap'))
  })
}

for (const reason of ['保存失效', '同空间换账号', '手动下拉刷新']) {
  test(`第237轮 ${reason}仍独立读取地点，迟到旧结果不能覆盖`, async () => {
    const fixture = await enterFootprintDuringFirstTimelineRead()
    const { timeline, reads, feed, shown, title, tick } = fixture
    let manualRefresh
    if (reason === '保存失效') fixture.markListStale()
    if (reason === '同空间换账号') fixture.switchAccount()
    if (reason === '手动下拉刷新') manualRefresh = timeline.onPullDownRefresh()
    feed.resume()
    await tick()
    assert.equal(reads.length, 2)
    assert.equal(reads[0].space, reads[1].space)
    if (reason === '同空间换账号') assert.notEqual(reads[0].owner, reads[1].owner)
    reads[1].resolve('独立读取后的合成地点')
    await Promise.all([shown, manualRefresh])
    reads[0].resolve('迟到的旧地点')
    await tick()
    assert.equal(reads.length, 2)
    assert.equal(text(title()), '独立读取后的合成地点')
  })
}

test('第219轮 普通切回、取消清地点、伙伴同地点编辑与空态月份选择', async () => {
  const fixture = placeFixture()
  const { timeline, card, rows, updates, filters, navigations } = fixture
  await fixture.enter('独立足迹')
  const filterCount = filters.length
  timeline.onHide()
  await timeline.onShow()
  assert.equal(filters.length, filterCount)
  assert.equal(card(targetId).attr.bindtap, 'onTapScene')

  const page = await fixture.openDetail()
  await fixture.edit(page, '取消')
  page.onUnload()
  await timeline.onShow()
  assert.equal(updates.length, 0)
  assert.equal(filters.length, filterCount)
  assert.equal(page.data.item.locationKey, placeKey)
  assert.equal(card(targetId).attr.bindtap, 'onTapScene')

  const partnerPage = await fixture.openDetail(otherId)
  rows.find(row => row.id === otherId).content = '伙伴更新正文，地点未变'
  partnerPage.onUnload()
  timeline.lastRefreshedAt = 0
  const { resume } = await fixture.holdList()
  const returning = timeline.onShow()
  await fixture.tick()
  assert.equal(timeline.data.loading, true)
  const before = navigations.length
  dispatch(timeline, card(otherId))
  assert.equal(navigations.length, before + 1)
  resume()
  await returning
  assert.match(text(card(otherId)), /伙伴更新正文/)

  await fixture.pickMonth('2024-08')
  assert.ok(findByClass(fixture.renderTimeline(), 'empty-stage'))
  assert.equal(timeline.data.locationKey, placeKey)
  assert.equal(timeline.data.dateMonth, 8)
  assert.equal(card(otherId), undefined)
  await fixture.pickMonth(testMonth)
  assert.equal(card(otherId).attr.bindtap, 'onTapScene')
})

test('第177轮 B 合辑只在收到有效结果后显示计数和空态', async t => {
  const reads = []
  const { timeline, renderTimeline, tick } = placeFixture({
    readCollections() {
      return new Promise((resolve, reject) => reads.push({ resolve, reject }))
    },
  })
  const readVisible = () => {
    const tree = renderTimeline()
    const counts = nodes(tree).filter(node => node.attr?.class === 'collection-meta')
    const empty = nodes(tree).filter(node => node.tag === 'wx-empty-state' && node.attr.illustration === 'book')
    return [counts.map(text), empty.map(node => node.attr.title)]
  }
  await timeline.onShow()
  dispatch(timeline, nodes(renderTimeline()).find(node => node.attr?.['data-mode'] === 'collections'))
  assert.equal(reads.length, 1)
  const loading = readVisible()
  reads[0].reject(new Error('合成弱网'))
  await tick()
  const failed = readVisible()
  const retry = boundNode(renderTimeline(), 'onRetrySecondary')
  assert.match(text(retry), /合成弱网.*重试/)
  assert.equal(retry.tag, 'wx-button', '第216轮合辑失败须提供原生重试入口')
  dispatch(timeline, retry)
  dispatch(timeline, retry)
  const retrying = readVisible()
  assert.equal(reads.length, 2)
  reads[1].resolve({ tags: [], places: [], timelineVersion: 1 })
  await tick()
  const confirmed = readVisible()
  const pull = timeline.onPullDownRefresh()
  assert.equal(reads.length, 3)
  const refreshing = readVisible()
  reads[2].reject(new Error('合成刷新失败'))
  await pull
  const refreshFailed = readVisible()
  t.diagnostic(JSON.stringify({ loading, failed, retrying, confirmed, refreshing, refreshFailed, reads: reads.length }))
  assert.deepEqual({ loading, failed, retrying, confirmed, refreshing, refreshFailed }, {
    loading: [[], []], failed: [[], []], retrying: [[], []], refreshing: [[], []],
    confirmed: [[], ['还没有主题合辑']],
    refreshFailed: [[], []],
  })

  dispatch(timeline, boundNode(renderTimeline(), 'onRetrySecondary'))
  assert.equal(reads.length, 4)
  reads[3].resolve({ tags: [{ key: 'daily', label: '合成主题', count: 2 }], places: [], timelineVersion: 2 })
  await tick()
  const cachedPull = timeline.onPullDownRefresh()
  assert.equal(reads.length, 5)
  assert.match(text(renderTimeline()), /正在更新合辑，当前显示上次加载的内容/)
  assert.match(text(boundNode(renderTimeline(), 'onTapCollectionTag')), /合成主题/)
  reads[4].reject(new Error('合成刷新失败'))
  await cachedPull
  assert.match(text(boundNode(renderTimeline(), 'onRetrySecondary')), /当前显示上次加载的合辑/)
  assert.deepEqual(readVisible(), [['2 条回忆 · 2024-07-23'], []])
  assert.equal(nodes(renderTimeline()).filter(node => node.attr?.bindtap === 'onTapCollectionTag').length, 1)
})

test('第177轮 B 普通时间线与主题合辑照片可以就地按月缩小结果', async t => {
  const { timeline, renderTimeline, filters, card, openOriginal, navigations, rows, tick } = placeFixture({
    async readCollections() {
      return { tags: [{ key: 'daily', label: '合成主题', count: 2 }], places: [] }
    },
  })
  const viewNodes = () => nodes(renderTimeline())
  const monthPicker = () => viewNodes().find(node => node.tag === 'wx-picker' && node.attr?.fields === 'month')
  const tapMode = mode => dispatch(timeline, viewNodes().find(node => node.attr?.['data-mode'] === mode))
  const pick = (node, value) => dispatch(timeline, node, 'bindchange', { value })
  rows[0].images = ['https://example.test/july.jpg']
  rows[1].images = ['https://example.test/august.jpg']
  rows[1].momentDate = '2024-08-20'
  await timeline.onShow()
  dispatch(timeline, boundNode(renderTimeline(), 'onTogglePhotos'))
  await tick()
  const ordinary = monthPicker()
  tapMode('collections')
  await tick()
  await openGroup({ timeline, renderTimeline, tick }, boundNode(renderTimeline(), 'onTapCollectionTag'), true)
  const theme = monthPicker()
  t.diagnostic(`时间线照片月份入口 ${Number(Boolean(ordinary))} 个，主题合辑照片月份入口 ${Number(Boolean(theme))} 个`)
  assert.ok(ordinary)
  assert.ok(theme)

  const beforeOldPicker = filters.length
  await pick(ordinary, '2024-08')
  assert.equal(filters.length, beforeOldPicker, '旧时间线的月份回调不能影响主题合辑')
  const input = boundNode(renderTimeline(), 'onSearchInput', 'bindinput')
  dispatch(timeline, input, 'bindinput', { value: '合成文本' })
  dispatch(timeline, boundNode(renderTimeline(), 'onSearchConfirm', 'bindconfirm'), 'bindconfirm')
  await tick()
  dispatch(timeline, input, 'bindinput', { value: ' 尚未提交 ' })
  assert.ok(card(targetId))
  assert.ok(card(otherId))
  const before = filters.length
  await pick(theme, testMonth)
  assert.equal(filters.length, before + 1)
  assert.equal(card(otherId), undefined)
  const { tag, mediaFilter, keyword, year, month } = filters.at(-1)
  assert.deepEqual({ tag, mediaFilter, keyword, year, month },
    { tag: 'daily', mediaFilter: 'image', keyword: '合成文本', year: 2024, month: 7 })
  assert.equal(monthPicker().attr.value, testMonth)
  assert.equal(boundNode(renderTimeline(), 'onSearchInput', 'bindinput').attr.value, ' 尚未提交 ')
  await openOriginal(targetId)
  const detail = new URL(navigations.at(-1).url, 'https://local.test')
  assert.deepEqual(JSON.parse(detail.searchParams.get('filters')), { tag, mediaFilter, keyword, year, month })
  dispatch(timeline, boundNode(renderTimeline(), 'onClearPlaceMonth'))
  await tick()
  assert.equal(filters.length, before + 2)
  assert.equal(filters.at(-1).month, undefined)
  assert.equal(filters.at(-1).mediaFilter, 'image')
  assert.equal(filters.at(-1).keyword, '合成文本')
  assert.equal(filters.at(-1).tag, 'daily')
  assert.ok(card(otherId))
  t.diagnostic('选择月份和清除月份各读取 1 次，可见照片卡数量 2 → 1 → 2，详情沿用 5 个已应用条件')
})

test('第208轮 组合筛选零结果只保留一个月份清除入口', async t => {
  const fixture = placeFixture()
  const { timeline, renderTimeline, rows, filters, card, tick } = fixture
  t.after(() => timeline.onUnload())
  rows[0].images = ['https://example.test/july.jpg']
  await fixture.enter('独立足迹')
  openTimelineFilters(timeline)
  dispatch(timeline, boundNode(renderTimeline(), 'onTogglePhotos'))
  await tick()
  const daily = nodes(renderTimeline()).find(node => node.attr?.bindtap === 'onPickFilter' && node.attr['data-key'] === 'daily')
  assert.ok(daily)
  dispatch(timeline, daily)
  await dispatch(timeline, boundNode(renderTimeline(), 'onApplyTimelineFilters'))
  await tick()
  const input = () => boundNode(renderTimeline(), 'onSearchInput', 'bindinput')
  dispatch(timeline, input(), 'bindinput', { value: '合成文本' })
  dispatch(timeline, boundNode(renderTimeline(), 'onSearchConfirm', 'bindconfirm'), 'bindconfirm')
  await tick()
  dispatch(timeline, input(), 'bindinput', { value: ' 未提交的草稿 ' })

  const monthActions = tree => nodes(tree).filter(node => node.attr?.bindtap &&
    /^(清除月份 ×|清除日期 ×|不限时间)$/.test(text(node)))
  const toolbarActions = monthActions(renderTimeline())
  assert.equal(toolbarActions.length, 1)
  const [oldToolbarClear] = toolbarActions
  assert.ok(card(targetId))
  assert.equal(card(otherId), undefined)

  await fixture.pickMonth('2024-08')
  const emptyTree = renderTimeline()
  const empty = findByClass(emptyTree, 'empty-stage')
  assert.ok(empty)
  assert.equal(monthActions(emptyTree).length, 1)
  assert.equal(oldToolbarClear.tag, 'wx-button')
  assert.equal(card(targetId), undefined)
  assert.match(text(empty), /月份 · 2024 年 8 月/)
  assert.equal(text(boundNode(empty, 'onClearAllFilters')), '查看全部回忆')
  const emptyActions = monthActions(empty)
  assert.equal(emptyActions.length, 1)
  const [clearMonth] = emptyActions
  assert.equal(clearMonth.tag, 'wx-button')
  assert.deepEqual(tapBindings(clearMonth), [['bindtap', 'onClearPlaceMonth']])
  openTimelineFilters(timeline)
  assert.equal(boundNode(renderTimeline(), 'onPickPlaceMonth', 'bindchange').attr.value, '2024-08')
  dispatch(timeline, findByClass(renderTimeline(), 'timeline-more-filters'), 'bind:close')
  const scope = { locationKey: placeKey, tag: 'daily', mediaFilter: 'image', keyword: '合成文本' }
  const queryScope = ({ locationKey, tag, mediaFilter, keyword, year, month }) =>
    ({ locationKey, tag, mediaFilter, keyword, year, month })
  assert.deepEqual(queryScope(filters.at(-1)), { ...scope, year: 2024, month: 8 })

  const before = filters.length
  dispatch(timeline, oldToolbarClear)
  assert.equal(filters.length, before)
  const { resume } = await fixture.holdList()
  const refreshing = dispatch(timeline, clearMonth)
  dispatch(timeline, clearMonth)
  await tick()
  assert.equal(filters.length, before + 1)
  assert.equal(monthActions(renderTimeline()).length, 0)
  assert.deepEqual(queryScope(filters.at(-1)), { ...scope, year: undefined, month: undefined })
  resume()
  await refreshing
  assert.ok(card(targetId))
  assert.equal(card(otherId), undefined)
  assert.equal(input().attr.value, ' 未提交的草稿 ')
  assert.equal(timeline.data.submittedKeyword, scope.keyword)
  t.diagnostic('成功零结果的月份清除入口为 1 个，清除及重复点击合计读取 1 次，原地点照片恢复显示')
})

function collectionTab({ timeline, renderTimeline }) {
  dispatch(timeline, nodes(renderTimeline()).find(node => node.attr?.['data-mode'] === 'collections'))
}

function modelMomentsViewport(fixture, layout) {
  const { timeline, wx } = fixture
  const scrolls = []
  let offset = 0
  const move = scrollTop => {
    offset = scrollTop
    timeline.onPageScroll({ scrollTop })
  }
  wx.pageScrollTo = ({ scrollTop }) => {
    // Each native page has its own viewport, even though the fixture shares wx.
    if (!timeline.pageVisible) return
    scrolls.push(scrollTop)
    move(scrollTop)
  }
  wx.createSelectorQuery = () => {
    let selector
    let all
    const boundingClientRect = () => {}
    return {
      select(value) { selector = value; return { boundingClientRect } },
      selectAll(value) { selector = value; all = true; return { boundingClientRect } },
      selectViewport: () => ({ scrollOffset() {} }),
      exec(callback) { callback([layout(selector, all, offset), { scrollTop: offset }]) },
    }
  }
  return { move, scrolls, offset: () => offset }
}

const collectionOverviewFixture = {
  tags: [
    { key: 'daily', label: '日常', count: 1 },
    { key: 'travel', label: '旅行', count: 1 },
    { key: 'rant', label: '碎碎念', count: 1 },
  ],
  places: [
    { key: placeKey, name: originalPlace.name, count: 1 },
    { key: '31,122', name: otherPlace.name, count: 1 },
    { key: '32,123', name: '合成第三站', count: 1 },
  ],
  timelineVersion: 1,
}

function openCollectionOverview(readCollections) {
  const fixture = placeFixture({ extraCard: true, readCollections })
  const { rows, timeline, renderTimeline, wx, tick } = fixture
  const scrolls = []
  rows.forEach((row, index) => {
    const { key, name } = collectionOverviewFixture.places[index]
    Object.assign(row, {
      tag: collectionOverviewFixture.tags[index].key,
      location: { name, latitude: 30 + index, longitude: 121 + index },
      locationKey: key,
      images: [`https://fixture.invalid/collection-photo-${index}.jpg`],
    })
  })
  wx.pageScrollTo = ({ selector, duration }) => {
    const heading = nodes(renderTimeline()).find(node => `#${node.attr?.id}` === selector)
    scrolls.push({ selector, duration, title: heading && text(findByClass(heading, 'collection-section-head__title')) })
  }
  return { ...fixture, scrolls, async open() {
    await timeline.onShow()
    collectionTab(fixture)
    await tick()
  } }
}

const collectionJumps = tree => nodes(tree).filter(node => node.attr?.bindtap === 'onJumpToCollectionSection')
const collectionCategory = (tree, section) => nodes(tree).find(node => node.attr?.bindtap === 'onPickCollectionSection' && node.attr['data-collection-section'] === section)
function selectCollectionCategory(fixture, section) {
  const control = collectionCategory(fixture.renderTimeline(), section)
  assert.equal(control?.tag, 'wx-button', `有可点的「${section}」分类`)
  return dispatch(fixture.timeline, control)
}
const additionalTopics = [
  { key: 'food', label: '美食', count: 2 }, { key: 'date', label: '约会', count: 2 },
  { key: 'walk', label: '散步', count: 1 }, { key: 'festival', label: '节日', count: 1 },
]
const searchableTopics = [...collectionOverviewFixture.tags, ...additionalTopics]
async function openGroup(fixture, entry, photos = false) {
  const { timeline, renderTimeline, tick } = fixture
  assert.equal(entry?.tag, 'wx-button')
  await dispatch(timeline, entry)
  await tick()
  if (photos) {
    const toggle = boundNode(renderTimeline(), 'onTogglePhotos')
    assert.equal(text(toggle), '只看照片')
    await dispatch(timeline, toggle)
    await tick()
  }
}
const collectionPlaceEntry = tree => nodes(tree).find(node => node.attr?.bindtap === 'onTapCollectionPlace' &&
  node.attr?.['data-location-key'] === placeKey)

test('第364轮 本地查找主题，打开回忆或照片后回到原主题', async t => {
  const snapshot = {
    ...collectionOverviewFixture,
    tags: searchableTopics.map((tag, index) => ({
      ...tag, label: ['Alpha 回顾', 'Alpha', '碎碎念'][index] ?? tag.label,
    })),
  }
  const collectionReads = []
  const fixture = openCollectionOverview(async version => {
    collectionReads.push(version)
    return version === snapshot.timelineVersion ? { timelineVersion: version } : snapshot
  })
  const { timeline, renderTimeline, filters, tick } = fixture
  t.after(() => timeline.onUnload())
  await fixture.open()
  const category = value => nodes(renderTimeline()).find(node => node.attr?.['data-collection-section'] === value)
  const input = () => nodes(renderTimeline()).find(node => node.attr?.bindinput === 'onCollectionTagSearchInput')
  const search = value => dispatch(timeline, input(), 'bindinput', { value })
  const grid = () => findByClass(renderTimeline(), 'coll-grid')
  const entries = () => nodes(grid()).filter(node => node.attr?.bindtap === 'onTapCollectionTag' && !node.attr['data-media-filter'])
  const tagKeys = () => entries().map(node => node.attr['data-key'])
  const placeResults = () => nodes(renderTimeline()).filter(node => node.attr?.bindtap === 'onTapCollectionPlace')
  const initialReads = [collectionReads.length, filters.length]
  assert.deepEqual(tagKeys(), searchableTopics.map(tag => tag.key))
  assert.ok(input(), '主题很多时提供本地查找入口')
  const oldCard = entries()[2]
  search('  ALPHA  ')
  assert.deepEqual(tagKeys(), ['travel', 'daily'])
  assert.equal(entries()[0].attr['data-collection-id'], 'collection-tag-1')
  assert.equal(placeResults().length, 0)
  dispatch(timeline, oldCard)
  const oldClear = boundNode(renderTimeline(), 'onClearCollectionTagSearch')
  search('不存在')
  assert.deepEqual(tagKeys(), [])
  assert.match(text(renderTimeline()), /没有匹配的主题/)
  dispatch(timeline, oldClear)
  assert.equal(input().attr.value, '不存在')
  dispatch(timeline, boundNode(renderTimeline(), 'onClearCollectionTagSearch'))
  assert.equal(input().attr.value, '')
  assert.deepEqual(tagKeys(), searchableTopics.map(tag => tag.key))
  dispatch(timeline, oldCard)
  assert.deepEqual([collectionReads.length, filters.length], initialReads)

  const oldInput = input()
  dispatch(timeline, category('places'))
  assert.equal(input(), undefined)
  assert.equal(placeResults().length, 3)
  dispatch(timeline, oldInput, 'bindinput', { value: '旧分类事件' })
  dispatch(timeline, category('tags'))
  assert.equal(input().attr.value, '')
  assert.equal(findByClass(renderTimeline(), 'collection-feature'), undefined)
  search('Alph')
  assert.deepEqual(tagKeys(), ['daily', 'travel'])
  search('  ALPHA  ')
  assert.deepEqual([collectionReads.length, filters.length], initialReads)

  const measured = []
  let layoutShift = 0
  const viewport = modelMomentsViewport(fixture, (selector, _all, offset) => {
    const index = entries().findIndex(node => `#${node.attr['data-collection-id']}` === selector)
    measured.push(entries()[index]?.attr['data-key'])
    return index >= 0 ? { top: 310 + index * 120 + layoutShift - offset } : undefined
  })
  for (const photos of [false, true]) {
    viewport.move(250)
    const start = filters.length
    const reads = collectionReads.length
    const action = nodes(grid()).find(node => node.attr?.bindtap === 'onTapCollectionTag' &&
      node.attr['data-key'] === 'travel')
    await openGroup(fixture, action, photos)
    assert.deepEqual(filters.slice(start).map(query => [query.tag, query.mediaFilter, query.keyword]),
      (photos ? [undefined, 'image'] : [undefined]).map(media => ['travel', media, undefined]))
    assert.equal(collectionReads.length, reads)
    layoutShift += 40
    viewport.move(500)
    dispatch(timeline, boundNode(renderTimeline(), 'onReturnToCollections'))
    await tick()
    assert.equal(input().attr.value, '  ALPHA  ')
    assert.equal(category('tags').attr.ariaPressed, true)
    assert.deepEqual(tagKeys(), ['travel', 'daily'])
    assert.equal(viewport.offset(), 290)
    assert.deepEqual(collectionReads.slice(reads), [snapshot.timelineVersion])
  }
  assert.deepEqual(measured, Array(4).fill('travel'))
  dispatch(timeline, category('places'))
  assert.equal(placeResults().length, 3)
  dispatch(timeline, category('tags'))
  assert.equal(input().attr.value, '  ALPHA  ')
  assert.equal(placeResults().length, 0)
  const priorSpaceInput = input()
  const priorSpaceClear = boundNode(renderTimeline(), 'onClearCollectionTagSearch')
  timeline.onHide()
  fixture.switchSpace()
  await timeline.onShow()
  await tick()
  if (timeline.data.viewMode !== 'collections') {
    collectionTab(fixture)
    await tick()
  }
  assert.equal(input().attr.value, '')
  assert.equal(category('tags').attr.ariaPressed, true)
  search('碎碎念')
  dispatch(timeline, priorSpaceInput, 'bindinput', { value: '旧空间词' })
  dispatch(timeline, priorSpaceClear)
  assert.equal(input().attr.value, '碎碎念')
  assert.deepEqual(tagKeys(), ['rant'])
  t.diagnostic('主题卡 7 → 2 → 0 → 7；两条返程均测量原主题锚点；本地输入、清空、分类没有新增聚合或列表读取')
})

test('第364轮 聚合刷新后重算主题匹配，保留清空入口', async t => {
  let snapshot = { ...collectionOverviewFixture, tags: searchableTopics }
  let collectionReads = 0
  const fixture = openCollectionOverview(async () => {
    collectionReads++
    return snapshot
  })
  const { timeline, renderTimeline } = fixture
  t.after(() => timeline.onUnload())
  await fixture.open()
  const input = () => boundNode(renderTimeline(), 'onCollectionTagSearchInput', 'bindinput')
  dispatch(timeline, input(), 'bindinput', { value: '旅行' })
  assert.equal(boundNode(renderTimeline(), 'onTapCollectionTag').attr['data-key'], 'travel')
  snapshot = { ...snapshot, tags: [snapshot.tags[0]], timelineVersion: 2 }
  await timeline.onPullDownRefresh()
  assert.equal(input().attr.value, '旅行')
  assert.match(text(renderTimeline()), /没有匹配的主题/)
  dispatch(timeline, boundNode(renderTimeline(), 'onClearCollectionTagSearch'))
  const tree = renderTimeline()
  assert.equal(nodes(tree).some(node => node.attr?.bindinput === 'onCollectionTagSearchInput'), false)
  assert.equal(boundNode(tree, 'onTapCollectionTag').attr['data-key'], 'daily')
  assert.equal(collectionReads, 2)
})

test('第339轮 按地点看合辑照片，返页和刷新重试都保留分类与地点词', async t => {
  let collectionReads = 0
  let fail = false
  const fixture = openCollectionOverview(async () => {
    collectionReads++
    if (fail) throw new Error('合成合辑读取失败')
    return collectionOverviewFixture
  })
  const { timeline, renderTimeline, filters, detailReads, tick } = fixture
  t.after(() => timeline.onUnload())
  await fixture.open()
  const category = value => nodes(renderTimeline()).find(node => node.attr?.['data-collection-section'] === value)
  const categoryOn = () => ['tags', 'places'].filter(section => category(section).attr.ariaPressed)
  const readBefore = collectionReads
  const oldTag = boundNode(renderTimeline(), 'onTapCollectionTag')
  const placesButton = category('places')
  assert.ok(placesButton, '合辑总览应有直接选择地点的按钮')
  assert.equal(nodes(renderTimeline()).find(node => node.attr?.bindinput === 'onCollectionPlaceSearchInput'), undefined)
  dispatch(timeline, placesButton)
  const oldLocationInput = boundNode(renderTimeline(), 'onCollectionPlaceSearchInput', 'bindinput')
  dispatch(timeline, category('tags'))
  assert.equal(nodes(renderTimeline()).filter(node => node.attr?.bindtap === 'onTapCollectionTag' && !node.attr['data-media-filter']).length, 3)
  dispatch(timeline, category('places'))
  assert.deepEqual(categoryOn(), ['places'])
  assert.equal(nodes(renderTimeline()).filter(node => node.attr?.bindtap === 'onTapCollectionTag').length, 0)
  dispatch(timeline, oldLocationInput, 'bindinput', { value: '旧地点词' })
  assert.equal(boundNode(renderTimeline(), 'onCollectionPlaceSearchInput', 'bindinput').attr.value, '')
  assert.match(category('places').attr.class, /\bis-on\b/)
  dispatch(timeline, oldTag)
  assert.equal(timeline.data.viewMode, 'collections')
  assert.equal(collectionReads, readBefore)
  dispatch(timeline, boundNode(renderTimeline(), 'onCollectionPlaceSearchInput', 'bindinput'), 'bindinput', { value: originalPlace.name })
  assert.equal(nodes(renderTimeline()).filter(node => node.attr?.bindtap === 'onTapCollectionPlace' && !node.attr['data-media-filter']).length, 1)
  await openGroup(fixture, collectionPlaceEntry(renderTimeline()), true)
  assert.equal(filters.at(-1).locationKey, placeKey)
  assert.equal(filters.at(-1).mediaFilter, 'image')
  const page = await fixture.openDetail(targetId, { mediaFilter: 'image', locationKey: placeKey })
  assert.deepEqual(detailReads, [targetId])
  page.onUnload()
  await timeline.onShow()
  assert.equal(timeline.data.albumViewer?.photo.id, targetId)
  dispatch(timeline, boundNode(renderTimeline(), 'onCloseAlbumViewer'))
  dispatch(timeline, boundNode(renderTimeline(), 'onReturnToCollections'))
  await tick()
  assert.deepEqual(categoryOn(), ['places'])
  assert.equal(boundNode(renderTimeline(), 'onCollectionPlaceSearchInput', 'bindinput').attr.value, originalPlace.name)

  fail = true
  await timeline.onPullDownRefresh()
  assert.match(text(renderTimeline()), /合成合辑读取失败/)
  assert.ok(collectionPlaceEntry(renderTimeline()))
  fail = false
  dispatch(timeline, boundNode(renderTimeline(), 'onRetrySecondary'))
  await tick()
  assert.match(category('places').attr.class, /\bis-on\b/)
  assert.equal(boundNode(renderTimeline(), 'onCollectionPlaceSearchInput', 'bindinput').attr.value, originalPlace.name)
  const finalReads = collectionReads
  dispatch(timeline, category('tags'))
  assert.deepEqual(categoryOn(), ['tags'])
  dispatch(timeline, category('places'))
  assert.deepEqual(categoryOn(), ['places'])
  assert.equal(boundNode(renderTimeline(), 'onCollectionPlaceSearchInput', 'bindinput').attr.value, originalPlace.name)
  assert.equal(collectionReads, finalReads)
})

test('第387轮 相邻地点合辑只切换地点，失败重试及原文回程保留范围', async t => {
  const places = [
    { key: placeKey, name: '合成书店', address: '东门', count: 1 },
    { key: '31,122', name: '合成书店', address: '西门', count: 1 },
    { key: '32,123', name: '其他地点', count: 1 },
  ]
  const setup = async () => {
    const fixture = openCollectionOverview(async () => ({ ...collectionOverviewFixture, places }))
    const { timeline, rows, renderTimeline, tick } = fixture
    t.after(() => timeline.onUnload())
    rows[0].authorRole = 'B'
    const viewport = modelMomentsViewport(fixture, () => null)
    const tap = (action, match = () => true) => dispatch(timeline, nodes(renderTimeline())
      .find(node => node.attr?.bindtap === action && match(node.attr)))
    const input = (action, value) => dispatch(timeline, boundNode(renderTimeline(), action, 'bindinput'), 'bindinput', { value })
    const open = key => tap('onTapCollectionPlace', attr => attr['data-location-key'] === key && !attr['data-media-filter'])
    const setScope = async () => {
      await fixture.pickMonth(testMonth)
      await tap('onPickTimelineAuthor', attr => attr['data-author'] === 'partner')
    }
    await fixture.open()
    await selectCollectionCategory(fixture, 'places')
    input('onCollectionPlaceSearchInput', '合成书店')
    viewport.move(450)
    await open(placeKey)
    await tick()
    await setScope()
    return { ...fixture, viewport, tap, input, open, setScope }
  }
  const former = await setup()
  const beforeFormer = former.filters.length
  await former.tap('onReturnToCollections')
  await former.tick()
  await former.open('31,122')
  await former.tick()
  assert.equal(former.timeline.data.dateMonth, 0)
  assert.equal(former.timeline.data.authorFilter, '')
  await former.setScope()
  assert.equal(former.filters.length - beforeFormer, 3)
  assert.ok(former.card(otherId))

  const current = await setup()
  const { timeline, card, renderTimeline, filters, viewport, input, tap, tick } = current
  input('onSearchInput', '尚未提交')
  const step = offset => nodes(renderTimeline()).find(node => node.attr?.bindtap === 'onStepCollectionPlace' &&
    node.attr['data-place-offset'] === offset)
  const next = step(1)
  t.diagnostic(`既有动线需返回、打开、选择月份和作者共 4 次操作，列表读取 3 次；原列表直达入口 ${Number(Boolean(next))} 个`)
  assert.ok(next, '筛选后的东门合辑可直接切到西门')
  assert.match(text(next), /西门/)
  assert.equal(step(-1), undefined)
  const before = filters.length
  const failure = await current.holdList()
  const switchRead = dispatch(timeline, next)
  await tick()
  failure.reject(new Error('合成西门首读失败'))
  await switchRead
  assert.match(text(renderTimeline()), /合成西门首读失败/)
  assert.equal(filters.length - before, 1)
  await dispatch(timeline, next)
  assert.equal(filters.length - before, 1)
  const retry = boundNode(renderTimeline(), 'onRetry')
  await dispatch(timeline, retry)
  const scope = { locationKey: '31,122', year: 2024, month: 7, authorFilter: 'partner' }
  for (const query of filters.slice(before)) {
    assert.deepEqual(Object.fromEntries(Object.keys(scope).map(key => [key, query[key]])), scope)
  }
  assert.equal(filters.length - before, 2)
  assert.ok(card(otherId))
  assert.equal(card(targetId), undefined)
  assert.equal(step(1), undefined, '不越过总览的地点查找范围')
  assert.match(text(step(-1)), /东门/)
  const detail = await current.openDetail(otherId, scope)
  detail.onUnload()
  await timeline.onShow()
  assert.ok(card(otherId))
  assert.match(text(step(-1)), /东门/)
  assert.equal(timeline.data.searchKeyword, '尚未提交')
  viewport.move(75)
  await tap('onReturnToCollections')
  await tick()
  assert.equal(boundNode(renderTimeline(), 'onCollectionPlaceSearchInput', 'bindinput').attr.value, '合成书店')
  assert.equal(viewport.scrolls.at(-1), 450)
  assert.equal(viewport.offset(), 450)
  t.diagnostic('一步切换读 1 次；首读失败后还在西门，重试读 1 次；原文返回保留月份、作者和草稿，返回总览恢复合成位置 450 px')
})

test('第387轮独立缺陷 地点合辑换词后旧清空和旧结果行失效', async t => {
  const fixture = openCollectionOverview(async () => collectionOverviewFixture)
  const { timeline, renderTimeline, filters, tick } = fixture
  t.after(() => timeline.onUnload())
  await fixture.open()
  await selectCollectionCategory(fixture, 'places')
  const search = value => dispatch(timeline, boundNode(renderTimeline(), 'onCollectionPlaceSearchInput', 'bindinput'),
    'bindinput', { value })
  const currentRow = key => nodes(renderTimeline()).find(node => node.attr?.bindtap === 'onTapCollectionPlace' &&
    node.attr['data-location-key'] === key && !node.attr['data-media-filter'])
  search(originalPlace.name)
  const oldClear = boundNode(renderTimeline(), 'onClearCollectionPlaceSearch')
  const oldRow = currentRow(placeKey)
  assert.ok(oldRow)
  search(otherPlace.name)
  dispatch(timeline, oldClear)
  const queryAfterOldClear = boundNode(renderTimeline(), 'onCollectionPlaceSearchInput', 'bindinput').attr.value
  search(otherPlace.name)
  const before = filters.length
  dispatch(timeline, oldRow)
  await tick()
  t.diagnostic(`旧清空写入 ${Number(queryAfterOldClear !== otherPlace.name)} 次；旧地点行读取 ${filters.length - before} 次`)
  assert.deepEqual([queryAfterOldClear, filters.length - before], [otherPlace.name, 0])
  dispatch(timeline, boundNode(renderTimeline(), 'onClearCollectionPlaceSearch'))
  assert.equal(boundNode(renderTimeline(), 'onCollectionPlaceSearchInput', 'bindinput').attr.value, '')
  search(otherPlace.name)
  dispatch(timeline, currentRow('31,122'))
  await tick()
  assert.equal(filters.length, before + 1)
  assert.equal(filters.at(-1).locationKey, '31,122')
})

test('第245轮 通过地点合辑地址找到同名站并保留返回筛选', async t => {
  const places = [
    ...collectionOverviewFixture.places,
    ...Array.from({ length: 9 }, (_, index) => ({ key: `${index},100`,
      name: index === 0 ? '共创书店咖啡' : index === 8 ? '共创书店' : `合成地点 ${index + 1}`,
      address: index === 0 ? '书店路 7 号北侧' : index === 8 ? '书店路 7 号' : '', count: 1,
    })),
    { key: '33,124', name: '合成公园', address: '北门 TOWER', count: 1 },
    { key: '34,125', name: '合成公园', address: '南门 Garden', count: 1 },
  ]
  const target = places.at(-1)
  let collectionReads = 0
  const fixture = openCollectionOverview(async () => {
    collectionReads++
    return { ...collectionOverviewFixture, places }
  })
  const { timeline, renderTimeline, rows, filters, card, tick } = fixture
  t.after(() => timeline.onUnload())
  const targetMoment = { ...rows[0], id: 'garden-memory', locationKey: target.key }
  rows.push(targetMoment)
  const listRows = () => nodes(renderTimeline()).filter(node => node.attr?.class === 'place-row')
  await fixture.open()
  await selectCollectionCategory(fixture, 'places')
  const initial = listRows()
  assert.equal(initial.length, 14)
  assert.equal(initial.findIndex(node => text(node).includes(target.address)) + 1, 14)
  const beforeFilter = filters.length
  const search = value => dispatch(timeline, boundNode(renderTimeline(), 'onCollectionPlaceSearchInput', 'bindinput'), 'bindinput', { value })
  const isTarget = node => node.attr?.['data-location-key'] === target.key
  search('合成公园')
  assert.equal(listRows().length, 2)
  search('  GARDEN  ')
  assert.equal(listRows().length, 1)
  assert.match(text(listRows()[0]), /南门 Garden/)
  assert.equal(listRows()[0].attr.id, initial.at(-1).attr.id)
  assert.equal(collectionReads, 1)
  assert.equal(filters.length, beforeFilter)
  const viewport = modelMomentsViewport(fixture, (selector, _all, offset) => {
    const index = listRows().findIndex(node => `#${node.attr.id}` === selector)
    return index < 0 ? null : { top: 720 + index * 120 - offset }
  })
  viewport.move(700)
  await openGroup(fixture, nodes(listRows()[0]).find(isTarget), true)
  assert.equal(filters.length, beforeFilter + 2)
  assert.equal(filters.at(-1).locationKey, target.key)
  assert.equal(filters.at(-1).mediaFilter, 'image')
  assert.ok(card(targetMoment.id))
  viewport.move(180)
  dispatch(timeline, boundNode(renderTimeline(), 'onReturnToCollections'))
  await tick()
  assert.equal(viewport.offset(), 700)
  assert.equal(listRows().length, 1)
  assert.match(text(listRows()[0]), /南门 Garden/)
  search('合成公园')
  const openMatches = listRows().map(row => nodes(row).find(node => node.attr?.bindtap === 'onTapCollectionPlace'))
  assert.equal(openMatches.length, 2)
  assert.deepEqual(openMatches.map(match => match.attr['data-location-key']), ['33,124', '34,125'])
  for (const query of ['  共创书店  ', '书店路 7 号']) {
    search(query)
    const keys = listRows().map(row => nodes(row).find(node => node.attr?.bindtap === 'onTapCollectionPlace').attr['data-location-key'])
    assert.equal(keys.length, 2)
    assert.deepEqual(keys, ['8,100', '0,100'])
    t.diagnostic(`第273轮 ${query.trim()} 完全命中在第 ${keys.indexOf('8,100') + 1} 位`)
  }
  const readsAfterReturn = collectionReads
  search('没有匹配的地址')
  assert.equal(listRows().length, 0)
  assert.match(text(findByClass(renderTimeline(), 'collection-place-no-match')), /没有匹配的地点/)
  dispatch(timeline, boundNode(renderTimeline(), 'onClearCollectionPlaceSearch'))
  assert.equal(listRows().length, 14)
  assert.equal(collectionReads, readsAfterReturn)
})

test('第251轮 地点合辑长列表可从末尾回到搜索并保留当前结果', async t => {
  const places = Array.from({ length: 14 }, (_, index) => ({
    key: `${index},120`, name: `合成公园 ${index + 1}`, address: index === 13 ? '西门路' : '东门路', count: 1,
  }))
  let collectionReads = 0
  const fixture = openCollectionOverview(async () => {
    collectionReads++
    return { tags: [], places, timelineVersion: 1 }
  })
  const { timeline, renderTimeline, filters } = fixture
  t.after(() => timeline.onUnload())
  await fixture.open()
  await selectCollectionCategory(fixture, 'places')
  const rows = () => nodes(renderTimeline()).filter(node => node.attr?.class === 'place-row')
  const returnButtons = () => nodes(renderTimeline()).filter(node => node.attr?.['data-section'] === 'place-search')
  const search = value => dispatch(timeline, boundNode(renderTimeline(), 'onCollectionPlaceSearchInput', 'bindinput'), 'bindinput', { value })
  search('公园')
  assert.equal(rows().length, 14)
  const beforeReads = [collectionReads, filters.length]
  t.diagnostic(`14 个匹配地点的页尾返回搜索入口数：${returnButtons().length}`)
  assert.equal(returnButtons().length, 1)
  const rendered = nodes(renderTimeline())
  const button = rendered.find(node => node.attr?.['data-section'] === 'place-search')
  assert.equal(button.tag, 'wx-button')
  assert.ok(rendered.indexOf(button) > rendered.findIndex(node => node.attr?.id === rows().at(-1).attr.id))
  const calls = []
  fixture.wx.pageScrollTo = ({ selector, duration }) => calls.push({ selector, duration })
  dispatch(timeline, button)
  const input = boundNode(renderTimeline(), 'onCollectionPlaceSearchInput', 'bindinput')
  assert.deepEqual(calls, [{ selector: '#collection-place-search', duration: 0 }])
  const target = nodes(renderTimeline()).find(node => `#${node.attr?.id}` === calls[0].selector)
  assert.ok(nodes(target).some(node => node.attr?.bindinput === input.attr.bindinput))
  assert.equal(input.attr.value, '公园')
  assert.equal(rows().length, 14)
  search('西门路')
  assert.equal(rows().length, 1)
  assert.match(text(rows()[0]), /西门路/)
  assert.equal(returnButtons().length, 0)
  dispatch(timeline, button)
  assert.equal(calls.length, 1)
  search('未匹配')
  assert.equal(rows().length, 0)
  assert.equal(returnButtons().length, 0)
  dispatch(timeline, boundNode(renderTimeline(), 'onClearCollectionPlaceSearch'))
  assert.equal(rows().length, 14)
  assert.equal(returnButtons().length, 1)
  const [beforeHide] = returnButtons()
  timeline.onHide()
  dispatch(timeline, beforeHide)
  assert.equal(calls.length, 1)
  assert.deepEqual([collectionReads, filters.length], beforeReads)
})

test('第295轮 同名地点合辑打开后保留正确地址', async t => {
  const groups = collectionOverviewFixture.places.map(group => ({ ...group }))
  Object.assign(groups[0], { name: '合成湿地', address: '滨江区东门' })
  Object.assign(groups[1], { name: '合成湿地', address: '滨江区西门' })
  const fixture = openCollectionOverview(async () => ({ ...collectionOverviewFixture, places: groups }))
  const { timeline, renderTimeline, filters, tick } = fixture
  t.after(() => timeline.onUnload())
  await fixture.open()
  await selectCollectionCategory(fixture, 'places')
  const results = []
  for (const [handler, group, photos] of [
    ['onTapCollectionPlace', groups[0], false],
    ['onTapCollectionPlace', groups[0], true],
    ['onTapCollectionPlace', groups[1], false],
    ['onTapCollectionPlace', groups[1], true],
    ['onTapCollectionPlace', groups[2], false],
  ]) {
    const entry = nodes(renderTimeline()).find(node => node.attr?.bindtap === handler &&
      node.attr['data-location-key'] === group.key)
    assert.ok(entry)
    const before = filters.length
    await openGroup(fixture, entry, photos)
    const label = JSON.stringify(findByClass(renderTimeline(), 'timeline-location-filter'))
    results.push(group.address ? label.includes(group.address) : label.includes(group.name))
    assert.equal(filters.length, before + (photos ? 2 : 1))
    assert.equal(filters.at(-1).locationKey, group.key)
    assert.equal(filters.at(-1).mediaFilter, photos ? 'image' : undefined)
    dispatch(timeline, boundNode(renderTimeline(), 'onReturnToCollections'))
    await tick()
  }
  t.diagnostic(`进入同名地点合辑后可按地址辨认 ${results.slice(0, 4).filter(Boolean).length}/4`)
  assert.deepEqual(results, [true, true, true, true, true])
})

test('第242轮 合辑总览一次点开第二组主题或地点', async t => {
  const { tags, places } = collectionOverviewFixture
  for (const [kind, handler, filter, group] of [
    ['tag', 'onTapCollectionTag', 'tag', tags[1]],
    ['place', 'onTapCollectionPlace', 'locationKey', places[1]],
  ]) {
    await t.test(kind, async t => {
      const fixture = openCollectionOverview(async () => collectionOverviewFixture)
      const { timeline, renderTimeline, filters, scrolls, card, tick } = fixture
      t.after(() => timeline.onUnload())
      await fixture.open()
      const datasetKey = kind === 'tag' ? 'data-key' : 'data-location-key'
      const findGroup = (root, action) => nodes(root).find(node => node.attr?.bindtap === action &&
        node.attr[datasetKey] === group.key && !node.attr['data-media-filter'])
      if (kind === 'place') await selectCollectionCategory(fixture, 'places')
      const tree = renderTimeline()
      const uniqueEntry = () => {
        const matches = nodes(renderTimeline()).filter(node => node.attr?.bindtap === handler && node.attr[datasetKey] === group.key)
        assert.equal(matches.length, 1)
        return matches[0]
      }
      const listEntry = findGroup(tree, handler)
      assert.ok(listEntry)
      assert.equal(findByClass(tree, 'collection-feature'), undefined)
      const openGroup = async entry => {
        const start = filters.length
        dispatch(timeline, entry)
        await tick()
        assert.equal(filters.length, start + 1)
        assert.equal(filters.at(-1)[filter], group.key)
        assert.equal(filters.at(-1).mediaFilter, undefined)
        assert.ok(card(otherId))
        assert.equal(card(targetId), undefined)
      }
      await openGroup(listEntry)
      dispatch(timeline, boundNode(renderTimeline(), 'onReturnToCollections'))
      await tick()

      const shortcut = uniqueEntry()
      assert.equal(shortcut.tag, 'wx-button')
      assert.ok(text(shortcut).includes(group.label || group.name))
      const before = scrolls.length
      await openGroup(shortcut)
      assert.equal(scrolls.length, before)
      dispatch(timeline, boundNode(renderTimeline(), 'onReturnToCollections'))
      await tick()
      assert.ok(uniqueEntry())
      const reads = filters.length
      dispatch(timeline, shortcut)
      assert.equal(timeline.data.viewMode, 'collections')
      assert.equal(filters.length, reads)
    })
  }
})

test('主题与地点分别显示唯一分组，老数据和有日期的分组均可打开与返回', async t => {
  const { tags, places } = collectionOverviewFixture
  for (const dated of [false, true]) {
    for (const [kind, group, expectedId] of [['tags', tags[0], targetId], ['places', places[0], targetId]]) {
      const lists = Object.fromEntries(['tags', 'places'].map(section => [section,
        collectionOverviewFixture[section].map((item, index) => ({
          ...item, ...(dated ? { latestDate: index === 0 ? '2024-07-23' : '2024-07-17' } : {}),
        })),
      ]))
      const reads = []
      const fixture = openCollectionOverview(async version => {
        reads.push(version)
        return { ...collectionOverviewFixture, ...lists }
      })
      const { timeline, renderTimeline, filters, card, tick } = fixture
      t.after(() => timeline.onUnload())
      await fixture.open()
      if (kind === 'places') await selectCollectionCategory(fixture, kind)
      const handler = kind === 'tags' ? 'onTapCollectionTag' : 'onTapCollectionPlace'
      const opposite = kind === 'tags' ? 'onTapCollectionPlace' : 'onTapCollectionTag'
      const assertGroups = () => {
        const all = nodes(renderTimeline())
        assert.ok(!all.some(node => node.attr?.bindtap === opposite))
        const rows = all.filter(node => node.attr?.bindtap === handler)
        assert.deepEqual(rows.map(node => node.attr['data-collection-id']).sort(),
          [0, 1, 2].map(index => 'collection-' + (kind === 'tags' ? 'tag' : 'place') + '-' + index))
        const entry = rows.find(node => node.attr[kind === 'tags' ? 'data-key' : 'data-location-key'] === group.key)
        if (dated) assert.match(text(entry), /2024-07-23/)
        return entry
      }
      const entry = assertGroups()
      assert.equal(entry.tag, 'wx-button')
      assert.ok(text(entry).includes(group.label || group.name))
      const before = filters.length
      dispatch(timeline, entry)
      await tick()
      assert.equal(filters.length, before + 1)
      assert.equal(filters.at(-1)[kind === 'tags' ? 'tag' : 'locationKey'], group.key)
      assert.ok(card(expectedId))
      dispatch(timeline, boundNode(renderTimeline(), 'onReturnToCollections'))
      await tick()
      assert.equal(timeline.data.viewMode, 'collections')
      assert.equal(collectionCategory(renderTimeline(), kind).attr.ariaPressed, true)
      assertGroups()
      assert.ok(reads.length <= 2, '返回只允许一次版本校验')
    }
  }
})

test('第229轮 从唯一分组入口打开组内照片', async t => {
  for (const kind of ['tag', 'place']) {
    const fixture = openCollectionOverview(async () => collectionOverviewFixture)
    const { timeline, renderTimeline, filters, scrolls, card, rows, tick } = fixture
    t.after(() => timeline.onUnload())
    rows[0].images = ['https://example.test/synthetic-july.jpg']
    await fixture.open()
    if (kind === 'place') await selectCollectionCategory(fixture, 'places')
    const entry = () => boundNode(renderTimeline(), kind === 'tag' ? 'onTapCollectionTag' : 'onTapCollectionPlace')
    const before = filters.length
    await openGroup(fixture, entry(), true)
    assert.equal(filters.length, before + 2)
    assert.equal(filters.at(-1).mediaFilter, 'image')
    const [filter, key] = kind === 'tag' ? ['tag', collectionOverviewFixture.tags[0].key] : ['locationKey', placeKey]
    assert.equal(filters.at(-1)[filter], key)
    assert.ok(card(targetId))
    assert.equal(card(otherId), undefined)
    assert.equal(scrolls.some(call => call.selector), false)
    dispatch(timeline, boundNode(renderTimeline(), 'onReturnToCollections'))
    await tick()
    assert.ok(entry())
  }
})

for (const kind of ['tag', 'place']) {
  test(`第285轮 ${kind} 合辑打开后可在页头切换照片并保留月份和草稿`, async t => {
    const fixture = placeFixture({ readCollections: async () => collectionOverviewFixture })
    const { timeline, renderTimeline, filters, rows, card, tick } = fixture
    t.after(() => timeline.onUnload())
    rows[0].images = ['https://fixture.invalid/collection-photo.jpg']
    await timeline.onShow()
    collectionTab(fixture)
    await tick()
    if (kind === 'place') await selectCollectionCategory(fixture, 'places')
    dispatch(timeline, boundNode(renderTimeline(), kind === 'tag' ? 'onTapCollectionTag' : 'onTapCollectionPlace'))
    await tick()
    assert.ok(card(targetId))
    assert.ok(card(otherId))

    let tree = renderTimeline()
    const picker = boundNode(tree, 'onPickPlaceMonth', 'bindchange')
    dispatch(timeline, picker, 'bindchange', { value: testMonth })
    await tick()
    dispatch(timeline, boundNode(renderTimeline(), 'onSearchInput', 'bindinput'), 'bindinput', { value: '尚未提交' })
    tree = renderTimeline()
    const allNodes = nodes(tree)
    const photo = boundNode(tree, 'onTogglePhotos')
    const search = findByClass(tree, 'search-bar')
    const back = boundNode(tree, 'onReturnToCollections')
    const returnRow = allNodes.find(node => node.children?.includes(back))
    const nextToReturn = returnRow.children.includes(photo)
    const beforeSearch = allNodes.indexOf(photo) < allNodes.indexOf(search)
    assert.equal(allNodes.filter(node => node.attr?.bindtap === 'onTogglePhotos').length, 1)
    assert.equal(photo.attr.class.split(/\s+/).includes('is-on'), false)

    const before = filters.length
    dispatch(timeline, photo)
    await tick()
    assert.equal(filters.length, before + 1)
    assert.equal(filters.at(-1).mediaFilter, 'image')
    assert.equal(filters.at(-1)[kind === 'tag' ? 'tag' : 'locationKey'], kind === 'tag' ? 'daily' : placeKey)
    assert.equal(filters.at(-1).year, 2024)
    assert.equal(filters.at(-1).month, 7)
    assert.equal(timeline.data.searchKeyword, '尚未提交')
    assert.ok(card(targetId))
    assert.equal(card(otherId), undefined)

    const active = boundNode(renderTimeline(), 'onTogglePhotos')
    assert.equal(active.attr.class.split(/\s+/).includes('is-on'), true)
    dispatch(timeline, active)
    await tick()
    assert.equal(filters.length, before + 2)
    assert.ok(card(otherId))
    assert.equal(timeline.data.searchKeyword, '尚未提交')
    dispatch(timeline, boundNode(renderTimeline(), 'onReturnToCollections'))
    await tick()
    assert.equal(timeline.data.viewMode, 'collections')
    t.diagnostic(`页头返回旁 ${Number(nextToReturn)} 个照片开关，搜索前 ${Number(beforeSearch)} 个；切换前后 2 → 1 → 2 条，每次切换读取 1 次`)
    assert.ok(nextToReturn && beforeSearch, '照片开关应在搜索框之前、返回合辑旁边')
  })
}

test('第234轮 主题合辑可按月找纯文字回忆，保留所有内容类型', async t => {
  const tag = { key: 'daily', label: '合成日常', count: 3 }
  const fixture = placeFixture({ extraCard: true, readCollections: async () => ({ tags: [tag], places: [] }) })
  const { timeline, renderTimeline, rows, card, filters, navigations, tick } = fixture
  t.after(() => timeline.onUnload())
  rows[1].momentDate = '2024-08-20'
  rows[1].images = ['https://fixture.invalid/august.jpg']
  rows[2].momentDate = '2024-09-17'
  const picker = () => nodes(renderTimeline()).find(node => node.attr?.bindchange === 'onPickPlaceMonth')
  const visibleIds = () => rows.filter(row => card(row.id)).map(row => row.id)
  const pick = (node, value) => dispatch(timeline, node, 'bindchange', { value })
  const openAlbum = async () => {
    collectionTab(fixture)
    await tick()
    dispatch(timeline, boundNode(renderTimeline(), 'onTapCollectionTag'))
    await tick()
  }

  await timeline.onShow()
  assert.ok(picker(), '默认时间线也可直接选月')
  await openAlbum()
  const albumPicker = picker()
  const initialIds = visibleIds()
  assert.deepEqual(initialIds, rows.map(row => row.id))
  t.diagnostic(`全类型主题合辑的月份入口：${Number(Boolean(albumPicker))} 个；筛选前可见 ${initialIds.length} 条`)
  if (!albumPicker) {
    dispatch(timeline, boundNode(renderTimeline(), 'onTogglePhotos'))
    await tick()
    t.diagnostic(`旧动线开启照片后可见 ${visibleIds().length} 条，七月纯文字目标可见：${Number(Boolean(card(targetId)))}`)
  }
  assert.ok(albumPicker, '全类型主题合辑应可直接选月')
  const before = filters.length
  await pick(albumPicker, testMonth)
  assert.equal(filters.length, before + 1)
  const { cursor, limit, skip, ...monthFilters } = filters.at(-1)
  const detailFilters = { tag: tag.key, year: 2024, month: 7 }
  assert.deepEqual(JSON.parse(JSON.stringify(monthFilters)), detailFilters)
  assert.deepEqual(visibleIds(), [targetId])
  t.diagnostic(`选择七月后可见 ${visibleIds().length} 条；新增列表读取 ${filters.length - before} 次`)
  dispatch(timeline, card(targetId))
  const detail = new URL(navigations.at(-1).url, 'https://local.test')
  assert.equal(detail.searchParams.get('id'), targetId)
  assert.deepEqual(JSON.parse(detail.searchParams.get('filters')), detailFilters)

  const stepMonth = direction => nodes(renderTimeline()).find(node => node.attr?.bindtap === 'onStepTimelineMonth' &&
    node.attr['data-month-offset'] === direction)
  const beforeStepping = filters.length
  const previous = stepMonth(-1)
  assert.equal(previous.attr.ariaLabel, '查看上个月的回忆')
  await dispatch(timeline, previous)
  await tick()
  assert.deepEqual(visibleIds(), [])
  assert.match(text(renderTimeline()), /没有符合条件的回忆/)
  assert.equal(picker().attr.value, '2024-06')
  await dispatch(timeline, previous)
  await tick()
  assert.equal(filters.length, beforeStepping + 1, '旧入口不会再次切月')
  await dispatch(timeline, stepMonth(1))
  await tick()
  assert.deepEqual(visibleIds(), [targetId])
  assert.equal(filters.length, beforeStepping + 2)
  assert.deepEqual([filters.at(-1).tag, filters.at(-1).year, filters.at(-1).month, filters.at(-1).mediaFilter],
    [tag.key, 2024, 7, undefined])
  dispatch(timeline, boundNode(renderTimeline(), 'onClearPlaceMonth'))
  await tick()
  const { tag: activeTag, month, year, mediaFilter } = filters.at(-1)
  assert.deepEqual([activeTag, month, year, mediaFilter], [tag.key, undefined, undefined, undefined])
  assert.deepEqual(visibleIds(), initialIds)

  const stalePicker = picker()
  dispatch(timeline, boundNode(renderTimeline(), 'onReturnToCollections'))
  await tick()
  assert.ok(boundNode(renderTimeline(), 'onTapCollectionTag'))
  await openAlbum()
  const reopened = filters.length
  await pick(stalePicker, testMonth)
  assert.equal(filters.length, reopened)
  assert.deepEqual(visibleIds(), initialIds)

  const oldTagPicker = picker()
  const travel = nodes(renderTimeline()).find(node => node.attr?.bindtap === 'onPickFilter' && node.attr['data-key'] === 'travel')
  dispatch(timeline, travel)
  await tick()
  assert.ok(picker())
  const switched = filters.length
  await pick(oldTagPicker, testMonth)
  assert.equal(filters.length, switched)
  assert.equal(filters.at(-1).tag, 'travel')
  assert.equal(filters.at(-1).month, undefined)
})

test('第212轮 合辑主入口使用原生按钮，同名地点按地址区分并按地点键打开', async () => {
  const { tags, places, timelineVersion } = collectionOverviewFixture
  const sharedName = '合成同名站'
  const addresses = ['合成东区长街 12 号', '合成西区河岸 34 号']
  const snapshot = {
    tags, timelineVersion,
    places: places.map((place, index) => index < addresses.length
      ? { ...place, name: sharedName, address: addresses[index] }
      : place),
  }
  for (const [handler, index, photos, expectedId] of [
    ['onTapCollectionTag', 0, false, targetId],
    ['onTapCollectionPlace', 0, false, targetId],
    ['onTapCollectionPlace', 1, false, otherId],
    ['onTapCollectionPlace', 1, true, otherId],
  ]) {
    const fixture = openCollectionOverview(async () => snapshot)
    const { timeline, renderTimeline, filters, card, tick } = fixture
    await fixture.open()
    const isPlace = handler === 'onTapCollectionPlace'
    if (isPlace) await selectCollectionCategory(fixture, 'places')
    const tree = renderTimeline()
    const actions = nodes(tree).filter(node => node.attr?.bindtap === handler)
    const action = actions[index]
    assert.equal(action.tag, 'wx-button')
    assert.deepEqual(tapBindings(action), [['bindtap', handler]])
    assert.equal(nodes(action).filter(node => tapBindings(node).length > 0).length, 1)
    if (isPlace) {
      assert.deepEqual(actions.slice(0, 2).map(node => node.attr.ariaLabel), addresses.map(address =>
        `打开地点合辑：${sharedName}，${address}`))
      if (!photos) assert.equal(text(findByClass(action, 'place-row__address')), addresses[index])
    } else {
      assert.equal(action.attr.ariaLabel, `打开主题合辑：${tags[0].label}`)
    }
    const before = filters.length
    await openGroup(fixture, action, photos)
    assert.equal(filters.length, before + (photos ? 2 : 1))
    assert.equal(timeline.data.viewMode, 'timeline')
    assert.equal(filters.at(-1).tag, isPlace ? undefined : tags[index].key)
    assert.equal(filters.at(-1).locationKey, isPlace ? places[index].key : undefined)
    assert.equal(filters.at(-1).mediaFilter, photos ? 'image' : undefined)
    assert.ok(card(expectedId))
    if (isPlace) assert.equal(card(index === 0 ? otherId : targetId), undefined)
    timeline.onUnload()
  }
})

test('第200轮 主题和地点各自直达，地点进入后仍可打开照片', async t => {
  let reads = 0
  const fixture = openCollectionOverview(async () => { reads++; return collectionOverviewFixture })
  const { timeline, renderTimeline, filters, card } = fixture
  t.after(() => timeline.onUnload())
  await fixture.open()
  const normal = renderTimeline()
  const topics = () => nodes(renderTimeline()).filter(node => node.attr?.bindtap === 'onTapCollectionTag')
  assert.equal(topics().length, 3)
  assert.equal(collectionCategory(normal, 'tags').attr.ariaPressed, true)
  assert.equal(collectionCategory(normal, 'all'), undefined)
  assert.equal(nodes(normal).find(node => node.attr?.bindinput === 'onCollectionTagSearchInput'), undefined)
  assert.equal(nodes(normal).find(node => node.attr?.bindinput === 'onCollectionPlaceSearchInput'), undefined)
  assert.equal(collectionPlaceEntry(normal), undefined)
  assert.equal(collectionJumps(normal).length, 0)
  const before = filters.length
  await selectCollectionCategory(fixture, 'places')
  const locations = renderTimeline()
  assert.ok(boundNode(locations, 'onCollectionPlaceSearchInput', 'bindinput'))
  assert.equal(topics().length, 0)
  assert.equal(collectionCategory(locations, 'places').attr.ariaPressed, true)
  await selectCollectionCategory(fixture, 'tags')
  assert.equal(topics().length, 3)
  await selectCollectionCategory(fixture, 'places')
  assert.equal(reads, 1)
  assert.equal(filters.length, before)
  await openGroup(fixture, collectionPlaceEntry(renderTimeline()), true)
  assert.equal(filters.length, before + 2)
  assert.equal(filters.at(-1).locationKey, placeKey)
  assert.equal(filters.at(-1).mediaFilter, 'image')
  assert.ok(card(targetId))
})

test('第200轮 单组和空合辑分别保留入口与空态', async t => {
  const { tags, places, timelineVersion } = collectionOverviewFixture
  for (const snapshot of [{ tags, places: [] }, { tags: [], places }, { tags: [], places: [] }]) {
    const fixture = openCollectionOverview(async () => ({ ...snapshot, timelineVersion }))
    const { timeline, renderTimeline, filters, tick } = fixture
    t.after(() => timeline.onUnload())
    await fixture.open()
    const empty = () => nodes(renderTimeline()).filter(node => node.tag === 'wx-empty-state' && node.attr.illustration === 'book').map(node => node.attr.title)
    assert.deepEqual(empty(), snapshot.tags.length ? [] : ['还没有主题合辑'])
    if (snapshot.tags.length) {
      dispatch(timeline, boundNode(renderTimeline(), 'onTapCollectionTag'))
      await tick()
      assert.equal(filters.at(-1).tag, 'daily')
      dispatch(timeline, boundNode(renderTimeline(), 'onReturnToCollections'))
      await tick()
    }
    await selectCollectionCategory(fixture, 'places')
    assert.deepEqual(empty(), snapshot.places.length ? [] : ['还没有地点合辑'])
    if (snapshot.places.length) {
      await openGroup(fixture, collectionPlaceEntry(renderTimeline()), true)
      assert.equal(filters.at(-1).locationKey, placeKey)
      assert.equal(filters.at(-1).mediaFilter, 'image')
    }
  }
})

test('第200轮 弱网初读无空跳转，更新中及失败后可切换缓存分类', async t => {
  const reads = []
  const fixture = openCollectionOverview(() => new Promise((resolve, reject) => reads.push({ resolve, reject })))
  const { timeline, renderTimeline, filters, tick } = fixture
  t.after(() => timeline.onUnload())
  await fixture.open()
  assert.equal(reads.length, 1)
  assert.equal(collectionCategory(renderTimeline(), 'places'), undefined)
  assert.match(text(renderTimeline()), /加载合辑…/)
  reads[0].resolve(collectionOverviewFixture)
  await tick()

  const before = filters.length
  const refreshing = timeline.onPullDownRefresh()
  assert.equal(reads.length, 2)
  assert.match(text(renderTimeline()), /当前显示上次加载的内容/)
  await selectCollectionCategory(fixture, 'places')
  assert.ok(collectionPlaceEntry(renderTimeline()))
  await selectCollectionCategory(fixture, 'tags')
  assert.ok(boundNode(renderTimeline(), 'onTapCollectionTag'))
  reads[1].reject(new Error('合成弱网'))
  await refreshing
  assert.match(text(boundNode(renderTimeline(), 'onRetrySecondary')), /当前显示上次加载的合辑/)
  await selectCollectionCategory(fixture, 'places')
  assert.ok(collectionPlaceEntry(renderTimeline()))
  await selectCollectionCategory(fixture, 'tags')
  assert.ok(boundNode(renderTimeline(), 'onTapCollectionTag'))
  assert.equal(reads.length, 2)
  assert.equal(filters.length, before)
})

test('第188轮 重开同一主题合辑时，读取期间不能打开已移出的旧回忆', async t => {
  const fixture = placeFixture({
    async readCollections() { return { tags: [{ key: 'daily', label: '合成主题', count: 2 }], places: [] } },
  })
  const { timeline, card, clickCard, renderTimeline, holdList, filters, rows, tick } = fixture
  const enter = () => dispatch(timeline, boundNode(renderTimeline(), 'onTapCollectionTag'))
  await timeline.onShow()
  collectionTab(fixture)
  await tick()
  enter()
  await tick()
  assert.ok(card(targetId))
  collectionTab(fixture)
  rows[0].tag = 'travel'
  const start = filters.length
  const { resume } = await holdList()
  enter()
  await tick()
  const oldRow = Boolean(card(targetId))
  const oldOpened = oldRow ? clickCard(targetId) : 0
  resume()
  await tick()
  const observed = { oldRows: Number(oldRow), oldOpened, albumReads: filters.length - start, currentOpened: clickCard(otherId) }
  t.diagnostic(JSON.stringify(observed))
  assert.equal(card(targetId), undefined)
  assert.equal(filters.at(-1).tag, 'daily')
  assert.deepEqual(observed, { oldRows: 0, oldOpened: 0, albumReads: 1, currentOpened: 1 })
})

for (const moved of [false, true]) {
  test(`第188轮 地点照片合辑逐条看后返回总览，${moved ? '保留手动滚动' : '跟随重排后的原地点'}`, async t => {
    const site = (key, name) => ({ key, name, count: 2 })
    const source = site(placeKey, originalPlace.name)
    const another = site('31,122', otherPlace.name)
    const added = site('32,123', '合成新站')
    let resolveOverview, overviewReads = 0
    const fixture = placeFixture({ extraCard: true, readCollections(version) {
      overviewReads++
      if (version === 1) return new Promise(resolve => { resolveOverview = resolve })
      return Promise.resolve({ tags: [], places: [another, source], timelineVersion: 1 })
    } })
    const { timeline, rows, filters, detailReads, navigations, card, renderTimeline, tick } = fixture
    rows.forEach((row, index) => { row.images = [`https://fixture.invalid/photo-${index}.jpg`] })
    Object.assign(rows[2], { location: otherPlace, locationKey: another.key })
    const renderedPlaces = () => nodes(renderTimeline()).filter(node => node.attr?.bindtap === 'onTapCollectionPlace' &&
      !node.attr['data-media-filter'])
    const top = (index, offset) => 720 + index * 120 - offset
    const viewport = modelMomentsViewport(fixture, (selector, all, offset) => {
      if (all) return [targetId, otherId].flatMap((id, index) => card(id)
        ? [{ dataset: { id }, top: 200 + index * 100 - offset, bottom: 300 + index * 100 - offset }] : [])
      const index = renderedPlaces().findIndex(node => `#${node.attr['data-collection-id']}` === selector)
      return index >= 0 ? { top: top(index, offset) } : null
    })
    const sourceTop = () => top(renderedPlaces().findIndex(node => node.attr['data-location-key'] === placeKey), viewport.offset())
    await timeline.onShow()
    collectionTab(fixture)
    await tick()
    await selectCollectionCategory(fixture, 'places')
    viewport.move(820)
    assert.equal(sourceTop(), 20)
    await openGroup(fixture, collectionPlaceEntry(renderTimeline()), true)
    viewport.move(260)
    assert.equal(card(rows[2].id), undefined)
    const before = filters.length
    const page = await fixture.openDetail(targetId, { mediaFilter: 'image', locationKey: placeKey })
    await fixture.nextDetail(page)
    assert.deepEqual([page.data.navIndex, page.data.navTotal, page.data.nextId], [2, 2, ''])
    page.onUnload()
    await timeline.onShow()
    assert.equal(timeline.data.albumViewer?.photo.id, targetId)
    assert.deepEqual(viewport.scrolls, [260])
    dispatch(timeline, boundNode(renderTimeline(), 'onCloseAlbumViewer'))
    const button = nodes(renderTimeline()).find(node => node.attr?.bindtap === 'onReturnToCollections')
    if (button) dispatch(timeline, button)
    else collectionTab(fixture)
    assert.equal(timeline.data.viewMode, 'collections')
    if (moved) viewport.move(310)
    resolveOverview({ tags: [], places: [added, another, source], timelineVersion: 2 })
    await tick()
    const observed = { inlineBack: Number(Boolean(button)), top: sourceTop(), scrolls: viewport.scrolls,
      albumRereads: filters.length - before, overviewReads, detailReads, detailPages: navigations.length }
    t.diagnostic(JSON.stringify(observed))
    assert.deepEqual(observed, { inlineBack: 1, top: moved ? 650 : 20, scrolls: moved ? [260] : [260, 940],
      albumRereads: 0, overviewReads: 2, detailReads: [targetId, otherId], detailPages: 1 })
  })
}

test('T4:B1 按日期、作者和媒体查找，跨页翻邻条并回到原位', async t => {
  const { loadCloud, post } = require('./verify-map-boundaries.cjs')
  const day = '2024-10-12'
  const keyword = '同一天写下的回忆'
  const audio = [{ fileID: 'https://fixture.invalid/voice.m4a', duration: 5 }]
  const video = ['https://fixture.invalid/video.mp4']
  const photo = ['https://fixture.invalid/photo.jpg']
  const createdAt = Date.parse(`${day}T00:10:00+08:00`)
  const myIds = Array.from({ length: 22 }, (_, i) => `mine-${String(i).padStart(2, '0')}`).reverse()
  const videoIds = Array.from({ length: 21 }, (_, i) => `partner-video-${String(i).padStart(2, '0')}`).reverse()
  const saved = (id, fields) => post(id, 30, 121, {
    momentDate: day, createdAt, content: keyword, images: [], videos: [], voices: [], authorRole: 'A',
    authorOpenid: 'owner', ...fields,
  })
  const cloud = loadCloud([
    ...myIds.map((id, index) => saved(id, { voices: audio, images: index % 2 ? photo : [],
      ...(id === 'mine-00' ? { momentDate: '', createdAt: new Date(createdAt), authorOpenid: undefined } : {}) })),
    saved('partner-voice', { authorRole: 'B', authorOpenid: 'partner', voices: audio }),
    ...videoIds.map(id => saved(id, { authorRole: 'B', authorOpenid: 'partner', videos: video })),
    saved('partner-text', { authorRole: 'B', authorOpenid: 'partner' }),
    saved('my-video', { videos: video }),
    saved('my-cover-only', { videoCover: 'https://fixture.invalid/stale-cover.jpg' }),
    saved('my-live', { livePhotos: [{ cover: photo[0], video: video[0], duration: 3 }] }),
    saved('yesterday', { momentDate: '2024-10-11', voices: audio }),
    saved('next-month', { momentDate: '2024-11-12', voices: audio }),
    saved('foreign', { coupleId: 'another-space', voices: audio }),
    saved('system', { kind: 'system', voices: audio }),
  ], [], { memberB: { openid: 'partner' }, momentOrderVersion: 2, momentTimeVersion: 0, momentQueryVersion: 1 })
  const fixture = placeFixture({ browseCloud: cloud })
  const { timeline, renderTimeline } = fixture
  t.after(() => timeline.onUnload())
  const ids = () => Array.from(timeline.data.rows.filter(row => row.type === 'moment'), row => row.scene.id)
  let header = 200
  const viewport = modelMomentsViewport(fixture, (_selector, _all, offset) => ids().map((id, index) => ({
    dataset: { id }, top: header + index * 100 - offset, bottom: header + (index + 1) * 100 - offset,
  })))
  const pick = (handler, value) => dispatch(timeline, boundNode(renderTimeline(), handler, 'bindchange'), 'bindchange', { value })
  const tapFilter = (handler, key, value) => {
    openTimelineFilters(timeline)
    const node = nodes(renderTimeline()).find(node => node.attr?.bindtap === handler && node.attr[key] === value)
    assert.ok(node)
    return dispatch(timeline, node)
  }
  const author = value => tapFilter('onPickTimelineAuthor', 'data-author', value)
  const media = value => tapFilter('onPickTimelineMedia', 'data-media', value)

  await timeline.onShow()
  await pick('onPickPlaceMonth', '2024-10')
  assert.equal(timeline.data.total, 49)
  await pick('onPickTimelineDay', day)
  assert.equal(timeline.data.total, 48)
  const search = boundNode(renderTimeline(), 'onSearchConfirm', 'bindconfirm')
  dispatch(timeline, search, 'bindconfirm', { value: keyword })
  await fixture.tick()
  await author('partner')
  assert.equal(timeline.data.total, 23)
  assert.deepEqual(ids(), ['partner-voice', ...videoIds.slice(0, 19)])
  await pick('onPickPlaceMonth', '2024-10')
  assert.deepEqual([timeline.data.total, timeline.data.dateDay, timeline.data.authorFilter], [23, '', 'partner'])
  await pick('onPickTimelineDay', day)
  await media('voice')
  assert.deepEqual(ids(), ['partner-voice'])
  await media('video')
  assert.deepEqual(ids(), videoIds.slice(0, 20))
  assert.match(text(fixture.card(videoIds[0])), /视频记录/)
  await dispatch(timeline, boundNode(renderTimeline(), 'onRetryMore'))
  assert.deepEqual(ids(), videoIds)
  const videoScope = { momentDate: day, authorFilter: 'partner', mediaFilter: 'video', keyword }
  const videoDetail = await fixture.openDetail(videoIds[19], videoScope)
  assert.equal(videoDetail.data.nextId, videoIds[20])
  await dispatch(videoDetail, boundNode(renderDetail(videoDetail.data), 'onTapNext'))
  assert.deepEqual([videoDetail.data.item.id, videoDetail.data.navIndex, videoDetail.data.navTotal], [videoIds[20], 21, 21])
  videoDetail.onHide()
  videoDetail.onUnload()
  await timeline.onShow()
  assert.deepEqual(JSON.parse(JSON.stringify(timeline.feedFilters())), videoScope)
  assert.deepEqual(ids(), videoIds)
  await author('me')
  assert.deepEqual(ids(), ['my-video'])
  await media('voice')
  assert.deepEqual(ids(), myIds.slice(0, 20))
  assert.equal(timeline.data.total, 22)
  assert.equal(timeline.data.hasMore, true)
  await dispatch(timeline, boundNode(renderTimeline(), 'onRetryMore'))
  assert.deepEqual(ids(), myIds)
  assert.equal(timeline.data.hasMore, false)
  assert.match(text(fixture.card('mine-02')), /语音 5″/)
  assert.ok(findByClass(fixture.card('mine-02'), 'scene__cinema-img'))
  viewport.move(2180)
  const scope = { momentDate: day, authorFilter: 'me', mediaFilter: 'voice', keyword }
  const detailPage = await fixture.openDetail('mine-02', scope)
  assert.deepEqual([detailPage.data.navIndex, detailPage.data.navTotal, detailPage.data.nextId], [20, 22, 'mine-01'])
  await dispatch(detailPage, boundNode(renderDetail(detailPage.data), 'onTapNext'))
  assert.deepEqual([detailPage.data.item.id, detailPage.data.navIndex, detailPage.data.nextId], ['mine-01', 21, 'mine-00'])
  await dispatch(detailPage, boundNode(renderDetail(detailPage.data), 'onTapNext'))
  assert.deepEqual([detailPage.data.item.id, detailPage.data.navIndex, detailPage.data.nextId], ['mine-00', 22, ''])
  await dispatch(detailPage, boundNode(renderDetail(detailPage.data), 'onTapPrev'))
  assert.equal(detailPage.data.item.id, 'mine-01')
  detailPage.onHide()
  detailPage.onUnload()
  header += 75
  fixture.markListStale()
  await timeline.onShow()
  assert.deepEqual(JSON.parse(JSON.stringify(timeline.feedFilters())), scope)
  assert.deepEqual(ids(), myIds)
  assert.deepEqual(viewport.scrolls, [2255])
  assert.equal(200 + 19 * 100 - 2180, header + 19 * 100 - viewport.offset())
  t.diagnostic('21 条无封面视频和 22 条含语音回忆均跨页翻条，旧记录可达，返回语音原卡片的视口坐标一致')
})

test('第372轮 实况筛选保留普通时间线范围并支持失败重试与详情回程', async t => {
  const { loadCloud, post } = require('./verify-map-boundaries.cjs')
  const day = '2024-10-12'
  const keyword = '合成夜游'
  const photo = 'https://fixture.invalid/photo.jpg'
  const video = 'https://fixture.invalid/video.mp4'
  const live = { livePhotos: [{ cover: photo, video, duration: 3 }] }
  const saved = (id, fields = {}) => post(id, 30, 121, {
    momentDate: day, content: keyword, authorRole: 'A', authorOpenid: 'owner',
    images: [], videos: [], voices: [], ...fields,
    hasImage: Boolean(fields.images?.length || fields.livePhotos?.length),
    hasLivePhoto: Boolean(fields.livePhotos?.length),
  })
  const cloud = loadCloud([
    saved('live-only', live),
    saved('mixed', { ...live, images: [photo], videos: [video],
      voices: [{ fileID: 'https://fixture.invalid/voice.m4a', duration: 5 }] }),
    saved('photo-only', { images: [photo] }), saved('video-only', { videos: [video] }),
    saved('voice-only', { voices: [{ fileID: 'https://fixture.invalid/voice.m4a', duration: 5 }] }),
    saved('text-only'),
    saved('other-author', { ...live, authorRole: 'B', authorOpenid: 'partner' }),
    saved('other-date', { ...live, momentDate: '2024-10-11' }),
    saved('other-keyword', { ...live, content: '合成早茶' }),
  ], [], { memberB: { openid: 'partner' }, momentOrderVersion: 2, momentTimeVersion: 0, momentQueryVersion: 1 })
  const searches = []
  let failLive = false
  const fixture = placeFixture({ browseCloud: { invoke(action, payload) {
    if (action === 'searchMoments') {
      searches.push(structuredClone(payload))
      if (failLive && payload.mediaFilter === 'live') return { ok: false, error: '合成离线' }
    }
    return cloud.invoke(action, payload)
  } } })
  const { timeline, renderTimeline, tick } = fixture
  t.after(() => timeline.onUnload())
  const ids = () => Array.from(timeline.data.rows.filter(row => row.type === 'moment'), row => row.scene.id).sort()
  const viewport = modelMomentsViewport(fixture, (_selector, _all, offset) => ids().map((id, index) => ({
    dataset: { id }, top: 200 + index * 100 - offset, bottom: 300 + index * 100 - offset,
  })))
  const action = (handler, binding = 'bindtap') => boundNode(renderTimeline(), handler, binding)
  const pick = (handler, binding, value) => dispatch(timeline, action(handler, binding), binding, { value })
  const choice = (key, value) => {
    openTimelineFilters(timeline)
    const node = nodes(renderTimeline()).find(node => node.attr?.[key] === value && node.attr.bindtap)
    assert.ok(node, `missing compiled ${key}=${value}`)
    return node
  }
  const scope = { keyword, momentDate: day, authorFilter: 'me', mediaFilter: 'live' }
  const readOnce = async (button, mediaFilter) => {
    const before = searches.length
    const read = dispatch(timeline, button)
    dispatch(timeline, button)
    await read
    await tick()
    assert.deepEqual(searches.slice(before).map(request => ({ keyword: request.keyword, momentDate: request.momentDate,
      authorFilter: request.authorFilter, mediaFilter: request.mediaFilter })), [{ ...scope, mediaFilter }])
  }

  await timeline.onShow()
  await pick('onPickTimelineDay', 'bindchange', day)
  await pick('onSearchConfirm', 'bindconfirm', keyword)
  await tick()
  await dispatch(timeline, choice('data-author', 'me'))
  await dispatch(timeline, action('onTogglePhotos'))
  assert.deepEqual(ids(), ['live-only', 'mixed', 'photo-only'])
  assert.equal(timeline.data.canReturnToRecapAlbum, false)
  failLive = true
  await readOnce(choice('data-media', 'live'), 'live')
  assert.equal(choice('data-media', 'live').attr.ariaPressed, true)
  assert.match(text(renderTimeline()), /媒体 · 实况/)
  assert.deepEqual(ids(), [])
  failLive = false
  await readOnce(action('onRetry'), 'live')
  assert.deepEqual(ids(), ['live-only', 'mixed'])

  viewport.move(240)
  const detailPage = await fixture.openDetail('mixed', scope)
  const beforeReturn = searches.length
  detailPage.onHide()
  detailPage.onUnload()
  await timeline.onShow()
  await tick()
  assert.deepEqual(JSON.parse(JSON.stringify(timeline.feedFilters())), scope)
  assert.deepEqual(ids(), ['live-only', 'mixed'])
  assert.equal(viewport.offset(), 240)
  assert.equal(searches.length, beforeReturn)
  await readOnce(choice('data-media', 'live'), undefined)
  assert.deepEqual(ids(), ['live-only', 'mixed', 'photo-only', 'text-only', 'video-only', 'voice-only'])
  assert.equal(Boolean(choice('data-media', 'live').attr.ariaPressed), false)
})

test('T4:B1 地点词与地点合辑的查找对照', async t => {
  const { loadCloud, post } = require('./verify-map-boundaries.cjs')
  const station = (id, lat, address, content) => post(id, lat, 121, {
    location: { name: '合成公园', latitude: lat, longitude: 121, address },
    content, authorRole: 'A', images: [],
  })
  const cloud = loadCloud([
    station('south', 31, '南门 花园路', '午后散步'),
    station('north', 32, '北门 湖边路', '午后散步'),
    { ...station('cafe', 33, '西街', '聊起花园路'), location: { name: '合成咖啡店', latitude: 33, longitude: 121, address: '西街' } },
  ])
  const fixture = placeFixture({ browseCloud: cloud })
  const { timeline, renderTimeline } = fixture
  t.after(() => timeline.onUnload())
  const input = (handler, binding, value) => dispatch(timeline, boundNode(renderTimeline(), handler, binding), binding, { value })
  await timeline.onShow()
  input('onSearchConfirm', 'bindconfirm', '花园路')
  await fixture.tick()
  assert.ok(fixture.card('cafe'))
  assert.ok(fixture.card('south'))
  assert.equal(fixture.card('north'), undefined)
  const previous = cloud.queries.length
  collectionTab(fixture)
  await fixture.tick()
  await selectCollectionCategory(fixture, 'places')
  const loaded = cloud.queries.length
  assert.ok(loaded > previous)
  const matches = () => nodes(renderTimeline()).filter(node => node.attr?.class === 'place-row__open')
  input('onCollectionPlaceSearchInput', 'bindinput', '合成公园')
  assert.equal(matches().length, 2)
  input('onCollectionPlaceSearchInput', 'bindinput', '花园路')
  assert.equal(matches().length, 1)
  assert.equal(cloud.queries.length, loaded)
  dispatch(timeline, matches()[0])
  await fixture.tick()
  assert.ok(fixture.card('south'))
  assert.equal(fixture.card('north'), undefined)
  assert.equal(fixture.card('cafe'), undefined)
  t.diagnostic('正文词命中提到地址的咖啡店回忆；地点合辑地址词从 2 个同名地点选出南门，打开唯一目标原文')
})

test('第188轮 迟到的相邻回忆删除回执刷新主题合辑时保留当前卡片位置', async t => {
  const fixture = placeFixture({ editableNeighbor: true, extraCard: true,
    async readCollections() { return { tags: [{ key: 'daily', label: '合成主题', count: 3 }], places: [] } },
  })
  const { timeline, rows, card, renderTimeline, filters, tick } = fixture
  const survivor = rows[2].id
  const visible = () => [targetId, otherId, survivor].filter(id => card(id))
  const viewport = modelMomentsViewport(fixture, (_selector, _all, offset) => visible().map((id, index) => ({
    dataset: { id }, top: 200 + index * 100 - offset, bottom: 300 + index * 100 - offset,
  })))
  await timeline.onShow()
  collectionTab(fixture)
  await tick()
  dispatch(timeline, boundNode(renderTimeline(), 'onTapCollectionTag'))
  await tick()
  viewport.move(440)
  const page = await fixture.openDetail(targetId, { tag: 'daily' })
  await fixture.nextDetail(page)
  const finishDelete = await fixture.holdDelete()
  dispatch(page, boundNode(renderDetail(page.data), 'onToggleMore'))
  dispatch(page, boundNode(renderDetail(page.data), 'onTapDelete'))
  const deleting = fixture.confirmDelete()
  page.onHide()
  page.onUnload()
  await timeline.onShow()
  const cardTop = () => 200 + visible().indexOf(survivor) * 100 - viewport.offset()
  assert.equal(cardTop(), -40)
  const before = filters.length
  finishDelete()
  await deleting
  await tick()
  const observed = { ids: visible(), top: cardTop(), scrolls: viewport.scrolls, albumReads: filters.length - before }
  t.diagnostic(JSON.stringify(observed))
  assert.equal(filters.at(-1).tag, 'daily')
  assert.deepEqual(observed, { ids: [targetId, survivor], top: -40, scrolls: [340], albumReads: 1 })
})

test('P2+B10：跨分包年度印记异步加载失败/超时显示降级入口且可重试；伴侣跨设备版本变更与 60s TTL 自动失效缓存', async t => {
  let timelineVer = 1
  let anniversaryVer = 1
  let heatmapCalls = 0
  const timers = []
  let nowMs = 1_700_000_000_000
  const lazyListeners = new Set()
  const fixture = placeFixture({
    now: () => nowMs,
    schedule(fn, ms) {
      timers.push({ fn, ms })
      return fn
    },
    readHeatmap: async year => {
      heatmapCalls++
      return { year, totalMoments: heatmapCalls, activeDays: heatmapCalls, longestStreak: 1, days: [] }
    },
  })
  const { timeline, tick, session, wx, renderTimeline } = fixture
  wx.onLazyLoadError = fn => lazyListeners.add(fn)
  wx.offLazyLoadError = fn => lazyListeners.delete(fn)
  Object.defineProperty(session, 'timelineVersion', { get: () => timelineVer, configurable: true })
  Object.defineProperty(session, 'anniversaryVersion', { get: () => anniversaryVer, configurable: true })
  t.after(() => timeline.onUnload())
  await timeline.onShow()
  timeline.setData({ recapYear: 2025, recapMonth: 5, viewMode: 'recap' })
  timeline.beginYearImprintLoad()
  assert.equal(timeline.data.yearImprintState, 'loading')
  // Trigger subpackage lazy load error -> fallback card with working zine button + retry button
  for (const fn of [...lazyListeners]) fn({ type: 'subpackage', subpackage: 'subpages/zine' })
  assert.equal(timeline.data.yearImprintState, 'failed')
  assert.ok(findByClass(renderTimeline(), 'year-imprint--fallback'))
  assert.ok(boundNode(renderTimeline(), 'onRetryYearImprintMount'))
  // Retry restores loading and mounts component cleanly
  const imprintHost = fixture.mountYearImprint()
  dispatch(timeline, boundNode(renderTimeline(), 'onRetryYearImprintMount'))
  assert.equal(timeline.data.yearImprintState, 'ready')
  await tick()
  assert.equal(heatmapCalls, 1)
  // Cache hit when versions and TTL unchanged
  timeline.switchView('timeline')
  timeline.switchView('recap')
  await tick()
  assert.equal(heatmapCalls, 1)
  // Partner edits anniversary on another device -> anniversaryVersion bumps -> cache invalidates automatically
  anniversaryVer = 2
  timeline.switchView('timeline')
  timeline.switchView('recap')
  await tick()
  assert.equal(heatmapCalls, 2)
  // Partner posts on another device -> timelineVersion bumps -> cache invalidates automatically
  timelineVer = 2
  timeline.switchView('timeline')
  timeline.switchView('recap')
  await tick()
  assert.equal(heatmapCalls, 3)
  // 60s TTL expiration -> cache invalidates automatically
  nowMs += 61_000
  timeline.switchView('timeline')
  timeline.switchView('recap')
  await tick()
  assert.equal(heatmapCalls, 4)
  // Timeout unlock check (unmounted / pending subpackage before child attaches)
  timeline.switchView('timeline')
  const prevComponent = imprintHost.component
  imprintHost.component.properties.active = false
  timeline.setData = Object.getPrototypeOf(timeline).setData || function (patch, cb) {
    for (const [k, v] of Object.entries(patch)) this.data[k] = v
    cb?.()
  }
  void prevComponent
  timeline.setData({ viewMode: 'recap', recapYear: 2025, yearImprintState: 'idle' })
  timeline.beginYearImprintLoad()
  const timeoutEntry = timers.reverse().find(item => item.ms === 8000)
  assert.ok(timeoutEntry)
  timeoutEntry.fn()
  assert.equal(timeline.data.yearImprintState, 'failed')
})

test('embedded-map 跨分包异步加载失败/8s超时降级卡片、直接打开完整足迹与点击重试恢复', async t => {
  const timers = []
  const lazyListeners = new Set()
  let mapCalls = 0
  const fixture = placeFixture({
    autoMountEmbeddedMap: false,
    schedule: (fn, ms) => {
      const entry = { fn, ms }
      timers.push(entry)
      return entry
    },
    readPlaces: async (_opts, _session, place) => {
      mapCalls++
      return { places: [place], cities: [] }
    },
  })
  const { timeline, renderTimeline, renderEmbedded, wx, tick, navigations } = fixture
  wx.onLazyLoadError = fn => lazyListeners.add(fn)
  wx.offLazyLoadError = fn => lazyListeners.delete(fn)
  t.after(() => timeline.onUnload())
  await timeline.onShow()
  timeline.switchView('map')
  assert.equal(timeline.data.embeddedMapState, 'loading')
  assert.ok(findByClass(renderTimeline(), 'map-panel--loading'))
  // Trigger subpackage lazy load error -> fallback card with retry + direct full footprint entry
  for (const fn of [...lazyListeners]) fn({ type: 'subpackage', subpackage: 'subpages/map' })
  assert.equal(timeline.data.embeddedMapState, 'failed')
  assert.ok(findByClass(renderTimeline(), 'map-panel--fallback'))
  assert.ok(boundNode(renderTimeline(), 'onRetryEmbeddedMapMount'))
  const fullEntry = boundNode(renderTimeline(), 'onOpenFullFootprint')
  assert.ok(fullEntry)
  dispatch(timeline, fullEntry)
  assert.equal(navigations.at(-1).url, '/subpages/map/map')
  timeline.recapMapNavigation = null
  // Retry restores loading and mounts embedded-map cleanly
  fixture.mountEmbeddedMap()
  dispatch(timeline, boundNode(renderTimeline(), 'onRetryEmbeddedMapMount'))
  assert.equal(timeline.data.embeddedMapState, 'ready')
  await tick()
  assert.equal(mapCalls, 1)
  assert.match(text(renderEmbedded()), new RegExp(originalPlace.name))
  // 8000ms timeout unlock check (when subpackage stalls before attaching)
  timeline.switchView('timeline')
  timeline.embeddedMap.properties.active = false
  timeline.setData = function (patch, cb) {
    for (const [k, v] of Object.entries(patch)) this.data[k] = v
    cb?.()
  }
  timeline.setData({ viewMode: 'map', embeddedMapState: 'idle', embeddedMapActivated: false })
  timeline.beginEmbeddedMapLoad()
  assert.equal(timeline.data.embeddedMapState, 'loading')
  const timeoutEntry = timers.reverse().find(item => item.ms === 8000)
  assert.ok(timeoutEntry)
  timeoutEntry.fn()
  assert.equal(timeline.data.embeddedMapState, 'failed')
  assert.ok(findByClass(renderTimeline(), 'map-panel--fallback'))
})

test('P9：合辑地点搜索与清空恢复按 50 条窗口分页展示，不重发全量千条', async t => {
  const manyPlaces = Array.from({ length: 120 }, (_, i) => ({
    key: `30.0,${(120 + i * 0.001).toFixed(4)}`,
    name: `咖啡馆 ${String(i + 1).padStart(3, '0')}`,
    address: `街道 ${i + 1} 号`,
    count: 120 - i,
    latestDate: '2024-12-01',
  }))
  const fixture = placeFixture({
    readCollections: async () => ({ tags: [], places: manyPlaces }),
  })
  const { timeline, tick, renderTimeline } = fixture
  t.after(() => timeline.onUnload())
  await timeline.onShow()
  timeline.switchView('collections')
  await tick()
  timeline.onPickCollectionSection({ currentTarget: { dataset: { collectionSection: 'places', placeEntryRevision: timeline.data.placeEntryRevision } } })
  assert.equal(timeline.data.collectionPlaceMatches.length, 50)
  assert.equal(timeline.data.collectionPlaceHasMore, true)
  // Search matches 120 items -> still windowed to 50
  const searchRev = timeline.data.placeEntryRevision
  timeline.onCollectionPlaceSearchInput({ detail: { value: '咖啡馆' }, currentTarget: { dataset: { placeEntryRevision: searchRev } } })
  assert.equal(timeline.data.collectionPlaceMatches.length, 50)
  assert.equal(timeline.data.collectionPlaceHasMore, true)
  // Clear search -> recovers windowed 50 items, not 120/1000 all at once
  timeline.onClearCollectionPlaceSearch({ currentTarget: { dataset: { placeEntryRevision: searchRev, placeQueryRevision: timeline.data.collectionPlaceQueryRevision } } })
  assert.equal(timeline.data.collectionPlaceQuery, '')
  assert.equal(timeline.data.collectionPlaceMatches.length, 50)
  assert.equal(timeline.data.collectionPlaceHasMore, true)
  assert.ok(boundNode(renderTimeline(), 'onShowMoreCollectionPlaces'))
  dispatch(timeline, boundNode(renderTimeline(), 'onShowMoreCollectionPlaces'))
  assert.equal(timeline.data.collectionPlaceMatches.length, 100)
})
