// Run with Node Playwright and Chrome, like the other web browser suites.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = new URL('../', import.meta.url);
const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const { chromium } = process.env.OURS_TEST_PLAYWRIGHT
  ? await import(pathToFileURL(process.env.OURS_TEST_PLAYWRIGHT).href) : await import('playwright');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XrWQAAAAASUVORK5CYII=', 'base64');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };

async function fixture(t, viewport = { width: 1280, height: 900 }, contextOptions = {}) {
  const server = createServer(async (request, response) => {
    try {
      const { pathname } = new URL(request.url, 'http://localhost');
      const file = new URL(pathname === '/' ? 'index.html' : `.${pathname}`, root);
      if (!file.href.startsWith(root.href)) { response.writeHead(403).end(); return; }
      const bytes = await readFile(file);
      response.writeHead(200, { 'Content-Type': types[path.extname(file.pathname)] || 'application/octet-stream' }).end(bytes);
    } catch { response.writeHead(404).end(); }
  });
  let browser;
  t.after(async () => { await browser?.close(); await new Promise(resolve => server.close(resolve)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: chrome, headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'
  ] });
  const context = await browser.newContext({ viewport, ...contextOptions });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const url = `${origin}/#/app`;
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.goto(origin);
  await page.locator('a.nav-action').click();
  await page.locator('.empty-state').waitFor();
  return { page, context, url };
}

const text = page => page.locator('#memory-text');
const dialog = page => page.locator('#editor-dialog');
const drafts = page => page.locator('#drafts-list button');
const storedDraft = page => page.getByText('草稿已保存在此浏览器。', { exact: true }).waitFor();
const card = (page, value) => page.locator('.memory-card').filter({ hasText: value });
async function openBy(page, button) {
  await button.click();
  await dialog(page).waitFor();
}
const openNew = page => openBy(page, page.locator('.journal-heading-actions [data-new]'));
async function memoryAction(entry, name) {
  const menu = entry.getByRole('button', { name: '回忆操作' });
  if (await menu.getAttribute('aria-expanded') === 'false') await menu.click();
  return entry.getByRole('button', { name });
}
const edit = async (page, value) => openBy(page, await memoryAction(card(page, value), /^编辑/));

test('new draft restores after offline reload and ordinary exits, with date and exact media bytes', { timeout: 45000 }, async t => {
  const { page, context } = await fixture(t);
  await page.waitForFunction(() => navigator.serviceWorker?.controller);
  await context.setOffline(true);
  await openNew(page);
  await page.locator('#memory-date').fill('2024-07-12');
  await text(page).fill('  离线起草\n保留空格  ');
  await page.locator('#media-input').setInputFiles({ name: 'synthetic.png', mimeType: 'image/png', buffer: png });
  await storedDraft(page);
  await page.reload();
  await openBy(page, drafts(page));
  assert.equal(await text(page).inputValue(), '  离线起草\n保留空格  ');
  assert.equal(await page.locator('#memory-date').inputValue(), '2024-07-12');
  const image = page.getByAltText('已选择的图片 1');
  const bytes = await image.evaluate(async node => Array.from(new Uint8Array(await (await fetch(node.src)).arrayBuffer())));
  assert.deepEqual(Buffer.from(bytes), png);

  await page.getByRole('button', { name: '稍后继续' }).click();
  await dialog(page).waitFor({ state: 'hidden' });
  await openNew(page);
  await page.keyboard.press('Escape');
  await dialog(page).waitFor({ state: 'hidden' });
  await openBy(page, drafts(page));
  await page.evaluate(() => { location.hash = '#/home'; });
  await dialog(page).waitFor({ state: 'hidden' });
  await page.evaluate(() => { location.hash = '#/app'; });
  await openBy(page, drafts(page));
  assert.match(await text(page).inputValue(), /离线起草/);
  await page.locator('#save-memory').click();
  await card(page, '离线起草').waitFor();
  await drafts(page).waitFor({ state: 'detached' });
  await page.reload();
  await card(page, '离线起草').getByAltText('回忆图片 1').waitFor();
  assert.equal(await drafts(page).count(), 0);
});

test('restored edit preserves the original revision and can save a copy after a sync write', { timeout: 45000 }, async t => {
  const { page, context, url } = await fixture(t);
  await openNew(page);
  await text(page).fill('原回忆');
  await page.locator('#media-input').setInputFiles({ name: 'synthetic.png', mimeType: 'image/png', buffer: png });
  await page.locator('#save-memory').click();
  await edit(page, '原回忆');
  await text(page).fill('旧编辑草稿');
  await page.getByRole('button', { name: '移除媒体 1' }).click();
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  await dialog(page).waitFor({ state: 'hidden' });
  await card(page, '原回忆').getByAltText('回忆图片 1').waitFor();

  const peer = await context.newPage();
  await peer.goto(url);
  await peer.evaluate(async () => {
    const { readLocal, compareAndSwap } = await import('./storage.js');
    const state = await readLocal();
    const result = await compareAndSwap({
      expectedRevision: state.revision, nextRevision: crypto.randomUUID(),
      memories: [{ ...state.memories[0], text: '同步后的较新回忆', updatedAt: Date.now() }],
      baseline: state.baseline, pending: state.pending
    });
    if (!result) throw new Error('sync write did not commit');
  });
  await page.reload();
  await card(page, '同步后的较新回忆').getByAltText('回忆图片 1').waitFor();
  await edit(page, '同步后的较新回忆');
  assert.equal(await text(page).inputValue(), '旧编辑草稿');
  assert.equal(await page.locator('#editor-media img').count(), 0);
  await page.locator('#save-memory').click();
  await page.getByText(/保存失败.*本机数据/).waitFor();
  assert.equal(await drafts(page).count(), 1);
  await page.locator('#save-copy').click();
  await card(page, '旧编辑草稿').waitFor();
  await card(page, '同步后的较新回忆').getByAltText('回忆图片 1').waitFor();
  await drafts(page).waitFor({ state: 'detached' });
});

test('canceling discard keeps the draft and confirmed discard clears it without changing the record', { timeout: 45000 }, async t => {
  const { page } = await fixture(t);
  await openNew(page);
  await text(page).fill('先保存的回忆');
  await page.locator('#save-memory').click();
  await edit(page, '先保存的回忆');
  await text(page).fill('将丢弃的草稿');
  await storedDraft(page);
  page.once('dialog', prompt => prompt.dismiss());
  await page.locator('#discard-draft').click();
  assert.equal(await text(page).inputValue(), '将丢弃的草稿');
  page.once('dialog', prompt => prompt.accept());
  await page.locator('#discard-draft').click();
  await dialog(page).waitFor({ state: 'hidden' });
  const actions = card(page, '先保存的回忆').getByRole('button', { name: '回忆操作' });
  assert.equal(await actions.evaluate(button => button === document.activeElement), true);
  assert.equal(await actions.getAttribute('aria-expanded'), 'false');
  await page.reload();
  await edit(page, '先保存的回忆');
  assert.equal(await text(page).inputValue(), '先保存的回忆');
  assert.equal(await drafts(page).count(), 0);
});

test('rapid input stores only the first and latest draft and keeps the complete text', { timeout: 45000 }, async t => {
  const { page } = await fixture(t);
  await openNew(page);
  await page.evaluate(() => {
    const originalPut = IDBObjectStore.prototype.put;
    window.draftWrites = 0;
    IDBObjectStore.prototype.put = function (value, key) {
      if (key === 'editor-draft:new') window.draftWrites += 1;
      return originalPut.apply(this, arguments);
    };
    const editor = document.querySelector('#memory-text');
    for (let number = 1; number <= 40; number += 1) {
      editor.value = `草稿第 ${number} 次输入`;
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  await storedDraft(page);
  assert.equal(await page.evaluate(() => window.draftWrites), 2);
  await page.reload();
  await openBy(page, drafts(page));
  assert.equal(await text(page).inputValue(), '草稿第 40 次输入');
});

function recordVideo(page) {
  return page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 16;
    const stream = canvas.captureStream(15);
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' });
    const parts = [];
    recorder.ondataavailable = event => parts.push(event.data);
    const stopped = new Promise(resolve => { recorder.onstop = resolve; });
    recorder.start();
    const drawing = canvas.getContext('2d');
    for (const color of ['red', 'blue', 'green']) {
      drawing.fillStyle = color;
      drawing.fillRect(0, 0, 16, 16);
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    recorder.stop();
    await stopped;
    stream.getTracks().forEach(track => track.stop());
    return [...new Uint8Array(await new Blob(parts).arrayBuffer())];
  });
}

async function exerciseRecording(t, viewport, newButton) {
  const { page, context } = await fixture(t, viewport);
  const video = await recordVideo(page);
  await openBy(page, page.locator(newButton));
  assert.equal(await text(page).evaluate(input => input === document.activeElement), true);
  await page.locator('#memory-date').fill('2024-08-09');
  await text(page).fill('周末骑车');
  await page.locator('#media-input').setInputFiles([
    { name: 'synthetic.png', mimeType: 'image/png', buffer: png },
    { name: 'synthetic.webm', mimeType: 'video/webm', buffer: Buffer.from(video) }
  ]);
  await storedDraft(page);
  await page.locator('#save-memory').click();
  const saved = card(page, '周末骑车');
  await saved.getByText('8月 9日', { exact: false }).waitFor();
  await page.waitForFunction(() => navigator.serviceWorker?.controller);
  await context.setOffline(true);
  await page.reload();
  const image = saved.getByAltText('回忆图片 1');
  await image.scrollIntoViewIfNeeded();
  await image.and(page.locator('img[src]')).waitFor();
  assert.equal(await image.evaluate(node => node.decode().then(() => node.naturalWidth)), 1);
  await saved.getByRole('button', { name: '播放回忆视频 2' }).click();
  const player = page.locator('#media-stage video');
  assert.equal(await player.evaluate(async node => {
    node.muted = true;
    await node.play();
    return node.videoWidth;
  }), 16);
  const downloadedVideo = page.waitForEvent('download');
  await page.getByRole('link', { name: '下载原件' }).click();
  const original = await downloadedVideo;
  assert.equal(original.suggestedFilename(), 'synthetic.webm');
  assert.deepEqual(await readFile(await original.path()), Buffer.from(video));
  await page.getByRole('button', { name: '关闭视频' }).click();
  await page.locator('#media-dialog').waitFor({ state: 'hidden' });
  const search = page.getByRole('searchbox');
  await search.fill('不存在的回忆');
  await page.getByText('没有找到相关回忆').waitFor();
  await search.fill('骑车');
  await saved.waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width);
  await edit(page, '周末骑车');
  await text(page).fill('骑车去看海');
  await page.locator('#save-memory').click();
  const updated = card(page, '骑车去看海');
  await updated.waitFor();
  page.once('dialog', prompt => prompt.accept());
  await (await memoryAction(updated, /^删除/)).click();
  await updated.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement.textContent === '选照片');
  await page.reload();
  await page.getByText('从第一条回忆开始').waitFor();
}

test('desktop records, plays, searches, edits and deletes from the website', { timeout: 45000 }, t =>
  exerciseRecording(t, { width: 1280, height: 900 }, '.journal-heading-actions [data-new]'));
test('narrow mobile viewport records, plays, searches, edits and deletes from the website', { timeout: 45000 }, t =>
  exerciseRecording(t, { width: 375, height: 667 }, '.mobile-fab'));

for (const width of [375, 1280]) {
  test(`photo-first recording and month navigation at ${width}px`, { timeout: 45000 }, async t => {
    const { page } = await fixture(t, { width, height: 667 });
    const files = ['first', 'second'].map(name => ({ name: `${name}.png`, mimeType: 'image/png', buffer: png }));
    for (const [date, title] of [['2024-06-18', '六月两张图'], ['2024-07-02', '七月两张图']]) {
      assert.equal(await page.locator('label').filter({ has: page.locator('#quick-media') }).isVisible(), true);
      await page.locator('#quick-media').setInputFiles(files);
      await dialog(page).waitFor();
      assert.equal(await page.locator('#editor-media img').count(), 2);
      await page.locator('#memory-date').fill(date);
      await text(page).fill(title);
      await page.locator('#save-memory').click();
      await card(page, title).waitFor();
    }
    const selectedMonth = page.locator('#memory-month-2024-06 h2');
    await page.getByLabel('跳到月份').selectOption('memory-month-2024-06');
    assert.equal(await selectedMonth.evaluate(node => document.activeElement === node), true);
    const photo = card(page, '六月两张图').getByRole('button', { name: '查看回忆图片 1' });
    await photo.scrollIntoViewIfNeeded();
    const scroll = await page.evaluate(() => window.scrollY);
    await photo.click();
    const viewer = page.locator('#media-dialog');
    await viewer.waitFor();
    assert.equal(await viewer.locator('#media-position').textContent(), '1 / 2');
    await page.keyboard.press('ArrowRight');
    assert.equal(await viewer.locator('#media-position').textContent(), '2 / 2');
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '查看回忆图片 1');
    assert.equal(await page.evaluate(() => window.scrollY), scroll);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);

    const picker = page.locator('.journal-heading-actions .file-picker');
    if (width > 720) await picker.scrollIntoViewIfNeeded();
    const beforePicking = (await selectedMonth.boundingBox()).y;
    const chooser = page.waitForEvent('filechooser');
    await picker.click();
    await (await chooser).setFiles(files);
    await dialog(page).waitFor();
    await storedDraft(page);
    await page.getByRole('button', { name: '稍后继续' }).click();
    await dialog(page).waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#quick-media').evaluate(input => input === document.activeElement), true,
      'Closing the editor should return focus to the photo picker');
    await drafts(page).first().waitFor();
    if (width <= 720) {
      const afterPicking = (await selectedMonth.boundingBox()).y;
      assert.ok(Math.abs(afterPicking - beforePicking) <= 1, `The reading position moved from ${beforePicking} to ${afterPicking}`);
    }
    assert.equal(await drafts(page).count(), 1);
  });
}

for (const viewport of [{ width: 375, height: 480 }, { width: 1280, height: 540 }]) {
  test(`the public sample keeps its captions and stays out of the journal at ${viewport.width}px`, { timeout: 45000 }, async t => {
    const { page, url } = await fixture(t, viewport);
    await page.goto(url.split('#')[0]);
    for (const action of await page.locator('.intro-actions > *').all()) {
      const box = await action.boundingBox();
      assert.ok(box.y >= 0 && box.y + box.height <= viewport.height);
    }
    const first = page.locator('[data-example-photo="0"]');
    const exampleLink = page.getByRole('link', { name: '翻翻示例' });
    await exampleLink.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement?.id === 'example-title');
    await page.reload();
    await page.waitForFunction(() => document.activeElement?.id === 'example-title');
    await exampleLink.focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'example-title');
    await page.keyboard.press('Tab');
    assert.equal(await first.evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Enter');
    await page.locator('#media-dialog').waitFor();
    const caption = page.locator('#media-caption');
    assert.equal(await caption.textContent(), '风很大。还是走到了天快黑。');
    assert.equal(await page.getByRole('link', { name: '下载原件' }).count(), 0);
    assert.equal(await page.locator('#media-title').textContent(), '2026 年 11 月 21 日');
    await page.locator('#media-next').click();
    assert.equal(await page.locator('#media-position').textContent(), '2 / 3');
    assert.equal(await caption.textContent(), '雨没停，我们又加了一份煎饺。');
    assert.equal(await page.locator('#media-title').textContent(), '2026 年 10 月 30 日');
    await page.locator('#media-next').click();
    assert.equal(await page.locator('#media-position').textContent(), '3 / 3');
    assert.match(await caption.textContent(), /说好只去买牛奶/);
    assert.equal(await page.locator('#media-title').textContent(), '2026 年 10 月 18 日');
    const footer = await page.locator('.media-view-nav').boundingBox();
    assert.ok(footer.y + footer.height <= viewport.height);
    await page.locator('#media-close').click();
    await page.waitForFunction(() => document.activeElement?.dataset.examplePhoto === '0');
    await page.locator('.nav-action').click();
    await page.getByText('从第一条回忆开始').waitFor();
    assert.equal(await page.locator('.memory-card').count(), 0);
    assert.equal(await drafts(page).count(), 0);
    await page.getByRole('link', { name: '看看示例' }).click();
    await page.waitForFunction(() => document.activeElement?.id === 'example-title');
  });
}

