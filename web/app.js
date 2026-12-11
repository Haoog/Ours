import {
  listMemories, readLocal, readSyncSettings, saveMemory, deleteMemory, importMemories,
  exceedsBackupManifestLimit, listEditorDrafts, readEditorDraft, writeEditorDraft
} from './storage.js';
import { createSyncController, normalizeOrigin } from './sync.js';
import { createBackup, readBackup, validDate, MAX_MEDIA, MAX_RECORDS, MAX_MANIFEST } from './backup.js';
import { parseWxBackup } from './wx-import.js';
import { prepareWxMemories } from './wx-prepare.js';

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const themes = {
  warm: ['暖纸', '#F6F2EC', '#6E3629'],
  peach: ['杏桃', '#FBF5F1', '#9A432A'],
  mint: ['青瓷', '#F3F6F3', '#235544'],
  sky: ['晴空', '#F3F6FA', '#284B78'],
  darkroom: ['暗房', '#171514', '#171514']
};
const themeKey = 'ours-web-theme';
const systemDark = matchMedia('(prefers-color-scheme: dark)');
let chosenTheme;
try { chosenTheme = localStorage.getItem(themeKey); } catch { /* Storage is optional for the palette. */ }
for (const group of $$('[data-themes]')) {
  for (const [theme, [label, , swatch]] of Object.entries(themes)) {
    const button = el('button', 'theme-dot');
    button.type = 'button';
    button.dataset.themeChoice = theme;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.style.setProperty('--swatch', swatch);
    button.addEventListener('click', () => {
      chosenTheme = theme;
      try { localStorage.setItem(themeKey, theme); } catch { /* Keep the choice for this page. */ }
      applyTheme();
    });
    group.append(button);
  }
}
function applyTheme() {
  const theme = Object.hasOwn(themes, chosenTheme) ? chosenTheme : systemDark.matches ? 'darkroom' : 'warm';
  document.documentElement.dataset.theme = theme;
  $('meta[name="theme-color"]').content = themes[theme][1];
  for (const button of $$('[data-theme-choice]')) {
    button.setAttribute('aria-pressed', String(button.dataset.themeChoice === theme));
  }
}
systemDark.addEventListener('change', applyTheme);
window.addEventListener('storage', event => {
  if (event.key === themeKey || event.key === null) {
    chosenTheme = event.newValue;
    applyTheme();
  }
});
applyTheme();

const landing = $('#landing');
const app = $('#app');
const content = $('#journal-content');
const search = $('#search');
const clearSearchButton = $('#clear-search');
const journalToolbar = search.closest('.journal-toolbar');
new ResizeObserver(() => {
  app.style.setProperty('--journal-toolbar-height', `${journalToolbar.getBoundingClientRect().height}px`);
}).observe(journalToolbar);
const homeResume = $('#home-resume');
const draftsPanel = $('#drafts-panel');
const editor = $('#editor-dialog');
const mediaDialog = $('#media-dialog');
const backupDialog = $('#backup-dialog');
const installDialog = $('#install-dialog');
const confirmDialog = $('#confirm-dialog');
const syncDialog = $('#sync-dialog');
const editorForm = $('#editor-form');
const editorActions = editorForm.querySelector('.dialog-actions');
new ResizeObserver(() => {
  editor.style.setProperty('--editor-actions-height', `${editorActions.getBoundingClientRect().height}px`);
}).observe(editorActions);
const dateInput = $('#memory-date');
const textInput = $('#memory-text');
const mediaInput = $('#media-input');
const quickMedia = $('#quick-media');
const editorError = $('#editor-error');
const backupStatus = $('#backup-status');
const importInput = $('#import-input');
const wxImportInput = $('#wx-import-input');
const wxPreviewBox = $('#wx-preview');
let wxPreview = null;
let memories = [];
let dbReady = false;
let editorSession = null;
let openingEditor = false;
let homeDraftEntry;
let journalEntry;
let landingJournalLink;
let photoPickerOpener;
let mediaView = null;
let browseTimer;
let searchTimer;
let journalNeedsRender = true;
let journalRestoration;
let committedSearch = '';
let searchReturn = null;
let releaseScrollAnchor;
let pinnedReadingAnchor;
const expandedMemories = new Set();
const journalImageSizes = new Map();
const browseKey = `ours-web-browse:${new URL('./', location.href).pathname}`;
let closingEditor = false;
let draftListSequence = 0;
let displayRevision = null;
let refreshSequence = 0;
let refreshInFlight;
let draftMedia = [];
let listUrls = [];
let editorUrls = [];
let saving = false;
let backupBusy = false;
let installPrompt = null;
let toastTimer;
const channel = 'BroadcastChannel' in window ? new BroadcastChannel('ours-web-updates') : null;

function notify(text) {
  const toast = $('#toast');
  toast.textContent = text;
  toast.hidden = false;
  toast.classList.remove('is-leaving');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.add('is-leaving');
    toastTimer = setTimeout(() => { toast.hidden = true; }, 240);
  }, 3500);
}
function errorMessage(error) {
  if (error?.name === 'QuotaExceededError') return '设备存储空间不足，请先释放空间或减少媒体文件，再重试。';
  if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') return '浏览器未允许使用本地存储，请检查浏览器设置或退出无痕模式后重试。';
  return error?.message || '本地存储操作失败，请检查浏览器设置或可用空间后重试。';
}
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function newId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
}
function today() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function revoke(urls) { urls.forEach(url => URL.revokeObjectURL(url)); urls.length = 0; }
function show(dialog) { if (!dialog.open) dialog.showModal(); }
function setEditorError(message = '', allowBackup = false) {
  editorError.textContent = message;
  editorError.hidden = !message;
  $('#editor-backup').hidden = !allowBackup;
}
function setMediaError(message = '') {
  const error = $('#editor-media-error');
  error.textContent = message;
  error.hidden = !message;
  if (message) error.scrollIntoView({ block: 'center', behavior: 'instant' });
}
function warning(message) { const node = $('#storage-warning'); node.textContent = message; node.hidden = !message; }

function compareISO(a, b) { return a === b ? 0 : a < b ? -1 : 1; }

function refresh({ keepReadingPosition = false } = {}) {
  const sequence = ++refreshSequence;
  refreshInFlight = readLocal().then(state => {
    // A route waiting to open the editor must also wait for a newer overlapping read.
    if (sequence !== refreshSequence) return refreshInFlight;
    if (dbReady && state.revision === displayRevision) return;
    memories = state.memories.sort((a, b) => compareISO(b.date, a.date) || b.createdAt - a.createdAt || compareISO(a.id, b.id));
    const currentIds = new Set(memories.map(memory => memory.id));
    for (const id of searchIndex.keys()) if (!currentIds.has(id)) searchIndex.delete(id);
    displayRevision = state.revision;
    dbReady = true;
    journalNeedsRender = app.hidden;
    if (!app.hidden) render({ keepReadingPosition });
  });
  return refreshInFlight;
}
const syncController = createSyncController({
  canAutoSync: () => !editor.open && !backupBusy,
  onStatus: ({ message, conflict }) => {
    $('#sync-status').textContent = message;
    $('#sync-form-status').textContent = message;
    $('#sync-panel').classList.toggle('conflict', conflict);
    $('#sync-panel').dataset.attention = String(conflict || /正在|失败|出错|错误/.test(message));
    $('#sync-backup').hidden = !conflict;
  },
  onDataChanged: () => {
    channel?.postMessage('sync-state');
    refresh({ keepReadingPosition: true }).catch(error => warning(errorMessage(error)));
  }
});
function changed() { channel?.postMessage('local-change'); syncController.localChanged(); }
if (channel) channel.onmessage = event => {
  if (event.data === 'draft-change') { refreshEditorDrafts(); return; }
  if (event.data === 'settings') syncController.externalSettingsChanged();
  if (event.data === 'local-change') syncController.localChanged();
  refresh({ keepReadingPosition: true }).catch(error => warning(errorMessage(error)));
};
syncController.start();

function readBrowsePosition() {
  try { return JSON.parse(sessionStorage.getItem(browseKey)); }
  catch { return null; }
}
function saveBrowsePosition({ leavingJournal = false } = {}) {
  clearTimeout(browseTimer);
  browseTimer = undefined;
  if (journalRestoration || (location.hash !== '#/app' && (!leavingJournal || window.scrollY === 0)) || app.hidden || !dbReady || mediaDialog.open) return;
  try {
    const expanded = Array.from(expandedMemories).slice(-100);
    sessionStorage.setItem(browseKey, JSON.stringify({
      query: committedSearch, ...captureReadingPosition({ usePinnedMonth: true }), expanded, searchReturn,
      images: [...journalImageSizes.values()].slice(-160)
    }));
  }
  catch { /* Browsing still works if session storage is unavailable. */ }
}
window.addEventListener('scroll', () => {
  if (location.hash !== '#/app' || app.hidden || mediaDialog.open) return;
  clearTimeout(browseTimer);
  browseTimer = setTimeout(saveBrowsePosition, 250);
}, { passive: true });
function storeCurrentBrowsePosition() {
  if (app.hidden) return;
  if (searchTimer) applySearch();
  saveBrowsePosition();
}
window.addEventListener('pagehide', storeCurrentBrowsePosition);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) storeCurrentBrowsePosition();
});
app.querySelectorAll('.app-header a').forEach(link => link.addEventListener('click', storeCurrentBrowsePosition));
window.navigation?.addEventListener('navigate', event => {
  // Hash traversal can reset scroll before hashchange runs.
  if (event.navigationType === 'reload' || new URL(event.destination.url).hash !== '#/app') storeCurrentBrowsePosition();
});

function focusLandingSection() {
  const section = document.getElementById(location.hash.slice(1));
  if (!section?.matches('#example, #download, #help')) return;
  section.querySelector('h2').focus({ preventScroll: true });
  section.scrollIntoView({ block: 'start', behavior: 'instant' });
}

function arriveInJournal() {
  const heading = app.querySelector('.journal-heading h1');
  heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
  if (window.scrollY > 4 || !matchMedia('(prefers-reduced-motion: no-preference)').matches) return;
  const ease = 'cubic-bezier(.22,.78,.22,1)';
  app.querySelector('.app-header-inner').animate([
    { opacity: .48, transform: 'translateY(-8px)' },
    { opacity: 1, transform: 'none' }
  ], { duration: 280, easing: ease });
  heading.animate([
    { opacity: .25, transform: 'translateY(16px)' },
    { opacity: 1, transform: 'none' }
  ], { duration: 330, easing: ease });
}

landing.addEventListener('click', event => {
  const link = event.target.closest('a[href="#/app"]');
  if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  landingJournalLink = link;
});

function route() {
  const inApp = location.hash === '#/app';
  const enteringJournal = app.hidden && inApp;
  const returningHome = !app.hidden && !inApp;
  if (returningHome) {
    if (!window.navigation) saveBrowsePosition({ leavingJournal: true });
    journalRestoration = undefined;
  }
  if (enteringJournal || returningHome) releaseScrollAnchor?.();
  landing.hidden = inApp;
  app.hidden = !inApp;
  history.scrollRestoration = inApp ? 'manual' : 'auto';
  document.title = inApp ? '我们的回忆 · Ours' : 'Ours · 把一起的日子慢慢记下来';
  if (inApp) {
    resetCoverMotion();
    const restoration = enteringJournal ? {} : journalRestoration;
    const position = enteringJournal ? readBrowsePosition() : null;
    if (enteringJournal) {
      journalRestoration = restoration;
      search.value = committedSearch = typeof position?.query === 'string' ? position.query : '';
      searchReturn = committedSearch.trim() && Number.isFinite(position?.searchReturn?.y) ? position.searchReturn : null;
      if (committedSearch.trim() && !searchReturn && Number.isFinite(position?.unfilteredScrollY)) {
        searchReturn = { y: position.unfilteredScrollY };
      }
      expandedMemories.clear();
      if (Array.isArray(position?.images)) {
        for (const [key, width, height] of position.images.filter(Array.isArray)) {
          if (typeof key === 'string' && Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0) {
            journalImageSizes.set(key, [key, width, height]);
          }
        }
      }
      if (Array.isArray(position?.expanded)) {
        position.expanded.filter(id => typeof id === 'string').forEach(id => expandedMemories.add(id));
      }
    }
    const entry = journalEntry;
    journalEntry = undefined;
    const draftsReady = refreshEditorDrafts();
    Promise.all([refresh(), enteringJournal || entry?.draftList ? draftsReady : undefined]).then(() => {
      if (app.hidden || (restoration && journalRestoration !== restoration)) return;
      if (enteringJournal) {
        if (journalNeedsRender) render();
        journalNeedsRender = false;
        restoreReadingPosition(position);
        journalRestoration = undefined;
        saveBrowsePosition();
      }
      restoreMediaHistory();
      if (enteringJournal && !entry && !mediaDialog.open && landingJournalLink &&
          (document.activeElement === document.body || document.activeElement === landingJournalLink)) {
        arriveInJournal();
      }
      if (entry?.draftList) {
        if (draftsPanel.hidden) { notify('当前没有可继续的草稿。'); return; }
        const title = $('#drafts-title');
        title.focus({ preventScroll: true });
        title.scrollIntoView({ block: 'start', behavior: 'instant' });
      } else if (entry) {
        const memory = entry.draftKey ? memories.find(record => `edit:${record.id}` === entry.draftKey) : null;
        openEditor(memory, displayRevision, entry.draftKey, entry);
      }
    }).catch(error => {
      if (app.hidden || (restoration && journalRestoration !== restoration)) return;
      journalRestoration = undefined;
      dbReady = false;
      content.setAttribute('aria-busy', 'false');
      warning(errorMessage(error));
      content.replaceChildren(el('p', 'form-error', '无法读取回忆，请检查本地存储设置后刷新页面。'));
    });
  } else {
    journalEntry = undefined;
    if (returningHome) {
      clearTimeout(searchTimer);
      searchTimer = undefined;
      journalNeedsRender = true;
      if (mediaView?.fromEditor) dismissMedia();
      albumToggle.setAttribute('aria-expanded', 'false');
      updateJournalAlbum();
    }
    Promise.all([closeEditor(), refreshEditorDrafts()]).then(() => {
      if (!returningHome || landing.hidden || editor.open || mediaDialog.open) return;
      const entry = document.getElementById(history.state?.oursHomeEntry ?? '');
      if (landing.contains(entry)) {
        const target = entry.hidden ? $('#home-write') : entry;
        target.focus({ preventScroll: true });
      } else if (landingJournalLink && landingJournalLink.getClientRects().length &&
          (document.activeElement === document.body || app.contains(document.activeElement))) {
        landingJournalLink.focus({ preventScroll: true });
      }
      landingJournalLink = undefined;
    });
    focusLandingSection();
    restoreMediaHistory();
  }
}
window.addEventListener('hashchange', route);
for (const link of $$('.skip-link')) link.addEventListener('click', event => {
  event.preventDefault();
  const target = $(link.hash);
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'start' });
});
window.addEventListener('load', () => {
  requestAnimationFrame(() => {
    if (document.activeElement === document.body) focusLandingSection();
  });
}, { once: true });
for (const link of landing.querySelectorAll('.site-nav a, .intro-links a')) {
  link.addEventListener('click', event => {
    if (location.hash !== link.hash || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    focusLandingSection();
  });
}


const coverStage = landing.querySelector('.cover-playground');
const coverRipple = coverStage.querySelector('.cover-ripple');
const coverMotion = matchMedia('(prefers-reduced-motion: no-preference)');
const galleryHover = matchMedia('(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)');
const coverAxes = ['x', 'y', 'roll', 'pitch', 'yaw'];
const coverPhotos = [...coverStage.querySelectorAll('[data-cover-photo]')].map(node => ({
  node,
  pose: { x: 0, y: 0, roll: 0, pitch: 0, yaw: 0 },
  velocity: { x: 0, y: 0, roll: 0, pitch: 0, yaw: 0 },
  active: false
}));
let coverBounds;
let coverDrag;
let coverPointer;
let coverPulse;
let coverFrame = 0;
let coverFrameTime = 0;

function measureCover() {
  coverBounds = coverStage.getBoundingClientRect();
  let largestArea = 1;
  for (const photo of coverPhotos) {
    const { offsetLeft, offsetTop, offsetWidth, offsetHeight } = photo.node;
    photo.homeX = offsetLeft + offsetWidth / 2;
    photo.homeY = offsetTop + offsetHeight / 2;
    photo.radiusX = offsetWidth * .45;
    photo.radiusY = offsetHeight * .45;
    photo.area = offsetWidth * offsetHeight;
    largestArea = Math.max(largestArea, photo.area);
  }
  for (const photo of coverPhotos) photo.mass = .78 + .22 * photo.area / largestArea;
}

function queueCoverFrame() {
  if (!coverFrame) coverFrame = requestAnimationFrame(drawCover);
}

function restCoverPhoto(photo) {
  photo.active = false;
  for (const axis of coverAxes) photo.pose[axis] = photo.velocity[axis] = 0;
  photo.node.style.removeProperty('transform');
  photo.node.style.removeProperty('--reflection-x');
  photo.node.style.removeProperty('--reflection-strength');
  photo.node.classList.remove('is-held', 'is-releasing');
}

function drawCover(time) {
  coverFrame = 0;
  const step = coverFrameTime ? Math.min((time - coverFrameTime) / (1000 / 60), 1.6) : 1;
  coverFrameTime = time;
  let moving = false;
  for (const photo of coverPhotos) {
    if (!photo.active) continue;
    const held = coverDrag?.moving && coverDrag.photo === photo;
    const goal = held ? coverDrag.goal : null;
    const spring = held ? .24 : .083 / photo.mass;
    const damping = (held ? .72 : .84) ** step;
    let awake = false;
    for (const axis of coverAxes) {
      const gap = (goal?.[axis] ?? 0) - photo.pose[axis];
      photo.velocity[axis] = (photo.velocity[axis] + gap * spring * step) * damping;
      photo.pose[axis] += photo.velocity[axis] * step;
      awake ||= Math.abs(photo.velocity[axis]) > .08 || Math.abs(gap) > .18;
    }
    if (!awake && !held) {
      restCoverPhoto(photo);
      continue;
    }
    const { x, y, roll, pitch, yaw } = photo.pose;
    photo.node.style.transform = `perspective(680px) translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0) rotateX(${pitch.toFixed(2)}deg) rotateY(${yaw.toFixed(2)}deg) rotateZ(${roll.toFixed(2)}deg)`;
    photo.node.style.setProperty('--reflection-x', `${(38 - yaw * 1.7).toFixed(1)}%`);
    photo.node.style.setProperty('--reflection-strength', Math.min(.44, (Math.abs(yaw) + Math.abs(pitch)) / 70).toFixed(2));
    if (held && awake) nudgeCoverNeighbors(photo, step);
    moving ||= awake;
  }
  if (moving) queueCoverFrame();
  else coverFrameTime = 0;
}

function coverPoint(event) {
  if (!coverBounds) measureCover();
  return { x: event.clientX - coverBounds.left, y: event.clientY - coverBounds.top };
}

function clampCover(value, range) {
  return Math.max(-range, Math.min(range, value));
}

function kickCoverPhoto(photo, horizontal, vertical, strength) {
  const limit = coverBounds.width < 440 ? 11 : 18;
  const { velocity } = photo;
  const impulse = strength / photo.mass;
  velocity.x = clampCover(velocity.x + horizontal * impulse, limit);
  velocity.y = clampCover(velocity.y + vertical * impulse, limit);
  velocity.roll = clampCover(velocity.roll + (horizontal * .38 - vertical * .20) * impulse, 7);
  velocity.pitch = clampCover(velocity.pitch - vertical * impulse * .33, 6);
  velocity.yaw = clampCover(velocity.yaw + horizontal * impulse * .43, 6);
  photo.active = true;
}

function pushCover(point, travelX, travelY, burstPhoto) {
  const force = burstPhoto ? 25 : Math.min(9, Math.hypot(travelX, travelY) * .38);
  for (const photo of coverPhotos) {
    const dx = photo.homeX + photo.pose.x - point.x;
    const dy = photo.homeY + photo.pose.y - point.y;
    const distance = Math.hypot(dx, dy);
    const reach = Math.min(photo.radiusX, photo.radiusY) + Math.min(coverBounds.width * .14, 95);
    const weight = photo === burstPhoto ? 1 : Math.max(0, 1 - distance / reach) ** 1.6;
    if (weight < .02) continue;
    const angle = distance > 4 ? Math.atan2(dy, dx) : Math.atan2(travelY, travelX);
    kickCoverPhoto(photo, Math.cos(angle), Math.sin(angle), force * weight);
  }
  if (coverPhotos.some(photo => photo.active)) queueCoverFrame();
}

function nudgeCoverNeighbors(held, step) {
  for (const photo of coverPhotos) {
    if (photo === held) continue;
    const dx = photo.homeX + photo.pose.x - held.homeX - held.pose.x;
    const dy = photo.homeY + photo.pose.y - held.homeY - held.pose.y;
    const distance = Math.hypot(dx, dy);
    if (distance < 1) continue;
    const horizontal = dx / distance;
    const vertical = dy / distance;
    const approach = (held.velocity.x - photo.velocity.x) * horizontal + (held.velocity.y - photo.velocity.y) * vertical;
    if (approach < .35) continue;
    // Estimate the contact perimeter with each print's inscribed ellipse.
    const nearEdge = Math.hypot(held.radiusX * horizontal, held.radiusY * vertical);
    const farEdge = Math.hypot(photo.radiusX * horizontal, photo.radiusY * vertical);
    const overlap = nearEdge + farEdge - distance;
    if (overlap <= 0) continue;
    const strength = Math.min(8, approach * .66) * Math.min(1, overlap / 22) * step;
    kickCoverPhoto(photo, horizontal, vertical, strength);
  }
}

function pulseCover(point) {
  coverPulse?.cancel();
  const center = `translate(${point.x - 38}px, ${point.y - 38}px)`;
  coverPulse = coverRipple.animate([
    { transform: `${center} scale(.16)`, opacity: .92 },
    { transform: `${center} scale(1.8)`, opacity: 0 }
  ], { duration: 540, easing: 'cubic-bezier(.17,.68,.34,1)' });
}

function releaseCoverDrag() {
  if (!coverDrag) return;
  const { id, photo, moving } = coverDrag;
  coverDrag = undefined;
  coverStage.classList.remove('is-dragging');
  photo.node.classList.remove('is-held');
  if (moving) photo.node.classList.add('is-releasing');
  if (coverStage.hasPointerCapture(id)) coverStage.releasePointerCapture(id);
  if (moving) queueCoverFrame();
}

function resetCoverMotion() {
  releaseCoverDrag();
  coverPulse?.cancel();
  cancelAnimationFrame(coverFrame);
  coverFrame = coverFrameTime = 0;
  coverPointer = coverBounds = undefined;
  for (const photo of coverPhotos) restCoverPhoto(photo);
  coverStage.toggleAttribute('data-interactive', coverMotion.matches);
}

coverStage.addEventListener('pointerdown', event => {
  if (!coverMotion.matches || !event.isPrimary || event.button !== 0 || coverDrag) return;
  const target = event.target.closest('[data-cover-photo]');
  const photo = coverPhotos.find(item => item.node === target);
  if (!photo) return;
  const point = coverPoint(event);
  coverDrag = { id: event.pointerId, type: event.pointerType, photo, point, originX: photo.pose.x, originY: photo.pose.y };
  coverStage.setPointerCapture(event.pointerId);
});

coverStage.addEventListener('pointermove', event => {
  if (!coverMotion.matches || !event.isPrimary) return;
  if (coverDrag?.id === event.pointerId) {
    const point = coverPoint(event);
    const { photo, originX, originY } = coverDrag;
    const dx = point.x - coverDrag.point.x;
    const dy = point.y - coverDrag.point.y;
    if (!coverDrag.moving) {
      const startsDragging = event.pointerType === 'touch'
        ? Math.abs(dx) >= 8 && Math.abs(dx) > Math.abs(dy)
        : Math.hypot(dx, dy) >= 5;
      if (!startsDragging) return;
      coverDrag.moving = true;
      coverStage.classList.add('is-dragging');
      photo.node.classList.add('is-held');
    }
    const clampTravel = (value, home, radius, size) => {
      const margin = radius * .4;
      const limit = size * .32;
      return Math.max(-Math.min(limit, home - margin), Math.min(limit, size - home - margin, value));
    };
    coverDrag.goal = {
      x: clampTravel(originX + dx, photo.homeX, photo.radiusX, coverBounds.width),
      y: clampTravel(originY + dy, photo.homeY, photo.radiusY, coverBounds.height),
      roll: clampCover(dx * .11 - dy * .07, 22),
      pitch: clampCover(-dy * .17, 17),
      yaw: clampCover(dx * .16, 22)
    };
    photo.active = true;
    queueCoverFrame();
    return;
  }
  if (event.pointerType !== 'mouse' && event.pointerType !== 'pen') return;
  const point = coverPoint(event);
  if (coverPointer) {
    pushCover(point, point.x - coverPointer.x, point.y - coverPointer.y);
  } else if (event.target.closest('[data-cover-photo]')) {
    const motion = Math.hypot(event.movementX, event.movementY);
    if (motion > 0) pushCover(point, event.movementX, event.movementY);
  }
  coverPointer = point;
}, { passive: true });

coverStage.addEventListener('pointerup', event => {
  if (coverDrag?.id !== event.pointerId) return;
  const { photo, moving } = coverDrag;
  const point = coverPoint(event);
  releaseCoverDrag();
  coverPointer = undefined;
  if (!moving) {
    pushCover(point, 1, 0, photo);
    pulseCover(point);
  }
});
for (const type of ['pointercancel', 'lostpointercapture']) {
  coverStage.addEventListener(type, event => {
    if (coverDrag?.id === event.pointerId) releaseCoverDrag();
    coverPointer = undefined;
  });
}
coverStage.addEventListener('pointerleave', () => { coverPointer = undefined; });
window.addEventListener('pointerdown', event => {
  if (coverDrag?.type === 'touch' && event.pointerType === 'touch' && !event.isPrimary) releaseCoverDrag();
}, { capture: true, passive: true });
window.addEventListener('scroll', () => {
  releaseCoverDrag();
  coverPointer = coverBounds = undefined;
}, { passive: true });
window.addEventListener('resize', resetCoverMotion);
window.addEventListener('blur', resetCoverMotion);
window.addEventListener('hashchange', resetCoverMotion);
coverMotion.addEventListener('change', resetCoverMotion);
resetCoverMotion();

const bridgeSource = landing.querySelector('.cover-photo-coast');
const bridgeTarget = landing.querySelector('.example-feature .example-image');
const photoBridge = landing.querySelector('.cover-photo-bridge');
const bridgeMotion = matchMedia('(prefers-reduced-motion: no-preference)');
let bridgeFrame = 0;
let bridgeLayout;

function placePhotoBridge() {
  bridgeFrame = 0;
  const enabled = !landing.hidden && bridgeMotion.matches;
  landing.classList.toggle('has-photo-bridge', enabled);
  if (enabled && !bridgeLayout) {
    const origin = landing.getBoundingClientRect();
    const from = bridgeSource.getBoundingClientRect();
    const to = bridgeTarget.getBoundingClientRect();
    bridgeLayout = {
      from: { x: from.left - origin.left, y: from.top - origin.top, width: from.width, height: from.height },
      to: { x: to.left - origin.left, y: to.top - origin.top, width: to.width, height: to.height },
      start: Math.max(18, from.top + scrollY - innerHeight * .18),
      end: to.top + scrollY - innerHeight * .43
    };
  }
  const scrollTop = scrollY;
  if (!enabled || scrollTop <= bridgeLayout.start || scrollTop >= bridgeLayout.end) {
    photoBridge.hidden = true;
    landing.style.removeProperty('--flight-from-alpha');
    landing.style.removeProperty('--flight-to-alpha');
    return;
  }
  const { from, to, start, end } = bridgeLayout;
  const progress = (scrollTop - start) / (end - start);
  const ease = progress * progress * (3 - 2 * progress);
  const position = (a, b) => a + (b - a) * ease;
  const takeoff = Math.min(1, progress / .13);
  const landingFade = Math.min(1, (1 - progress) / .13);
  photoBridge.hidden = false;
  photoBridge.style.width = `${position(from.width, to.width)}px`;
  photoBridge.style.height = `${position(from.height, to.height)}px`;
  photoBridge.style.transform = `translate3d(${position(from.x, to.x)}px, ${position(from.y, to.y)}px, 0) rotate(${position(-7, 0)}deg)`;
  photoBridge.style.borderRadius = `${position(4, 10)}px`;
  photoBridge.style.backgroundPosition = `${position(53, 50)}% ${position(57, 50)}%`;
  photoBridge.style.opacity = takeoff * landingFade;
  landing.style.setProperty('--flight-from-alpha', 1 - takeoff);
  landing.style.setProperty('--flight-to-alpha', 1 - landingFade);
}

function queuePhotoBridge() {
  if (!landing.hidden && !bridgeFrame) bridgeFrame = requestAnimationFrame(placePhotoBridge);
}
function resetPhotoBridge() {
  bridgeLayout = undefined;
  if (landing.hidden) {
    cancelAnimationFrame(bridgeFrame);
    bridgeFrame = 0;
    return;
  }
  queuePhotoBridge();
}
photoBridge.style.backgroundImage = `url("${bridgeTarget.querySelector('img').src}")`;
window.addEventListener('scroll', queuePhotoBridge, { passive: true });
window.addEventListener('resize', resetPhotoBridge);
window.addEventListener('hashchange', resetPhotoBridge);
window.addEventListener('load', resetPhotoBridge, { once: true });
bridgeMotion.addEventListener('change', resetPhotoBridge);
queuePhotoBridge();

for (const tile of landing.querySelectorAll('[data-example-photo]')) {
  let bounds;
  let frame;
  let pointer;
  const invalidateBounds = () => { bounds = undefined; };
  tile.addEventListener('pointerleave', invalidateBounds);
  window.addEventListener('scroll', invalidateBounds, { passive: true });
  window.addEventListener('resize', invalidateBounds);
  tile.addEventListener('pointermove', event => {
    if (!galleryHover.matches || event.pointerType !== 'mouse') return;
    pointer = event;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      if (landing.hidden) return;
      bounds ??= tile.getBoundingClientRect();
      tile.style.setProperty('--photo-x', 100 * (pointer.clientX - bounds.left) / bounds.width + '%');
      tile.style.setProperty('--photo-y', 100 * (pointer.clientY - bounds.top) / bounds.height + '%');
    });
  });
}

const downloadOptions = $('#download-options');
function foldUnpublishedDownloads() {
  const unpublished = [...downloadOptions.children].filter(option => option.dataset.state === 'unpublished');
  if (!unpublished.length) return;
  const fold = el('details', 'download-platforms');
  fold.append(el('summary', '', '查看原生应用发布状态'), ...unpublished);
  downloadOptions.append(fold);
}
new MutationObserver(foldUnpublishedDownloads).observe(downloadOptions, { childList: true });
foldUnpublishedDownloads();

const featureProjection = landing.querySelector('.home-feature-projection');
const featureSections = [...landing.querySelectorAll('.home-feature-list details')];
for (const [index, section] of featureSections.entries()) {
  section.addEventListener('toggle', () => {
    if (section.open) {
      for (const other of featureSections) if (other !== section) other.open = false;
      featureProjection.dataset.frame = index;
    } else if (featureProjection.dataset.frame === String(index)) {
      featureProjection.dataset.frame = Math.max(0, featureSections.findIndex(item => item.open));
    }
  });
}