for (const width of [375, 1280]) test(`long entries preserve text, photos and month navigation at ${width}px`, { timeout: 45000 }, async t => {
  const { page } = await fixture(t, { width, height: 670 }, { hasTouch: width === 375 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const firstLine = '那天的回忆。'.repeat(11) + '走到了海边' + '👩🏽‍🤝‍👩🏻';
  const longText = `${firstLine}。\nhttps://example.com/journal/${'sunset'.repeat(80)}\n${'那天的回忆。'.repeat(260)}`;
  await page.evaluate(async text => {
    const { importMemories } = await import('./storage.js');
    const canvas = document.createElement('canvas');
    canvas.width = 200;
    canvas.height = 600;
    const blob = await new Promise(resolve => canvas.toBlob(resolve));
    const media = Array.from({ length: 9 }, (_, index) => ({
      id: `photo-${index}`, name: `photo-${index}.png`, type: 'image/png', blob
    }));
    await importMemories([
      { id: 'long', date: '2026-11-21', text, media, createdAt: 1, updatedAt: 1 },
      { id: 'old', date: '2025-04-07', text: '去年的回忆', media: [media[0]], createdAt: 1, updatedAt: 1 }
    ]);
    window.dispatchEvent(new Event('hashchange'));
  }, longText);
  const entry = page.locator('[data-memory-id="long"]');
  await entry.waitFor();
  assert.equal(await entry.locator('.memory-text').textContent(), `${firstLine}…`);
  assert.equal(await entry.locator('.memory-photo').count(), 4);
  assert.ok((await entry.locator('.memory-photo').first().boundingBox()).y < 710);
  await entry.getByRole('button', { name: '展开正文' }).click();
  assert.equal(await entry.locator('.memory-text').textContent(), longText);
  assert.equal(await entry.locator('.memory-text').evaluate(node => node.scrollWidth <= node.clientWidth), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  await entry.getByRole('button', { name: '收起正文' }).click();
  const fourth = entry.getByRole('button', { name: '查看回忆图片 4', exact: true });
  await fourth.evaluate(button => {
    window.scrollBy({ top: button.getBoundingClientRect().top - 450, behavior: 'instant' });
    button.focus({ preventScroll: true });
  });
  const shortViewport = width === 375 ? { width: 667, height: 320 } : { width, height: 390 };
  assert.ok((await fourth.boundingBox()).y > shortViewport.height);
  await page.keyboard.press('Enter');
  const viewer = page.locator('#media-dialog');
  await viewer.waitFor();
  assert.equal(await page.locator('#media-position').textContent(), '4 / 9');
  assert.equal(await page.locator('#media-caption').textContent(), `${firstLine}…`);
  await page.setViewportSize(shortViewport);
  const stage = await page.locator('#media-stage').boundingBox();
  assert.ok(stage.height >= 120);
  for (const selector of ['#media-close', '#media-download', '#media-prev', '#media-next']) {
    assert.equal(await page.locator(selector).evaluate(button => {
      const { top, bottom, left, right } = button.getBoundingClientRect();
      return top >= 0 && bottom <= innerHeight && left >= 0 && right <= innerWidth &&
        button.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
    }), true, `The ${selector} control must be visible and clickable after resizing`);
  }
  const nextPhoto = page.locator('#media-next');
  if (width === 375) await nextPhoto.tap();
  else await nextPhoto.click();
  assert.equal(await page.locator('#media-position').textContent(), '5 / 9');
  await page.keyboard.press('Escape');
  await viewer.waitFor({ state: 'hidden' });
  assert.equal(await fourth.evaluate(button => {
    const bounds = button.getBoundingClientRect();
    const toolbar = document.querySelector('.journal-toolbar').getBoundingClientRect();
    return button === document.activeElement && bounds.top < innerHeight && bounds.bottom > toolbar.bottom;
  }), true, 'Closing the resized viewer should reveal the original thumbnail');
  await page.keyboard.press('Enter');
  await viewer.waitFor();
  assert.equal(await page.locator('#media-position').textContent(), '4 / 9');
  await page.keyboard.press('Escape');
  await viewer.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width, height: 670 });
  const photo = entry.getByRole('button', { name: '查看其余 5 张照片' });
  await photo.click();
  assert.equal(await page.locator('#media-position').textContent(), '5 / 9');
  const portrait = page.locator('#media-stage img');
  assert.equal(await portrait.evaluate(async node => { await node.decode(); return node.naturalHeight; }), 600);
  await page.goBack();
  await page.locator('#media-dialog').waitFor({ state: 'hidden' });
  assert.equal(await photo.evaluate(button => button === document.activeElement), true);
  await page.goForward();
  await page.locator('#media-dialog').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#media-position').textContent(), '5 / 9');
  await page.keyboard.press('Escape');
  await page.locator('#media-dialog').waitFor({ state: 'hidden' });
  const monthPicker = page.getByLabel('跳到月份');
  await monthPicker.selectOption('memory-month-2025-04');
  assert.ok((await monthPicker.boundingBox()).y >= 0);
  await monthPicker.selectOption('memory-month-2026-11');
  const destination = page.locator('#memory-month-2026-11 .month-title');
  assert.equal(await destination.evaluate(heading => heading === document.activeElement), true);

  const formattedText = ` \n\n \n\n\n  那晚在海边\n\n    ${longText}\n\n回家下了一场雨。  \n`;
  await openBy(page, await memoryAction(entry, /^编辑/));
  await text(page).fill(formattedText);
  await storedDraft(page);
  await page.locator('#save-memory').click();
  await dialog(page).waitFor({ state: 'hidden' });
  const excerpt = entry.locator('.memory-text');
  assert.match(await excerpt.textContent(), /^那晚在海边\n/);
  await entry.getByRole('button', { name: '展开正文' }).click();
  assert.equal(await excerpt.textContent(), formattedText);
  await entry.getByRole('button', { name: '收起正文' }).click();
  assert.match(await excerpt.textContent(), /^那晚在海边\n/);
  await page.reload();
  await openBy(page, await memoryAction(entry, /^编辑/));
  assert.equal(await text(page).inputValue(), formattedText);
  assert.equal(await page.locator('.editor-media-item').count(), 9);
  await page.locator('#memory-date').fill('2025-04-10');
  await page.setViewportSize({ width, height: 310 });
  await page.locator('#save-memory').click();
  await dialog(page).waitFor({ state: 'hidden' });
  const relocated = page.locator('#memory-month-2025-04 [data-memory-id="long"]');
  await relocated.waitFor();
  assert.equal(await relocated.evaluate(node => node === document.activeElement), true);
  const editAfterMove = relocated.getByRole('button', { name: '回忆操作' });
  assert.equal(await editAfterMove.evaluate(button => {
    const { top, bottom, left, right } = button.getBoundingClientRect();
    const toolbar = document.querySelector('.journal-toolbar').getBoundingClientRect();
    return top >= toolbar.bottom && bottom <= innerHeight &&
      button.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
  }), true, 'The saved card actions must be reachable in the new month');
  await page.setViewportSize({ width, height: 670 });
  const olderEdit = page.locator('.memory-card').filter({ has: page.locator('time[datetime="2025-04-07"]') }).getByRole('button', { name: '回忆操作' });
  await olderEdit.evaluate(button => {
    window.scrollBy({ top: button.getBoundingClientRect().top - 420, behavior: 'instant' });
    button.focus({ preventScroll: true });
  });
  assert.ok((await olderEdit.boundingBox()).y >= 320);
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await dialog(page).waitFor();
  await page.setViewportSize({ width, height: 310 });
  await page.keyboard.press('Escape');
  await dialog(page).waitFor({ state: 'hidden' });
  assert.equal(await olderEdit.evaluate(button => {
    const { top, bottom, left, right } = button.getBoundingClientRect();
    const toolbar = document.querySelector('.journal-toolbar').getBoundingClientRect();
    return button === document.activeElement && top >= toolbar.bottom && bottom <= innerHeight &&
      button.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
  }), true, 'Closing the resized editor should reveal the original actions button');
  assert.equal(await olderEdit.getAttribute('aria-expanded'), 'false');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await dialog(page).waitFor();
  assert.equal(await page.locator('#memory-date').inputValue(), '2025-04-07');
  await page.keyboard.press('Escape');
  await dialog(page).waitFor({ state: 'hidden' });
  await page.setViewportSize({ width, height: 670 });
  await openBy(page, page.locator(width <= 720 ? '.mobile-fab' : '.journal-heading-actions [data-new]'));
  await text(page).fill('  \n   ');
  await page.locator('#save-memory').click();
  await page.getByText('写点文字，或者添加照片、视频后再保存。').waitFor();
  assert.equal(await page.locator('.memory-card').count(), 2);
});

for (const width of [375, 1280]) {
  test(`refresh and browser history retain the reading position at ${width}px`, { timeout: 45000 }, async t => {
    const { page, context } = await fixture(t, { width, height: 670 }, { hasTouch: width === 375 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(async () => {
      const { importMemories } = await import('./storage.js');
      const canvas = document.createElement('canvas');
      canvas.width = 300;
      canvas.height = 600;
      const blob = await new Promise(resolve => canvas.toBlob(resolve));
      await importMemories(Array.from({ length: 12 }, (_, index) => ({
        id: `entry-${index}`,
        date: `${2026 - Math.floor(index / 3)}-${12 - index % 3}-07`,
        text: index === 1 ? '一条不匹配的回忆' : `散步 ${index}`,
        createdAt: 1,
        updatedAt: 1,
        media: (index === 7 ? [0, 1] : [0]).map(item => ({ id: `photo-${item}`, name: `photo-${item}.png`, type: 'image/png', blob }))
      })));
      window.dispatchEvent(new Event('hashchange'));
    });
    await page.locator('.memory-card').first().waitFor();
    const search = page.getByRole('searchbox');
    await search.fill('散步');
    const monthId = 'memory-month-2024-11';
    const month = page.locator(`#${monthId}`);
    await page.getByLabel('跳到月份').selectOption(monthId);
    const monthTop = await (await page.waitForFunction(id => {
      const toolbar = document.querySelector('.journal-toolbar').getBoundingClientRect();
      const top = document.getElementById(id).getBoundingClientRect().top;
      const expected = toolbar.bottom + 12;
      return Math.abs(top - expected) <= 1 ? expected : false;
    }, monthId)).jsonValue();
    assert.ok(await page.evaluate(() => window.scrollY) > 100);
    await page.reload();
    await month.waitFor();
    assert.equal(await search.inputValue(), '散步');
    assert.equal(await page.locator('.memory-card').count(), 11);
    const assertMonthPosition = async () => {
      await page.waitForFunction(({ monthId, monthTop }) =>
        Math.abs(document.getElementById(monthId).getBoundingClientRect().top - monthTop) <= 1,
      { monthId, monthTop }, { timeout: 4000 }).catch(async () => {
        const restoredTop = (await month.boundingBox()).y;
        const saved = await page.evaluate(() => {
          const { y, monthId, memoryId, top } = JSON.parse(sessionStorage.getItem('ours-web-browse:/'));
          return { y, monthId, memoryId, top };
        });
        assert.ok(Math.abs(restoredTop - monthTop) <= 1, `Month position shifted from ${monthTop} to ${restoredTop}, saved ${JSON.stringify(saved)}`);
      });
    };
    await assertMonthPosition();

    const tile = month.getByRole('button', { name: '查看回忆图片 1' });
    await tile.scrollIntoViewIfNeeded();
    const tilePosition = await page.evaluate(() => window.scrollY);
    await tile.click();
    const beforeBackdropScroll = await page.evaluate(() => window.scrollY);
    if (width === 375) {
      const cdp = await context.newCDPSession(page);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 3, y: 540 }] });
      for (const y of [380, 205]) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 3, y }] });
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await cdp.detach();
    } else {
      await page.mouse.move(3, 320);
      await page.mouse.wheel(0, 500);
    }
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.evaluate(() => window.scrollY), beforeBackdropScroll);
    await page.locator('#media-next').click();
    assert.equal(await page.locator('#media-position').textContent(), '2 / 2');
    await page.goBack();
    await page.locator('#media-dialog').waitFor({ state: 'hidden' });
    assert.equal(new URL(page.url()).hash, '#/app');
    assert.equal(await tile.evaluate(node => node === document.activeElement), true);
    assert.ok(Math.abs(await page.evaluate(() => window.scrollY) - tilePosition) <= 1);
    await page.goForward();
    await page.locator('#media-dialog').waitFor();
    assert.equal(await page.locator('#media-position').textContent(), '2 / 2');
    await page.locator('#media-close').click();
    await page.locator('#media-dialog').waitFor({ state: 'hidden' });
    await page.goBack();
    await page.locator('#cover-title').waitFor();
  });
}

for (const width of [375, 1280]) {
  test(`home photo picker and draft resume go straight to the editor at ${width}px`, { timeout: 45000 }, async t => {
    const { page, context } = await fixture(t, { width, height: 720 });
    await page.waitForFunction(() => navigator.serviceWorker?.controller);
    await page.locator('.app-home').click();
    await page.locator('#cover-title').waitFor();
    const resume = page.getByRole('button', { name: '继续草稿', exact: true });
    assert.equal(await resume.isVisible(), false);
    const photo = { name: 'first.png', mimeType: 'image/png', buffer: png };
    const chooser = page.waitForEvent('filechooser');
    await page.locator('label').filter({ has: page.locator('#home-media') }).click();
    await (await chooser).setFiles(photo);
    await dialog(page).waitFor();
    assert.equal(await page.locator('#editor-media img').count(), 1);
    await page.locator('#memory-date').fill('2024-04-19');
    await text(page).fill('这段草稿只在编辑器里显示');
    await storedDraft(page);
    await page.getByRole('button', { name: '稍后继续' }).click();
    await page.locator('.app-home').click();
    await resume.waitFor();
    assert.equal(await page.locator('#landing').getByText('这段草稿只在编辑器里显示').count(), 0);

    await context.setOffline(true);
    await page.reload();
    await resume.click();
    await dialog(page).waitFor();
    assert.equal(await text(page).inputValue(), '这段草稿只在编辑器里显示');
    assert.equal(await page.locator('#memory-date').inputValue(), '2024-04-19');
    assert.equal(await page.locator('#editor-media img').count(), 1);
    await page.getByRole('button', { name: '稍后继续' }).click();
    await page.locator('.app-home').click();
    await page.setViewportSize({ width, height: width === 375 ? 480 : 420 });
    const nextChooser = page.waitForEvent('filechooser');
    await page.locator('label').filter({ has: page.locator('#home-media') }).click();
    await (await nextChooser).setFiles({ ...photo, name: 'second.png' });
    await dialog(page).waitFor();
    const mergeNote = page.getByText('已把选中的 1 个文件加到原草稿。');
    await mergeNote.waitFor();
    assert.equal(await mergeNote.evaluate(note => {
      const { top, left, bottom } = note.getBoundingClientRect();
      const save = document.querySelector('#save-memory').getBoundingClientRect();
      return top >= 0 && bottom < save.top && save.bottom <= innerHeight &&
        note.contains(document.elementFromPoint(left + 5, top + 5));
    }), true);
    assert.equal(await text(page).inputValue(), '这段草稿只在编辑器里显示');
    assert.equal(await page.locator('#editor-media img').count(), 2);
    await page.locator('#save-memory').click();
    await card(page, '这段草稿只在编辑器里显示').waitFor();
    await page.locator('.app-home').click();
    await page.locator('#cover-title').waitFor();
    assert.equal(await resume.isVisible(), false);
  });
}