function emptyState(searching) {
  const box = el('div', searching ? 'empty-state' : 'empty-state journal-cover');
  if (!searching) {
    const photo = el('img', 'journal-cover-photo');
    photo.src = './assets/ours-cover.jpg';
    photo.alt = '';
    photo.width = 1600;
    photo.height = 1066;
    box.append(photo);
  }
  const copy = el('div', 'empty-copy');
  copy.append(el('h2', '', searching ? '没有找到相关回忆' : '从第一条回忆开始'));
  copy.append(el('p', '', searching ? '换个关键词或日期再找找，也可以清除搜索。' : '选一张照片，或写下今天想记住的一件事。'));
  box.append(copy);
  const actions = el('div', 'empty-actions');
  if (!searching) {
    const photo = el('button', 'button button-quiet empty-photo-picker', '选照片');
    photo.type = 'button';
    photo.addEventListener('click', () => {
      photoPickerOpener = photo;
      quickMedia.click();
    });
    actions.append(photo);
  }
  const button = el('button', 'button button-primary', searching ? '清除搜索' : '写一条回忆');
  button.type = 'button';
  button.addEventListener('click', searching ? clearJournalSearch : startWriting);
  actions.prepend(button);
  if (!searching) {
    const example = el('a', 'button button-quiet', '看看示例');
    example.href = '#example';
    actions.append(example);
  }
  copy.append(actions);
  return box;
}
const MAX_INLINE_MEDIA = 4;
const MAX_ATTACHMENTS = 9;

const graphemeSegmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : null;
function normalizeSearch(value) {
  return graphemeSegmenter ? value.normalize() : value;
}
function lowercaseSearch(value) {
  // Fullwidth ASCII counterparts map to one UTF-16 unit each.
  return value.replace(/[\uFF01-\uFF5E]/g, character => String.fromCharCode(character.charCodeAt(0) - 0xFEE0))
    .toLocaleLowerCase();
}
function foldSearch(value) {
  return normalizeSearch(lowercaseSearch(value)).replace(/\s+/g, ' ');
}

function* searchMatches(full, query) {
  const lowercase = lowercaseSearch(full);
  const normalized = normalizeSearch(lowercase);
  const folded = normalized.replace(/\s+/g, ' ');
  let matchOffset = folded.indexOf(query);
  if (matchOffset === -1) return;

  const sourceSegments = graphemeSegmenter?.segment(full);
  const characters = [];
  if (normalized !== lowercase || lowercase.length !== full.length) {
    // Keep source offsets when a normalized letter combines multiple code points.
    const segments = normalized !== lowercase
      ? Array.from(sourceSegments, ({ segment }) => segment)
      : full;
    let offset = 0;
    for (const segment of segments) {
      const end = offset + segment.length;
      const foldedLength = normalizeSearch(lowercaseSearch(segment)).length;
      for (let unit = 0; unit < foldedLength; unit++) {
        characters.push({ start: offset, end });
      }
      offset = end;
    }
  }
  const normalizedOffsets = [];
  if (folded.length !== normalized.length) {
    // Map each folded boundary back across any run of collapsed whitespace.
    let offset = 0;
    for (const spaces of normalized.matchAll(/\s{2,}/g)) {
      while (offset <= spaces.index) normalizedOffsets.push(offset++);
      offset += spaces[0].length - 1;
    }
    while (offset <= normalized.length) normalizedOffsets.push(offset++);
  }
  let pending;
  while (matchOffset !== -1) {
    const foldedEnd = matchOffset + query.length;
    const normalizedStart = normalizedOffsets[matchOffset] ?? matchOffset;
    const normalizedEnd = normalizedOffsets[foldedEnd] ?? foldedEnd;
    const sourceStart = characters[normalizedStart]?.start ?? normalizedStart;
    const sourceEnd = characters[normalizedEnd - 1]?.end ?? normalizedEnd;
    const start = sourceSegments?.containing(sourceStart)?.index ?? sourceStart;
    const last = sourceSegments?.containing(sourceEnd - 1);
    const end = last ? last.index + last.segment.length : sourceEnd;
    // Two hits can belong to the same displayed character, such as a joined emoji.
    if (pending && start < pending.end) {
      pending.end = Math.max(pending.end, end);
    } else {
      if (pending) yield pending;
      pending = { start, end };
    }
    matchOffset = folded.indexOf(query, foldedEnd);
  }
  if (pending) yield pending;
}

function excerptCharacters(value, limit, fromEnd = false) {
  if (limit === 0) return [];
  if (!graphemeSegmenter) {
    const characters = Array.from(value);
    return fromEnd ? characters.slice(-limit) : characters.slice(0, limit);
  }
  const segments = graphemeSegmenter.segment(value);
  const characters = [];
  if (fromEnd) {
    let end = value.length;
    while (end > 0 && characters.length < limit) {
      const { index, segment } = segments.containing(end - 1);
      characters.push(segment);
      end = index;
    }
    return characters.reverse();
  }
  for (const { segment } of segments) {
    if (characters.length === limit) break;
    characters.push(segment);
  }
  return characters;
}

function previewCharacters(value, limit) {
  return value.length <= limit ? value : excerptCharacters(value, limit).join('');
}

function matchingExcerpt(full, { start, end }) {
  const leading = full.slice(0, start);
  const matchedText = full.slice(start, end);
  const trailing = full.slice(end);
  if (full.split('\n', 5).length <= 4 && previewCharacters(full, 72) === full) {
    return { before: leading, match: matchedText, after: trailing };
  }
  const compactMatch = matchedText.replace(/\s+/g, ' ');
  const match = excerptCharacters(compactMatch, 72);
  const before = excerptCharacters(leading, Math.min(24, 72 - match.length), true);
  const beforeText = before.join('');
  const matchText = match.join('');
  const afterText = previewCharacters(trailing, 72 - match.length - before.length);
  return {
    before: `${beforeText !== leading ? '…' : ''}${beforeText.replace(/\s+/g, ' ')}`,
    match: matchText,
    after: `${afterText.replace(/\s+/g, ' ')}${afterText !== trailing || matchText !== compactMatch ? '…' : ''}`
  };
}

function plainMemoryExcerpt(full) {
  const preview = value => previewCharacters(value.split('\n', 4).join('\n'), 72);
  const excerpt = preview(full);
  if (excerpt === full) return full;
  const readableStart = full.trimStart();
  return readableStart === full ? excerpt : preview(readableStart);
}

function appendMemoryText(caption, memory, query) {
  const full = memory.text;
  if (!full) return false;
  const firstMatch = query ? searchMatches(full, query).next().value : undefined;
  const match = firstMatch ? matchingExcerpt(full, firstMatch) : null;
  const excerpt = match
    ? `${match.before}${match.match}${match.after}`
    : plainMemoryExcerpt(full);
  const truncated = excerpt !== full;
  const text = el('p', 'memory-text', full);
  const showExcerpt = () => {
    if (match) text.replaceChildren(match.before, el('mark', '', match.match), match.after);
    else text.textContent = truncated ? `${excerpt.trimEnd()}…` : full;
  };
  const showFull = () => {
    if (!firstMatch) { text.textContent = full; return; }
    const marked = document.createDocumentFragment();
    let offset = 0;
    for (const { start, end } of searchMatches(full, query)) {
      marked.append(full.slice(offset, start), el('mark', '', full.slice(start, end)));
      offset = end;
    }
    marked.append(full.slice(offset));
    text.replaceChildren(marked);
  };
  caption.append(text);
  if (!truncated) { showFull(); return false; }
  const toggle = el('button', 'memory-expand');
  toggle.type = 'button';
  const update = () => {
    const expanded = expandedMemories.has(memory.id);
    if (expanded) showFull();
    else showExcerpt();
    toggle.textContent = expanded ? '收起正文' : '展开正文';
    toggle.setAttribute('aria-expanded', String(expanded));
  };
  update();
  toggle.addEventListener('click', () => {
    const collapsing = expandedMemories.has(memory.id);
    const top = collapsing ? toggle.getBoundingClientRect().top : 0;
    if (collapsing) expandedMemories.delete(memory.id);
    else expandedMemories.add(memory.id);
    update();
    if (collapsing) window.scrollBy({ top: toggle.getBoundingClientRect().top - top, behavior: 'instant' });
    saveBrowsePosition();
  });
  caption.append(toggle);
  return true;
}

function loadMediaPreview(node, url, fallback = () => el('span', 'media-unavailable', '无法预览')) {
  node.addEventListener('error', () => node.replaceWith(fallback()), { once: true });
  node.src = url;
}

const albumToggle = $('#album-toggle');
const journalAlbum = $('#journal-album');
const albumStage = $('#album-stage');
const albumPrev = $('#album-prev');
const albumNext = $('#album-next');
const albumEnlarge = $('#album-enlarge');
const albumMonth = $('#album-month');
const albumFilmstrip = $('#album-filmstrip');
let albumPhotos = [];
let albumIndex = 0;
let albumPhotoUrl;
let albumTurningSheet;
const albumUrls = [];

function isAlbumPhoto(item) { return item.type.startsWith('image/'); }

const albumMotion = matchMedia('(prefers-reduced-motion: no-preference)');
let albumGesture;

function showAlbumPhoto(direction = 0, drag = 0) {
  const restoreFilmstripFocus = albumFilmstrip.contains(document.activeElement);
  const previousImage = albumStage.querySelector('img');
  const previousUrl = albumPhotoUrl;
  albumTurningSheet?.finish();
  albumPhotoUrl = undefined;
  albumStage.replaceChildren();
  albumFilmstrip.replaceChildren();
  revoke(albumUrls);
  const current = albumPhotos[albumIndex];
  const turning = current && direction && albumMotion.matches && previousImage?.naturalWidth && previousUrl;
  if (!turning && previousUrl) URL.revokeObjectURL(previousUrl);
  if (!current) return;
  const { memory, item } = current;
  const photo = el('img');
  photo.alt = `${memory.date} 的回忆照片`;
  photo.decoding = 'async';
  photo.draggable = false;
  const url = albumPhotoUrl = URL.createObjectURL(item.blob);
  albumStage.append(photo);
  if (turning) {
    const sheet = el('div', 'album-turning-sheet');
    sheet.setAttribute('aria-hidden', 'true');
    sheet.style.backgroundImage = `url("${previousUrl}")`;
    const finish = () => {
      if (albumTurningSheet?.sheet !== sheet) return;
      albumTurningSheet = undefined;
      sheet.remove();
      URL.revokeObjectURL(previousUrl);
    };
    albumTurningSheet = { sheet, finish };
    albumStage.append(sheet);
    photo.addEventListener('error', finish, { once: true });
    photo.addEventListener('load', () => {
      if (!sheet.isConnected || !albumMotion.matches) { finish(); return; }
      const timing = { duration: 440, easing: 'cubic-bezier(.22,.75,.24,1)' };
      sheet.style.transformOrigin = direction > 0 ? 'left center' : 'right center';
      const turn = sheet.animate([
        { transform: `translateX(${drag}px) rotateY(${drag * .17}deg)`, opacity: 1 },
        { transform: `translateX(${-direction * 9}%) rotateY(${direction * 49}deg)`, opacity: .98, offset: .46 },
        { transform: `translateX(${-direction * 36}%) rotateY(${direction * 81}deg)`, opacity: 0 }
      ], timing);
      turn.finished.then(finish, finish);
      photo.animate([
        { transform: `translateX(${direction * 10}%) scale(.97)`, opacity: .38 },
        { transform: 'none', opacity: 1 }
      ], timing);
    }, { once: true });
  }
  loadMediaPreview(photo, url);
  $('#album-caption').textContent = `${memory.date}　·　${albumIndex + 1} / ${albumPhotos.length}`;
  albumMonth.value = memory.date.slice(0, 7);
  const excerpt = $('#album-excerpt');
  const text = (memory.text ?? '').trim().replace(/\s+/g, ' ');
  const summary = previewCharacters(text, 96);
  excerpt.textContent = summary === text ? text : `${summary}…`;
  excerpt.hidden = !text;
  albumPrev.disabled = albumNext.disabled = albumPhotos.length < 2;

  const start = Math.max(0, Math.min(albumIndex - 2, albumPhotos.length - 5));
  for (const [offset, entry] of albumPhotos.slice(start, start + 5).entries()) {
    const index = start + offset;
    const thumb = el('button', 'album-thumb');
    thumb.type = 'button';
    thumb.setAttribute('aria-label', `第 ${index + 1} 张照片，${entry.memory.date}`);
    thumb.setAttribute('aria-current', String(index === albumIndex));
    const image = el('img');
    image.alt = '';
    image.decoding = 'async';
    const imageUrl = entry === current ? url : URL.createObjectURL(entry.item.blob);
    if (entry !== current) albumUrls.push(imageUrl);
    loadMediaPreview(image, imageUrl, () => el('span', 'sr-only', '无法预览'));
    thumb.append(image, el('span', 'album-thumb-number', String(index + 1)));
    thumb.addEventListener('click', () => turnAlbum(index - albumIndex));
    albumFilmstrip.append(thumb);
    if (restoreFilmstripFocus && index === albumIndex) thumb.focus({ preventScroll: true });
  }
}

function updateJournalAlbum() {
  albumToggle.hidden = Boolean(committedSearch.trim()) || !memories.some(memory => memory.media.some(isAlbumPhoto));
  journalAlbum.hidden = app.hidden || albumToggle.hidden || albumToggle.getAttribute('aria-expanded') !== 'true';
  $('.journal-heading-actions [data-new]').classList.toggle('mobile-fab', journalAlbum.hidden);
  const sidebarAlbum = $('#sidebar-album');
  sidebarAlbum.hidden = albumToggle.hidden;
  sidebarAlbum.setAttribute('aria-expanded', String(!journalAlbum.hidden));
  $('#show-timeline').setAttribute('aria-current', journalAlbum.hidden ? 'page' : 'false');
  if (!journalAlbum.hidden) $('#album-video-note').hidden = !memories.some(memory => memory.media.some(item => item.type.startsWith('video/')));
  const current = albumPhotos[albumIndex];
  albumPhotos = !journalAlbum.hidden
    ? memories.flatMap(memory => memory.media.filter(isAlbumPhoto).map(item => ({ memory, item }))) : [];
  albumIndex = Math.max(0, albumPhotos.findIndex(({ memory, item }) => memory.id === current?.memory.id && item.id === current.item.id));
  const months = new Set(albumPhotos.map(({ memory }) => memory.date.slice(0, 7)));
  albumMonth.replaceChildren(...Array.from(months, month =>
    new Option(`${month.slice(0, 4)} 年 ${Number(month.slice(5))} 月`, month)
  ));
  showAlbumPhoto();
}

$('#sidebar-album').addEventListener('click', () => albumToggle.click());
$('#show-timeline').addEventListener('click', () => {
  if (!journalAlbum.hidden) albumToggle.click();
  if (committedSearch) clearJournalSearch();
  window.scrollTo({ top: 0, behavior: 'instant' });
});
albumToggle.addEventListener('click', event => {
  const opening = journalAlbum.hidden;
  albumToggle.setAttribute('aria-expanded', String(opening));
  updateJournalAlbum();
  if (!opening || journalAlbum.hidden) return;
  const controls = journalAlbum.querySelector('.album-controls');
  const bottomBar = albumToggle.closest('.journal-heading-actions');
  const lowerEdge = matchMedia('(max-width: 720px)').matches ? bottomBar.getBoundingClientRect().top : innerHeight;
  const spill = controls.getBoundingClientRect().bottom - lowerEdge + 12;
  if (spill > 0) window.scrollBy({ top: spill, behavior: 'instant' });
  if (event.detail === 0) albumStage.focus({ preventScroll: true });
});
albumMotion.addEventListener('change', () => {
  if (albumMotion.matches) return;
  albumTurningSheet?.finish();
  albumStage.querySelector('img')?.getAnimations().forEach(animation => animation.cancel());
});

function turnAlbum(step, drag = 0) {
  if (!step || albumPhotos.length < 2) return;
  albumIndex = (albumIndex + step + albumPhotos.length) % albumPhotos.length;
  showAlbumPhoto(Math.sign(step), drag);
}

albumPrev.addEventListener('click', () => turnAlbum(-1));
albumNext.addEventListener('click', () => turnAlbum(1));
albumMonth.addEventListener('change', () => {
  const index = albumPhotos.findIndex(({ memory }) => memory.date.startsWith(albumMonth.value));
  if (index >= 0) turnAlbum(index - albumIndex);
});
journalAlbum.addEventListener('keydown', event => {
  if (event.target === albumMonth || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
  event.preventDefault();
  turnAlbum(event.key === 'ArrowRight' ? 1 : -1);
});

albumStage.addEventListener('pointerdown', event => {
  if (!event.isPrimary || event.button !== 0 || !albumPhotos.length) return;
  const photo = event.target.closest('img');
  albumTurningSheet?.finish();
  photo?.getAnimations().forEach(animation => animation.cancel());
  albumGesture = {
    id: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp, photo, travelled: 0
  };
  albumStage.setPointerCapture(event.pointerId);
});
albumStage.addEventListener('pointermove', event => {
  if (event.pointerId !== albumGesture?.id) return;
  const x = event.clientX - albumGesture.x;
  const y = event.clientY - albumGesture.y;
  albumGesture.travelled = Math.max(albumGesture.travelled, Math.hypot(x, y));
  if (!albumMotion.matches || albumPhotos.length < 2) return;
  const drag = Math.abs(x) > Math.max(7, Math.abs(y) * 1.3) ? Math.max(-82, Math.min(82, x * .64)) : 0;
  albumStage.classList.toggle('is-dragging', drag !== 0);
  albumStage.style.setProperty('--album-drag', `${drag}px`);
  albumStage.style.setProperty('--album-tilt', `${drag * .17}deg`);
  albumGesture.drag = drag;
});
function releaseAlbum(event) {
  if (event.pointerId !== albumGesture?.id) return;
  const { x: startX, y: startY, photo, drag, travelled, time } = albumGesture;
  const x = event.clientX - startX;
  const y = event.clientY - startY;
  albumGesture = undefined;
  albumStage.classList.remove('is-dragging');
  albumStage.style.removeProperty('--album-drag');
  albumStage.style.removeProperty('--album-tilt');
  if (event.type !== 'pointerup') return;
  if (Math.abs(x) > Math.max(48, Math.abs(y) * 1.3)) turnAlbum(x < 0 ? 1 : -1, drag);
  else if (photo?.isConnected && Math.max(travelled, Math.hypot(x, y)) < 7 && event.timeStamp - time < 500) albumEnlarge.click();
}
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  albumStage.addEventListener(type, releaseAlbum);
}
$('#album-jump').addEventListener('click', () => focusJournalCard(albumPhotos[albumIndex]?.memory.id));
albumEnlarge.addEventListener('click', () => {
  const current = albumPhotos[albumIndex];
  if (current) openMedia(current.memory, current.memory.media.indexOf(current.item), albumEnlarge);
});

const journalPreviewBlobs = new WeakMap();
const journalPreviews = new IntersectionObserver(entries => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting || !target.isConnected) continue;
    const blob = journalPreviewBlobs.get(target);
    if (!blob) continue;
    journalPreviews.unobserve(target);
    journalPreviewBlobs.delete(target);
    const url = URL.createObjectURL(blob);
    listUrls.push(url);
    loadMediaPreview(target, url);
  }
}, { rootMargin: '240px 0px' });

function setMemoryMenu(menu, open) {
  menu.toggleAttribute('data-open', open);
  menu.querySelector('.memory-menu-toggle').setAttribute('aria-expanded', String(open));
  menu.querySelector('.memory-menu-actions').hidden = !open;
}

document.addEventListener('pointerdown', event => {
  const menu = content.querySelector('.memory-menu[data-open]');
  if (menu && !menu.contains(event.target)) setMemoryMenu(menu, false);
});

function card(memory, revision, query) {
  const article = el('article', 'memory-card');
  article.dataset.memoryId = memory.id;
  if (!memory.media.length) article.classList.add('memory-note');
  const top = el('div', 'memory-card-top');
  const date = el('time', 'memory-date', `${Number(memory.date.slice(5, 7))}月 ${Number(memory.date.slice(8, 10))}日`);
  date.dateTime = memory.date;
  date.append(el('span', 'memory-year', `${memory.date.slice(0, 4)} 年`));
  const menu = el('div', 'memory-menu');
  const toggle = el('button', 'memory-menu-toggle', '···');
  toggle.type = 'button';
  toggle.setAttribute('aria-label', '回忆操作');
  toggle.setAttribute('aria-expanded', 'false');
  const actions = el('div', 'memory-menu-actions');
  actions.hidden = true;
  toggle.addEventListener('click', () => {
    toggle.focus({ preventScroll: true });
    setMemoryMenu(menu, !menu.hasAttribute('data-open'));
  });
  menu.addEventListener('focusout', event => {
    if (event.relatedTarget && !menu.contains(event.relatedTarget)) setMemoryMenu(menu, false);
  });
  menu.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !menu.hasAttribute('data-open')) return;
    event.preventDefault();
    toggle.focus({ preventScroll: true });
    setMemoryMenu(menu, false);
  });
  const edit = el('button', 'memory-edit', '编辑');
  edit.type = 'button';
  edit.setAttribute('aria-label', `编辑 ${memory.date} 的回忆`);
  edit.addEventListener('click', () => {
    toggle.focus({ preventScroll: true });
    setMemoryMenu(menu, false);
    openEditor(memory, revision, undefined, { opener: toggle });
  });
  const remove = el('button', 'memory-delete', '删除');
  remove.type = 'button';
  remove.setAttribute('aria-label', `删除 ${memory.date} 的回忆`);
  remove.addEventListener('click', () => {
    remove.focus({ preventScroll: true });
    removeMemory(memory, revision);
  });
  actions.append(edit, remove);
  menu.append(toggle, actions);
  top.append(date, menu); article.append(top);
  const caption = document.createDocumentFragment();
  const hasExpandableText = appendMemoryText(caption, memory, query);
  if (hasExpandableText) article.append(caption);
  if (memory.media.length) {
    const gallery = el('div', 'memory-media');
    if (memory.media.length === 1) gallery.classList.add('single');
    if (memory.media.length === 3) gallery.classList.add('three');
    const inlineMedia = memory.media.slice(0, MAX_INLINE_MEDIA);
    inlineMedia.forEach((item, index) => {
      const video = item.type.startsWith('video/');
      const media = el(video ? 'video' : 'img');
      media.setAttribute('aria-hidden', 'true');
      if (video) { media.preload = 'metadata'; media.playsInline = true; media.muted = true; }
      else {
        media.alt = `回忆图片 ${index + 1}`;
        media.decoding = 'async';
        const key = JSON.stringify([memory.id, item.id, memory.updatedAt]);
        const applySize = (width, height) => {
          media.width = width;
          media.height = height;
          media.style.setProperty('--photo-ratio', width + ' / ' + height);
          media.classList.toggle('portrait', height > width);
        };
        const known = journalImageSizes.get(key);
        if (known) applySize(known[1], known[2]);
        media.addEventListener('load', () => {
          const { naturalWidth: width, naturalHeight: height } = media;
          if (!width || !height) return;
          applySize(width, height);
          journalImageSizes.delete(key);
          journalImageSizes.set(key, [key, width, height]);
          if (journalImageSizes.size > 160) journalImageSizes.delete(journalImageSizes.keys().next().value);
        }, { once: true });
      }
      const tile = el('button', video ? 'memory-tile memory-video' : 'memory-tile memory-photo');
      tile.type = 'button';
      tile.dataset.mediaIndex = index;
      tile.dataset.mediaId = item.id;
      const label = video ? `播放回忆视频 ${index + 1}` : `查看回忆图片 ${index + 1}`;
      tile.setAttribute('aria-label', label);
      tile.addEventListener('click', () => {
        openMedia(memory, index, tile);
        if (video) $('#media-stage video')?.play().catch(() => {});
      });
      tile.append(media);
      journalPreviewBlobs.set(media, item.blob);
      journalPreviews.observe(media);
      if (video) {
        const play = el('span', 'memory-video-label', '▶ 播放');
        play.setAttribute('aria-hidden', 'true');
        tile.append(play);
      }
      gallery.append(tile);
    });
    article.append(gallery);
    const firstHidden = inlineMedia.length;
    const remaining = memory.media.length - firstHidden;
    if (remaining) {
      const remainingPhotos = memory.media.slice(firstHidden).every(item => item.type.startsWith('image/'));
      const label = remainingPhotos ? `查看其余 ${remaining} 张照片` : `查看其余 ${remaining} 项`;
      const more = el('button', 'memory-more', '+' + remaining);
      more.setAttribute('aria-label', label);
      more.type = 'button';
      more.dataset.mediaIndex = firstHidden;
      more.dataset.mediaId = memory.media[firstHidden].id;
      more.addEventListener('click', () => openMedia(memory, firstHidden, more));
      gallery.append(more);
    }
  }
  if (!hasExpandableText) article.append(caption);
  return article;
}
function searchDate(query) {
  const numeric = /^(\d{4})([-/])(\d{1,2})(?:\2(\d{1,2}))?$/.exec(query);
  const chinese = /^(\d{4})\s*年\s*(\d{1,2})\s*月(?:\s*(\d{1,2})\s*[日号])?$/.exec(query);
  if (!numeric && !chinese) return '';
  const [year, month, day] = numeric ? [numeric[1], numeric[3], numeric[4]] : chinese.slice(1);
  const monthDate = `${year}-${month.padStart(2, '0')}`;
  const fullDate = `${monthDate}-${(day ?? '1').padStart(2, '0')}`;
  return validDate(fullDate) ? (day ? fullDate : monthDate) : '';
}

const searchIndex = new Map();
function matchesSearch(memory, query, date = searchDate(query)) {
  if (!query || (date && memory.date.startsWith(date))) return true;
  const indexed = searchIndex.get(memory.id);
  if (indexed && indexed.updatedAt === memory.updatedAt && indexed.text === memory.text) return indexed.folded.includes(query);
  const folded = foldSearch(memory.text);
  searchIndex.set(memory.id, { updatedAt: memory.updatedAt, text: memory.text, folded });
  return folded.includes(query);
}

let anniversaryId;
const anniversary = $('#on-this-day');
anniversary.addEventListener('click', () => {
  if (committedSearch) clearJournalSearch();
  focusJournalCard(anniversaryId);
});
function updateJournalOverview() {
  const populated = memories.length > 0;
  $('#journal-overview').hidden = !populated;
  $('#sidebar-summary').hidden = !populated;
  journalToolbar.hidden = !populated;
  if (!populated) return;
  const count = el('strong', '', String(memories.length));
  $('#memory-count').replaceChildren(count, ' 条回忆');
  const dateSpan = (memories.at(-1).date === memories[0].date ? [memories[0].date] : [memories.at(-1).date, memories[0].date])
    .map(date => date.replaceAll('-', '.')).join(' — ');
  $('#memory-span').textContent = dateSpan;
  $('#sidebar-summary').replaceChildren(el('strong', '', memories.length + ' 篇回忆'), dateSpan);
  const now = today();
  const match = memories.find(memory => memory.date < now && memory.date.slice(5) === now.slice(5));
  anniversaryId = match?.id;
  anniversary.hidden = !match;
  if (match) anniversary.replaceChildren(el('strong', '', '那年今日'), el('span', '', match.date.slice(0, 4) + ' 年 · ' + (plainMemoryExcerpt(match.text) || '翻看回忆')));
}

function render({ keepReadingPosition = false } = {}) {
  const active = document.activeElement;
  let findFocusedControl;
  let neighborAfterRemoval;
  const focusedMenu = content.contains(active) ? active.closest('.memory-menu[data-open]') : null;
  const deleteFocused = !app.hidden && content.contains(active) && active.matches('.memory-delete');
  if (deleteFocused) {
    const cards = [...content.querySelectorAll('.memory-card')];
    const index = cards.indexOf(active.closest('.memory-card'));
    neighborAfterRemoval = (cards[index + 1] ?? cards[index - 1])?.dataset.memoryId;
  }
  if (content.contains(active)) {
    if (active.matches('.month-title, .month-backdate')) {
      const monthId = active.closest('.month-group').id;
      const control = active.matches('.month-title') ? '.month-title' : '.month-backdate';
      findFocusedControl = () => content.querySelector(`#${CSS.escape(monthId)} ${control}`);
    } else if (active.matches('.memory-tile, .memory-more')) {
      const { memoryId } = active.closest('.memory-card').dataset;
      const { mediaId, mediaIndex } = active.dataset;
      const fromMore = active.classList.contains('memory-more');
      findFocusedControl = () => findMediaOpener(memoryId, mediaId, mediaIndex, fromMore);
    } else {
      const control = ['.memory-expand', '.memory-menu-toggle', '.memory-edit', '.memory-delete'].find(selector => active.matches(selector));
      if (control) {
        const { memoryId } = active.closest('.memory-card').dataset;
        findFocusedControl = () => content.querySelector(`[data-memory-id="${CSS.escape(memoryId)}"] ${control}`);
      }
    }
  }
  const focusBounds = findFocusedControl ? active.getBoundingClientRect() : null;
  const focusVisible = focusBounds && focusBounds.top < window.innerHeight &&
    focusBounds.bottom > journalToolbar.getBoundingClientRect().bottom;
  const readingPosition = keepReadingPosition && !focusVisible && !app.hidden && !document.querySelector('dialog[open]')
    ? captureReadingPosition() : null;
  journalPreviews.disconnect();
  revoke(listUrls);
  const fragment = document.createDocumentFragment();
  if (!memories.length && !app.classList.contains('is-empty') && committedSearch) {
    search.value = committedSearch = '';
    searchReturn = null;
    saveBrowsePosition();
  }
  clearSearchButton.hidden = !committedSearch;
  const query = foldSearch(committedSearch.trim());
  const date = searchDate(query);
  const visible = memories.filter(memory => matchesSearch(memory, query, date));
  app.classList.toggle('is-empty', memories.length === 0);
  updateJournalOverview();
  content.setAttribute('aria-busy', 'false');
  const jump = $('#jump-month');
  jump.replaceChildren(new Option('跳到月份', ''));
  $('#month-picker').hidden = !visible.length;
  updateJournalAlbum();
  if (!visible.length) {
    content.replaceChildren(emptyState(Boolean(query)));
    if (deleteFocused) (content.querySelector('.empty-photo-picker, .empty-actions button:only-child') ?? search).focus();
    else if (findFocusedControl) search.focus();
    return;
  }
  if (query) {
    const summary = el('div', 'journal-search-summary');
    const details = el('div', 'journal-search-copy');
    details.append(
      el('p', 'search-results-count', `找到 ${visible.length} 条回忆`),
      el('span', 'journal-search-context', date ? `日期 · ${date.replaceAll('-', ' / ')}` : `关键词 · ${committedSearch.trim()}`)
    );
    const reset = el('button', 'journal-search-reset', '查看全部');
    reset.type = 'button';
    reset.setAttribute('aria-label', '查看全部回忆');
    reset.addEventListener('click', clearJournalSearch);
    summary.append(details, reset);
    fragment.append(summary);
  }
  let month = '';
  let grid;
  for (const memory of visible) {
    const nextMonth = memory.date.slice(0, 7);
    if (nextMonth !== month) {
      month = nextMonth;
      const group = el('section', 'month-group');
      group.id = `memory-month-${month}`;
      const heading = el('h2', 'month-title', `${month.slice(0, 4)} 年 ${Number(month.slice(5, 7))} 月`);
      heading.tabIndex = -1;
      const monthLabel = heading.textContent;
      const monthDate = `${month}-01`;
      const backdate = el('button', 'month-backdate', '补记');
      backdate.type = 'button';
      backdate.setAttribute('aria-label', `补记 ${monthLabel}`);
      backdate.addEventListener('click', () => openEditor(null, displayRevision, undefined, { monthDate, opener: backdate }));
      const monthBar = el('div', 'month-bar');
      monthBar.append(heading, backdate);
      group.append(monthBar);
      jump.add(new Option(monthLabel, group.id));
      grid = el('div', 'memory-grid'); group.append(grid); fragment.append(group);
    }
    grid.append(card(memory, displayRevision, query));
  }
  content.replaceChildren(fragment);
  if (findFocusedControl) {
    const target = findFocusedControl();
    if (!target && deleteFocused && focusJournalCard(neighborAfterRemoval)) return;
    if (target && focusedMenu) setMemoryMenu(target.closest('.memory-menu'), true);
    (target ?? jump).focus({ preventScroll: true });
    if (target && focusVisible) pinReadingAnchor(target, focusBounds.top);
  }
  if (readingPosition) {
    restoreReadingPosition(readingPosition);
    saveBrowsePosition();
  }
}
function captureReadingPosition({ usePinnedMonth = false } = {}) {
  const y = window.scrollY;
  const pinnedMonth = usePinnedMonth && pinnedReadingAnchor?.element.matches('.month-bar') && pinnedReadingAnchor;
  if (pinnedMonth && content.contains(pinnedMonth.element)) {
    const { element, top } = pinnedMonth;
    return { y, monthId: element.parentElement.id, top };
  }
  if (!y) return { y };
  const toolbarBottom = journalToolbar.getBoundingClientRect().bottom;
  const monthBar = document.activeElement.closest('.month-title')?.closest('.month-bar');
  if (monthBar && content.contains(monthBar)) {
    const { top, bottom } = monthBar.getBoundingClientRect();
    if (bottom > toolbarBottom && top < window.innerHeight) return { y, monthId: monthBar.parentElement.id, top };
  }
  for (const month of content.children) {
    if (!month.classList.contains('month-group')) continue;
    const bounds = month.getBoundingClientRect();
    if (bounds.bottom <= toolbarBottom) continue;
    if (bounds.top >= window.innerHeight) break;
    for (const card of month.querySelector('.memory-grid').children) {
      const { top, bottom } = card.getBoundingClientRect();
      if (bottom > toolbarBottom && top < window.innerHeight) {
        return { y, memoryId: card.dataset.memoryId, top };
      }
    }
  }
  return { y };
}