for (const width of [375, 1280]) {
  test(`home routes to a choice of drafts at ${width}px`, { timeout: 45000 }, async t => {
    const { page } = await fixture(t, { width, height: 670 });
    await page.evaluate(async () => {
      const { importMemories } = await import('./storage.js');
      await importMemories([{ id: 'coast', date: '2024-04-19', text: '海边散步', media: [], createdAt: 1, updatedAt: 1 }]);
      window.dispatchEvent(new Event('hashchange'));
    });
    await edit(page, '海边散步');
    await text(page).fill('拍了灯塔，晚点补照片');
    await storedDraft(page);
    await page.getByRole('button', { name: '稍后继续' }).click();
    await openBy(page, page.getByRole('button', { name: '写一条回忆' }).filter({ visible: true }));
    await text(page).fill('晚饭吃到了想念很久的面');
    await storedDraft(page);
    await page.getByRole('button', { name: '稍后继续' }).click();
    await page.locator('.app-home').click();

    const openList = page.getByRole('button', { name: '查看 2 份草稿' });
    await openList.waitFor();
    assert.equal(await page.locator('#landing').getByText('拍了灯塔，晚点补照片').count(), 0);
    await openList.click();
    const title = page.getByRole('heading', { name: '本机草稿' });
    await page.waitForFunction(() => document.activeElement?.id === 'drafts-title');
    assert.equal(await dialog(page).isVisible(), false);
    const toolbar = await page.locator('.journal-toolbar').boundingBox();
    assert.ok((await title.boundingBox()).y >= toolbar.y + toolbar.height);
    assert.equal(await drafts(page).count(), 2);
    await page.keyboard.press('Tab');
    assert.match(await page.evaluate(() => document.activeElement.textContent), /晚饭吃到了/);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await dialog(page).waitFor();
    assert.equal(await text(page).inputValue(), '拍了灯塔，晚点补照片');
    assert.equal(await page.locator('#memory-date').inputValue(), '2024-04-19');
    const olderDraft = drafts(page).filter({ hasText: '拍了灯塔' });
    const originalButton = await olderDraft.elementHandle();
    await page.keyboard.press('Escape');
    await dialog(page).waitFor({ state: 'hidden' });
    await page.waitForFunction(node => node === document.activeElement, originalButton);
    assert.equal(await olderDraft.evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Enter');
    await dialog(page).waitFor();
    await page.locator('#save-memory').click();
    await card(page, '拍了灯塔，晚点补照片').waitFor();
    await page.locator('.app-home').click();
    await page.getByRole('button', { name: '继续草稿', exact: true }).click();
    await dialog(page).waitFor();
    assert.equal(await text(page).inputValue(), '晚饭吃到了想念很久的面');
  });
}

for (const width of [375, 1280]) {
  test(`photo-first editor promotes a photo and keeps the order after draft resume at ${width}px`, { timeout: 45000 }, async t => {
    const { page, context } = await fixture(t, { width, height: 670 });
    await page.waitForFunction(() => navigator.serviceWorker?.controller);
    await page.locator('.app-home').click();
    const files = await page.evaluate(async () => {
      return Promise.all([24, 48, 72].map(async canvasWidth => {
        const canvas = document.createElement('canvas');
        canvas.width = canvasWidth;
        canvas.height = canvasWidth === 24 ? 120 : 24;
        const blob = await new Promise(resolve => canvas.toBlob(resolve));
        return Array.from(new Uint8Array(await blob.arrayBuffer()));
      }));
    });
    const chooser = page.waitForEvent('filechooser');
    await page.locator('#landing label.file-picker').click();
    await (await chooser).setFiles(files.map((bytes, index) => ({
      name: `photo-${index}.png`, mimeType: 'image/png', buffer: Buffer.from(bytes)
    })));
    await dialog(page).waitFor();
    const editorPhotos = page.locator('#editor-media img');
    const widths = locator => locator.evaluateAll(async images => {
      await Promise.all(images.map(image => image.decode()));
      return images.map(image => image.naturalWidth);
    });
    assert.deepEqual(await widths(editorPhotos), [24, 48, 72]);
    assert.equal(await editorPhotos.first().evaluate(image => image.naturalHeight), 120);
    assert.equal(await editorPhotos.first().evaluate(image => getComputedStyle(image).objectFit), 'contain');
    const promote = page.getByRole('button', { name: '将第 3 项移到最前' });
    if (width === 375) await promote.click();
    else await promote.press('Enter');
    assert.deepEqual(await widths(editorPhotos), [72, 24, 48]);
    assert.equal(await page.evaluate(() => document.activeElement.textContent), '第一项');
    await storedDraft(page);
    await page.getByRole('button', { name: '稍后继续' }).click();
    await page.locator('.app-home').click();
    await context.setOffline(true);
    await page.reload();
    await page.getByRole('button', { name: '继续草稿', exact: true }).click();
    await dialog(page).waitFor();
    assert.deepEqual(await widths(editorPhotos), [72, 24, 48]);
    await page.locator('#save-memory').click();
    const thumbnails = page.locator('.memory-photo img');
    await thumbnails.last().scrollIntoViewIfNeeded();
    await page.waitForFunction(() => {
      const images = [...document.querySelectorAll('.memory-photo img')];
      return images.length === 3 && images.every(image => image.naturalWidth > 0);
    });
    assert.deepEqual(await widths(thumbnails), [72, 24, 48]);
    const [lead, upper, lower] = await page.locator('.memory-tile').evaluateAll(tiles =>
      tiles.map(tile => tile.getBoundingClientRect().toJSON()));
    assert.ok(lead.width > upper.width);
    assert.ok(lead.height > upper.height + lower.height);
    assert.equal(lead.y, upper.y);
    assert.equal(upper.x, lower.x);
    assert.equal(lead.bottom, lower.bottom);
    const thirdTile = page.getByRole('button', { name: '查看回忆图片 3' });
    await thirdTile.click();
    assert.deepEqual(await widths(page.locator('#media-stage img')), [48]);
    await page.keyboard.press('ArrowLeft');
    assert.deepEqual(await widths(page.locator('#media-stage img')), [24]);
    await page.keyboard.press('Escape');
    await page.locator('#media-dialog').waitFor({ state: 'hidden' });
    assert.equal(await thirdTile.evaluate(tile => tile === document.activeElement), true);
  });
}

for (const width of [375, 1280]) {
  test(`mixed media shares one viewer and returns to the video tile at ${width}px`, { timeout: 45000 }, async t => {
    const { page } = await fixture(t, { width, height: 670 });
    const bytes = await recordVideo(page);
    await page.evaluate(async videoBytes => {
      const { importMemories } = await import('./storage.js');
      const canvas = document.createElement('canvas');
      canvas.width = 32;
      canvas.height = 88;
      const photo = await new Promise(resolve => canvas.toBlob(resolve));
      const video = new Blob([Uint8Array.from(videoBytes)], { type: 'video/webm' });
      const media = Array.from({ length: 9 }, (_, index) => {
        const blob = index === 0 || index === 8 ? video : photo;
        return { id: `media-${index}`, name: `media-${index}`, type: blob.type, blob };
      });
      await importMemories([
        { id: 'newer', date: '2026-11-07', text: '后来的一页', media: [], createdAt: 2, updatedAt: 2 },
        { id: 'mixed', date: '2024-04-07', text: '一段回忆。'.repeat(120), media, createdAt: 1, updatedAt: 1 }
      ]);
      window.dispatchEvent(new Event('hashchange'));
    }, bytes);
    await page.getByLabel('跳到月份').selectOption('memory-month-2024-04');
    const entry = page.locator('[data-memory-id="mixed"]');
    assert.equal(await entry.locator('.memory-tile').count(), 4);
    const more = entry.getByRole('button', { name: '查看其余 5 项', exact: true });
    await more.click();
    assert.equal(await page.locator('#media-position').textContent(), '5 / 9');
    await page.goBack();
    await page.locator('#media-dialog').waitFor({ state: 'hidden' });
    assert.equal(await more.evaluate(button => button === document.activeElement), true);
    const tile = entry.getByRole('button', { name: '播放回忆视频 1' });
    await tile.click();
    const y = await page.evaluate(() => window.scrollY);
    const position = page.locator('#media-position');
    const player = page.locator('#media-stage video');
    await page.waitForFunction(() => document.querySelector('#media-stage video')?.videoWidth === 16);
    assert.equal(await position.textContent(), '1 / 9');
    assert.match(await page.locator('#media-caption').textContent(), /^一段回忆。.*…$/);
    assert.equal(await page.locator('#media-title').textContent(), '2024 年 4 月 7 日');
    await page.getByRole('button', { name: '下一项' }).click();
    const portrait = page.locator('#media-stage img');
    assert.equal(await portrait.evaluate(async image => { await image.decode(); return image.naturalHeight; }), 88);
    for (let index = 2; index < 9; index++) await page.keyboard.press('ArrowRight');
    assert.equal(await position.textContent(), '9 / 9');
    assert.equal(await player.count(), 1);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'media-prev');
    await page.keyboard.press('Enter');
    assert.equal(await position.textContent(), '8 / 9');
    for (let index = 8; index > 1; index--) await page.keyboard.press('ArrowLeft');
    assert.equal(await position.textContent(), '1 / 9');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'media-next');
    await page.keyboard.press('Enter');
    assert.equal(await position.textContent(), '2 / 9');
    const shortViewport = width === 375 ? { width: 667, height: 300 } : { width, height: 340 };
    await page.setViewportSize(shortViewport);
    const geometry = await page.locator('#media-dialog').evaluate(viewer => ({
      height: viewer.clientHeight,
      content: viewer.scrollHeight,
      stage: viewer.querySelector('#media-stage').clientHeight,
      image: viewer.querySelector('#media-stage img').clientHeight,
      controls: [...viewer.querySelectorAll('button')].map(button => {
        const rect = button.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom, height: rect.height };
      })
    }));
    assert.equal(geometry.content, geometry.height);
    assert.equal(geometry.image, geometry.stage);
    assert.ok(geometry.stage > 100);
    assert.ok(geometry.controls.every(control => control.top >= 0 && control.bottom <= shortViewport.height && control.height >= 44));
    await page.getByRole('button', { name: '下一项' }).click();
    assert.equal(await position.textContent(), '3 / 9');
    await page.setViewportSize({ width, height: 670 });
    await page.goBack();
    await page.locator('#media-dialog').waitFor({ state: 'hidden' });
    assert.equal(await tile.evaluate(button => document.activeElement === button), true);
    assert.equal(await page.evaluate(() => window.scrollY), y);
  });
}

for (const width of [375, 1280]) {
  test(`saving a photo from the homepage reveals the new memory at ${width}px`, { timeout: 45000 }, async t => {
    const { page } = await fixture(t, { width, height: 670 });
    await page.evaluate(async () => {
      const { importMemories } = await import('./storage.js');
      await importMemories(Array.from({ length: 12 }, (_, index) => ({
        id: `coast-${index}`, date: `${2025 - Math.floor(index / 3)}-${12 - index % 3}-07`,
        text: `海边 ${index}`, media: [], createdAt: 1, updatedAt: 1
      })));
      window.dispatchEvent(new Event('hashchange'));
    });
    const search = page.getByRole('searchbox');
    await search.fill('海边');
    await page.getByLabel('跳到月份').selectOption('memory-month-2022-11');
    assert.ok(await page.evaluate(() => window.scrollY) > 300);
    await page.locator('.app-home').click();
    const chooser = page.waitForEvent('filechooser');
    await page.locator('#landing label.file-picker').click();
    await (await chooser).setFiles({ name: 'cloud.png', mimeType: 'image/png', buffer: png });
    await dialog(page).waitFor();
    await page.locator('#memory-date').fill('2026-04-19');
    await text(page).fill('晾衣服时遇见云彩');
    await page.locator('#save-memory').click();
    const saved = card(page, '晾衣服时遇见云彩');
    await page.waitForFunction(() => document.activeElement?.matches('.memory-card'));
    assert.equal(await search.inputValue(), '');
    assert.equal(await saved.evaluate(node => node === document.activeElement), true);
    assert.equal(await saved.locator('time').getAttribute('datetime'), '2026-04-19');
    assert.equal(await saved.locator('.memory-photo img').count(), 1);
    const toolbar = await page.locator('.journal-toolbar').boundingBox();
    const box = await saved.boundingBox();
    assert.ok(box.y >= toolbar.y + toolbar.height);
    assert.ok(box.y < 670);
    assert.match(await page.locator('#toast').textContent(), /已清除搜索/);

    await search.fill('云彩');
    await page.getByText('找到 1 条回忆').waitFor();
    await edit(page, '晾衣服时遇见云彩');
    await text(page).fill('晾衣服时遇见一片云彩');
    await page.locator('#save-memory').click();
    await card(page, '晾衣服时遇见一片云彩').waitFor();
    assert.equal(await search.inputValue(), '云彩');
  });
}

for (const width of [320, 375, 1280]) {
  test(`sticky search shows matches and clears back to the original memory at ${width}px`, { timeout: 45000 }, async t => {
    const { page, context, url } = await fixture(t, { width, height: 680 }, { hasTouch: width <= 720 });
    const holdingHands = '👩🏽‍🤝‍👩🏻';
    const nearbyBefore = `${holdingHands}${'海'.repeat(23)}`;
    const nearbyAfter = `${'潮'.repeat(44)}${holdingHands}`;
    const emojiText = `山路 1。${'去散步，然后回家。'.repeat(18)}\n${holdingHands}走到了山顶。${holdingHands}又走了回来。`;
    const lateMatch = `${'路上的小事。\n'.repeat(24)}İstanbul 🌊 最後在海邊的燈塔下吃晚飯。隔天又回到燈塔。\nCafé de la Mer 和 Cafe\u0301 de la Mer 都是那家店。後來在 Sa\u0303o\n\n  Jorge 看了日落。门牌写作 ABC-123 和 ＡＢＣ－１２３。\n${nearbyBefore}望潮亭${nearbyAfter}以后`;
    await page.evaluate(async ({ lateText, emojiText }) => {
      const { importMemories } = await import('./storage.js');
      const canvas = document.createElement('canvas');
      canvas.width = 120;
      canvas.height = 360;
      const blob = await new Promise(resolve => canvas.toBlob(resolve));
      const photos = [1, 2, 3].map(id => ({ id: `portrait-${id}`, name: `${id}.png`, type: blob.type, blob }));
      await importMemories(Array.from({ length: 20 }, (_, index) => ({
        id: `entry-${index}`, date: index === 1 ? '2025-12-09' : `${2025 - Math.floor(index / 4)}-${12 - index % 4}-07`,
        text: index === 1 ? emojiText : `${index % 2 ? '山路' : '海风'} ${index}。${index === 0 ? lateText : '去散步，然后回家。'.repeat(18)}`,
        media: index === 0 ? photos : [], createdAt: 1, updatedAt: 1
      })));
      window.dispatchEvent(new Event('hashchange'));
    }, { lateText: lateMatch, emojiText });
    await page.getByLabel('跳到月份').selectOption('memory-month-2021-10');
    const oldMonth = page.locator('#memory-month-2021-10');
    const oldMonthTop = (await oldMonth.boundingBox()).y;
    assert.ok(await page.evaluate(() => window.scrollY) > 1000);
    const assertOldMonthPosition = () => page.waitForFunction(top =>
      Math.abs(document.querySelector('#memory-month-2021-10').getBoundingClientRect().top - top) <= 1,
    oldMonthTop, { timeout: 4000 });
    const search = page.getByRole('searchbox');
    await search.focus();
    const input = await page.context().newCDPSession(page);
    await input.send('Input.imeSetComposition', { text: 'haifeng', selectionStart: 7, selectionEnd: 7 });
    assert.equal(await search.inputValue(), 'haifeng');
    assert.equal(await page.locator('.memory-card').count(), 20);
    await assertOldMonthPosition();
    await input.send('Input.insertText', { text: '海风' });
    await input.detach();
    assert.equal(await search.inputValue(), '海风');
    assert.equal(await search.evaluate(node => node === document.activeElement), true);
    assert.equal(await page.getByText('找到 10 条回忆').count(), 1);
    assert.equal(await page.locator('.journal-search-context').textContent(), '关键词 · 海风');
    assert.equal(await page.locator('.memory-card').count(), 10);
    const clear = page.locator('.journal-toolbar').getByRole('button', { name: '清空搜索框' });
    assert.equal(await clear.count(), 1, 'A matching search should have a visible clear control in the toolbar');
    const target = await clear.boundingBox();
    assert.ok(target.width >= 44 && target.height >= 44);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    if (width <= 720) await clear.tap();
    else await clear.click();
    assert.equal(await search.inputValue(), '');
    assert.equal(await search.evaluate(node => node === document.activeElement), true);
    assert.equal(await page.locator('.memory-card').count(), 20);
    await assertOldMonthPosition();
    assert.equal(await clear.count(), 0);
    await search.fill('海风');
    await page.getByText('找到 10 条回忆').waitFor();
    const toolbar = await page.locator('.journal-toolbar').boundingBox();
    const first = page.locator('.memory-card').first();
    assert.match(await first.textContent(), /海风 0/);
    const box = await first.boundingBox();
    assert.ok(box.y >= toolbar.y + toolbar.height);
    assert.ok(box.y < 320);
    await page.getByLabel('跳到月份').selectOption('memory-month-2021-10');
    await search.fill('这次没有结果');
    const empty = page.getByRole('heading', { name: '没有找到相关回忆' });
    await empty.waitFor();
    const emptyBox = await empty.boundingBox();
    const emptyToolbar = await page.locator('.journal-toolbar').boundingBox();
    assert.ok(emptyBox.y >= emptyToolbar.y + emptyToolbar.height);
    assert.ok(emptyBox.y + emptyBox.height < 680);
    await page.reload();
    await empty.waitFor();
    await page.getByRole('button', { name: '清除搜索' }).click();
    assert.equal(await search.evaluate(node => node === document.activeElement), true);
    assert.equal(await page.locator('.memory-card').count(), 20);
    await assertOldMonthPosition();

    const original = page.locator('#memory-month-2021-10 .memory-card').first();
    const originalTop = (await original.boundingBox()).y;
    await search.fill('这次没有结果');
    const other = await context.newPage();
    await other.goto(url);
    await other.evaluate(async () => {
      const { importMemories } = await import('./storage.js');
      await importMemories([7, 8, 9].map(month => ({
        id: `newer-${month}`, date: `2026-0${month}-21`, text: '后来去了新的地方。'.repeat(30),
        media: [], createdAt: 2, updatedAt: 2
      })));
      const channel = new BroadcastChannel('ours-web-updates');
      channel.postMessage('local-change');
      channel.close();
    });
    await page.getByText('23 条回忆', { exact: true }).waitFor();
    await page.reload();
    await empty.waitFor();
    await page.getByRole('button', { name: '清除搜索' }).click();
    assert.equal(await page.locator('.memory-card').count(), 23);
    assert.equal(await search.evaluate(node => node === document.activeElement), true);
    assert.ok(Math.abs((await original.boundingBox()).y - originalTop) <= 1);
    await other.close();

    const dateResult = page.locator('.memory-card');
    const submitSearch = async value => {
      await search.fill(value);
      await search.press('Enter');
    };
    for (const value of ['2025-12-07', '2025/12/7', '２０２５ 年 １２ 月 ７ 日']) {
      await submitSearch(value);
      assert.deepEqual(await dateResult.evaluateAll(cards => cards.map(card => card.dataset.memoryId)), ['entry-0']);
      assert.equal(await dateResult.locator('.memory-photo').count(), 3);
      assert.equal(await dateResult.locator('mark').count(), 0);
    }
    await submitSearch('2025年12月');
    assert.deepEqual(await dateResult.evaluateAll(cards => cards.map(card => card.dataset.memoryId)), ['entry-1', 'entry-0']);
    await search.fill('2025-12-32');
    await empty.waitFor();
    await search.fill('2025-12-07');
    await page.reload();
    await dateResult.waitFor();
    assert.equal(await search.inputValue(), '2025-12-07');
    assert.equal(await dateResult.getAttribute('data-memory-id'), 'entry-0');
    await clear.click();
    assert.ok(Math.abs((await original.boundingBox()).y - originalTop) <= 1);

    await submitSearch('燈塔');
    const result = page.locator('.memory-card');
    assert.equal(await result.count(), 1);
    const snippet = result.locator('.memory-text');
    assert.equal(await snippet.locator('mark').textContent(), '燈塔');
    assert.match(await snippet.textContent(), /海邊的燈塔下吃晚飯/);
    await result.getByRole('button', { name: '展开正文' }).click();
    assert.equal(await snippet.textContent(), `海风 0。${lateMatch}`);
    assert.deepEqual(await snippet.locator('mark').allTextContents(), ['燈塔', '燈塔']);
    assert.equal(await result.locator('.memory-photo img').count(), 3);
    await result.getByRole('button', { name: '收起正文' }).click();
    assert.equal(await snippet.locator('mark').textContent(), '燈塔');
    await submitSearch('i\u0307stanbul');
    await result.getByRole('button', { name: '展开正文' }).click();
    assert.equal(await snippet.locator('mark').textContent(), 'İstanbul');
    assert.equal(await snippet.textContent(), `海风 0。${lateMatch}`);
    for (const query of ['CAFÉ DE LA MER', 'cafe\u0301 de la mer']) {
      await submitSearch(query);
      assert.equal(await result.count(), 1);
      assert.deepEqual(await snippet.locator('mark').allTextContents(), ['Café de la Mer', 'Cafe\u0301 de la Mer']);
      assert.equal(await snippet.textContent(), `海风 0。${lateMatch}`);
    }
    for (const query of ['SÃO JORGE', 'sa\u0303o   jorge', 'ＳＡ\u0303Ｏ　ＪＯＲＧＥ']) {
      await submitSearch(query);
      assert.equal(await result.count(), 1, 'The place name should match across a line break');
      assert.equal(await snippet.locator('mark').textContent(), 'Sa\u0303o\n\n  Jorge');
      assert.equal(await snippet.textContent(), `海风 0。${lateMatch}`);
    }
    await result.getByRole('button', { name: '收起正文' }).click();
    assert.equal(await snippet.locator('mark').textContent(), 'Sa\u0303o Jorge');
    await submitSearch('ＡＢＣ－１２３');
    assert.equal(await snippet.locator('mark').textContent(), 'ABC-123');
    await result.getByRole('button', { name: '展开正文' }).click();
    for (const query of ['ＡＢＣ－１２３', 'abc-123']) {
      await submitSearch(query);
      assert.deepEqual(await snippet.locator('mark').allTextContents(), ['ABC-123', 'ＡＢＣ－１２３']);
      assert.equal(await snippet.textContent(), `海风 0。${lateMatch}`);
    }
    await submitSearch('望潮亭');
    await result.getByRole('button', { name: '收起正文' }).click();
    assert.equal(await snippet.locator('mark').textContent(), '望潮亭');
    assert.equal(await snippet.textContent(), `…${nearbyBefore}望潮亭${nearbyAfter}…`);
    await result.getByRole('button', { name: '展开正文' }).click();
    assert.equal(await snippet.textContent(), `海风 0。${lateMatch}`);

    await submitSearch('👩');
    const emojiCard = page.locator('[data-memory-id="entry-1"]');
    const emojiExcerpt = emojiCard.locator('.memory-text');
    assert.equal(await emojiExcerpt.locator('mark').textContent(), holdingHands);
    await emojiCard.getByRole('button', { name: '展开正文' }).click();
    assert.deepEqual(await emojiExcerpt.locator('mark').allTextContents(), [holdingHands, holdingHands]);
    assert.equal(await emojiExcerpt.textContent(), emojiText);

    await submitSearch('2025-12-07');
    await edit(page, '望潮亭');
    await text(page).fill(`${lateMatch}\n晚饭后又去散步。`);
    await page.locator('#save-memory').click();
    await dialog(page).waitFor({ state: 'hidden' });
    await page.getByText('回忆已更新', { exact: true }).waitFor();
    assert.equal(await search.inputValue(), '2025-12-07');
    assert.equal(await result.count(), 1);
    await edit(page, '望潮亭');
    await page.locator('#memory-date').fill('2025-11-07');
    await page.locator('#save-memory').click();
    await dialog(page).waitFor({ state: 'hidden' });
    await page.getByText('回忆已更新，已清除搜索以显示这条回忆。', { exact: true }).waitFor();
    const moved = page.locator('#memory-month-2025-11 [data-memory-id="entry-0"]');
    await moved.waitFor();
    assert.equal(await search.inputValue(), '');
    assert.equal(await moved.locator('.memory-photo').count(), 3);
  });
}