function pinReadingAnchor(anchor, top) {
  releaseScrollAnchor?.();
  const root = document.documentElement;
  function update() {
    if (!anchor.isConnected || app.hidden) { release(); return; }
    const offset = anchor.getBoundingClientRect().top - top;
    if (Math.abs(offset) > 1) window.scrollBy({ top: offset, behavior: 'instant' });
  }
  const observer = new ResizeObserver(update);
  let frame;
  function afterLayout() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(update);
  }
  const timer = setTimeout(release, 650);
  const inputs = ['wheel', 'pointerdown', 'touchstart', 'keydown'];
  const mediaEvents = ['load', 'loadedmetadata'];
  function release() {
    observer.disconnect();
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    for (const event of mediaEvents) content.removeEventListener(event, afterLayout, true);
    for (const event of inputs) window.removeEventListener(event, release, true);
    delete root.dataset.pinnedReading;
    pinnedReadingAnchor = undefined;
    releaseScrollAnchor = undefined;
  }
  releaseScrollAnchor = release;
  pinnedReadingAnchor = { element: anchor, top };
  root.dataset.pinnedReading = '';
  for (const event of inputs) window.addEventListener(event, release, { capture: true, passive: true, once: true });
  observer.observe(content);
  for (const event of mediaEvents) content.addEventListener(event, afterLayout, true);
  update();
  afterLayout();
}

function restoreReadingPosition(position) {
  const { memoryId, monthId, top, y } = position ?? {};
  const anchor = typeof memoryId === 'string'
    ? content.querySelector(`[data-memory-id="${CSS.escape(memoryId)}"]`)
    : typeof monthId === 'string' ? document.getElementById(monthId)?.querySelector('.month-bar') : null;
  if (anchor && Number.isFinite(top)) pinReadingAnchor(anchor, top);
  else window.scrollTo({ top: Number.isFinite(y) ? y : 0, behavior: 'instant' });
}

function applySearch() {
  clearTimeout(searchTimer);
  searchTimer = undefined;
  if (!dbReady || search.value === committedSearch) return;
  const wasFiltering = Boolean(committedSearch.trim());
  const filtering = Boolean(search.value.trim());
  if (!wasFiltering && filtering) searchReturn = captureReadingPosition();
  const returnPosition = wasFiltering && !filtering ? searchReturn : null;
  if (!filtering) searchReturn = null;
  committedSearch = search.value;
  const summaryWasAboveToolbar = content.getBoundingClientRect().top < journalToolbar.getBoundingClientRect().bottom;
  render();
  if (returnPosition) {
    restoreReadingPosition(returnPosition);
  } else {
    const offset = content.getBoundingClientRect().top - journalToolbar.getBoundingClientRect().bottom;
    if (summaryWasAboveToolbar || offset < 0) window.scrollBy({ top: offset, behavior: 'instant' });
  }
  saveBrowsePosition();
}
function clearJournalSearch() {
  search.value = '';
  search.focus({ preventScroll: true });
  applySearch();
}
clearSearchButton.addEventListener('click', clearJournalSearch);
function queueSearch() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(applySearch, 160);
}
search.addEventListener('input', event => { if (!event.isComposing) queueSearch(); });
search.addEventListener('compositionstart', () => clearTimeout(searchTimer));
search.addEventListener('compositionend', applySearch);
search.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) applySearch(); });
function scrollBelowJournalToolbar(element) {
  const toolbarHeight = journalToolbar.getBoundingClientRect().height;
  window.scrollBy({ top: element.getBoundingClientRect().top - toolbarHeight - 12, behavior: 'instant' });
}
function focusJournalCard(memoryId) {
  if (!memoryId) return false;
  const target = content.querySelector(`[data-memory-id="${CSS.escape(memoryId)}"]`);
  if (!target) return false;
  target.tabIndex = -1;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  const top = target.getBoundingClientRect().top;
  const toolbarBottom = journalToolbar.getBoundingClientRect().bottom;
  const footer = $('.journal-heading-actions');
  const lowerEdge = matchMedia('(max-width: 720px)').matches ? footer.getBoundingClientRect().top : window.innerHeight;
  if (top < toolbarBottom + 8 || top + 54 > lowerEdge) pinReadingAnchor(target, journalToolbar.offsetHeight + 12);
  saveBrowsePosition();
  return true;
}
$('#jump-month').addEventListener('change', event => {
  const monthId = event.target.value;
  applySearch();
  const monthBar = document.getElementById(monthId)?.querySelector('.month-bar');
  if (!monthBar) return;
  monthBar.querySelector('.month-title').focus({ preventScroll: true });
  pinReadingAnchor(monthBar, journalToolbar.getBoundingClientRect().height + 12);
  if (matchMedia('(prefers-reduced-motion: no-preference)').matches) {
    monthBar.getAnimations().forEach(animation => animation.cancel());
    monthBar.animate([
      { backgroundColor: 'var(--soft)' },
      { backgroundColor: 'transparent' }
    ], { duration: 650, easing: 'ease-out' });
  }
  saveBrowsePosition();
  event.target.value = '';
});