for (const width of [375, 1280]) {
  test(`unpreviewable media keeps its original bytes and can be downloaded at ${width}px`, { timeout: 45000 }, async t => {
    const { page, context } = await fixture(t, { width, height: 670 });
    const bytes = Buffer.from('This fixture causes a browser decode error.');
    await page.locator('.app-home').click();
    const chooser = page.waitForEvent('filechooser');
    await page.locator('#landing label.file-picker').click();
    await (await chooser).setFiles([
      { name: 'original.heic', mimeType: 'image/heic', buffer: bytes },
      { name: 'next.png', mimeType: 'image/png', buffer: png }
    ]);
    await dialog(page).waitFor();
    await page.locator('#editor-media').getByText('无法预览').waitFor();
    await storedDraft(page);
    await page.getByRole('button', { name: '稍后继续' }).click();
    await page.locator('.app-home').click();
    await page.getByRole('button', { name: '继续草稿', exact: true }).click();
    await dialog(page).waitFor();
    await page.locator('#editor-media').getByText('无法预览').waitFor();
    await page.locator('#save-memory').click();
    const tile = page.getByRole('button', { name: '查看回忆图片 1' });
    await tile.getByText('无法预览').waitFor();
    await tile.click();
    await page.getByText('此浏览器无法预览这个文件。').waitFor();
    const fallback = await page.locator('.media-fallback').boundingBox();
    const x = Math.round(fallback.x + fallback.width * 0.85);
    const y = Math.round(fallback.y + fallback.height * 0.22);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x - 135, y }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await cdp.detach();
    assert.equal(await page.locator('#media-position').textContent(), '2 / 2');
    await page.locator('#media-stage img').waitFor();
    const originalLink = page.getByRole('link', { name: '下载原件' });
    const pngReady = page.waitForEvent('download');
    await originalLink.click();
    const pngDownload = await pngReady;
    assert.equal(pngDownload.suggestedFilename(), 'next.png');
    assert.deepEqual(await readFile(await pngDownload.path()), png);
    await page.keyboard.press('ArrowLeft');
    assert.equal(await page.locator('#media-position').textContent(), '1 / 2');
    const downloadReady = page.waitForEvent('download');
    await originalLink.click();
    const download = await downloadReady;
    assert.equal(download.suggestedFilename(), 'original.heic');
    assert.deepEqual(await readFile(await download.path()), bytes);
    await page.keyboard.press('Escape');
    await page.locator('#media-dialog').waitFor({ state: 'hidden' });
    assert.equal(await tile.evaluate(node => node === document.activeElement), true);
  });
}

for (const width of [375, 1280]) {
  test(`the homepage writing button focuses the editor and resumes an unfinished entry at ${width}px`, { timeout: 45000 }, async t => {
    const { page, context, url } = await fixture(t, { width, height: 670 });
    const write = page.getByRole('button', { name: '写一条回忆', exact: true }).and(page.locator('#home-write'));
    const homeUrl = url.split('#')[0];
    await page.goto(homeUrl);
    if (width === 375) await write.click();
    else await write.press('Enter');
    await page.waitForFunction(() => document.activeElement?.id === 'memory-text');
    assert.equal(await text(page).inputValue(), '');
    const draft = '今天在路上看到了第一场雪。';
    await page.keyboard.type(draft);
    await page.goBack();
    await dialog(page).waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement.id === 'home-write');
    await page.getByRole('button', { name: '继续草稿' }).waitFor();
    // A history-restored page can stay uncontrolled although the worker is ready for navigations.
    await page.waitForFunction(async () => (await navigator.serviceWorker.getRegistration())?.active?.state === 'activated');
    await context.setOffline(true);
    await page.reload();
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
    await write.click();
    await page.waitForFunction(() => document.activeElement?.id === 'memory-text');
    assert.equal(await text(page).inputValue(), draft);
    assert.equal(await text(page).evaluate(node => node.selectionStart), draft.length);
    await page.keyboard.type('后来太阳出来了。');
    await page.locator('#save-memory').click();
    await card(page, `${draft}后来太阳出来了。`).waitFor();
    await page.locator('.app-home').click();
    await page.locator('.nav-action').click();
    await card(page, draft).waitFor();
    assert.equal(await dialog(page).isVisible(), false);
  });
}

for (const width of [375, 1280]) {
  test(`removing photos keeps focus on the next available control at ${width}px`, { timeout: 45000 }, async t => {
    const { page } = await fixture(t, { width, height: 600 });
    await page.locator('.app-home').click();
    const chooser = page.waitForEvent('filechooser');
    await page.locator('#landing label.file-picker').click();
    await (await chooser).setFiles([1, 2, 3].map(index => ({ name: `photo-${index}.png`, mimeType: 'image/png', buffer: png })));
    await dialog(page).waitFor();
    const remove = index => page.getByRole('button', { name: `移除媒体 ${index}`, exact: true });
    const middle = remove(2);
    const hitArea = await middle.boundingBox();
    assert.ok(hitArea.width >= 44 && hitArea.height >= 44);
    if (width === 375) await middle.click();
    else await middle.press('Enter');
    assert.equal(await remove(2).evaluate(button => button === document.activeElement), true);
    assert.equal(await page.locator('#editor-media img').count(), 2);
    await page.keyboard.press('Enter');
    assert.equal(await remove(1).evaluate(button => button === document.activeElement), true);
    assert.equal(await page.locator('#editor-media img').count(), 1);
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('#media-input').evaluate(input => input === document.activeElement), true);
    assert.equal(await page.locator('#editor-media img').count(), 0);
    const [add] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: 5000 }),
      page.locator('label.add-media').click()
    ]);
    await add.setFiles({ name: 'replacement.png', mimeType: 'image/png', buffer: png });
    await storedDraft(page);
    assert.equal(await page.locator('#editor-media img').count(), 1);
    assert.deepEqual(await page.evaluate(async () => {
      const { readEditorDraft } = await import('./storage.js');
      return (await readEditorDraft('new')).media.map(item => item.name);
    }), ['replacement.png']);
  });
}

for (const width of [375, 1280]) {
  test(`closing a cleared new draft removes only the empty draft at ${width}px`, { timeout: 45000 }, async t => {
    const { page } = await fixture(t, { width, height: 670 });
    await page.locator('.app-home').click();
    const write = page.locator('#home-write');
    await write.click();
    await dialog(page).waitFor();
    const date = page.locator('#memory-date');
    const defaultDate = await date.inputValue();
    await text(page).fill('临时写的几个字');
    await storedDraft(page);
    await text(page).fill('   ');
    await page.getByRole('button', { name: '稍后继续' }).click();
    await dialog(page).waitFor({ state: 'hidden' });
    await page.locator('.app-home').click();
    await page.waitForFunction(async () => {
      const { readEditorDraft } = await import('./storage.js');
      return !(await readEditorDraft('new'));
    });
    assert.equal(await page.getByRole('button', { name: '继续草稿', exact: true }).count(), 0);

    await write.click();
    await dialog(page).waitFor();
    await date.fill('2024-04-19');
    await storedDraft(page);
    await page.getByRole('button', { name: '稍后继续' }).click();
    await page.locator('.app-home').click();
    await page.getByRole('button', { name: '继续草稿', exact: true }).click();
    await dialog(page).waitFor();
    assert.equal(await date.inputValue(), '2024-04-19');
    await date.fill(defaultDate);
    await storedDraft(page);
    if (width === 1280) {
      await page.evaluate(async () => {
        const { readEditorDraft, writeEditorDraft } = await import('./storage.js');
        const draft = await readEditorDraft('new');
        await writeEditorDraft('new', draft.version, { ...draft, text: '另一页面记录了新内容', version: crypto.randomUUID() });
      });
    }
    await page.getByRole('button', { name: '稍后继续' }).click();
    await dialog(page).waitFor({ state: 'hidden' });
    if (width === 1280) {
      const draft = page.locator('#drafts-list button').filter({ hasText: '另一页面记录了新内容' });
      await draft.click();
      await dialog(page).waitFor();
      assert.equal(await text(page).inputValue(), '另一页面记录了新内容');
    } else {
      await page.locator('#drafts-panel').waitFor({ state: 'hidden' });
    }
  });
}

for (const width of [375, 1280]) {
  test(`a second homepage offers the autosaved draft before the editor closes at ${width}px`, { timeout: 45000 }, async t => {
    const { page, context, url } = await fixture(t, { width, height: 670 });
    const other = await context.newPage();
    await other.goto(url.split('#')[0]);
    const resume = other.getByRole('button', { name: '继续草稿', exact: true });
    assert.equal(await resume.isVisible(), false);

    await page.locator('.app-home').click();
    await page.locator('#home-write').click();
    const draft = '下班路过一家新开的花店。';
    await text(page).fill(draft);
    await storedDraft(page);
    await resume.waitFor();
    assert.equal(await dialog(page).isVisible(), true);
    assert.equal(await other.locator('#landing').getByText(draft, { exact: true }).count(), 0);
    await resume.click();
    await dialog(other).waitFor();
    assert.equal(await text(other).inputValue(), draft);
    await other.getByRole('button', { name: '稍后继续' }).click();
    await other.locator('.app-home').click();
    await resume.waitFor();
    await resume.focus();

    await page.locator('#save-memory').click();
    await card(page, draft).waitFor();
    await resume.waitFor({ state: 'hidden' });
    assert.equal(await other.locator('#home-write').evaluate(button => button === document.activeElement), true);
    await other.keyboard.press('Enter');
    await dialog(other).waitFor();
    assert.equal(await text(other).inputValue(), '');
  });
}

for (const width of [375, 1280]) {
  test(`a focused draft stays visible before and after editing when another tab reorders drafts at ${width}px`, { timeout: 45000 }, async t => {
    const { page, context, url } = await fixture(t, { width, height: 490 });
    await page.evaluate(async () => {
      const { importMemories, readLocal, writeEditorDraft } = await import('./storage.js');
      const canvas = document.createElement('canvas');
      canvas.width = 40;
      canvas.height = 120;
      const blob = await new Promise(resolve => canvas.toBlob(resolve));
      const media = [1, 2, 3].map(id => ({ id: `portrait-${id}`, name: `${id}.png`, type: blob.type, blob }));
      const records = Array.from({ length: 16 }, (_, index) => ({
        id: `draft-record-${index}`, date: `2025-${String(1 + index % 8).padStart(2, '0')}-${String(index + 1).padStart(2, '0')}`,
        text: `海边散步 ${index}。\n`.repeat(40), media, createdAt: index + 1, updatedAt: index + 1
      }));
      await importMemories(records);
      const { revision } = await readLocal();
      for (const record of records) {
        const key = `edit:${record.id}`;
        await writeEditorDraft(key, undefined, {
          key, memoryId: record.id, revision, version: crypto.randomUUID(), date: record.date, text: record.text,
          media: record.media, createdAt: record.createdAt, updatedAt: record.updatedAt
        });
      }
      window.dispatchEvent(new Event('hashchange'));
    });
    const target = '[data-draft-key="edit:draft-record-0"]';
    const draft = page.locator(target);
    await draft.waitFor();
    const other = await context.newPage();
    await other.goto(url);
    await openBy(other, other.locator(target));
    await draft.evaluate(button => {
      button.scrollIntoView({ block: 'center', behavior: 'instant' });
      button.focus({ preventScroll: true });
    });
    const originalTop = (await draft.boundingBox()).y;
    const revised = '那天在海边看到了两只白鹭。';
    await text(other).fill(revised);
    await storedDraft(other);
    await draft.getByText(revised, { exact: true }).waitFor({ state: 'attached' });
    assert.equal(await drafts(page).first().getAttribute('data-draft-key'), 'edit:draft-record-0');
    assert.equal(await draft.evaluate(button => button === document.activeElement), true);
    const newTop = (await draft.boundingBox()).y;
    assert.ok(Math.abs(newTop - originalTop) <= 1, `The focused draft moved from ${originalTop} to ${newTop}`);
    await page.keyboard.press('Enter');
    await dialog(page).waitFor();
    assert.equal(await text(page).inputValue(), revised);
    assert.equal(await page.locator('#memory-date').inputValue(), '2025-01-01');
    assert.equal(await page.locator('#save-copy').isVisible(), false);
    assert.equal(await page.locator('.editor-media-item').count(), 3);

    await other.evaluate(async () => {
      const { readEditorDraft, writeEditorDraft } = await import('./storage.js');
      for (const index of [1, 2, 3, 4]) {
        const key = `edit:draft-record-${index}`;
        const draft = await readEditorDraft(key);
        await writeEditorDraft(key, draft.version, { ...draft, updatedAt: Date.now() + index, version: crypto.randomUUID() });
      }
      const channel = new BroadcastChannel('ours-web-updates');
      channel.postMessage('draft-change');
      channel.close();
    });
    await page.waitForFunction(selector => document.querySelector('#drafts-list li:nth-child(5) button')?.matches(selector), target);
    await page.keyboard.press('Escape');
    await dialog(page).waitFor({ state: 'hidden' });
    await page.waitForFunction(selector => document.activeElement.matches(selector), target);
    assert.ok(Math.abs((await draft.boundingBox()).y - newTop) <= 1);
    await page.keyboard.press('Enter');
    await dialog(page).waitFor();
    assert.equal(await text(page).inputValue(), revised);

    const confirmDiscard = other.waitForEvent('dialog').then(prompt => prompt.accept());
    await Promise.all([confirmDiscard, other.locator('#discard-draft').click()]);
    await draft.waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    await dialog(page).waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#drafts-title').evaluate(title => {
      const bounds = title.getBoundingClientRect();
      const toolbar = document.querySelector('.journal-toolbar').getBoundingClientRect();
      return title === document.activeElement && bounds.top >= toolbar.bottom && bounds.bottom <= innerHeight;
    }), true);
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.querySelector('#drafts-list button') === document.activeElement), true);
  });
}

for (const width of [375, 1280]) {
  test(`closing a photo restores its position after another tab adds memories at ${width}px`, { timeout: 45000 }, async t => {
    const { page, context, url } = await fixture(t, { width, height: 670 });
    await page.evaluate(async bytes => {
      const { importMemories } = await import('./storage.js');
      const blob = new Blob([Uint8Array.from(bytes)], { type: 'image/png' });
      await importMemories([{
        id: 'old-photo', date: '2024-04-07', text: '海边的旧照片', createdAt: 1, updatedAt: 1,
        media: [{ id: 'photo', name: 'shore.png', type: blob.type, blob }]
      }]);
      window.dispatchEvent(new Event('hashchange'));
    }, [...png]);
    const tile = card(page, '海边的旧照片').getByRole('button', { name: '查看回忆图片 1' });
    await tile.click();
    await page.locator('#media-dialog').waitFor();
    const originalY = (await tile.boundingBox()).y;
    const other = await context.newPage();
    await other.goto(url);
    await other.evaluate(async () => {
      const { importMemories } = await import('./storage.js');
      await importMemories(Array.from({ length: 10 }, (_, index) => ({
        id: `new-${index}`, date: `2025-${String(index + 1).padStart(2, '0')}-01`,
        text: '另一段回忆。'.repeat(25), createdAt: index + 2, updatedAt: index + 2, media: []
      })));
      const updates = new BroadcastChannel('ours-web-updates');
      updates.postMessage('local-change');
      updates.close();
    });
    await page.waitForFunction(() => document.querySelectorAll('.memory-card').length === 11);
    await page.keyboard.press('Escape');
    await page.locator('#media-dialog').waitFor({ state: 'hidden' });
    assert.equal(await tile.evaluate(button => button === document.activeElement), true);
    assert.ok(Math.abs((await tile.boundingBox()).y - originalY) <= 1);
  });
}

for (const width of [375, 1280]) {
  test(`viewer history and focus survive photo reordering and removal at ${width}px`, { timeout: 45000 }, async t => {
    const { page, context, url } = await fixture(t, { width, height: 670 });
    await page.evaluate(async () => {
      const { importMemories } = await import('./storage.js');
      const media = await Promise.all([32, 64, 96].map(async width => {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = 300;
        return {
          id: `shore-${width}`, name: `shore-${width}.png`, type: 'image/png',
          blob: await new Promise(resolve => canvas.toBlob(resolve))
        };
      }));
      const later = [5, 6, 7].map(month => ({
        id: `walk-${month}`, date: `2024-0${month}-07`, text: '夕阳下的散步。\n'.repeat(50),
        createdAt: 1, updatedAt: 1, media
      }));
      await importMemories([...later, {
        id: 'shore-album', date: '2024-04-07', text: '海边相册\n' + '涨潮前的海风。\n'.repeat(20),
        createdAt: 1, updatedAt: 1, media
      }]);
      window.dispatchEvent(new Event('hashchange'));
    });
    const album = card(page, '海边相册');
    const opener = album.getByRole('button', { name: '查看回忆图片 1' });
    await opener.scrollIntoViewIfNeeded();
    await opener.focus();
    const openerTop = (await opener.boundingBox()).y;
    const other = await context.newPage();
    await other.goto(url);
    await other.evaluate(async () => {
      const { importMemories } = await import('./storage.js');
      await importMemories([{
        id: 'later', date: '2025-07-08', text: '另一段海边日记。'.repeat(40), media: [], createdAt: 2, updatedAt: 2
      }]);
      const updates = new BroadcastChannel('ours-web-updates');
      updates.postMessage('local-change');
      updates.close();
    });
    await page.getByText('5 条回忆', { exact: true }).waitFor();
    assert.equal(await opener.evaluate(node => node === document.activeElement), true);
    assert.ok(Math.abs((await opener.boundingBox()).y - openerTop) <= 1);
    await page.keyboard.press('Enter');
    await page.locator('#media-dialog').waitFor();
    await page.keyboard.press('ArrowRight');
    const viewedWidth = () => page.locator('#media-stage img').evaluate(async image => {
      await image.decode();
      return image.naturalWidth;
    });
    assert.equal(await viewedWidth(), 64);
    await edit(other, '海边相册');
    await other.getByRole('button', { name: '将第 3 项移到最前' }).click();
    await other.locator('#save-memory').click();
    await page.waitForFunction(() => document.querySelector('[data-memory-id="shore-album"] .memory-photo img')?.naturalWidth === 96);
    await page.goBack();
    await page.locator('#media-dialog').waitFor({ state: 'hidden' });
    const original = album.getByRole('button', { name: '查看回忆图片 2' });
    assert.equal(await original.evaluate(node => node === document.activeElement), true);
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    assert.ok((await original.boundingBox()).y > 670);
    await page.goForward();
    await page.locator('#media-dialog').waitFor();
    assert.equal(await viewedWidth(), 64);
    assert.equal(await page.locator('#media-position').textContent(), '3 / 3');
    await page.keyboard.press('Escape');
    await page.locator('#media-dialog').waitFor({ state: 'hidden' });
    assert.equal(await original.evaluate(node => {
      const { top, bottom } = node.getBoundingClientRect();
      const toolbar = document.querySelector('.journal-toolbar').getBoundingClientRect();
      return node === document.activeElement && top >= toolbar.bottom && bottom <= innerHeight;
    }), true, 'Closing the reopened viewer should return to a visible thumbnail');
    await page.goForward();
    await page.locator('#media-dialog').waitFor();
    await page.reload();
    await page.locator('#media-dialog').waitFor();
    assert.equal(await viewedWidth(), 64);
    await page.locator('#media-close').click();
    await page.locator('#media-dialog').waitFor({ state: 'hidden' });
    assert.equal(await original.evaluate(node => node === document.activeElement), true);
    await edit(other, '海边相册');
    await other.getByRole('button', { name: '将第 3 项移到最前' }).click();
    await other.locator('#save-memory').click();
    const reordered = album.getByRole('button', { name: '查看回忆图片 3' });
    await page.waitForFunction(() => document.querySelector('[data-media-id="shore-32"][data-media-index="2"]'));
    assert.equal(await reordered.evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Enter');
    await page.locator('#media-dialog').waitFor();
    assert.equal(await viewedWidth(), 32);
    await edit(other, '海边相册');
    await other.getByRole('button', { name: '移除媒体 3', exact: true }).click();
    await other.locator('#save-memory').click();
    await reordered.waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    await page.locator('#media-dialog').waitFor({ state: 'hidden' });
    assert.equal(await album.locator('[data-media-id="shore-96"]').evaluate(node => {
      const bounds = node.getBoundingClientRect();
      const toolbarBottom = document.querySelector('.journal-toolbar').getBoundingClientRect().bottom;
      return node === document.activeElement && bounds.top < innerHeight && bounds.bottom > toolbarBottom;
    }), true, 'Closing after the last photo is removed should focus the nearest remaining thumbnail');
    await page.keyboard.press('Enter');
    await page.locator('#media-dialog').waitFor();
    assert.equal(await page.locator('#media-position').textContent(), '2 / 2');
    assert.equal(await viewedWidth(), 96);
    await page.keyboard.press('Escape');
    await page.locator('#media-dialog').waitFor({ state: 'hidden' });
    const first = album.getByRole('button', { name: '查看回忆图片 1', exact: true });
    await first.focus();
    await edit(other, '海边相册');
    await other.getByRole('button', { name: '移除媒体 1', exact: true }).click();
    await other.locator('#save-memory').click();
    await album.locator('[data-media-id="shore-64"]').waitFor({ state: 'detached' });
    assert.equal(await first.evaluate(node => node === document.activeElement && node.dataset.mediaId === 'shore-96'), true);
  });
}

for (const width of [375, 1280]) {
  test(`the jumped month keeps focus and position when another tab adds a newer memory at ${width}px`, { timeout: 45000 }, async t => {
    const { page, context, url } = await fixture(t, { width, height: 670 });
    await page.evaluate(async () => {
      const { importMemories } = await import('./storage.js');
      await importMemories(Array.from({ length: 6 }, (_, index) => ({
        id: `month-${index}`, date: `2025-0${index + 1}-05`,
        text: '这天在城里走了很久。'.repeat(26), createdAt: 1, updatedAt: 1, media: []
      })));
      window.dispatchEvent(new Event('hashchange'));
    });
    const monthId = 'memory-month-2025-03';
    await page.getByLabel('跳到月份').selectOption(monthId);
    const heading = page.locator(`#${monthId} .month-title`);
    assert.equal(await heading.evaluate(node => node === document.activeElement), true);
    const before = (await heading.boundingBox()).y;

    const other = await context.newPage();
    await other.goto(url);
    await other.evaluate(async () => {
      const { importMemories } = await import('./storage.js');
      await importMemories([{
        id: 'newer-memory', date: '2025-07-07', text: '晚饭后散步。', createdAt: 2, updatedAt: 2, media: []
      }]);
      const updates = new BroadcastChannel('ours-web-updates');
      updates.postMessage('local-change');
      updates.close();
    });
    await card(page, '晚饭后散步。').waitFor();
    assert.equal(await heading.evaluate(node => node === document.activeElement), true);
    assert.ok(Math.abs((await heading.boundingBox()).y - before) <= 1);
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(id => document.activeElement.closest('.month-group')?.id, monthId), monthId);
  });
}

for (const width of [375, 1280]) {
  test(`long text retains its position across another tab's changes and when collapsed at ${width}px`, { timeout: 45000 }, async t => {
    const { page, context, url } = await fixture(t, { width, height: 670 }, { reducedMotion: 'reduce' });
    await page.evaluate(async () => {
      const { importMemories } = await import('./storage.js');
      const canvas = document.createElement('canvas');
      canvas.width = 220;
      canvas.height = 490;
      const blob = await new Promise(resolve => canvas.toBlob(resolve));
      await importMemories(Array.from({ length: 8 }, (_, index) => ({
        id: `walk-${index}`, date: `2025-${String(12 - index).padStart(2, '0')}-07`,
        text: index === 3 ? '沿街散步，走到河堤时，路灯已经亮了。\n'.repeat(160) : '一段旧回忆',
        createdAt: 1, updatedAt: 1,
        media: (index === 3 ? [0, 1, 2] : [0]).map(photo => ({
          id: `photo-${photo}`, name: 'portrait.png', type: 'image/png', blob
        }))
      })));
      window.dispatchEvent(new Event('hashchange'));
    });
    await page.getByLabel('跳到月份').selectOption('memory-month-2025-09');
    const current = page.locator('[data-memory-id="walk-3"]');
    const toggle = current.locator('.memory-expand');
    const actions = current.getByRole('button', { name: '回忆操作' });
    assert.equal(await current.locator('.memory-edit').isVisible(), false);
    await actions.click();
    for (const control of await current.locator('.memory-menu button, .memory-expand').all()) {
      const { width, height } = await control.boundingBox();
      assert.ok(width >= 44 && height >= 44);
    }
    await page.keyboard.press('Escape');
    assert.equal(await actions.evaluate(button => button === document.activeElement), true);
    assert.equal(await actions.getAttribute('aria-expanded'), 'false');
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    await toggle.scrollIntoViewIfNeeded();
    const before = (await toggle.boundingBox()).y;
    const other = await context.newPage();
    await other.goto(url);
    const addNewer = months => other.evaluate(async months => {
      const { importMemories } = await import('./storage.js');
      await importMemories(months.map(index => ({
        id: `newer-${index}`, date: `2026-0${index}-21`, text: '补上了那天的散步。'.repeat(24),
        createdAt: index + 1, updatedAt: index + 1, media: []
      })));
      const updates = new BroadcastChannel('ours-web-updates');
      updates.postMessage('local-change');
      updates.close();
    }, months);
    await addNewer([7, 8, 9]);
    await page.getByText('11 条回忆', { exact: true }).waitFor();
    assert.equal(await toggle.evaluate(button => button === document.activeElement), true);
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    assert.ok(Math.abs((await toggle.boundingBox()).y - before) <= 1);
    await page.keyboard.press('Enter');
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.ok(Math.abs((await toggle.boundingBox()).y - before) <= 1);
    assert.equal(await toggle.evaluate(button => {
      const { left, top, width, height } = button.getBoundingClientRect();
      return document.elementFromPoint(left + width / 2, top + height / 2) === button;
    }), true);
    await toggle.click();
    const paragraph = current.locator('.memory-text');
    const scrollIntoParagraph = async () => {
      await page.mouse.move(width / 2, 320);
      const target = await paragraph.evaluate(node => node.getBoundingClientRect().top + 320);
      await page.mouse.wheel(0, target);
      await page.waitForFunction(() => {
        const top = document.querySelector('[data-memory-id="walk-3"] .memory-text').getBoundingClientRect().top;
        return top < -270 && top > -370;
      });
      return (await paragraph.boundingBox()).y;
    };
    await toggle.blur();
    const readingTop = await scrollIntoParagraph();
    assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
    await addNewer([4, 5, 6]);
    await page.getByText('14 条回忆', { exact: true }).waitFor();
    const restoredTop = (await paragraph.boundingBox()).y;
    assert.ok(Math.abs(restoredTop - readingTop) <= 1,
      `paragraph moved from y=${Math.round(readingTop)} to y=${Math.round(restoredTop)}`);
    assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    await page.getByLabel('跳到月份').selectOption('memory-month-2025-09');
    const heading = page.locator('#memory-month-2025-09 .month-title');
    const sameMonthTop = await scrollIntoParagraph();
    assert.equal(await heading.evaluate(node => node === document.activeElement && node.getBoundingClientRect().bottom < 0), true);
    await other.evaluate(async () => {
      const { importMemories } = await import('./storage.js');
      await importMemories([20, 21].map(day => ({
        id: `september-${day}`, date: `2025-09-${day}`, text: '同一个月的另一段回忆。'.repeat(40),
        createdAt: day, updatedAt: day, media: []
      })));
      const updates = new BroadcastChannel('ours-web-updates');
      updates.postMessage('local-change');
      updates.close();
    });
    await page.getByText('16 条回忆', { exact: true }).waitFor();
    const topBeforeHome = (await paragraph.boundingBox()).y;
    assert.ok(Math.abs(topBeforeHome - sameMonthTop) <= 1,
      `inserting entries in the same month moved the paragraph from y=${sameMonthTop} to y=${topBeforeHome}`);
    assert.equal(await heading.evaluate(node => node === document.activeElement), true);
    await page.goBack();
    await page.locator('#landing').waitFor();
    await addNewer([1, 2, 3]);
    const expectReadingPosition = async expected => {
      try {
        await page.waitForFunction(top => {
          const node = document.querySelector('[data-memory-id="walk-3"] .memory-text');
          return !document.querySelector('#app').hidden && node && Math.abs(node.getBoundingClientRect().top - top) <= 2;
        }, expected, { timeout: 3000 });
      } catch (error) {
        const result = await paragraph.evaluate(node => ({
          paragraphTop: node.getBoundingClientRect().top,
          cardTop: node.closest('.memory-card').getBoundingClientRect().top,
          scrollY: window.scrollY,
          saved: sessionStorage.getItem(`ours-web-browse:${new URL('./', location.href).pathname}`)
        }));
        throw new Error(`Expected y=${expected}, got ${JSON.stringify(result)}`, { cause: error });
      }
    };
    await page.goForward();
    await page.getByText('19 条回忆', { exact: true }).waitFor();
    await expectReadingPosition(topBeforeHome);
    const topBeforeReload = (await paragraph.boundingBox()).y;
    await page.reload();
    await expectReadingPosition(topBeforeReload);
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    await current.getByRole('button', { name: '查看回忆图片 1' }).click();
    await page.locator('#media-dialog').waitFor();
    assert.equal(await page.locator('#media-position').textContent(), '1 / 3');
  });
}

for (const width of [375, 1280]) {
  test(`the editor shows the media limit next to Add without hiding it behind the footer at ${width}px`, { timeout: 45000 }, async t => {
    const { page, url } = await fixture(t, { width, height: 670 });
    await page.goto(url.split('#')[0]);
    const files = Array.from({ length: 9 }, (_, index) => ({ name: `portrait-${index}.png`, mimeType: 'image/png', buffer: png }));
    const homeChooser = page.waitForEvent('filechooser');
    await page.locator('#home-media').evaluate(input => input.click());
    await (await homeChooser).setFiles(files);
    await storedDraft(page);
    const media = page.locator('.editor-media-item');
    const selected = page.locator('#editor-media-count');
    assert.equal(await media.count(), 9);
    assert.equal(await selected.textContent(), '已选 9 / 9 项');
    const add = page.locator('label.add-media');
    const chooser = page.waitForEvent('filechooser');
    await add.click();
    await (await chooser).setFiles(files[0]);
    const feedback = page.locator('#editor-media-error');
    await feedback.waitFor();
    assert.match(await feedback.textContent(), /最多添加 9 个/);
    assert.equal(await media.count(), 9);
    assert.equal(await feedback.evaluate(node => {
      const { top, bottom, left } = node.getBoundingClientRect();
      const footer = document.querySelector('#editor-form .dialog-actions').getBoundingClientRect();
      return top >= 0 && bottom <= footer.top && document.elementFromPoint(left + 5, top + 5) === node;
    }), true);
    await page.getByRole('button', { name: '移除媒体 1', exact: true }).click();
    await feedback.waitFor({ state: 'hidden' });
    assert.equal(await selected.textContent(), '已选 8 / 9 项');
    const retry = page.waitForEvent('filechooser');
    await add.click();
    await (await retry).setFiles(files[0]);
    await media.nth(8).waitFor();
    assert.equal(await media.count(), 9);
    assert.equal(await selected.textContent(), '已选 9 / 9 项');
    await storedDraft(page);
    await page.locator('#keep-draft').click();
    await page.locator('.app-home').click();
    await page.getByRole('button', { name: '继续草稿', exact: true }).click();
    await dialog(page).waitFor();
    assert.equal(await selected.textContent(), '已选 9 / 9 项');
  });
}

for (const width of [375, 1280]) {
  test(`month backfill uses that month and preserves an existing draft at ${width}px`, { timeout: 45000 }, async t => {
    const { page } = await fixture(t, { width, height: 670 });
    await page.evaluate(async () => {
      const { importMemories } = await import('./storage.js');
      await importMemories([9, 10, 11].map(month => ({
        id: `older-${month}`, date: `2025-${String(month).padStart(2, '0')}-20`,
        text: '回忆片段。'.repeat(24), createdAt: 1, updatedAt: 1, media: []
      })));
      window.dispatchEvent(new Event('hashchange'));
    });
    const monthId = 'memory-month-2025-09';
    const month = page.locator(`#${monthId}`);
    await page.locator('.journal-toolbar').evaluate(toolbar => { toolbar.style.fontSize = '30px'; });
    await page.getByLabel('跳到月份').selectOption(monthId);
    const backfill = month.getByRole('button', { name: '补记 2025 年 9 月' });
    assert.equal(await backfill.evaluate(button => {
      const { top } = button.getBoundingClientRect();
      const toolbar = document.querySelector('.journal-toolbar').getBoundingClientRect();
      return top >= toolbar.bottom + 8;
    }), true);
    await page.keyboard.press('Tab');
    assert.equal(await backfill.evaluate(button => button === document.activeElement), true);
    await page.keyboard.press('Enter');
    await dialog(page).waitFor();
    const date = page.locator('#memory-date');
    assert.equal(await date.inputValue(), '2025-09-01');
    assert.equal(await date.evaluate(input => input === document.activeElement), true);
    await page.locator('#keep-draft').click();
    await dialog(page).waitFor({ state: 'hidden' });
    const october = page.getByRole('button', { name: '补记 2025 年 10 月' });
    await october.click();
    await dialog(page).waitFor();
    assert.equal(await date.inputValue(), '2025-10-01');
    await date.fill('2025-09-01');
    await storedDraft(page);
    await page.locator('#keep-draft').click();
    await dialog(page).waitFor({ state: 'hidden' });
    await backfill.click();
    await dialog(page).waitFor();
    assert.match(await page.locator('#editor-date-note').textContent(), /沿用原草稿/);
    await page.locator('#keep-draft').click();
    await dialog(page).waitFor({ state: 'hidden' });
    await october.click();
    await dialog(page).waitFor();
    assert.equal(await date.inputValue(), '2025-09-01');
    await date.fill('2025-09-16');
    await text(page).fill('补记中秋前一起去的海边。');
    await storedDraft(page);
    await page.locator('#keep-draft').click();
    await dialog(page).waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '补记 2025 年 10 月' }).click();
    await dialog(page).waitFor();
    assert.equal(await date.inputValue(), '2025-09-16');
    assert.equal(await text(page).inputValue(), '补记中秋前一起去的海边。');
    assert.match(await page.locator('#editor-date-note').textContent(), /沿用原草稿/);
    await page.locator('#save-memory').click();
    const saved = month.locator('.memory-card').filter({ hasText: '补记中秋前一起去的海边。' });
    await saved.waitFor();
    assert.equal(await saved.locator('time').getAttribute('datetime'), '2025-09-16');
  });
}