function retireDownload() {
  const link = $('#media-download');
  const url = link.getAttribute('href');
  link.removeAttribute('href');
  link.removeAttribute('download');
  link.hidden = true;
  if (url) setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function renderMediaView(direction = 0) {
  const { memory, index } = mediaView;
  const item = memory.media[index];
  const video = item.type.startsWith('video/');
  const node = el(video ? 'video' : 'img');
  if (video) { node.controls = true; node.playsInline = true; node.setAttribute('aria-label', '回忆视频'); }
  else {
    node.alt = item.alt ?? '回忆图片 ' + (index + 1);
    node.tabIndex = 0;
    node.setAttribute('role', 'button');
    node.setAttribute('aria-label', node.alt + '，缩放');
    node.setAttribute('aria-pressed', 'false');
  }
  if (mediaView.url) URL.revokeObjectURL(mediaView.url);
  mediaView.url = item.blob ? URL.createObjectURL(item.blob) : null;
  const url = mediaView.url ?? item.src;
  retireDownload();
  if (item.blob) {
    const download = $('#media-download');
    download.href = URL.createObjectURL(new Blob([item.blob], { type: 'application/octet-stream' }));
    download.download = item.name;
    download.hidden = false;
  }
  mediaStage.replaceChildren(node);
  if (direction && !video && albumMotion.matches) {
    node.addEventListener('load', () => {
      if (!node.isConnected || !albumMotion.matches) return;
      node.animate([
        { opacity: .42, transform: `translateX(${Math.sign(direction) * 42}px) scale(.97)` },
        { opacity: 1, transform: 'none' }
      ], { duration: 280, easing: 'cubic-bezier(.2,.75,.2,1)' });
    }, { once: true });
  }
  loadMediaPreview(node, url, () => {
    const fallback = el('div', 'media-fallback');
    fallback.append(el('p', '', '此浏览器无法预览这个文件。'));
    return fallback;
  });
  const [year, month, day] = (item.date ?? memory.date).split('-').map(Number);
  $('#media-title').textContent = `${year} 年 ${month} 月 ${day} 日`;
  const caption = $('#media-caption');
  const full = (item.caption ?? memory.text ?? '').trim();
  const description = full.replace(/\s+/g, ' ');
  const preview = previewCharacters(description, 72);
  caption.textContent = preview === description ? description : `${preview}…`;
  caption.hidden = !description;
  caption.removeAttribute('data-expanded');
  const expand = $('#media-caption-expand');
  const collapsed = caption.textContent;
  expand.hidden = preview === description;
  expand.setAttribute('aria-expanded', 'false');
  expand.textContent = '展开文字';
  expand.onclick = () => {
    const expanded = caption.toggleAttribute('data-expanded');
    caption.textContent = expanded ? full : collapsed;
    expand.setAttribute('aria-expanded', String(expanded));
    expand.textContent = expanded ? '收起文字' : '展开文字';
  };
  $('#media-close').setAttribute('aria-label', video ? '关闭视频' : '关闭照片');
  $('#media-position').textContent = `${index + 1} / ${memory.media.length}`;
  const previous = $('#media-prev');
  const next = $('#media-next');
  const focused = document.activeElement;
  previous.disabled = index === 0;
  next.disabled = index === memory.media.length - 1;
  if (focused === previous && previous.disabled) next.focus({ preventScroll: true });
  if (focused === next && next.disabled) previous.focus({ preventScroll: true });
}
function openMedia(memory, index, opener, fromHistory = false, fromEditor = false) {
  if (mediaView) return;
  if (!fromHistory && !fromEditor) {
    saveBrowsePosition();
    const entry = landing.contains(opener)
      ? { example: true, opener: index, index }
      : {
        id: memory.id, opener: index, index,
        openerId: memory.media[index].id, mediaId: memory.media[index].id,
        fromMore: opener.classList.contains('memory-more'),
        ...(opener === albumEnlarge ? { fromAlbum: true } : {})
      };
    history.pushState({ ...history.state, oursMedia: entry }, '');
  }
  mediaView = {
    memory, index, opener, fromEditor, x: window.scrollX, y: window.scrollY,
    openerTop: opener.getBoundingClientRect().top
  };
  renderMediaView();
  mediaDialog.showModal();
  $('#media-close').focus({ preventScroll: true });
  if (!albumMotion.matches) return;
  const source = opener === albumEnlarge ? albumStage : opener;
  const from = source.getBoundingClientRect();
  const to = mediaStage.getBoundingClientRect();
  const x = Math.max(-72, Math.min(72, from.left + from.width / 2 - to.left - to.width / 2));
  const y = Math.max(-72, Math.min(72, from.top + from.height / 2 - to.top - to.height / 2));
  mediaStage.animate([
    { transform: `translate(${x}px, ${y}px) scale(.94)`, opacity: .55 },
    { transform: 'none', opacity: 1 }
  ], { duration: 260, easing: 'cubic-bezier(.2,.75,.2,1)' });
}
function closeMedia() {
  if (!mediaView || mediaView.closing) return;
  mediaView.closing = true;
  if (!mediaView.fromEditor && history.state?.oursMedia) history.back();
  else dismissMedia();
}
function moveMedia(offset) {
  if (!mediaView) return;
  const index = mediaView.index + offset;
  if (!offset || index < 0 || index >= mediaView.memory.media.length) return;
  mediaView.index = index;
  const entry = history.state?.oursMedia;
  if (entry) {
    const mediaId = mediaView.memory.media[index].id;
    history.replaceState({ ...history.state, oursMedia: { ...entry, index, mediaId } }, '');
  }
  renderMediaView(offset);
}
$('#media-close').addEventListener('click', closeMedia);
function isMediaBackdrop(event) {
  if (event.target !== mediaDialog) return false;
  const { left, right, top, bottom } = mediaDialog.getBoundingClientRect();
  return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom;
}
let pressedMediaBackdrop = false;
mediaDialog.addEventListener('pointerdown', event => {
  if (event.isPrimary) pressedMediaBackdrop = isMediaBackdrop(event);
});
mediaDialog.addEventListener('pointercancel', () => { pressedMediaBackdrop = false; });
mediaDialog.addEventListener('click', event => {
  if (pressedMediaBackdrop && isMediaBackdrop(event)) closeMedia();
  pressedMediaBackdrop = false;
});
mediaDialog.addEventListener('cancel', event => {
  event.preventDefault();
  closeMedia();
});
$('#media-prev').addEventListener('click', () => moveMedia(-1));
$('#media-next').addEventListener('click', () => moveMedia(1));
let swipeStart = null;
let lastMediaSwipe = -Infinity;
const mediaStage = $('#media-stage');
mediaStage.addEventListener('pointerdown', event => {
  if (event.pointerType !== 'touch' || !event.isPrimary) return;
  const target = event.target;
  if (target.tagName !== 'IMG' && !target.closest('.media-fallback')) return;
  swipeStart = { id: event.pointerId, x: event.clientX, y: event.clientY };
  mediaStage.setPointerCapture(event.pointerId);
});
mediaStage.addEventListener('pointerup', event => {
  if (!swipeStart || event.pointerId !== swipeStart.id) return;
  const dx = event.clientX - swipeStart.x;
  const dy = event.clientY - swipeStart.y;
  swipeStart = null;
  if (Math.abs(dx) >= 45 && Math.abs(dx) > Math.abs(dy) * 1.35) {
    lastMediaSwipe = performance.now();
    moveMedia(dx < 0 ? 1 : -1);
  }
});
for (const event of ['pointercancel', 'lostpointercapture']) {
  mediaStage.addEventListener(event, () => { swipeStart = null; });
}
function zoomMedia(image) {
  const zoomed = image.toggleAttribute('data-zoomed');
  image.setAttribute('aria-pressed', String(zoomed));
}
mediaStage.addEventListener('click', event => {
  if (performance.now() - lastMediaSwipe < 300) return;
  const image = mediaStage.querySelector('img');
  if (image && (event.target === image || (event.target === mediaStage && event.pointerType === 'touch'))) zoomMedia(image);
});
mediaDialog.addEventListener('keydown', event => {
  if (event.target.tagName === 'VIDEO') return;
  if (event.target.tagName === 'IMG' && ['Enter', ' '].includes(event.key)) {
    event.preventDefault();
    zoomMedia(event.target);
    return;
  }
  if (!mediaView || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  if (event.key === 'Home') moveMedia(-mediaView.index);
  else if (event.key === 'End') moveMedia(mediaView.memory.media.length - 1 - mediaView.index);
  else moveMedia(event.key === 'ArrowRight' ? 1 : -1);
});
function findMediaOpener(memoryId, mediaId, index, fromMore) {
  const card = content.querySelector(`[data-memory-id="${CSS.escape(memoryId)}"]`);
  if (!card) return null;
  const more = card.querySelector('.memory-more');
  if (fromMore && more) return more;
  const tile = mediaId === undefined
    ? card.querySelector(`[data-media-index="${index}"]`)
    : card.querySelector(`.memory-tile[data-media-id="${CSS.escape(mediaId)}"]`);
  if (tile) return tile;
  // A surviving opener may have moved beyond the inline gallery.
  if (more && memories.find(memory => memory.id === memoryId)?.media.some(item => item.id === mediaId)) return more;
  // If the opener was removed, prefer its former position, then the last available entry.
  const nearby = card.querySelector(`[data-media-index="${index}"]`) ?? more ?? card.querySelector('.memory-tile:last-child');
  if (nearby) return nearby;
  card.tabIndex = -1;
  return card;
}

function dismissMedia() {
  if (mediaDialog.open) mediaDialog.close();
  if (!mediaView) return;
  const { memory, opener, x, y, openerTop, url, fromEditor } = mediaView;
  mediaView = null;
  swipeStart = null;
  mediaStage.getAnimations().forEach(animation => animation.cancel());
  mediaStage.replaceChildren();
  if (url) URL.revokeObjectURL(url);
  retireDownload();
  if (fromEditor) { opener.focus({ preventScroll: true }); return; }
  if (landing.contains(opener)) {
    // Let the browser finish restoring the history entry before resetting sample focus.
    requestAnimationFrame(() => {
      if (landing.hidden || mediaDialog.open || !opener.isConnected) return;
      opener.focus({ preventScroll: true });
      window.scrollTo({ left: x, top: y, behavior: 'instant' });
    });
    return;
  }
  if (app.hidden) return;
  const openerVisible = opener.isConnected && (opener !== albumEnlarge || !journalAlbum.hidden);
  const target = openerVisible ? opener : findMediaOpener(
    memory.id, opener.dataset.mediaId, opener.dataset.mediaIndex, opener.classList.contains('memory-more')
  );
  const top = target ? window.scrollY + target.getBoundingClientRect().top - openerTop : y;
  (target ?? journalFocusFallback()).focus({ preventScroll: true });
  window.scrollTo({ left: x, top, behavior: 'instant' });
  if (target) {
    const bounds = target.getBoundingClientRect();
    if (bounds.top >= window.innerHeight || bounds.bottom <= journalToolbar.getBoundingClientRect().bottom) {
      scrollBelowJournalToolbar(target);
    } else {
      pinReadingAnchor(target, openerTop);
    }
    if (albumMotion.matches) {
      const source = target === albumEnlarge ? albumStage : target;
      source.animate([
        { boxShadow: 'inset 0 0 0 4px var(--focus), 0 0 0 3px var(--focus)' },
        { boxShadow: 'inset 0 0 0 0 transparent, 0 0 0 0 transparent' }
      ], { duration: 390, easing: 'ease-out' });
    }
  }
  saveBrowsePosition();
}

const exampleTiles = $$('[data-example-photo]');
const exampleAlbum = { media: exampleTiles.map(tile => {
  const photo = tile.querySelector('img');
  const entry = tile.closest('article');
  return {
    type: 'image/jpeg', src: photo.src, alt: photo.alt,
    date: entry.querySelector('time').dateTime, caption: entry.querySelector('.example-caption p').textContent
  };
}) };
exampleTiles.forEach((tile, index) => tile.addEventListener('click', () => openMedia(exampleAlbum, index, tile)));

function restoreMediaHistory() {
  const entry = history.state?.oursMedia;
  if (!entry) {
    if (mediaDialog.open && !mediaView?.fromEditor) dismissMedia();
    return;
  }
  if (mediaDialog.open) return;
  if (entry.example && !landing.hidden) {
    const opener = exampleTiles[entry.opener];
    if (opener && exampleAlbum.media[entry.index]) openMedia(exampleAlbum, entry.index, opener, true);
    return;
  }
  if (app.hidden || !dbReady || !Number.isInteger(entry.opener)) return;
  const memory = memories.find(record => record.id === entry.id);
  const index = entry.mediaId === undefined ? entry.index : memory?.media.findIndex(item => item.id === entry.mediaId);
  let opener;
  if (entry.fromAlbum && memory?.media[index] && !albumToggle.hidden && memory.media.some(item => item.id === entry.openerId && isAlbumPhoto(item))) {
    if (journalAlbum.hidden) {
      albumToggle.setAttribute('aria-expanded', 'true');
      updateJournalAlbum();
    }
    const original = albumPhotos.findIndex(photo => photo.memory.id === entry.id && photo.item.id === entry.openerId);
    if (original >= 0) {
      if (albumIndex !== original) {
        albumIndex = original;
        showAlbumPhoto();
      }
      opener = albumEnlarge;
    }
  }
  opener ??= findMediaOpener(entry.id ?? '', entry.openerId, entry.opener, entry.fromMore);
  if (memory?.media[index] && opener) {
    openMedia(memory, index, opener, true);
  } else {
    const state = { ...history.state };
    delete state.oursMedia;
    history.replaceState(state, '');
  }
}
window.addEventListener('popstate', restoreMediaHistory);
route();

const journalTools = $('#journal-tools');
const narrowJournal = matchMedia('(max-width: 720px)');
function placeSyncPanel() {
  const parent = narrowJournal.matches ? journalTools.querySelector('.mobile-tool-list') : $('.app-sidebar');
  parent.append($('#sync-panel'));
}
narrowJournal.addEventListener('change', placeSyncPanel);
placeSyncPanel();
journalTools.addEventListener('focusout', event => {
  if (event.relatedTarget && !journalTools.contains(event.relatedTarget)) journalTools.open = false;
});
journalTools.addEventListener('keydown', event => {
  if (event.key === 'Escape' && journalTools.open) {
    journalTools.open = false;
    journalTools.querySelector('summary').focus();
  }
});
for (const [selector, dialog] of [['[data-open-backup]', backupDialog], ['[data-open-install]', installDialog]]) {
  journalTools.querySelector(selector).addEventListener('click', () => {
    journalTools.open = false;
    dialog.addEventListener('close', () => journalTools.querySelector('summary').focus(), { once: true });
  });
}
document.addEventListener('pointerdown', event => {
  if (journalTools.open && !journalTools.contains(event.target)) journalTools.open = false;
});

function updateHomeDraftEntry(drafts) {
  homeDraftEntry = drafts.length > 1 ? { draftList: true } : drafts.length ? { draftKey: drafts[0].key } : undefined;
  homeResume.textContent = drafts.length > 1 ? `查看 ${drafts.length} 份草稿` : '继续草稿';
  if (!homeDraftEntry && document.activeElement === homeResume) $('#home-write').focus({ preventScroll: true });
  homeResume.hidden = !homeDraftEntry;
}

function journalFocusFallback() {
  return content.querySelector('.empty-photo-picker') ?? search;
}

function focusDraftEntry(draft, top) {
  const target = draft ?? (draftsPanel.hidden ? journalFocusFallback() : $('#drafts-title'));
  target.focus({ preventScroll: true });
  if (top === undefined) return;
  if (draft) {
    window.scrollBy({ top: draft.getBoundingClientRect().top - top, behavior: 'instant' });
  }
  const bounds = target.getBoundingClientRect();
  if (bounds.top >= window.innerHeight || (target !== search && bounds.bottom <= journalToolbar.getBoundingClientRect().bottom)) {
    scrollBelowJournalToolbar(target);
  }
}

async function refreshEditorDrafts() {
  const sequence = ++draftListSequence;
  try {
    const drafts = await listEditorDrafts();
    if (sequence !== draftListSequence) return;
    const list = $('#drafts-list');
    const active = document.activeElement;
    const focusedKey = list.contains(active) ? active.dataset.draftKey : undefined;
    const focusBounds = focusedKey ? active.getBoundingClientRect() : null;
    const focusVisible = focusBounds && focusBounds.top < window.innerHeight &&
      focusBounds.bottom > journalToolbar.getBoundingClientRect().bottom;
    let focusedDraft;
    const existing = new Map(Array.from(list.children, item => [item.firstElementChild.dataset.draftKey, item]));
    drafts.sort((a, b) => b.updatedAt - a.updatedAt);
    updateHomeDraftEntry(drafts);
    for (const [index, draft] of drafts.entries()) {
      const kind = draft.memoryId === null ? '新回忆' : '编辑回忆';
      const meta = `${kind} · ${draft.date || '未选日期'}`;
      const summary = draft.text.trim().replace(/\s+/g, ' ').slice(0, 48) ||
        (draft.media.length ? `${draft.media.length} 个媒体` : '暂无正文和媒体');
      let item = existing.get(draft.key);
      if (item) {
        existing.delete(draft.key);
        const [label, preview] = item.firstElementChild.children;
        if (label.textContent !== meta) label.textContent = meta;
        if (preview.textContent !== summary) preview.textContent = summary;
      } else {
        item = el('li');
        const button = el('button', 'draft-card');
        button.append(el('span', 'draft-card-meta', meta), el('span', 'draft-card-summary', summary));
        button.type = 'button';
        button.dataset.draftKey = draft.key;
        button.addEventListener('click', () => openEditor(
          memories.find(memory => memory.id === draft.memoryId), displayRevision, draft.key, { opener: button }
        ));
        item.append(button);
      }
      if (draft.key === focusedKey) focusedDraft = item.firstElementChild;
      if (list.children[index] !== item) list.insertBefore(item, list.children[index] ?? null);
    }
    for (const item of existing.values()) item.remove();
    draftsPanel.hidden = !drafts.length;
    if (focusedKey) focusDraftEntry(focusedDraft, focusVisible ? focusBounds.top : undefined);
  } catch (error) {
    if (sequence === draftListSequence) {
      updateHomeDraftEntry([]);
      if (!app.hidden) notify(`无法读取草稿：${errorMessage(error)}`);
    }
  }
}

function draftsChanged() {
  channel?.postMessage('draft-change');
  refreshEditorDrafts();
}

function setDraftStatus(message = '') {
  const status = $('#draft-status');
  status.hidden = !message;
  status.textContent = message;
}

async function openEditor(memory = null, revision = displayRevision, draftKey, { files = [], focusText = false, monthDate, opener } = {}) {
  if (editor.open || openingEditor) return;
  if (!dbReady) { notify('本地存储尚未就绪，请检查页面提示。'); return; }
  const key = draftKey ?? (memory ? `edit:${memory.id}` : 'new');
  const openerTop = opener?.getBoundingClientRect().top;
  openingEditor = true;
  try {
    const draft = await readEditorDraft(key);
    if (location.hash !== '#/app') return;
    if (draftKey && !draft) { notify('这份草稿已在其他页面处理。'); refreshEditorDrafts(); return; }
    const memoryId = draft ? draft.memoryId : memory?.id ?? null;
    const wasEditing = memoryId !== null;
    const defaultDate = draft ? today() : monthDate ?? today();
    editorSession = {
      key, memoryId, defaultDate, monthDate, opener, openerTop, createdAt: draft?.createdAt ?? memory?.createdAt,
      revision: wasEditing && draft ? draft.revision : revision,
      originalMemory: !draft || draft.revision === revision ? memory : null,
      version: draft?.version, dirty: Boolean(draft), draftSaved: true, queuedDraft: null, write: null
    };
    const stale = wasEditing && (!memory || editorSession.revision !== displayRevision);
    if (wasEditing && !memory) editorSession.revision = null;
    $('#editor-title').textContent = wasEditing ? '编辑回忆' : '写一条回忆';
    $('#save-copy').hidden = !stale;
    $('#discard-draft').hidden = !draft;
    $('#keep-draft').textContent = draft ? '稍后继续' : '取消';
    dateInput.removeAttribute('aria-invalid');
    dateInput.value = draft?.date ?? memory?.date ?? defaultDate;
    textInput.value = draft?.text ?? memory?.text ?? '';
    updateEditorTextCount();
    draftMedia = [...(draft?.media ?? memory?.media ?? [])];
    mediaInput.value = '';
    setDraftStatus(draft ? '已恢复此浏览器的草稿。' : '未保存的修改会保留在此浏览器。');
    setEditorError(stale ? '原回忆可能已更新或删除。可以另存为新回忆。' : '');
    setMediaError();
    renderEditorMedia();
    const entryNote = $('#editor-entry-note');
    entryNote.hidden = true;
    const dateNote = $('#editor-date-note');
    dateNote.textContent = monthDate ? (draft ? '已续写原草稿，日期沿用原草稿。' : '请确认这条回忆是哪一天。') : '';
    dateNote.hidden = !monthDate;
    show(editor);
    if (monthDate) {
      dateInput.focus();
    } else if (focusText) {
      textInput.focus();
      textInput.setSelectionRange(textInput.value.length, textInput.value.length);
    }
    if (files.length) {
      const firstPicked = draftMedia.length;
      if (addEditorMedia(files)) {
        if (draft) {
          entryNote.textContent = `已把选中的 ${files.length} 个文件加到原草稿。`;
          entryNote.hidden = false;
        }
        revealEditorMedia(firstPicked);
      }
    }
  } catch (error) {
    notify(`无法打开草稿：${errorMessage(error)}`);
  } finally {
    openingEditor = false;
  }
}

function confirmUnsavedDraft(event) {
  event.preventDefault();
  event.returnValue = true;
}

function queueEditorDraft() {
  const session = editorSession;
  if (!session) return;
  session.dirty = true;
  window.addEventListener('beforeunload', confirmUnsavedDraft);
  $('#discard-draft').hidden = false;
  $('#keep-draft').textContent = '稍后继续';
  setDraftStatus('正在保存草稿…');
  session.queuedDraft = {
    key: session.key, memoryId: session.memoryId, revision: session.revision,
    createdAt: session.createdAt, date: dateInput.value, text: textInput.value,
    media: [...draftMedia], updatedAt: Date.now(), version: newId()
  };
  if (!session.version && !session.write && !session.draftTimer && !draftMedia.length) {
    // Record the first text-only edit promptly. Media and subsequent edits are coalesced.
    startDraftWrite(session);
    return;
  }
  clearTimeout(session.draftTimer);
  session.draftTimer = setTimeout(() => startDraftWrite(session), 450);
}

function startDraftWrite(session) {
  clearTimeout(session.draftTimer);
  session.draftTimer = undefined;
  if (session.queuedDraft && !session.write) session.write = persistEditorDraft(session);
}
function flushActiveDraft() {
  if (editorSession) void flushEditorDraft(editorSession);
}
window.addEventListener('pagehide', flushActiveDraft);
document.addEventListener('visibilitychange', () => { if (document.hidden) flushActiveDraft(); });

async function persistEditorDraft(session) {
  let failure;
  const initialVersion = session.version;
  while (session.queuedDraft && !session.draftTimer) {
    const draft = session.queuedDraft;
    session.queuedDraft = null;
    try {
      if (!await writeEditorDraft(session.key, session.version, draft)) {
        throw new Error('此草稿已在另一个页面更新。可以留在这里保存回忆，或关闭后查看最新草稿。');
      }
      session.version = draft.version;
      failure = undefined;
    } catch (error) {
      failure = error;
    }
  }
  session.write = null;
  session.draftSaved = !failure;
  if (session.version !== initialVersion) channel?.postMessage('draft-change');
  if (failure) {
    setDraftStatus(`草稿未能保存：${errorMessage(failure)}`);
  } else if (!session.queuedDraft) {
    window.removeEventListener('beforeunload', confirmUnsavedDraft);
    setDraftStatus('草稿已保存在此浏览器。');
  }
}

async function flushEditorDraft(session) {
  startDraftWrite(session);
  while (session.write) await session.write;
  return session.draftSaved;
}

function dismissEditor({ restoreOpener = true } = {}) {
  const { opener, openerTop, memoryId, monthDate } = editorSession;
  window.removeEventListener('beforeunload', confirmUnsavedDraft);
  editorSession = null;
  draftMedia = [];
  revoke(editorUrls);
  editor.close();
  if (restoreOpener && opener && !app.hidden) {
    if (opener.matches('.empty-photo-picker')) {
      const target = content.querySelector('.empty-photo-picker') ?? quickMedia;
      target.focus({ preventScroll: true });
    } else if (opener.dataset.draftKey) {
      const draft = opener.isConnected ? opener : draftsPanel.querySelector(`[data-draft-key="${CSS.escape(opener.dataset.draftKey)}"]`);
      if (draft !== opener || document.activeElement !== draft || Math.abs(draft.getBoundingClientRect().top - openerTop) > 1) {
        focusDraftEntry(draft, openerTop);
      }
    } else {
      const selector = monthDate
        ? `#memory-month-${monthDate.slice(0, 7)} .month-backdate`
        : `[data-memory-id="${CSS.escape(memoryId)}"] .memory-menu-toggle`;
      const target = opener.isConnected ? opener : content.querySelector(selector);
      (target ?? journalFocusFallback()).focus({ preventScroll: true });
      if (target) {
        if (target !== opener) window.scrollBy({ top: target.getBoundingClientRect().top - openerTop, behavior: 'instant' });
        const { top, bottom } = target.getBoundingClientRect();
        const floatingAction = matchMedia('(max-width: 720px)').matches ? $('.journal-heading-actions').getBoundingClientRect() : { height: 0 };
        if (top < journalToolbar.getBoundingClientRect().bottom || bottom > (floatingAction.height ? floatingAction.top : window.innerHeight)) {
          scrollBelowJournalToolbar(target);
        }
      }
    }
    saveBrowsePosition();
  }
  draftsChanged();
}

function confirmUnstoredDraft() {
  confirmDialog.returnValue = 'keep';
  confirmDialog.showModal();
  return new Promise(resolve => {
    confirmDialog.addEventListener('close', () => resolve(confirmDialog.returnValue === 'close'), { once: true });
  });
}

async function closeEditor() {
  if (saving || closingEditor || !editorSession) return;
  closingEditor = true;
  const session = editorSession;
  editorForm.inert = true;
  try {
    const saved = await flushEditorDraft(session);
    const blank = session.memoryId === null && !textInput.value.trim() && !draftMedia.length &&
      (!dateInput.value || dateInput.value === session.defaultDate);
    if (blank && session.version) {
      if (!await writeEditorDraft(session.key, session.version)) notify('另一页面的草稿已保留。');
    } else if (!blank && !saved && !await confirmUnstoredDraft()) {
      return;
    }
    dismissEditor();
  } catch (error) {
    setDraftStatus(`无法清理空草稿：${errorMessage(error)}`);
  } finally {
    editorForm.inert = false;
    closingEditor = false;
  }
}

$('#discard-draft').addEventListener('click', async () => {
  if (saving || closingEditor || !editorSession?.dirty || !window.confirm('确定丢弃这次未保存的修改吗？')) return;
  closingEditor = true;
  const session = editorSession;
  editorForm.inert = true;
  try {
    await flushEditorDraft(session);
    if (!await writeEditorDraft(session.key, session.version)) notify('另一页面的草稿已保留。');
    dismissEditor();
  } catch (error) {
    setDraftStatus(`无法丢弃草稿：${errorMessage(error)}`);
  } finally {
    editorForm.inert = false;
    closingEditor = false;
  }
});
function updateEditorTextCount() {
  const count = $('#editor-text-count');
  const length = textInput.value.length;
  count.hidden = !length;
  count.textContent = `${length} / ${textInput.maxLength}`;
}
dateInput.addEventListener('input', () => {
  if (dateInput.hasAttribute('aria-invalid') && validDate(dateInput.value)) {
    dateInput.removeAttribute('aria-invalid');
    setEditorError();
  }
  queueEditorDraft();
});
textInput.addEventListener('input', () => {
  updateEditorTextCount();
  queueEditorDraft();
});
function renderEditorMedia() {
  $('#editor-media-count').textContent = `已选 ${draftMedia.length} / ${MAX_ATTACHMENTS} 项`;
  revoke(editorUrls);
  const container = $('#editor-media'); container.replaceChildren();
  draftMedia.forEach((item, index) => {
    const box = el('div', 'editor-media-item');
    const media = document.createElement(item.type.startsWith('video/') ? 'video' : 'img');
    const url = URL.createObjectURL(item.blob); editorUrls.push(url);
    if (media.tagName === 'VIDEO') { media.controls = true; media.preload = 'metadata'; media.setAttribute('playsinline', ''); media.setAttribute('aria-label', `已选择的视频 ${index + 1}`); }
    else media.alt = `已选择的图片 ${index + 1}`;
    const remove = el('button', 'remove-media', '×'); remove.type = 'button'; remove.setAttribute('aria-label', `移除媒体 ${index + 1}`);
    remove.addEventListener('click', () => {
      draftMedia.splice(index, 1);
      setMediaError();
      queueEditorDraft();
      renderEditorMedia();
      const remaining = container.querySelectorAll('.remove-media');
      const next = remaining[Math.min(index, remaining.length - 1)] ?? mediaInput;
      next.focus();
    });
    box.append(remove);
    if (media.tagName === 'IMG') {
      const preview = el('button', 'editor-preview');
      preview.type = 'button';
      preview.setAttribute('aria-label', '预览图片 ' + (index + 1));
      preview.append(media);
      preview.addEventListener('click', () => {
        openMedia({ date: dateInput.value || today(), text: textInput.value, media: [...draftMedia] }, index, preview, false, true);
      });
      box.append(preview);
    } else box.append(media);
    loadMediaPreview(media, url);
    if (draftMedia.length > 1) {
      if (index === 0) {
        const first = el('span', 'media-order first', '第一项');
        first.tabIndex = -1;
        box.append(first);
      } else {
        const move = el('button', 'media-order', '移到最前');
        move.type = 'button';
        move.setAttribute('aria-label', `将第 ${index + 1} 项移到最前`);
        move.addEventListener('click', () => {
          draftMedia.splice(index, 1);
          draftMedia.unshift(item);
          queueEditorDraft();
          renderEditorMedia();
          container.querySelector('.media-order.first').focus();
        });
        box.append(move);
      }
    }
    if (draftMedia.length > 1) {
      const adjacent = el('div', 'editor-media-actions');
      for (const [step, label] of [[-1, '向前移动'], [1, '向后移动']]) {
        const destination = index + step;
        if (destination < 0 || destination >= draftMedia.length) continue;
        const move = el('button', step < 0 ? 'move-back' : 'move-forward', step < 0 ? '←' : '→');
        move.type = 'button';
        move.setAttribute('aria-label', label + '第 ' + (index + 1) + ' 项');
        move.addEventListener('click', () => {
          draftMedia.splice(index, 1);
          draftMedia.splice(destination, 0, item);
          queueEditorDraft();
          renderEditorMedia();
          const moved = container.children[destination];
          (moved.querySelector('.' + move.className) ?? moved.querySelector('.remove-media')).focus();
        });
        adjacent.append(move);
      }
      box.append(adjacent);
    }
    container.append(box);
  });
}
const mediaTypes = new Map(Object.entries({
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon', tif: 'image/tiff', tiff: 'image/tiff',
  heic: 'image/heic', heif: 'image/heif', mp4: 'video/mp4', m4v: 'video/x-m4v', mov: 'video/quicktime',
  webm: 'video/webm', ogv: 'video/ogg', mpg: 'video/mpeg', mpeg: 'video/mpeg', mkv: 'video/x-matroska',
  '3gp': 'video/3gpp', '3g2': 'video/3gpp2'
}));
const allowedMediaTypes = new Set([...mediaTypes.values(), 'image/vnd.microsoft.icon', 'image/x-ms-bmp']);
function selectedMediaType(file) {
  const declared = file.type.toLowerCase();
  if (declared === 'image/svg+xml' || /\.svgz?$/i.test(file.name)) return '';
  if (declared) return declared;
  const extension = /\.([a-z0-9]+)$/i.exec(file.name)?.[1];
  return extension && mediaTypes.get(extension.toLowerCase());
}
function addEditorMedia(files) {
  if (draftMedia.length + files.length > MAX_ATTACHMENTS) {
    setMediaError(`每条回忆最多添加 ${MAX_ATTACHMENTS} 个照片或视频。可先移除一些，再重新选择。`);
    return false;
  }
  const items = files.map(file => ({ file, type: selectedMediaType(file) }));
  if (items.some(({ file, type }) => !allowedMediaTypes.has(type) || !file.size || file.size > MAX_MEDIA || file.name.length > 255)) {
    setMediaError('请选择非 SVG 的有效图片或视频，单个文件不超过 100 MB，文件名不超过 255 字。');
    return false;
  }
  draftMedia.push(...items.map(({ file, type }) => ({
    id: newId(), name: file.name, type, blob: file.type === type ? file : file.slice(0, file.size, type)
  })));
  if (files.length) queueEditorDraft();
  setMediaError();
  renderEditorMedia();
  return true;
}
function revealEditorMedia(index) {
  const preview = $('#editor-media').children[index];
  const covered = preview.getBoundingClientRect().bottom - editorActions.getBoundingClientRect().top;
  if (covered <= 0) return;
  editor.scrollBy({ top: covered + 8, behavior: 'instant' });

  const active = document.activeElement;
  if (!editor.contains(active) || editorActions.contains(active)) return;
  const control = active === mediaInput ? mediaInput.closest('label') : active;
  const { top, bottom } = control.getBoundingClientRect();
  if (top >= editor.getBoundingClientRect().top && bottom <= editorActions.getBoundingClientRect().top) return;
  preview.tabIndex = -1;
  preview.setAttribute('role', 'group');
  preview.setAttribute('aria-label', `刚添加的第 ${index + 1} 项媒体`);
  preview.focus({ preventScroll: true });
}
function pickEditorMedia(files) {
  const firstPicked = draftMedia.length;
  if (files.length && addEditorMedia(files)) revealEditorMedia(firstPicked);
}
mediaInput.addEventListener('change', () => {
  const files = [...mediaInput.files];
  mediaInput.value = '';
  pickEditorMedia(files);
});
const editorMediaWell = $('#editor-media-well');
editorMediaWell.addEventListener('dragover', event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
  editorMediaWell.classList.add('is-dragging');
});
editorMediaWell.addEventListener('dragleave', event => {
  if (!editorMediaWell.contains(event.relatedTarget)) editorMediaWell.classList.remove('is-dragging');
});
editorMediaWell.addEventListener('drop', event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  editorMediaWell.classList.remove('is-dragging');
  pickEditorMedia([...event.dataTransfer.files]);
});
editor.addEventListener('close', () => editorMediaWell.classList.remove('is-dragging'));
quickMedia.addEventListener('click', event => {
  if (event.isTrusted) photoPickerOpener = undefined;
});
quickMedia.addEventListener('cancel', () => { photoPickerOpener = undefined; });
quickMedia.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.repeat) return;
  event.preventDefault();
  quickMedia.click();
});
quickMedia.addEventListener('change', () => {
  const files = [...quickMedia.files];
  const opener = photoPickerOpener;
  photoPickerOpener = undefined;
  quickMedia.value = '';
  if (files.length) openEditor(null, displayRevision, undefined, { files, opener });
});
function enterJournal(entry, opener) {
  history.replaceState({ ...history.state, oursHomeEntry: opener.id }, '');
  journalEntry = entry;
  location.hash = '#/app';
}
$('#home-write').addEventListener('click', event => enterJournal({ focusText: true }, event.currentTarget));
$('#home-media').addEventListener('change', event => {
  const files = [...event.target.files];
  event.target.value = '';
  if (files.length) enterJournal({ files }, event.currentTarget);
});
homeResume.addEventListener('click', () => {
  if (homeDraftEntry) enterJournal(homeDraftEntry, homeResume);
});
editor.addEventListener('close', () => syncController.resume());
editor.addEventListener('cancel', event => { event.preventDefault(); closeEditor(); });
function startWriting() {
  openEditor(null, displayRevision, undefined, { focusText: true });
}
$$('[data-new]').forEach(button => button.addEventListener('click', startWriting));
$$('[data-close-editor]').forEach(button => button.addEventListener('click', closeEditor));