test('leaving the narrow journal tools with the keyboard dismisses the panel', { timeout: 45000 }, async t => {
  const { page } = await fixture(t, { width: 375, height: 670 });
  const tools = page.locator('#journal-tools');
  const summary = tools.locator('summary');
  const quickMedia = page.locator('#quick-media');
  assert.equal(await page.getByRole('searchbox').count(), 0);
  const backup = tools.getByRole('button', { name: '备份与导入' });
  const sync = tools.getByRole('button', { name: '同步设置' });
  for (const width of [375, 670]) {
    await page.setViewportSize({ width, height: 670 });
    await summary.focus();
    await page.keyboard.press('Enter');
    await backup.waitFor();
    await page.keyboard.press('Tab');
    assert.equal(await backup.evaluate(button => button === document.activeElement), true);
    await page.keyboard.press('Escape');
    assert.equal(await summary.evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Enter');
    await backup.waitFor();
    await page.keyboard.press('Shift+Tab');
    assert.equal(await quickMedia.evaluate(node => node === document.activeElement), true);
    await backup.waitFor({ state: 'hidden' });

    for (const [button, dialogId, close] of [[backup, '#backup-dialog', '[data-close-backup]'], [sync, '#sync-dialog', '[data-close-sync]']]) {
      await summary.click();
      await button.click();
      await page.locator(dialogId).waitFor();
      await page.locator(close).click();
      await page.waitForFunction(() => document.querySelector('#journal-tools summary') === document.activeElement);
      assert.equal(await tools.evaluate(node => node.open), false);
    }
  }
  await page.setViewportSize({ width: 1280, height: 670 });
  await page.locator('.app-sidebar [data-open-backup]').click();
  await page.locator('#backup-dialog').waitFor();
});

test('the populated journal toolbar follows the same visual and keyboard order', { timeout: 45000 }, async t => {
  const { page } = await fixture(t, { width: 375, height: 670 });
  await page.evaluate(async () => {
    const { importMemories } = await import('./storage.js');
    await importMemories([{ id: 'shore', date: '2025-04-05', text: '一起去看海。', createdAt: 1, updatedAt: 1, media: [] }]);
    window.dispatchEvent(new Event('hashchange'));
  });
  const search = page.getByRole('searchbox');
  const month = page.getByLabel('跳到月份');
  await month.waitFor();
  for (const width of [375, 1280]) {
    await page.setViewportSize({ width, height: 670 });
    await search.focus();
    const searchBox = await search.boundingBox();
    const monthBox = await month.boundingBox();
    await page.keyboard.press('Tab');
    assert.ok(monthBox.x >= searchBox.x + searchBox.width);
    assert.ok(Math.abs(monthBox.y + monthBox.height / 2 - searchBox.y - searchBox.height / 2) <= 2);
    assert.equal(await month.evaluate(node => node === document.activeElement), true);
  }
});

for (const width of [375, 1280]) {
  test(`the empty journal starts recording directly from a photo at ${width}px`, { timeout: 45000 }, async t => {
    const { page, context, url } = await fixture(t, { width, height: 670 });
    const empty = page.locator('.empty-state');
    await openBy(page, empty.getByRole('button', { name: '写一条回忆', exact: true }));
    assert.equal(await text(page).evaluate(input => input === document.activeElement), true);
    await page.keyboard.type('从键盘接着写。');
    await storedDraft(page);
    await page.locator('#keep-draft').click();
    await dialog(page).waitFor({ state: 'hidden' });
    await openBy(page, page.locator('[data-new]:visible'));
    assert.equal(await text(page).inputValue(), '从键盘接着写。');
    assert.equal(await text(page).evaluate(input =>
      input === document.activeElement && input.selectionStart === input.value.length
    ), true);
    page.once('dialog', prompt => prompt.accept());
    await page.locator('#discard-draft').click();
    await dialog(page).waitFor({ state: 'hidden' });
    const pick = empty.getByRole('button', { name: '选照片', exact: true });
    const cancel = page.waitForEvent('filechooser');
    await pick.focus();
    await page.keyboard.press('Enter');
    await (await cancel).setFiles([]);
    assert.equal(await dialog(page).isVisible(), false);
    const chooser = page.waitForEvent('filechooser');
    await pick.click();
    await (await chooser).setFiles({ name: 'first-photo.png', mimeType: 'image/png', buffer: png });
    await storedDraft(page);
    assert.equal(await page.locator('#editor-media img').count(), 1);
    await page.getByRole('button', { name: '稍后继续' }).click();
    await dialog(page).waitFor({ state: 'hidden' });
    assert.equal(await pick.evaluate(button => button === document.activeElement), true);

    const again = page.waitForEvent('filechooser');
    await page.keyboard.press('Enter');
    await (await again).setFiles({ name: 'second-photo.png', mimeType: 'image/png', buffer: png });
    await storedDraft(page);
    const other = await context.newPage();
    await other.goto(url);
    await other.evaluate(async () => {
      const { importMemories } = await import('./storage.js');
      await importMemories([{
        id: 'other-memory', date: '2024-04-21', text: '另一页记下了海边的傍晚。', media: [], createdAt: 1, updatedAt: 1
      }]);
      const updates = new BroadcastChannel('ours-web-updates');
      updates.postMessage('local-change');
      updates.close();
    });
    await empty.waitFor({ state: 'hidden' });
    await page.keyboard.press('Escape');
    await dialog(page).waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#quick-media').evaluate(input => input === document.activeElement), true,
      'If the empty-state picker disappears, focus should return to Add photos');
    const fallback = page.waitForEvent('filechooser');
    await page.keyboard.press('Enter');
    await (await fallback).setFiles([]);
    assert.equal(await dialog(page).isVisible(), false);
    await openBy(page, drafts(page));
    assert.equal(await page.locator('#editor-media img').count(), 2);
    await page.locator('#save-memory').click();
    await page.getByRole('button', { name: '查看回忆图片 1' }).click();
    await page.locator('#media-dialog').waitFor();
    assert.equal(await page.locator('#media-position').textContent(), '1 / 2');
  });
}

for (const width of [375, 1280]) {
  test(`the photo backdrop closes the viewer without swallowing a drag from the image at ${width}px`, { timeout: 45000 }, async t => {
    const { page, context } = await fixture(t, { width, height: 670 });
    await page.evaluate(async bytes => {
      const { importMemories } = await import('./storage.js');
      const blob = new Blob([Uint8Array.from(bytes)], { type: 'image/png' });
      await importMemories([{
        id: 'coast', date: '2025-11-21', text: '在海边看日落。', createdAt: 1, updatedAt: 1,
        media: [1, 2].map(id => ({ id: `photo-${id}`, name: `${id}.png`, type: blob.type, blob }))
      }]);
      window.dispatchEvent(new Event('hashchange'));
    }, [...png]);
    const thumbnail = page.getByRole('button', { name: '查看回忆图片 1' });
    await thumbnail.click();
    const viewer = page.locator('#media-dialog');
    const image = await page.locator('#media-stage img').boundingBox();
    const x = Math.floor(image.x + image.width / 2);
    const y = Math.floor(image.y + image.height / 2);
    let expectedIndex = '1 / 2';
    if (width === 375) {
      const cdp = await context.newCDPSession(page);
      const touch = (type, touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
      await touch('touchStart', [{ x, y }]);
      await touch('touchMove', [{ x: 2, y }]);
      await touch('touchEnd', []);
      expectedIndex = '2 / 2';
      assert.equal(await page.locator('#media-position').textContent(), expectedIndex);
      assert.equal(await viewer.isVisible(), true);
      await touch('touchStart', [{ x: 2, y: 2 }]);
      await touch('touchEnd', []);
      await cdp.detach();
    } else {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(2, y);
      await page.mouse.up();
      assert.equal(await viewer.isVisible(), true);
      await page.mouse.click(2, 2);
    }
    await viewer.waitFor({ state: 'hidden' });
    assert.equal(await thumbnail.evaluate(node => node === document.activeElement), true);
    await page.goForward();
    await viewer.waitFor();
    assert.equal(await page.locator('#media-position').textContent(), expectedIndex);
  });
}

for (const viewport of [{ width: 375, height: 480 }, { width: 1280, height: 420 }]) {
  test(`a short editor shows save errors and reveals picked photos at ${viewport.width}×${viewport.height}`, { timeout: 45000 }, async t => {
    const { page } = await fixture(t, viewport, { reducedMotion: 'reduce' });
    await page.locator('.app-home').click();
    await page.locator('#home-write').click();
    await page.locator('#save-memory').click();
    const error = page.locator('#editor-error');
    assert.match(await error.textContent(), /写点文字/);
    assert.equal(await error.evaluate(node => {
      const rect = node.getBoundingClientRect();
      const save = document.querySelector('#save-memory').getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + 4, rect.bottom - 4);
      return rect.top >= 0 && rect.bottom < save.top && save.bottom <= innerHeight && node.contains(hit);
    }), true);
    await page.locator('#keep-draft').click();
    await dialog(page).waitFor({ state: 'hidden' });
    await page.locator('.app-home').click();
    const portrait = await page.evaluate(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 120;
      canvas.height = 360;
      const blob = await new Promise(resolve => canvas.toBlob(resolve));
      return [...new Uint8Array(await blob.arrayBuffer())];
    });
    const photo = index => ({ name: `short-screen-${index}.png`, mimeType: 'image/png', buffer: Buffer.from(portrait) });
    const chooser = page.waitForEvent('filechooser');
    await page.locator('#landing label.file-picker').click();
    await (await chooser).setFiles(Array.from({ length: 6 }, (_, index) => photo(index)));
    await storedDraft(page);
    const tiles = page.locator('.editor-media-item');
    const isAboveFooter = tile => tile.evaluate(node => {
      const { top, bottom, left } = node.getBoundingClientRect();
      const footer = document.querySelector('.editor-dialog .dialog-actions').getBoundingClientRect();
      const hit = document.elementFromPoint(left + 4, bottom - 4);
      return top >= 0 && bottom <= footer.top && node.contains(hit);
    });
    assert.equal(await isAboveFooter(tiles.first()), true);
    await page.locator('#media-input').focus();
    const more = page.waitForEvent('filechooser');
    await page.keyboard.press('Enter');
    await (await more).setFiles(photo(6));
    const added = tiles.nth(6);
    await added.waitFor();
    assert.equal(await isAboveFooter(added), true);
    assert.equal(await added.evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Tab');
    const removeAdded = added.getByRole('button', { name: '移除媒体 7' });
    assert.equal(await removeAdded.evaluate(button => button === document.activeElement), true);
    assert.equal(await isAboveFooter(added), true);
    assert.equal(await page.locator('#editor-media-count').textContent(), '已选 7 / 9 项');
    await page.locator('#save-memory').click();
    const overflow = page.getByRole('button', { name: '查看其余 3 张照片' });
    await overflow.waitFor();
    await openBy(page, await memoryAction(overflow.locator('xpath=ancestor::article'), /^编辑/));
    await text(page).fill('沿海散步和一起拍的照片。\n'.repeat(30));
    await storedDraft(page);
    const attachmentIds = ['media-input', ...Array.from({ length: 7 }, (_, index) => [
      `移除媒体 ${index + 1}`,
      `预览图片 ${index + 1}`,
      ...(index ? [`将第 ${index + 1} 项移到最前`, `向前移动第 ${index + 1} 项`] : []),
      ...(index < 6 ? [`向后移动第 ${index + 1} 项`] : [])
    ]).flat()];
    const checkAttachment = async (key, expected) => {
      await page.keyboard.press(key);
      const attachment = await page.evaluate(() => {
        const active = document.activeElement;
        const control = active.id === 'media-input' ? active.closest('label') : active;
        const { left, top, width, height } = control.getBoundingClientRect();
        const hit = document.elementFromPoint(left + width / 2, top + height / 2);
        return { name: active.id || active.getAttribute('aria-label'), visible: control.contains(hit) };
      });
      assert.equal(attachment.name, expected);
      assert.equal(attachment.visible, true, `${key} focused an obscured attachment control: ${expected}`);
    };
    for (const name of attachmentIds) await checkAttachment('Tab', name);
    for (const name of attachmentIds.slice(0, -1).reverse()) await checkAttachment('Shift+Tab', name);
    const statusAndSaveAreVisible = () => page.locator('#draft-status').evaluate(node => {
      const bounds = node.getBoundingClientRect();
      const save = document.querySelector('#save-memory');
      const button = save.getBoundingClientRect();
      const statusHit = document.elementFromPoint(bounds.left + 8, bounds.top + bounds.height / 2);
      const saveHit = document.elementFromPoint(button.left + button.width / 2, button.top + button.height / 2);
      return node.contains(statusHit) && save.contains(saveHit);
    });
    assert.equal(await statusAndSaveAreVisible(), true);
    await tiles.last().scrollIntoViewIfNeeded();
    assert.equal(await statusAndSaveAreVisible(), true);
    await page.keyboard.press('Escape');
    await dialog(page).waitFor({ state: 'hidden' });
    await openBy(page, drafts(page));
    assert.equal(await page.locator('#draft-status').textContent(), '已恢复此浏览器的草稿。');
    assert.equal(await statusAndSaveAreVisible(), true);
  });
}

for (const viewport of [{ width: 375, height: 480 }, { width: 1280, height: 420 }]) {
  test(`saving an older album clears the actual sticky toolbar at ${viewport.width}px`, { timeout: 45000 }, async t => {
    const { page } = await fixture(t, viewport);
    await page.evaluate(async () => {
      const { importMemories } = await import('./storage.js');
      await importMemories(Array.from({ length: 10 }, (_, index) => ({
        id: `month-${index}`, date: `2025-${String(index + 1).padStart(2, '0')}-20`,
        text: '一起去看晚霞。'.repeat(30), createdAt: 1, updatedAt: 1, media: []
      })));
      window.dispatchEvent(new Event('hashchange'));
      document.querySelector('.journal-toolbar').style.fontSize = '38px';
    });
    await page.locator('#quick-media').setInputFiles(Array.from({ length: 9 }, (_, index) => ({
      name: `photo-${index}.png`, mimeType: 'image/png', buffer: png
    })));
    await dialog(page).waitFor();
    await page.locator('#memory-date').fill('2025-04-07');
    await text(page).fill('相册正文。'.repeat(55));
    await page.locator('#save-memory').click();
    const saved = card(page, '相册正文');
    await saved.waitFor();
    assert.equal(await saved.evaluate(node => {
      const card = node.getBoundingClientRect();
      const toolbar = document.querySelector('.journal-toolbar').getBoundingClientRect();
      const actions = node.querySelector('.memory-menu').getBoundingClientRect();
      return node === document.activeElement && card.top >= toolbar.bottom + 8 && actions.bottom < innerHeight;
    }), true);
  });
}

test('the homepage only shows installation guidance when a package is available', { timeout: 45000 }, async t => {
  const { page, url } = await fixture(t, { width: 375, height: 670 }, { serviceWorkers: 'block' });
  const home = url.split('#')[0];
  const downloads = page.locator('#download-options');
  await page.goto(`${home}#download`);
  await page.locator('#download-options[data-state="ready"]').waitFor();
  assert.equal(await downloads.locator('.download-help').count(), 0);
  assert.equal(await downloads.locator('.download-link').count(), 0);
  assert.equal(await downloads.locator('[data-state="available"] a').getAttribute('href'), '#/app');
  const ios = downloads.locator('[data-state="unpublished"]').filter({ hasText: 'iPhone / iPad' });
  assert.ok((await ios.textContent()).includes('未发布'));
  assert.ok(!(await ios.textContent()).includes('可以从这里下载安装'));

  await page.setViewportSize({ width: 1280, height: 670 });
  await page.route('**/releases.json', route => route.fulfill({ status: 503 }));
  await page.reload();
  await page.locator('#download-options[data-state="unavailable"]').waitFor();
  assert.equal(await downloads.locator('.download-help').count(), 0);
  assert.equal(await downloads.locator('[data-state="available"] a').getAttribute('href'), '#/app');
  await page.unroute('**/releases.json');

  await page.route('**/releases.json', route => route.fulfill({ json: {
    schemaVersion: 1,
    platforms: [{ id: 'macos', name: 'macOS', status: 'published', downloads: [{
      version: '0.1.0', releasedAt: '2026-11-20', url: './downloads/Ours-0.1.0.dmg',
      file: 'Ours-0.1.0.dmg', bytes: 5000, sha256: 'a'.repeat(64)
    }] }]
  } }));
  await page.reload();
  await page.locator('#download-options[data-state="ready"]').waitFor();
  await downloads.locator('.download-help').waitFor();
  assert.equal(await downloads.locator('.download-link').getAttribute('download'), 'Ours-0.1.0.dmg');
});

test('entering the journal and going back connects keyboard focus to the correct page', { timeout: 30000 }, async t => {
  const { page, url } = await fixture(t, { width: 375, height: 780 }, { reducedMotion: 'reduce' });
  await page.goto(url.split('#')[0]);
  const start = page.getByRole('link', { name: '开始使用', exact: true });
  await start.focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement.matches('.journal-heading h1'));
  assert.equal(await page.locator('.journal-heading h1').evaluate(node => node.getAnimations().length), 0);
  await page.goBack();
  await page.waitForFunction(() => document.activeElement.matches('.intro-actions a[href="#/app"]'));
});

test('homepage anchors focus the section title before the next keyboard action', { timeout: 45000 }, async t => {
  const { page, url } = await fixture(t, { width: 1280, height: 670 });
  const home = url.split('#')[0];
  const sections = [
    { id: 'download', label: '下载', next: '#download-options [data-state="available"] a' },
    { id: 'help', label: '使用说明', next: '#help summary' }
  ];
  await page.goto(home);
  for (const { id, label, next } of sections) {
    const link = page.locator('.site-nav').getByRole('link', { name: label, exact: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      await link.focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction(titleId => document.activeElement.id === titleId, `${id}-title`);
      await page.keyboard.press('Tab');
      assert.equal(await page.locator(next).first().evaluate(node => node === document.activeElement), true);
    }
  }
  for (const { id, next } of sections) {
    const direct = await page.context().newPage();
    await direct.setViewportSize({ width: 375, height: 670 });
    await direct.goto(`${home}#${id}`);
    await direct.waitForFunction(titleId => document.activeElement.id === titleId, `${id}-title`);
    await direct.keyboard.press('Tab');
    assert.equal(await direct.locator(next).first().evaluate(node => node === document.activeElement), true);
    await direct.close();
  }
});

for (const width of [375, 1280]) {
  test(`deletion checks the confirmed memory and focuses the next entry at ${width}px`, { timeout: 45000 }, async t => {
    const { page, context, url } = await fixture(t, { width, height: 670 });
    await page.evaluate(async () => {
      const { importMemories } = await import('./storage.js');
      const canvas = document.createElement('canvas');
      canvas.width = 120;
      canvas.height = 360;
      const blob = await new Promise(resolve => canvas.toBlob(resolve));
      const media = ['a', 'b', 'c'].map(id => ({ id, name: `${id}.png`, type: 'image/png', blob }));
      await importMemories([
        ['later', '2025-06-12'], ['remove', '2025-04-21'], ['same-month', '2025-04-17'], ['earlier', '2025-02-12']
      ].map(([id, date]) => ({ id, date, text: `海边 ${id}。\n`.repeat(55), media, createdAt: 1, updatedAt: 1 })));
      window.dispatchEvent(new Event('hashchange'));
    });
    await page.getByLabel('跳到月份').selectOption('memory-month-2025-04');
    const remove = await memoryAction(page.locator('[data-memory-id="remove"]'), '删除 2025-04-21 的回忆');
    await remove.focus();
    const top = (await remove.boundingBox()).y;
    const other = await context.newPage();
    await other.goto(url);
    await other.evaluate(async () => {
      const { importMemories } = await import('./storage.js');
      await importMemories([{
        id: 'newer-month', date: '2025-08-03', text: '后来的海边回忆。', media: [], createdAt: 2, updatedAt: 2
      }]);
      const updates = new BroadcastChannel('ours-web-updates');
      updates.postMessage('local-change');
      updates.close();
    });
    await page.getByText('5 条回忆', { exact: true }).waitFor();
    assert.equal(await remove.evaluate(button => button === document.activeElement), true,
      'Refreshing the journal should preserve the focused Delete button');
    assert.ok(Math.abs((await remove.boundingBox()).y - top) <= 1);
    const cancel = page.waitForEvent('dialog').then(prompt => prompt.dismiss());
    await page.keyboard.press('Enter');
    await cancel;
    assert.equal(await remove.evaluate(button => button === document.activeElement), true);
    assert.equal(await page.locator('.memory-card').count(), 5);
    const confirmWith = async change => {
      const confirmation = page.waitForEvent('dialog').then(async prompt => {
        try { await other.evaluate(change); }
        finally { await prompt.accept(); }
      });
      await Promise.all([confirmation, page.keyboard.press('Enter')]);
    };
    await confirmWith(async () => {
      const { readLocal, saveMemory } = await import('./storage.js');
      const { memories } = await readLocal();
      const memory = memories.find(memory => memory.id === 'remove');
      await saveMemory({ ...memory, text: '另一页补上了这段回忆。\n' + memory.text });
    });
    await page.getByText('本机数据已变化，未删除；请刷新列表后重新确认。', { exact: true }).waitFor();
    await page.getByText(/另一页补上了这段回忆/).waitFor();
    assert.equal(await remove.evaluate(button => button === document.activeElement), true);
    await page.locator('#toast').waitFor({ state: 'hidden' });
    await confirmWith(async () => {
      const { importMemories } = await import('./storage.js');
      await importMemories([{
        id: 'unrelated', date: '2025-07-21', text: '另一页新增了一条回忆。', media: [], createdAt: 2, updatedAt: 2
      }]);
    });
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('回忆已删除') ||
      document.querySelector('#toast').textContent.includes('未删除'));
    assert.equal(await page.locator('#toast').textContent(), '回忆已删除');
    await remove.waitFor({ state: 'detached' });
    await page.getByText('另一页新增了一条回忆。', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement.dataset.memoryId || document.activeElement.id), 'same-month');
    await page.keyboard.press('Tab');
    const next = page.locator('[data-memory-id="same-month"]').getByRole('button', { name: '回忆操作' });
    assert.equal(await next.evaluate(button => {
      const box = button.getBoundingClientRect();
      const bar = document.querySelector('.journal-toolbar').getBoundingClientRect();
      return button === document.activeElement && box.top >= bar.bottom && box.bottom < innerHeight;
    }), true);
  });
}

for (const [name, buttonLabel, photos] of [
  ['edit', '回忆操作', 3],
  ['backfill', '补记 2025 年 4 月', 0]
]) for (const width of [375, 1280]) {
  test(`journal ${name} keeps its opener before and after an update from another tab at ${width}px`, { timeout: 45000 }, async t => {
    const { page, context, url } = await fixture(t, { width, height: 670 });
    await page.evaluate(async () => {
      const { importMemories } = await import('./storage.js');
      const canvas = document.createElement('canvas');
      canvas.width = 120;
      canvas.height = 360;
      const blob = await new Promise(resolve => canvas.toBlob(resolve));
      const media = [1, 2, 3].map(id => ({ id: `portrait-${id}`, name: `${id}.png`, type: blob.type, blob }));
      await importMemories([2, 4, 6, 8].map(month => ({
        id: `walk-${month}`, date: `2025-0${month}-21`, text: '海边散步的记忆。\n'.repeat(40), media, createdAt: 1, updatedAt: 1
      })));
      window.dispatchEvent(new Event('hashchange'));
    });
    await page.getByLabel('跳到月份').selectOption('memory-month-2025-04');
    const scope = name === 'edit' ? page.locator('[data-memory-id="walk-4"]') : page;
    const opener = scope.getByRole('button', { name: buttonLabel });
    const openFromKeyboard = async () => {
      await page.keyboard.press('Enter');
      if (name === 'edit') {
        await page.keyboard.press('Tab');
        await page.keyboard.press('Enter');
      }
      await dialog(page).waitFor();
    };
    await page.keyboard.press('Tab');
    if (name === 'edit') await page.keyboard.press('Tab');
    assert.equal(await opener.evaluate(button => button === document.activeElement), true);
    const originalY = (await opener.boundingBox()).y;
    const other = await context.newPage();
    await other.goto(url);
    const addMemories = months => other.evaluate(async months => {
      const { importMemories } = await import('./storage.js');
      await importMemories(months.map(month => ({
        id: `added-${month}`, date: `2026-0${month}-21`, text: '另一条较新的记录。'.repeat(40), media: [], createdAt: 2, updatedAt: 2
      })));
      const updates = new BroadcastChannel('ours-web-updates');
      updates.postMessage('local-change');
      updates.close();
    }, months);
    await addMemories([1, 2, 3]);
    await page.getByText('7 条回忆', { exact: true }).waitFor();
    await page.waitForFunction(label => document.activeElement?.getAttribute('aria-label') === label, buttonLabel);
    assert.equal(await opener.evaluate(button => button === document.activeElement), true,
      'The focused opener should survive the list refresh');
    assert.ok(Math.abs((await opener.boundingBox()).y - originalY) <= 1);
    await openFromKeyboard();
    const originalDate = name === 'edit' ? '2025-04-21' : '2025-04-01';
    assert.equal(await page.locator('#memory-date').inputValue(), originalDate);
    const draftText = '这次在雨里走到了灯塔。';
    await text(page).fill(draftText);
    await storedDraft(page);
    await addMemories([4, 5, 6]);
    await page.getByText('10 条回忆', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#editor-dialog').waitFor({ state: 'hidden' });
    const finalY = (await opener.boundingBox()).y;
    assert.equal(await opener.evaluate(button => button === document.activeElement), true,
      `opener moved from y=${Math.round(originalY)} to y=${Math.round(finalY)}`);
    assert.ok(Math.abs(finalY - originalY) <= 1);
    await openFromKeyboard();
    assert.equal(await text(page).inputValue(), draftText);
    assert.equal(await page.locator('#memory-date').inputValue(), originalDate);
    assert.equal(await page.locator('.editor-media-item').count(), photos);
  });
}

for (const viewport of [{ width: 375, height: 480 }, { width: 1280, height: 540 }]) {
  test(`tabbing across populated months keeps each focused control visible at ${viewport.width}px`, { timeout: 45000 }, async t => {
    const { page } = await fixture(t, viewport, { reducedMotion: 'reduce' });
    await page.evaluate(async () => {
      const { importMemories } = await import('./storage.js');
      const canvas = document.createElement('canvas');
      canvas.width = 120;
      canvas.height = 360;
      const blob = await new Promise(resolve => canvas.toBlob(resolve));
      const media = Array.from({ length: 6 }, (_, index) => ({ id: `portrait-${index}`, name: `${index}.png`, type: blob.type, blob }));
      await importMemories([1, 2, 3, 4].map(month => ({
        id: `month-${month}`, date: `2026-0${month}-21`, text: '沿海散步。\n'.repeat(45), media, createdAt: 1, updatedAt: 1
      })));
      window.dispatchEvent(new Event('hashchange'));
    });
    await page.getByLabel('跳到月份').selectOption('memory-month-2026-02');
    const labels = [
      '补记 2026 年 2 月', '回忆操作', '展开正文',
      '查看回忆图片 1', '查看回忆图片 2', '查看回忆图片 3', '查看回忆图片 4',
      '查看其余 2 张照片', '补记 2026 年 1 月', '回忆操作'
    ];
    const checkFocus = async (key, expected) => {
      await page.keyboard.press(key);
      const { label, visible } = await page.evaluate(() => {
        const active = document.activeElement;
        const { left, top, width, height } = active.getBoundingClientRect();
        const hit = document.elementFromPoint(left + width / 2, top + height / 2);
        return { label: active.getAttribute('aria-label') ?? active.textContent, visible: active.contains(hit) };
      });
      assert.equal(label, expected);
      assert.equal(visible, true, `${key} focused an obscured control: ${label}`);
    };
    for (const label of labels) await checkFocus('Tab', label);
    await page.keyboard.press('Enter');
    await checkFocus('Tab', '编辑 2026-01-21 的回忆');
    await checkFocus('Tab', '删除 2026-01-21 的回忆');
    await checkFocus('Escape', '回忆操作');
    for (const label of labels.slice(0, -1).reverse()) await checkFocus('Shift+Tab', label);
    await checkFocus('Shift+Tab', '查看其余 2 张照片');
  });
}

for (const width of [375, 1280]) {
  test(`portrait thumbnails keep both ends of the photo across months at ${width}px`, { timeout: 45000 }, async t => {
    const { page } = await fixture(t, { width, height: 800 });
    await page.evaluate(async () => {
      const { importMemories } = await import('./storage.js');
      const photo = async (id, width, height) => {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d');
        context.fillStyle = '#314f76';
        context.fillRect(0, 0, width, height);
        context.fillStyle = '#30d62e';
        context.fillRect(0, 0, width, height / 8);
        context.fillStyle = '#e72a31';
        context.fillRect(0, height * 7 / 8, width, height / 8);
        const blob = await new Promise(resolve => canvas.toBlob(resolve));
        return { id, name: `${id}.png`, type: blob.type, blob };
      };
      const portraits = await Promise.all([1, 2, 3].map(index => photo(`portrait-${index}`, 240, 426)));
      const landscape = await photo('landscape', 426, 240);
      await importMemories([2, 3, 4].map(month => ({
        id: `shore-${month}`, date: `2026-0${month}-21`, text: '沿海散步和一起拍的照片。\n'.repeat(30),
        media: month === 3 ? [landscape, ...portraits.slice(1)] : portraits, createdAt: 1, updatedAt: 1
      })));
      window.dispatchEvent(new Event('hashchange'));
    });
    const picker = page.getByLabel('跳到月份');
    await picker.selectOption('memory-month-2026-02');
    const gallery = page.locator('[data-memory-id="shore-2"] .memory-media');
    const images = gallery.locator('img');
    await images.last().scrollIntoViewIfNeeded();
    await page.waitForFunction(() => [...document.querySelectorAll('[data-memory-id="shore-2"] img')]
      .every(image => image.naturalWidth > 0 && image.classList.contains('portrait')));
    const galleryBox = await gallery.boundingBox();
    assert.ok(Math.abs(galleryBox.width / galleryBox.height - 1.5) < 0.01);
    const points = await images.evaluateAll(elements => {
      const galleryBox = elements[0].closest('.memory-media').getBoundingClientRect();
      return elements.map(image => {
        const { top, bottom, left, width } = image.getBoundingClientRect();
        return [left + width / 2 - galleryBox.left, top + 6 - galleryBox.top, bottom - 6 - galleryBox.top];
      });
    });
    const pixels = await page.evaluate(async ({ bytes, points }) => {
      const bitmap = await createImageBitmap(new Blob([Uint8Array.from(bytes)], { type: 'image/png' }));
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0);
      return points.map(([x, top, bottom]) => [top, bottom].map(y => [...ctx.getImageData(x, y, 1, 1).data].slice(0, 3)));
    }, { bytes: [...await gallery.screenshot({ scale: 'css', animations: 'disabled' })], points });
    for (const [top, bottom] of pixels) {
      assert.deepEqual(top, [48, 214, 46]);
      assert.deepEqual(bottom, [231, 42, 49]);
    }
    await gallery.getByRole('button', { name: '查看回忆图片 3' }).click();
    await page.locator('#media-dialog').waitFor();
    assert.equal(await page.locator('#media-position').textContent(), '3 / 3');
    await page.keyboard.press('Escape');
    await page.locator('#media-dialog').waitFor({ state: 'hidden' });
    await picker.selectOption('memory-month-2026-03');
    const landscape = page.locator('[data-memory-id="shore-3"] [data-media-id="landscape"] img');
    await landscape.scrollIntoViewIfNeeded();
    await landscape.and(page.locator('img[src]')).waitFor();
    await landscape.evaluate(image => image.decode());
    assert.equal(await landscape.evaluate(image => getComputedStyle(image).objectFit), 'cover');
  });
}

for (const width of [375, 1280]) {
  test(`an unrelated entry does not block saving an open edit at ${width}px`, { timeout: 45000 }, async t => {
    const { page, context, url } = await fixture(t, { width, height: 670 });
    const originalText = '沿海散步和一起拍的照片。\n'.repeat(30).trim();
    await page.evaluate(async originalText => {
      const { importMemories } = await import('./storage.js');
      const canvas = document.createElement('canvas');
      canvas.width = 120;
      canvas.height = 360;
      const blob = await new Promise(resolve => canvas.toBlob(resolve));
      const media = [1, 2, 3].map(index => ({ id: `portrait-${index}`, name: `${index}.png`, type: blob.type, blob }));
      await importMemories([{
        id: 'shore-edit', date: '2025-04-07', text: originalText, media, createdAt: 1, updatedAt: 1
      }]);
      window.dispatchEvent(new Event('hashchange'));
    }, originalText);
    await page.getByLabel('跳到月份').selectOption('memory-month-2025-04');
    const album = page.locator('[data-memory-id="shore-edit"]');
    await openBy(page, await memoryAction(album, '编辑 2025-04-07 的回忆'));
    const editedText = '灯塔的灯亮了。\n' + originalText;
    await text(page).fill(editedText);
    await storedDraft(page);
    const other = await context.newPage();
    await other.goto(url);
    const write = other.locator(width <= 720 ? '.mobile-fab' : '.journal-heading-actions [data-new]');
    await openBy(other, write);
    await other.locator('#memory-date').fill('2025-06-07');
    await text(other).fill('另一条新回忆');
    await other.locator('#save-memory').click();
    await page.getByText('2 条回忆', { exact: true }).waitFor();
    await page.locator('#save-memory').click();
    await page.waitForFunction(() => !document.querySelector('#editor-dialog').open || !document.querySelector('#editor-error').hidden);
    assert.equal(await page.locator('#editor-dialog').evaluate(editor => editor.open), false,
      await page.locator('#editor-error').textContent());
    await album.getByText(/灯塔的灯亮了/).waitFor();
    assert.equal(await album.getByRole('button', { name: /查看回忆图片/ }).count(), 3);
    await card(page, '另一条新回忆').waitFor();
    await drafts(page).waitFor({ state: 'detached' });

    await openBy(page, await memoryAction(album, '编辑 2025-04-07 的回忆'));
    await text(page).fill('保留的编辑草稿');
    await storedDraft(page);
    await other.evaluate(async () => {
      const { readLocal, compareAndSwap } = await import('./storage.js');
      const state = await readLocal();
      const target = state.memories.find(memory => memory.id === 'shore-edit');
      const image = target.media[0];
      const bytes = new Uint8Array(await image.blob.arrayBuffer());
      bytes[bytes.length - 1] ^= 1;
      image.blob = new Blob([bytes], { type: image.blob.type });
      const saved = await compareAndSwap({
        expectedRevision: state.revision, nextRevision: crypto.randomUUID(),
        memories: state.memories, baseline: state.baseline, pending: state.pending
      });
      if (!saved) throw new Error('Could not replace the photo in the fixture');
    });
    await page.locator('#save-memory').click();
    await page.getByText(/保存失败.*本机数据/).waitFor();
    assert.equal(await text(page).inputValue(), '保留的编辑草稿');
    assert.equal(await page.locator('#save-copy').isVisible(), true);
  });
}

for (const width of [375, 1280]) {
  test(`distant months defer photo and video previews until a jump brings them into view at ${width}px`, { timeout: 45000 }, async t => {
    const { page } = await fixture(t, { width, height: 670 }, { reducedMotion: 'reduce' });
    const video = await recordVideo(page);
    await page.evaluate(async bytes => {
      const { importMemories } = await import('./storage.js');
      const blob = new Blob([Uint8Array.from(bytes)], { type: 'video/webm' });
      const canvas = document.createElement('canvas');
      canvas.width = 120;
      canvas.height = 360;
      const portrait = await new Promise(resolve => canvas.toBlob(resolve));
      const media = [
        { id: 'film', name: 'film.webm', type: blob.type, blob },
        { id: 'portrait-1', name: 'portrait-1.png', type: portrait.type, blob: portrait },
        { id: 'portrait-2', name: 'portrait-2.png', type: portrait.type, blob: portrait }
      ];
      await importMemories(Array.from({ length: 12 }, (_, index) => ({
        id: `film-month-${index + 1}`, date: `2025-${String(index + 1).padStart(2, '0')}-21`,
        text: '海风和散步的照片。\n'.repeat(40), media, createdAt: index + 1, updatedAt: index + 1
      })));
      window.dispatchEvent(new Event('hashchange'));
    }, video);
    const month = page.getByLabel('跳到月份');
    await month.selectOption('memory-month-2025-12');
    const first = page.locator('[data-memory-id="film-month-12"] video');
    const last = page.locator('[data-memory-id="film-month-1"] video');
    await page.waitForFunction(() => document.querySelector('[data-memory-id="film-month-12"] video')?.readyState >= 1);
    const distant = await page.evaluate(() => [...document.querySelectorAll('.memory-media video')]
      .filter(video => video.getBoundingClientRect().top > innerHeight + 300)
      .map(video => ({ src: video.currentSrc, ready: video.readyState })));
    assert.ok(distant.length >= 8);
    assert.equal(distant.filter(video => video.src || video.ready).length, 0, 'Distant previews already requested media');
    assert.equal(await last.getAttribute('src'), null);
    const distantPhotos = await page.evaluate(() => [...document.querySelectorAll('.memory-media img')]
      .filter(image => image.getBoundingClientRect().top > innerHeight + 300)
      .map(image => image.getAttribute('src')));
    assert.ok(distantPhotos.length >= 16);
    assert.equal(distantPhotos.filter(Boolean).length, 0, 'Distant photos already have preview URLs');
    await month.selectOption('memory-month-2025-01');
    await page.waitForFunction(() => document.querySelector('[data-memory-id="film-month-1"] video')?.readyState >= 1);
    assert.equal(await first.evaluate(node => node.readyState >= 1), true);
    const oldAlbum = page.locator('[data-memory-id="film-month-1"]');
    await page.waitForFunction(() => [...document.querySelectorAll('[data-memory-id="film-month-1"] img')]
      .every(image => image.naturalHeight === 360 && image.classList.contains('portrait')));
    const opener = oldAlbum.getByRole('button', { name: '播放回忆视频 1' });
    await opener.click();
    await page.waitForFunction(() => document.querySelector('#media-stage video')?.readyState >= 2);
    assert.equal(await page.locator('#media-position').textContent(), '1 / 3');
    await page.keyboard.press('Escape');
    await page.locator('#media-dialog').waitFor({ state: 'hidden' });
    assert.equal(await opener.evaluate(node => node === document.activeElement), true);
  });
}