async function sameOriginalMemory(original, current) {
  if (!current || original.date !== current.date || original.text !== current.text ||
    original.createdAt !== current.createdAt || original.updatedAt !== current.updatedAt ||
    original.media.length !== current.media.length) return false;
  for (const [index, item] of original.media.entries()) {
    const other = current.media[index];
    if (item.id !== other.id || item.name !== other.name || item.type !== other.type ||
      item.blob.size !== other.blob.size || item.blob.type !== other.blob.type) return false;
    const chunkSize = 1024 * 1024;
    for (let start = 0; start < item.blob.size; start += chunkSize) {
      const end = start + chunkSize;
      const [left, right] = await Promise.all([
        item.blob.slice(start, end).arrayBuffer(), other.blob.slice(start, end).arrayBuffer()
      ]);
      const originalBytes = new Uint8Array(left);
      const currentBytes = new Uint8Array(right);
      for (let offset = 0; offset < originalBytes.length; offset++) {
        if (originalBytes[offset] !== currentBytes[offset]) return false;
      }
    }
  }
  return true;
}

async function writeWithMemoryCheck(write, value, options, original) {
  try {
    await write(value, options);
  } catch (error) {
    if (!original || error.name !== 'StaleMemoryError') throw error;
    const latest = await readLocal();
    const current = latest.memories.find(record => record.id === original.id);
    if (!await sameOriginalMemory(original, current)) throw error;
    await write(value, { ...options, expectedRevision: latest.revision });
  }
}

async function saveDraft(asCopy = false) {
  if (saving || closingEditor || !editorSession) return;
  const session = editorSession;
  const text = textInput.value.trim() ? textInput.value : '';
  if (!validDate(dateInput.value)) {
    dateInput.setAttribute('aria-invalid', 'true');
    setEditorError('请选择有效的回忆日期。');
    dateInput.focus();
    return;
  }
  if (!text && !draftMedia.length) { setEditorError('写点文字，或者添加照片、视频后再保存。'); return; }
  const now = Date.now();
  const wasEditing = session.memoryId !== null && !asCopy;
  const memory = { id: wasEditing ? session.memoryId : newId(), date: dateInput.value, text, createdAt: wasEditing ? session.createdAt : now, updatedAt: now, media: [...draftMedia] };
  saving = true; editorForm.inert = true; $('#save-memory').disabled = true; $('#save-copy').disabled = true; $('#save-memory').textContent = '正在保存…'; setEditorError();
  try {
    await flushEditorDraft(session);
    const options = {
      expectedRevision: wasEditing ? session.revision : undefined,
      insertOnly: !wasEditing,
      editorDraft: session.dirty ? { key: session.key, version: session.version } : undefined
    };
    await writeWithMemoryCheck(saveMemory, memory, options, wasEditing ? session.originalMemory : null);
    saving = false; editorForm.inert = false; dismissEditor({ restoreOpener: false });
    changed();
    const message = wasEditing ? '回忆已更新' : '回忆已保存';
    const clearSearch = !app.hidden && !matchesSearch(memory, foldSearch(committedSearch.trim()));
    if (clearSearch) {
      search.value = committedSearch = '';
      searchReturn = null;
    }
    notify(clearSearch ? `${message}，已清除搜索以显示这条回忆。` : message);
    await refresh();
    if (!app.hidden && focusJournalCard(memory.id) && albumMotion.matches) {
      document.activeElement.animate([
        { boxShadow: 'inset 4px 0 var(--primary), 0 0 0 3px var(--line)' },
        { boxShadow: 'inset 0 0 transparent, 0 0 0 9px transparent' }
      ], { duration: 650, easing: 'ease-out' });
    }
  } catch (error) {
    if (error.name === 'StaleMemoryError') $('#save-copy').hidden = false;
    if (editor.open) setEditorError(`保存失败：${errorMessage(error)}`, error.name === 'BackupLimitError');
    else warning(`回忆已保存，但列表刷新失败：${errorMessage(error)}`);
  } finally { saving = false; editorForm.inert = false; $('#save-memory').disabled = false; $('#save-copy').disabled = false; $('#save-memory').textContent = '保存回忆'; }
}
editorForm.addEventListener('submit', event => { event.preventDefault(); saveDraft(); });
editor.addEventListener('keydown', event => {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing) {
    event.preventDefault();
    editorForm.requestSubmit();
  }
});
document.addEventListener('keydown', event => {
  if (app.hidden || event.defaultPrevented || event.isComposing || event.repeat || event.metaKey || event.ctrlKey || event.altKey ||
      event.target.closest?.('input, textarea, select, [contenteditable]') || $('dialog[open]')) return;
  if (event.key === '/' && !journalToolbar.hidden) {
    event.preventDefault();
    search.focus();
  } else if (event.key.toLowerCase() === 'n') {
    event.preventDefault();
    startWriting();
  }
});
$('#save-copy').addEventListener('click', () => saveDraft(true));
async function removeMemory(memory, revision) {
  let settings;
  try { ({ settings } = await readSyncSettings()); }
  catch (error) { notify(`无法检查同步设置，未删除：${errorMessage(error)}`); return; }
  let syncNotice = '尚未配置同步，此次删除仅发生在本机。';
  if (settings.enabled) {
    syncNotice = '删除可能同步到另一台设备；如果另一台设备同时编辑这条回忆，可能产生同步冲突，同步会暂停并提示两端核对。';
  } else if (settings.baseUrl) {
    syncNotice = '同步目前已暂停，删除先发生在本机；重新启用后删除可能同步到另一台设备，如果另一端同时编辑可能产生同步冲突。';
  }
  if (!window.confirm(`确定删除这条回忆吗？文字和媒体会从此设备移除，此操作无法撤销。${syncNotice}`)) return;
  const expectedSyncSettings = { enabled: Boolean(settings.enabled), baseUrl: settings.baseUrl || '' };
  try {
    await writeWithMemoryCheck(deleteMemory, memory.id, { expectedRevision: revision, expectedSyncSettings }, memory);
    changed();
    notify('回忆已删除');
    await refresh();
  } catch (error) {
    notify(error.name === 'StaleMemoryError' ? '本机数据已变化，未删除；请刷新列表后重新确认。' : error.name === 'SyncSettingsChangedError' ? error.message : `删除失败：${errorMessage(error)}`);
    await refresh().catch(() => {});
  }
}