const coverPose = () => [...document.querySelectorAll('[data-cover-photo]')].map(photo => {
  const transform = getComputedStyle(photo).transform;
  const matrix = new DOMMatrixReadOnly(transform === 'none' ? undefined : transform);
  return {
    x: matrix.m41,
    distance: Math.hypot(matrix.m41, matrix.m42),
    tilt: Math.hypot(matrix.m13, matrix.m23, matrix.m12),
    resting: transform === 'none'
  };
});

async function coverPhotoCenter(photo) {
  const { x, y, width, height } = await photo.locator('.cover-photo-face').boundingBox();
  return { x: x + width / 2, y: y + height / 2 };
}

async function waitForCoverRest(page) {
  await page.waitForFunction(() => [...document.querySelectorAll('[data-cover-photo]')]
    .every(photo => getComputedStyle(photo).transform === 'none'));
}

for (const width of [1280, 537]) {
  test(`the public cover has localized photo forces at ${width}px`, { timeout: 30000 }, async t => {
    const { page, url } = await fixture(t, { width, height: 720 });
    page.setDefaultTimeout(6000);
    await page.goto(url.split('#')[0]);
    const playground = page.locator('.cover-playground');
    const photos = playground.locator('[data-cover-photo]');
    await page.evaluate(() => {
      const requestFrame = window.requestAnimationFrame.bind(window);
      window.coverFrames = 0;
      window.requestAnimationFrame = callback => {
        if (callback.name === 'drawCover') window.coverFrames++;
        return requestFrame(callback);
      };
    });
    await page.waitForFunction(() => [...document.querySelectorAll('[data-cover-photo] img')]
      .every(image => image.naturalWidth > 0));
    assert.equal(await photos.count(), 3);
    const center = await coverPhotoCenter(photos.first());
    await page.mouse.move(4, 80);
    await page.mouse.move(center.x - 12, center.y);
    await page.waitForFunction(() => {
      const matrix = new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-cover-photo]')).transform);
      return Math.hypot(matrix.m41, matrix.m42) > 8;
    });
    await page.mouse.move(4, 80);
    await waitForCoverRest(page);
    await page.mouse.move(center.x - 68, center.y + 9);
    await page.mouse.move(center.x - 9, center.y, { steps: 3 });
    await page.waitForFunction(() => {
      const matrix = new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-cover-photo]')).transform);
      return Math.hypot(matrix.m41, matrix.m42) > 14;
    });
    const [near, far] = await page.evaluate(coverPose);
    assert.ok(near.tilt > .07, `Nearby photo tilt was ${near.tilt}`);
    assert.ok(far.distance < 2, `Distant photo moved ${far.distance}px`);
    await waitForCoverRest(page);

    await page.mouse.move(center.x, center.y);
    await page.mouse.down();
    await page.mouse.move(center.x + 106, center.y - 26, { steps: 6 });
    await page.waitForFunction(() => {
      const matrix = new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-cover-photo]')).transform);
      return matrix.m41 > 75 && document.querySelector('.cover-playground').classList.contains('is-dragging');
    });
    const [held, ...neighbors] = await page.evaluate(coverPose);
    const contact = Math.max(...neighbors.map(photo => photo.distance));
    assert.ok(contact > 5, `Drag contact should displace a neighboring photo, got ${contact}px`);
    await page.mouse.up();
    const [released] = await page.evaluate(coverPose);
    assert.ok(released.x > 32, `Release should preserve visible inertia, got ${released.x}px`);
    await page.waitForFunction(() => {
      const matrix = new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-cover-photo]')).transform);
      return matrix.m41 < -8;
    });
    const [overshoot] = await page.evaluate(coverPose);
    await waitForCoverRest(page);
    const idleFrames = await page.evaluate(async () => {
      const before = window.coverFrames;
      for (let frame = 0; frame < 12; frame++) await new Promise(requestAnimationFrame);
      return window.coverFrames - before;
    });
    assert.equal(idleFrames, 0, 'The spring must stop requesting frames after rest');
    t.diagnostic(`Nearby hover ${near.distance.toFixed(1)}px, far ${far.distance.toFixed(1)}px, tilt ${near.tilt.toFixed(3)}, drag ${held.x.toFixed(1)}px, contact ${contact.toFixed(1)}px, release ${released.x.toFixed(1)}px, overshoot ${overshoot.x.toFixed(1)}px, idle frames ${idleFrames}/12`);

    await page.mouse.click(center.x, center.y);
    await page.waitForFunction(() => Number(getComputedStyle(document.querySelector('.cover-ripple')).opacity) > .15);
    const beforeWheel = await page.evaluate(() => scrollY);
    await page.mouse.wheel(0, 270);
    await page.waitForFunction(top => scrollY > top + 100, beforeWheel);
    assert.equal(await playground.evaluate(node => node.classList.contains('is-dragging')), false);
    await waitForCoverRest(page);
    t.diagnostic(`Wheel advanced ${await page.evaluate(top => scrollY - top, beforeWheel)}px`);

    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    await page.mouse.click(center.x, center.y);
    await page.waitForFunction(() => document.querySelector('[data-cover-photo]').style.transform !== '');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await waitForCoverRest(page);
    await page.mouse.click(center.x, center.y);
    await page.mouse.move(center.x + 40, center.y + 25, { steps: 4 });
    assert.ok((await page.evaluate(coverPose)).every(photo => photo.resting));
    assert.equal(await playground.locator('.cover-ripple').isVisible(), false);
    await page.mouse.wheel(0, 270);
    await page.waitForFunction(() => scrollY > 100);
    assert.ok((await page.evaluate(coverPose)).every(photo => photo.resting));

    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    const headerAction = page.getByRole('banner').getByRole('link', { name: '打开网页版', exact: true });
    await headerAction.hover();
    assert.equal(await headerAction.evaluate(node => node.matches(':hover')), true);
    const start = page.getByRole('link', { name: '开始使用', exact: true });
    await start.hover();
    assert.equal(await start.evaluate(node => node.matches(':hover')), true);
    await start.click();
    await page.getByText('从第一条回忆开始').waitFor();
    assert.equal(new URL(page.url()).hash, '#/app');
    assert.equal(await playground.isVisible(), false);
    await page.goBack();
    await playground.waitFor();
    await page.waitForFunction(() => document.activeElement === document.querySelector('.intro-actions a'));
    await waitForCoverRest(page);
  });
}

test('the public cover responds to touch and preserves native scrolling', { timeout: 30000 }, async t => {
  const { page, context, url } = await fixture(t, { width: 375, height: 720 }, { hasTouch: true, isMobile: true });
  await page.goto(url.split('#')[0]);
  const photo = page.locator('[data-cover-photo]').first();
  const center = await coverPhotoCenter(photo);
  await page.touchscreen.tap(center.x, center.y);
  await page.waitForFunction(() => {
    const matrix = new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-cover-photo]')).transform);
    return Math.hypot(matrix.m41, matrix.m42) > 15
      && Number(getComputedStyle(document.querySelector('.cover-ripple')).opacity) > .1;
  });
  const [tap] = await page.evaluate(coverPose);
  await waitForCoverRest(page);

  const touch = await context.newCDPSession(page);
  const gesture = async points => {
    for (const [index, point] of points.entries()) {
      await touch.send('Input.dispatchTouchEvent', { type: index ? 'touchMove' : 'touchStart', touchPoints: [point] });
    }
  };
  await gesture([0, 20, 45, 75].map(x => ({ x: center.x + x, y: center.y })));
  await page.waitForFunction(() => document.querySelector('.cover-playground').classList.contains('is-dragging'));
  await page.waitForFunction(() => {
    const transform = document.querySelector('[data-cover-photo]').style.transform;
    return transform && new DOMMatrixReadOnly(transform).m41 > 30;
  });
  const [drag] = await page.evaluate(coverPose);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await waitForCoverRest(page);
  assert.equal(await page.evaluate(() => scrollY), 0);

  await gesture([0, 28, 60, 95, 140, 175].map(y => ({ x: center.x, y: center.y - y })));
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForFunction(() => scrollY > 100);
  await waitForCoverRest(page);
  assert.equal(await page.locator('.cover-playground').evaluate(node => node.classList.contains('is-dragging')), false);
  t.diagnostic(`Tap ${tap.distance.toFixed(1)}px, horizontal touch drag ${drag.x.toFixed(1)}px, vertical swipe ${await page.evaluate(() => scrollY)}px`);

  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await touch.send('Input.synthesizePinchGesture', {
    x: Math.round(center.x), y: Math.round(center.y), scaleFactor: 1.5, relativeSpeed: 250, gestureSourceType: 'touch'
  });
  const zoom = await page.evaluate(() => visualViewport.scale);
  assert.ok(zoom > 1.4, `Pinching the photo should still zoom the page, got ${zoom}`);
  assert.ok((await page.evaluate(coverPose)).every(item => item.resting));
  assert.equal(await page.locator('.cover-ripple').evaluate(node => node.getAnimations().length), 0);
  t.diagnostic(`Pinch zoom ${zoom.toFixed(2)}× without a photo burst`);
  await touch.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await page.touchscreen.tap(center.x, center.y);
  assert.ok((await page.evaluate(coverPose)).every(item => item.resting));
  assert.equal(await page.locator('.cover-ripple').isVisible(), false);
  await page.getByRole('link', { name: '开始使用', exact: true }).tap();
  await page.getByText('从第一条回忆开始').waitFor();
  assert.equal(new URL(page.url()).hash, '#/app');
});

test('the public cover keeps its heading, photos and CTA in frame across viewport widths', { timeout: 30000 }, async t => {
  const { page, url } = await fixture(t);
  await page.goto(url.split('#')[0]);
  for (const viewport of [{ width: 320, height: 480 }, { width: 721, height: 550 }, { width: 844, height: 390 }, { width: 1920, height: 1080 }]) {
    await page.setViewportSize(viewport);
    const layout = await page.locator('.intro').evaluate(hero => {
      const heading = hero.querySelector('h1');
      const headingLines = Math.round(heading.offsetHeight / parseFloat(getComputedStyle(heading).lineHeight));
      const action = hero.querySelector('.intro-actions a');
      const cta = action.getBoundingClientRect();
      const { top, bottom } = hero.getBoundingClientRect();
      const photosFit = [...hero.querySelectorAll('.cover-photo-face')].every(photo => {
        const box = photo.getBoundingClientRect();
        return box.top >= top && box.bottom <= bottom && box.left >= 0 && box.right <= innerWidth;
      });
      return {
        headingLines,
        photosFit,
        noPageOverflow: document.documentElement.scrollWidth === innerWidth,
        ctaInView: cta.top >= 0 && cta.bottom <= innerHeight && action.contains(document.elementFromPoint(cta.x + cta.width / 2, cta.y + cta.height / 2))
      };
    });
    assert.deepEqual(layout, { headingLines: 2, photosFit: true, noPageOverflow: true, ctaInView: true }, `${viewport.width}×${viewport.height}`);
  }
});

test('the coastline photo carries across the opening scene into its sample position', { timeout: 30000 }, async t => {
  const { page, url } = await fixture(t, { width: 1280, height: 760 }, { serviceWorkers: 'block' });
  await page.goto(url.split('#')[0]);
  await page.waitForFunction(() => document.querySelector('#landing').classList.contains('has-photo-bridge'));
  const traveller = page.locator('.cover-photo-bridge');
  const range = await page.evaluate(() => {
    const source = document.querySelector('.cover-photo-coast').getBoundingClientRect();
    const destination = document.querySelector('.example-feature .example-image').getBoundingClientRect();
    return [Math.max(18, source.top - innerHeight * .18), destination.top - innerHeight * .43];
  });
  const moveTo = progress => page.evaluate(([start, end, progress]) => {
    window.scrollTo({ top: start + (end - start) * progress, behavior: 'instant' });
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, [...range, progress]);
  await moveTo(.24);
  const early = await traveller.boundingBox();
  await moveTo(.75);
  const late = await traveller.boundingBox();
  assert.ok(early && late && early.x - late.x > 160, 'The photo should visibly move across the page');
  assert.ok(late.y > 0 && late.y < 650);
  await moveTo(1.05);
  await traveller.waitFor({ state: 'hidden' });
  const sample = page.locator('.example-feature .example-image');
  assert.equal(await sample.evaluate(node => getComputedStyle(node).opacity), '1');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await moveTo(.5);
  assert.equal(await traveller.isHidden(), true);
  assert.equal(await sample.evaluate(node => getComputedStyle(node).opacity), '1');
});

test('the public cover starts the real journal and its optional album browses saved photos', { timeout: 45000 }, async t => {
  const { page, url } = await fixture(t, { width: 1280, height: 720 }, { serviceWorkers: 'block' });
  await page.goto(url.split('#')[0]);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 375, height: 480 });
  const start = page.getByRole('link', { name: '开始使用', exact: true });
  const startBox = await start.boundingBox();
  assert.ok(startBox.y >= 0 && startBox.y + startBox.height <= 480);
  await start.click();
  await page.getByText('从第一条回忆开始').waitFor();
  assert.equal(new URL(page.url()).hash, '#/app');
  const album = page.locator('#journal-album');
  assert.equal(await album.isVisible(), false);

  await page.evaluate(async () => {
    const { importMemories } = await import('./storage.js');
    const canvas = document.createElement('canvas');
    canvas.width = 120;
    canvas.height = 80;
    const blob = await new Promise(resolve => canvas.toBlob(resolve));
    await importMemories([
      { id: 'recent-note', date: '2026-06-04', text: '只有文字', media: [], createdAt: 1, updatedAt: 1 },
      ...['2026-06-02', '2026-05-30'].map(date => ({
        id: `memory-${date}`, date, text: `在 ${date} 拍照`, createdAt: 1, updatedAt: 1,
        media: [{ id: `photo-${date}`, name: `${date}.png`, type: blob.type, blob }]
      }))
    ]);
  });
  await page.reload();
  const toggle = page.getByRole('button', { name: '翻相册' });
  await toggle.click({ timeout: 6000 });
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('.mobile-fab').isVisible(), false);
  assert.equal(await page.locator('.journal-heading-actions > [data-new]').isVisible(), true);
  const caption = page.locator('#album-caption');
  await page.waitForFunction(() => document.querySelector('#album-stage img')?.naturalWidth === 120);
  assert.match(await caption.textContent(), /2026-06-02\s+·\s+1 \/ 2/);
  const next = album.getByRole('button', { name: '下一张照片' });
  const controlsVisible = await album.locator('.album-controls').evaluate(node => {
    const { top, bottom } = node.getBoundingClientRect();
    return top >= 0 && bottom <= innerHeight - 8;
  });
  assert.equal(controlsVisible, true);
  assert.equal(await next.evaluate(node => {
    const { x, y, width, height } = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  }), true);
  await next.click();
  assert.match(await caption.textContent(), /2026-05-30\s+·\s+2 \/ 2/);
  await album.getByRole('button', { name: '上一张照片' }).click();
  assert.match(await caption.textContent(), /2026-06-02/);
  const stage = page.locator('#album-stage');
  await stage.scrollIntoViewIfNeeded();
  const { x, y, width, height } = await stage.boundingBox();
  const startX = x + width * .7;
  const startY = y + height * .5;
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX - 24, startY, { steps: 4 });
  assert.equal(await stage.evaluate(node => node.classList.contains('is-dragging')), true);
  await page.mouse.up();
  assert.match(await caption.textContent(), /2026-06-02/);
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX - 90, startY, { steps: 7 });
  await page.mouse.up();
  assert.match(await caption.textContent(), /2026-05-30/);
  await page.waitForFunction(() => document.querySelector('.album-turning-sheet')?.getAnimations().length > 0);
  const outgoing = album.locator('.album-turning-sheet');
  assert.equal(await outgoing.getAttribute('aria-hidden'), 'true');
  assert.match(await outgoing.evaluate(node => node.getAnimations()[0].effect.getKeyframes().at(-1).transform), /81deg/);
  await outgoing.waitFor({ state: 'detached' });
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX - 28, startY, { steps: 4 });
  assert.ok(await stage.locator('img').evaluate(node => new DOMMatrixReadOnly(getComputedStyle(node).transform).m41 < -12));
  await page.mouse.up();
  assert.equal(await page.locator('#media-dialog').isVisible(), false);
  await stage.press('ArrowLeft');
  assert.match(await caption.textContent(), /2026-06-02/);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await outgoing.waitFor({ state: 'detached' });
  await stage.press('ArrowRight');
  assert.match(await caption.textContent(), /2026-05-30/);
  assert.equal(await outgoing.count(), 0);
  await album.getByRole('button', { name: '查看这条回忆' }).click();
  const memory = page.locator('[data-memory-id="memory-2026-05-30"]');
  assert.equal(await memory.evaluate(node => node === document.activeElement), true);
  assert.ok((await memory.locator('.memory-media').boundingBox()).y < (await memory.locator('.memory-text').boundingBox()).y);
  await memory.getByRole('button', { name: '查看回忆图片 1' }).click();
  await page.locator('#media-dialog').waitFor();
  assert.equal(await page.locator('#media-title').textContent(), '2026 年 5 月 30 日');
});