function setBackupBusy(busy) {
  backupBusy = busy;
  $('#export-button').disabled = busy;
  importInput.disabled = busy;
  wxImportInput.disabled = busy;
  $('#wx-cancel').disabled = busy;
  $('#wx-report').disabled = busy;
  $('#wx-confirm').disabled = busy || !wxPreview || !wxPreview.toImport.length || wxPreview.overLimit;
  if (!busy) syncController.resume();
}
function clearWxPreview() {
  wxPreview = null;
  wxPreviewBox.hidden = true;
  $('#wx-ready-list').replaceChildren();
  $('#wx-skipped-list').replaceChildren();
  $('#wx-preview-warnings').replaceChildren();
  $('#wx-ready-details').open = false;
  $('#wx-skipped-details').open = false;
  setBackupBusy(backupBusy);
}
$$('[data-open-backup], #editor-backup, #sync-backup').forEach(button => button.addEventListener('click', () => { backupStatus.textContent = ''; show(backupDialog); }));
$$('[data-close-backup]').forEach(button => button.addEventListener('click', () => { if (!backupBusy) backupDialog.close(); }));
backupDialog.addEventListener('cancel', event => { if (backupBusy) event.preventDefault(); });
backupDialog.addEventListener('close', clearWxPreview);
$('#export-button').addEventListener('click', async () => {
  if (backupBusy) return;
  setBackupBusy(true); backupStatus.textContent = '正在准备备份，媒体较多时可能需要一些时间…';
  try {
    const current = await listMemories();
    const blob = await createBackup(current);
    const url = URL.createObjectURL(blob);
    const link = el('a'); link.href = url; link.download = `Ours-备份-${today()}.ours`; document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    backupStatus.textContent = `已准备 ${current.length} 条回忆的备份，请检查浏览器的下载文件。`;
  } catch (error) { backupStatus.textContent = `导出失败：${errorMessage(error)}`; }
  finally { setBackupBusy(false); }
});
importInput.addEventListener('change', async () => {
  const file = importInput.files[0]; importInput.value = '';
  if (!file || backupBusy) return;
  clearWxPreview();
  setBackupBusy(true); backupStatus.textContent = '正在检查备份并导入，请不要关闭页面…';
  try {
    const records = await readBackup(file);
    const result = await importMemories(records);
    if (result.added) changed();
    backupStatus.textContent = `导入完成：新增 ${result.added} 条，跳过已有的 ${result.skipped} 条。`;
    try { await refresh(); } catch (error) { warning(`导入成功，但列表刷新失败：${errorMessage(error)}`); }
  } catch (error) { backupStatus.textContent = errorMessage(error); }
  finally { setBackupBusy(false); }
});

function fillPreviewList(selector, entries, describe) {
  const list = $(selector);
  list.replaceChildren();
  for (const entry of entries.slice(0, 100)) list.append(el('li', '', describe(entry)));
  if (entries.length > 100) list.append(el('li', '', `只显示前 100 条，共 ${entries.length} 条。`));
}
function showWxPreview(parsed, prepared, current) {
  const existing = new Set(current.map(memory => memory.id));
  const toImport = prepared.ready.filter(item => !existing.has(item.memory.id));
  const alreadyPresent = prepared.ready.filter(item => existing.has(item.memory.id));
  const skipped = [...prepared.skipped, ...alreadyPresent.map(item => ({ label: item.label, reason: '网页中已有相同来源和原 ID，不覆盖' }))];
  const overCount = current.length + toImport.length > MAX_RECORDS;
  const overManifest = exceedsBackupManifestLimit([...current, ...toImport.map(item => item.memory)]);
  wxPreview = { toImport, skipped, overLimit: overCount || overManifest };
  const batchLabel = parsed.batch ? `第 ${parsed.batch.number} / ${parsed.batch.total} 批。` : '';
  $('#wx-preview-summary').textContent = `${batchLabel}已检查 ${parsed.parts} 个分卷、${parsed.records.moments.length} 条回忆：拟新增 ${toImport.length} 条，跳过 ${skipped.length} 条（其中 ${alreadyPresent.length} 条已存在）。`;
  const other = prepared.omitted;
  const warnings = [
    ...parsed.warnings,
    `不导入：纪念日 ${other.anniversaries} 条、评论 ${other.comments} 条、点赞 ${other.likes} 条、打卡 ${other.checkins} 条、便签 ${other.notes} 条、吐槽 ${other.rants} 条、共编合辑 ${other.curatedBooks} 个。`,
    '缺少发生日期的旧回忆，仅在创建时间有效时按小程序使用的 UTC+8 日期还原；无有效创建时间时，网页创建时间按发生日期补记。',
    '媒体类型只根据文件头识别，无法证明文件完整可播放；仅支持 JPEG、PNG、GIF、WebP、MP4、MOV、WebM。',
    '如果不同来源复制后复用了相同的空间 ID 和原始 ID，网页无法区分，会将它们视为同一条回忆。',
  ];
  if (other.voices) warnings.push(`跳过 ${other.voices} 条语音轨。`);
  if (other.livePhotoTracks) warnings.push(`有 ${other.livePhotoTracks} 个实况照片媒体文件因无法识别、缺失或超过容量限制而跳过。`);
  if (prepared.conflictingSources) warnings.push('备份中的来源空间标识不一致，因此不能安全导入这些回忆。');
  if (overCount) warnings.push(`导入后会超过网页版备份支持的 ${MAX_RECORDS} 条上限。`);
  if (overManifest) warnings.push('导入后的网页版备份目录可能超过 8 MiB 上限。');
  if (overCount || overManifest) {
    const existingOverLimit = current.length > MAX_RECORDS || (overManifest && exceedsBackupManifestLimit(current));
    warnings.push(existingOverLimit
      ? '本机现有回忆可能已超过单个 .ours 备份上限，完整导出可能失败；请保留浏览器数据，暂勿删除回忆。'
      : '请先导出当前备份，再减少记录或文字并重新预览。');
  }
  const warningList = $('#wx-preview-warnings'); warningList.replaceChildren();
  for (const message of warnings) warningList.append(el('li', '', message));
  fillPreviewList('#wx-ready-list', toImport, item => {
    const excerpt = item.memory.text.replace(/\s+/g, ' ').slice(0, 120) || '无文字';
    return `${item.label}：${item.memory.date}；${excerpt}；${item.memory.media.length} 个媒体`;
  });
  fillPreviewList('#wx-skipped-list', skipped, item => `${item.label}：${item.reason}`);
  $('#wx-ready-details').hidden = !toImport.length;
  $('#wx-skipped-details').hidden = !skipped.length;
  $('#wx-report').hidden = !skipped.length;
  wxPreviewBox.hidden = false;
  setBackupBusy(backupBusy);
}
wxImportInput.addEventListener('change', async () => {
  const files = [...wxImportInput.files]; wxImportInput.value = '';
  if (!files.length || backupBusy) return;
  clearWxPreview();
  setBackupBusy(true); backupStatus.textContent = '正在只读检查全部分卷，请不要关闭页面…';
  try {
    const parsed = await parseWxBackup(files);
    const prepared = await prepareWxMemories(parsed);
    const current = await listMemories();
    showWxPreview(parsed, prepared, current);
    backupStatus.textContent = '检查完成，尚未写入任何记录。请阅读预览后决定是否导入。';
  } catch (error) {
    backupStatus.textContent = `检查失败，未导入任何记录：${errorMessage(error)}`;
  } finally { setBackupBusy(false); }
});
$('#wx-cancel').addEventListener('click', () => {
  if (backupBusy) return;
  clearWxPreview();
  backupStatus.textContent = '已取消小程序导入，未写入任何记录。';
});
$('#wx-report').addEventListener('click', () => {
  if (!wxPreview || backupBusy) return;
  const lines = ['小程序备份导入：跳过的回忆', '', ...wxPreview.skipped.map(item => `${item.label}：${item.reason}`)];
  const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' }));
  const link = el('a'); link.href = url; link.download = 'Ours-小程序导入跳过清单.txt'; document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
});
$('#wx-confirm').addEventListener('click', async () => {
  if (backupBusy || !wxPreview || !wxPreview.toImport.length || wxPreview.overLimit) return;
  const preview = wxPreview;
  setBackupBusy(true); backupStatus.textContent = '正在一次性导入，请不要关闭页面…';
  let result;
  try {
    result = await importMemories(preview.toImport.map(item => item.memory), { maxTotal: MAX_RECORDS, maxManifestBytes: MAX_MANIFEST });
  } catch (error) {
    backupStatus.textContent = `导入失败，事务已回滚，没有写入任何新记录：${errorMessage(error)}`;
    setBackupBusy(false);
    return;
  }
  clearWxPreview();
  backupStatus.textContent = `小程序导入完成：新增 ${result.added} 条，预览时跳过 ${preview.skipped.length} 条，确认时因已有同 ID 又跳过 ${result.skipped} 条。原始备份未删除。`;
  try { if (result.added) changed(); await refresh(); }
  catch (error) { warning(`导入成功，但列表刷新失败：${errorMessage(error)}`); }
  finally { setBackupBusy(false); }
});

let syncSettingsBusy = false;
let openingSyncSettings = false;
let credentialInputOrigin = '';
function syncInputOrigin() {
  try { return normalizeOrigin($('#sync-url').value.trim()); }
  catch { return ''; }
}
$('#sync-token').addEventListener('input', () => { credentialInputOrigin = syncInputOrigin(); });
$('#sync-url').addEventListener('input', () => {
  if ($('#sync-token').value && (!credentialInputOrigin || syncInputOrigin() !== credentialInputOrigin)) {
    $('#sync-token').value = '';
    credentialInputOrigin = '';
    $('#sync-form-status').textContent = '服务地址已更改，请重新输入该服务的共享凭证。';
  }
});
$$('[data-open-sync]').forEach(button => button.addEventListener('click', async () => {
  if (openingSyncSettings || syncDialog.open) return;
  openingSyncSettings = true;
  const fromTools = journalTools.contains(button);
  $('#sync-form-status').textContent = syncController.message;
  $('#sync-token').value = '';
  try {
    const { settings } = await readSyncSettings();
    $('#sync-enabled').checked = settings.enabled;
    $('#sync-url').value = settings.baseUrl;
    if (app.hidden) return;
    show(syncDialog);
    if (fromTools) {
      journalTools.open = false;
      syncDialog.addEventListener('close', () => journalTools.querySelector('summary').focus(), { once: true });
    }
  } catch (error) { warning(errorMessage(error)); }
  finally { openingSyncSettings = false; }
}));
$$('[data-close-sync]').forEach(button => button.addEventListener('click', () => { if (!syncSettingsBusy) syncDialog.close(); }));
syncDialog.addEventListener('cancel', event => { if (syncSettingsBusy) event.preventDefault(); });
syncDialog.addEventListener('close', () => { $('#sync-token').value = ''; });
$('#sync-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (syncSettingsBusy) return;
  syncSettingsBusy = true;
  $('#sync-save').disabled = true; $('#sync-now').disabled = true;
  $('#sync-form-status').textContent = '正在保存设置…';
  try {
    const enabled = $('#sync-enabled').checked;
    await syncController.saveSettings({ enabled, baseUrl: $('#sync-url').value, token: $('#sync-token').value });
    $('#sync-token').value = '';
    $('#sync-form-status').textContent = enabled ? '设置已保存，尚未确认服务连接。' : '同步已暂停，历史与待处理日志会保留。';
    channel?.postMessage('settings');
  } catch (error) { $('#sync-form-status').textContent = errorMessage(error); }
  finally { syncSettingsBusy = false; $('#sync-save').disabled = false; $('#sync-now').disabled = false; }
});
$('#sync-now').addEventListener('click', () => { if (!syncSettingsBusy) syncController.run(); });

$$('[data-open-install]').forEach(button => button.addEventListener('click', () => { $('#install-status').textContent = ''; show(installDialog); }));
$$('[data-close-install]').forEach(button => button.addEventListener('click', () => installDialog.close()));
window.addEventListener('beforeinstallprompt', event => { event.preventDefault(); installPrompt = event; $('#install-button').hidden = false; });
$('#install-button').addEventListener('click', async () => {
  if (!installPrompt) return;
  const prompt = installPrompt; installPrompt = null; $('#install-button').hidden = true;
  try { await prompt.prompt(); const choice = await prompt.userChoice; $('#install-status').textContent = choice.outcome === 'accepted' ? '已请求安装，请按照浏览器提示完成。' : '你可以稍后从浏览器菜单安装。'; }
  catch { $('#install-status').textContent = '请使用浏览器菜单中的安装选项。'; }
});
window.addEventListener('appinstalled', () => { installPrompt = null; $('#install-button').hidden = true; notify('Ours 已添加到设备'); });

for (const [dialog, close] of [
  [editor, closeEditor], [backupDialog, () => { if (!backupBusy) backupDialog.close(); }],
  [syncDialog, () => { if (!syncSettingsBusy) syncDialog.close(); }],
  [installDialog, () => installDialog.close()], [confirmDialog, () => confirmDialog.close('keep')]
]) {
  let pressedBackdrop = false;
  const onBackdrop = event => {
    if (event.target !== dialog) return false;
    const rect = dialog.getBoundingClientRect();
    return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
  };
  dialog.addEventListener('pointerdown', event => { pressedBackdrop = onBackdrop(event); });
  dialog.addEventListener('pointercancel', () => { pressedBackdrop = false; });
  dialog.addEventListener('click', event => {
    if (pressedBackdrop && onBackdrop(event)) close();
    pressedBackdrop = false;
  });
}

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('./service-worker.js', { updateViaCache: 'none' }).catch(() => warning('离线功能暂未准备好；请联网重新打开，重要回忆请及时备份。'));
} else warning('当前环境不支持离线缓存；请通过 HTTPS 或本机开发地址使用，并及时备份。');
