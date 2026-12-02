import { detectQuad } from './detect.js';
import { warp, outputSize } from './warp.js';
import { applyFilter } from './filters.js';
import { makePdf } from './pdf.js';
import * as db from './db.js';

const $ = (s) => document.querySelector(s);
const MAX_SRC = 3200;   // longest side of the stored original
const MAX_OUT = 2480;   // longest side of the processed page (~300dpi A4 width)
const THUMB = 420;
const FULL = [[0, 0], [1, 0], [1, 1], [0, 1]];
const INSET = [[0.06, 0.06], [0.94, 0.06], [0.94, 0.94], [0.06, 0.94]];
const FILTERS = [['magic', 'משופר'], ['original', 'מקורי'], ['gray', 'גווני אפור'], ['bw', 'שחור-לבן']];

const prefs = {
  get(k, d) { try { const v = localStorage.getItem('scan.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('scan.' + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
};

const S = {
  target: null,  // doc id that new pages go into (null = create one on first page)
  doc: null,     // doc currently open
  pageIdx: 0,
};

// ---------- small helpers ----------
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

function canvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}
const ctx2d = (c) => c.getContext('2d', { willReadFrequently: true });
const toBlob = (c, q = 0.9) => new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('toBlob failed'))), 'image/jpeg', q));

async function loadImage(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    return img;
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

// Draw any image/video source into a canvas no larger than maxSide.
function drawScaled(source, sw, sh, maxSide) {
  const s = Math.min(1, maxSide / Math.max(sw, sh));
  const c = canvas(Math.round(sw * s), Math.round(sh * s));
  const x = ctx2d(c);
  x.imageSmoothingQuality = 'high';
  x.drawImage(source, 0, 0, c.width, c.height);
  return c;
}

function detectOn(source, sw, sh) {
  const c = drawScaled(source, sw, sh, 360);
  return detectQuad(ctx2d(c).getImageData(0, 0, c.width, c.height));
}

// Object URLs for page images, refreshed when a page is reprocessed.
const urls = new Map();
function pageUrl(page, kind) {
  const key = page.id + ':' + kind;
  const cur = urls.get(key);
  if (cur && cur.ver === page.ver) return cur.url;
  if (cur) URL.revokeObjectURL(cur.url);
  const url = URL.createObjectURL(page[kind]);
  urls.set(key, { ver: page.ver, url });
  return url;
}

function defaultName() {
  const d = new Date();
  return 'סריקה ' + d.toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric', year: 'numeric' }) + ' ' + d.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' });
}
const fmtDate = (t) => new Date(t).toLocaleString('he-IL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const pagesLabel = (n) => (n === 1 ? 'עמוד אחד' : `${n} עמודים`);
const safeName = (s) => (s || 'סריקה').replace(/[\\/:*?"<>|]+/g, '-').trim().slice(0, 80) || 'סריקה';

// ---------- overlays ----------
let busyCount = 0;
function busy(text = 'מעבד…') { busyCount++; $('#busy-text').textContent = text; $('#busy').hidden = false; }
function busyText(text) { $('#busy-text').textContent = text; }
function done() { busyCount = Math.max(0, busyCount - 1); if (!busyCount) $('#busy').hidden = true; }

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2600);
}

// Action sheet. Actions run inside the tap handler so Web Share keeps its user gesture.
function sheet(title, actions) {
  return new Promise((resolve) => {
    const wrap = $('#sheet');
    wrap.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'sheet';
    const group = document.createElement('div');
    group.className = 'group';
    if (title) { const h = document.createElement('h3'); h.textContent = title; group.append(h); }
    const close = (v) => { wrap.hidden = true; wrap.innerHTML = ''; resolve(v); };
    for (const a of actions) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = a.label;
      if (a.danger) b.className = 'danger';
      b.onclick = () => { close(a.value ?? true); a.run?.(); };
      group.append(b);
    }
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cancel';
    cancel.textContent = 'ביטול';
    cancel.onclick = () => close(null);
    box.append(group, cancel);
    wrap.append(box);
    wrap.onclick = (e) => { if (e.target === wrap) close(null); };
    wrap.hidden = false;
  });
}

// ---------- views ----------
const VIEWS = ['home', 'camera', 'crop', 'doc', 'page'];
function show(name) {
  for (const v of VIEWS) $('#v-' + v).hidden = v !== name;
}

// ---------- processing ----------
async function processPage(page) {
  const img = await loadImage(page.src);
  const c = drawScaled(img, img.naturalWidth, img.naturalHeight, MAX_SRC);
  const src = ctx2d(c).getImageData(0, 0, c.width, c.height);
  const q = page.quad.map(([x, y]) => [x * c.width, y * c.height]);
  const { w, h } = outputSize(q, MAX_OUT, c.width, c.height);
  const out = warp(src, q, w, h);
  applyFilter(out, page.filter);

  const flat = canvas(w, h);
  ctx2d(flat).putImageData(new ImageData(out.data, w, h), 0, 0);
  let final = flat;
  const rot = ((page.rotation % 360) + 360) % 360;
  if (rot) {
    final = rot === 180 ? canvas(w, h) : canvas(h, w);
    const x = ctx2d(final);
    x.translate(final.width / 2, final.height / 2);
    x.rotate((rot * Math.PI) / 180);
    x.drawImage(flat, -w / 2, -h / 2);
  }
  page.out = await toBlob(final, page.filter === 'bw' ? 0.8 : 0.86);
  page.outW = final.width;
  page.outH = final.height;
  page.thumb = await toBlob(drawScaled(final, final.width, final.height, THUMB), 0.8);
  page.ver = (page.ver || 0) + 1;
  return page;
}

async function ensureDoc() {
  if (S.target) {
    const d = await db.getDoc(S.target);
    if (d) return d;
  }
  const doc = { id: uid(), name: defaultName(), createdAt: Date.now(), updatedAt: Date.now(), pageIds: [] };
  await db.putDoc(doc);
  S.target = doc.id;
  return doc;
}

async function addPage(srcBlob, quad) {
  const doc = await ensureDoc();
  const page = { id: uid(), docId: doc.id, src: srcBlob, quad, rotation: 0, filter: prefs.get('filter', 'magic'), ver: 0 };
  await processPage(page);
  await db.putPage(page);
  doc.pageIds.push(page.id);
  doc.updatedAt = Date.now();
  await db.putDoc(doc);
  return page;
}

// Normalise an image file: decode (iOS converts HEIC for us), cap the size, re-encode as JPEG.
async function prepareFile(file) {
  const img = await loadImage(file);
  const c = drawScaled(img, img.naturalWidth, img.naturalHeight, MAX_SRC);
  const blob = await toBlob(c, 0.92);
  const quad = detectOn(c, c.width, c.height);
  return { blob, quad };
}

async function importFiles(files, { askCrop }) {
  files = [...files].filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|heic|heif|webp)$/i.test(f.name));
  if (!files.length) return 0;
  let added = 0;
  if (askCrop && files.length === 1) {
    busy('טוען תמונה…');
    let prepared;
    try { prepared = await prepareFile(files[0]); } finally { done(); }
    const quad = await cropQuad(prepared.blob, prepared.quad || INSET);
    if (!quad) return 0;
    busy();
    try { await addPage(prepared.blob, quad); added = 1; } finally { done(); }
    return added;
  }
  busy();
  try {
    for (let i = 0; i < files.length; i++) {
      busyText(files.length > 1 ? `מעבד ${i + 1} מתוך ${files.length}…` : 'מעבד…');
      try {
        const { blob, quad } = await prepareFile(files[i]);
        await addPage(blob, quad || FULL);
        added++;
      } catch (e) {
        console.error(e);
        toast('לא הצלחתי לקרוא אחת התמונות');
      }
    }
  } finally { done(); }
  return added;
}

// ---------- home ----------
async function renderHome() {
  show('home');
  S.doc = null;
  const docs = (await db.allDocs()).sort((a, b) => b.updatedAt - a.updatedAt);
  const list = $('#doc-list');
  list.innerHTML = '';
  $('#empty').hidden = docs.length > 0;
  for (const doc of docs) {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'doc-card';
    const first = doc.pageIds[0] && (await db.getPage(doc.pageIds[0]));
    const thumb = first ? Object.assign(document.createElement('img'), { src: pageUrl(first, 'thumb'), alt: '' }) : Object.assign(document.createElement('div'), { className: 'ph' });
    const txt = document.createElement('div');
    txt.className = 'txt';
    const strong = document.createElement('strong');
    strong.textContent = doc.name;
    const meta = document.createElement('span');
    meta.textContent = `${pagesLabel(doc.pageIds.length)} · ${fmtDate(doc.updatedAt)}`;
    txt.append(strong, meta);
    b.append(thumb, txt);
    b.insertAdjacentHTML('beforeend', '<svg class="chev" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg>');
    b.onclick = () => openDoc(doc.id);
    li.append(b);
    list.append(li);
  }
}

// ---------- document ----------
async function openDoc(id) {
  const doc = await db.getDoc(id);
  if (!doc) return renderHome();
  if (!doc.pageIds.length) { await db.deleteDoc(doc); return renderHome(); }
  S.doc = doc;
  S.target = doc.id;
  show('doc');
  $('#doc-name').value = doc.name;
  $('#doc-meta').textContent = `${pagesLabel(doc.pageIds.length)} · עודכן ${fmtDate(doc.updatedAt)}`;
  const grid = $('#page-grid');
  grid.innerHTML = '';
  for (let i = 0; i < doc.pageIds.length; i++) {
    const p = await db.getPage(doc.pageIds[i]);
    if (!p) continue;
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'page-tile';
    const img = document.createElement('img');
    img.src = pageUrl(p, 'thumb');
    img.alt = `עמוד ${i + 1}`;
    const n = document.createElement('span');
    n.textContent = i + 1;
    b.append(img, n);
    b.onclick = () => openPage(i);
    li.append(b);
    grid.append(li);
  }
}

async function saveDocName() {
  if (!S.doc) return;
  const name = $('#doc-name').value.trim() || defaultName();
  if (name === S.doc.name) return;
  S.doc.name = name;
  S.doc.updatedAt = Date.now();
  await db.putDoc(S.doc);
}

async function shareFiles(files, title) {
  if (navigator.canShare?.({ files })) {
    try {
      await navigator.share({ files, title });
      return;
    } catch (e) {
      if (e.name === 'AbortError') return;
      if (e.name === 'NotAllowedError') {
        // Preparing took long enough that iOS dropped the tap; ask for one more tap.
        await sheet('הקובץ מוכן', [{ label: 'שיתוף / שמירה', run: () => navigator.share({ files, title }).catch(() => {}) }]);
        return;
      }
      console.warn(e);
    }
  }
  for (const f of files) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(f);
    a.download = f.name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }
}

async function buildPdf(doc) {
  const items = [];
  for (const id of doc.pageIds) {
    const p = await db.getPage(id);
    if (p) items.push({ bytes: new Uint8Array(await p.out.arrayBuffer()), w: p.outW, h: p.outH });
  }
  const blob = makePdf(items);
  return new File([blob], safeName(doc.name) + '.pdf', { type: 'application/pdf' });
}

async function sharePdf() {
  await saveDocName();
  const doc = S.doc;
  busy('יוצר PDF…');
  let file;
  try { file = await buildPdf(doc); } finally { done(); }
  await shareFiles([file], doc.name);
}

async function shareImages() {
  const doc = S.doc;
  busy('מכין תמונות…');
  const files = [];
  try {
    for (let i = 0; i < doc.pageIds.length; i++) {
      const p = await db.getPage(doc.pageIds[i]);
      if (p) files.push(new File([p.out], `${safeName(doc.name)}-${i + 1}.jpg`, { type: 'image/jpeg' }));
    }
  } finally { done(); }
  await shareFiles(files, doc.name);
}

async function docMenu() {
  await saveDocName();
  await sheet(S.doc.name, [
    { label: 'שיתוף כ-PDF', run: sharePdf },
    { label: 'שיתוף כתמונות JPG', run: shareImages },
    { label: 'מחיקת המסמך', danger: true, run: confirmDeleteDoc },
  ]);
}

async function confirmDeleteDoc() {
  const ok = await sheet(`למחוק את "${S.doc.name}"? אי אפשר לשחזר.`, [{ label: 'מחיקה', danger: true }]);
  if (!ok) return;
  await db.deleteDoc(S.doc);
  S.target = null;
  toast('המסמך נמחק');
  renderHome();
}

// ---------- page editor ----------
async function openPage(i) {
  const doc = S.doc;
  S.pageIdx = Math.max(0, Math.min(i, doc.pageIds.length - 1));
  const p = await db.getPage(doc.pageIds[S.pageIdx]);
  show('page');
  $('#page-title').textContent = `עמוד ${S.pageIdx + 1} מתוך ${doc.pageIds.length}`;
  $('#page-img').src = pageUrl(p, 'out');
  $('#page-prev').disabled = S.pageIdx === 0;
  $('#page-next').disabled = S.pageIdx === doc.pageIds.length - 1;
  $('#page-earlier').disabled = S.pageIdx === 0;
  $('#page-later').disabled = S.pageIdx === doc.pageIds.length - 1;
  const f = $('#filters');
  f.innerHTML = '';
  for (const [key, label] of FILTERS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(p.filter === key));
    b.textContent = label;
    b.onclick = () => updatePage((pg) => { pg.filter = key; prefs.set('filter', key); });
    f.append(b);
  }
}

async function currentPage() { return db.getPage(S.doc.pageIds[S.pageIdx]); }

async function updatePage(mutate) {
  const p = await currentPage();
  mutate(p);
  busy();
  try {
    await nextFrame();
    await processPage(p);
    await db.putPage(p);
    S.doc.updatedAt = Date.now();
    await db.putDoc(S.doc);
  } finally { done(); }
  openPage(S.pageIdx);
}

async function recropPage() {
  const p = await currentPage();
  const quad = await cropQuad(p.src, p.quad);
  if (!quad) return openPage(S.pageIdx);
  show('page');
  await updatePage((pg) => { pg.quad = quad; });
}

async function movePage(delta) {
  const ids = S.doc.pageIds, i = S.pageIdx, j = i + delta;
  if (j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  S.doc.updatedAt = Date.now();
  await db.putDoc(S.doc);
  openPage(j);
}

async function deletePage() {
  const ok = await sheet('למחוק את העמוד?', [{ label: 'מחיקת העמוד', danger: true }]);
  if (!ok) return;
  const id = S.doc.pageIds[S.pageIdx];
  S.doc.pageIds.splice(S.pageIdx, 1);
  S.doc.updatedAt = Date.now();
  await db.deletePage(id);
  if (!S.doc.pageIds.length) {
    await db.deleteDoc(S.doc);
    S.target = null;
    toast('המסמך נמחק');
    return renderHome();
  }
  await db.putDoc(S.doc);
  openPage(Math.min(S.pageIdx, S.doc.pageIds.length - 1));
}

async function sharePage() {
  const p = await currentPage();
  await shareFiles([new File([p.out], `${safeName(S.doc.name)}-${S.pageIdx + 1}.jpg`, { type: 'image/jpeg' })], S.doc.name);
}

// ---------- crop ----------
const crop = { quad: null, resolve: null, rect: null, drag: null, img: $('#crop-img') };

async function cropQuad(blob, quad) {
  const url = URL.createObjectURL(blob);
  crop.img.src = url;
  show('crop');
  try { await crop.img.decode(); } catch { /* shown anyway */ }
  crop.quad = quad.map((p) => [...p]);
  layoutCrop();
  return new Promise((res) => {
    crop.resolve = (v) => { URL.revokeObjectURL(url); crop.resolve = null; res(v); };
  });
}

function layoutCrop() {
  const stage = $('#crop-stage');
  const sw = stage.clientWidth, sh = stage.clientHeight;
  const nw = crop.img.naturalWidth || 1, nh = crop.img.naturalHeight || 1;
  const s = Math.min(sw / nw, sh / nh);
  const dw = nw * s, dh = nh * s, ox = (sw - dw) / 2, oy = (sh - dh) / 2;
  Object.assign(crop.img.style, { left: ox + 'px', top: oy + 'px', width: dw + 'px', height: dh + 'px' });
  crop.rect = { ox, oy, dw, dh, sw, sh };
  drawCrop();
}

const toScreen = ([x, y]) => [crop.rect.ox + x * crop.rect.dw, crop.rect.oy + y * crop.rect.dh];

function handles() {
  const q = crop.quad.map(toScreen);
  const mids = q.map((p, i) => { const n = q[(i + 1) % 4]; return [(p[0] + n[0]) / 2, (p[1] + n[1]) / 2]; });
  return { q, mids };
}

function drawCrop() {
  const { ox, oy, dw, dh } = crop.rect;
  const { q, mids } = handles();
  const poly = q.map((p) => p.join(',')).join(' ');
  const shade = `M${ox},${oy}h${dw}v${dh}h${-dw}z M${q.map((p) => p.join(',')).join(' L')} z`;
  $('#crop-svg').innerHTML =
    `<path class="shade" d="${shade}"/>` +
    `<polygon class="edge" points="${poly}"/>` +
    mids.map(([x, y]) => `<circle class="mid" cx="${x}" cy="${y}" r="6"/>`).join('') +
    q.map(([x, y]) => `<circle class="corner" cx="${x}" cy="${y}" r="13"/>`).join('');
}

function stagePoint(e) {
  const r = $('#crop-stage').getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
}

function onCropDown(e) {
  if (!crop.rect) return;
  const pt = stagePoint(e);
  const { q, mids } = handles();
  let best = null, bd = 48;
  q.forEach((p, i) => { const d = Math.hypot(p[0] - pt[0], p[1] - pt[1]); if (d < bd) { bd = d; best = { type: 'c', i }; } });
  if (!best) mids.forEach((p, i) => { const d = Math.hypot(p[0] - pt[0], p[1] - pt[1]); if (d < 36) { best = { type: 'm', i }; } });
  if (!best) return;
  e.preventDefault();
  $('#crop-stage').setPointerCapture(e.pointerId);
  crop.drag = { ...best, start: pt, orig: crop.quad.map((p) => [...p]) };
  onCropMove(e);
}

function onCropMove(e) {
  const d = crop.drag;
  if (!d) return;
  const pt = stagePoint(e);
  const dx = (pt[0] - d.start[0]) / crop.rect.dw, dy = (pt[1] - d.start[1]) / crop.rect.dh;
  const clamp = (v) => Math.max(0, Math.min(1, v));
  const idx = d.type === 'c' ? [d.i] : [d.i, (d.i + 1) % 4];
  for (const i of idx) crop.quad[i] = [clamp(d.orig[i][0] + dx), clamp(d.orig[i][1] + dy)];
  drawCrop();
  drawLoupe(crop.quad[idx[0]], d.type === 'c' ? crop.quad[idx[0]] : null);
}

function onCropUp() {
  crop.drag = null;
  $('#loupe').hidden = true;
}

// Magnifier so the finger doesn't hide the corner being placed.
function drawLoupe(p, corner) {
  const L = $('#loupe');
  if (!corner) { L.hidden = true; return; }
  const x = ctx2d(L);
  const nw = crop.img.naturalWidth, nh = crop.img.naturalHeight;
  const zoom = 2.6 * (crop.rect.dw / nw);
  const size = L.width / zoom / 2;
  const cx = p[0] * nw, cy = p[1] * nh;
  x.fillStyle = '#000';
  x.fillRect(0, 0, L.width, L.height);
  x.drawImage(crop.img, cx - size / 2, cy - size / 2, size, size, 0, 0, L.width, L.height);
  x.strokeStyle = getComputedStyle(document.querySelector('.view.dark')).getPropertyValue('--accent') || '#6a8cff';
  x.lineWidth = 3;
  x.beginPath();
  x.moveTo(L.width / 2, L.height / 2 - 26); x.lineTo(L.width / 2, L.height / 2 + 26);
  x.moveTo(L.width / 2 - 26, L.height / 2); x.lineTo(L.width / 2 + 26, L.height / 2);
  x.stroke();
  const onLeft = toScreen(p)[0] < crop.rect.sw / 2;
  L.style.left = onLeft ? '' : '0';
  L.style.right = onLeft ? '0' : '';
  L.hidden = false;
}

// ---------- camera ----------
const cam = { stream: null, track: null, timer: 0, shown: null, misses: 0, count: 0, busy: false, paused: false, torch: false };
const video = $('#video');

async function openCamera() {
  cam.count = 0;
  updateCamDone(null);
  $('#cam-mode').setAttribute('aria-pressed', String(prefs.get('auto', false)));
  $('#cam-mode').textContent = prefs.get('auto', false) ? 'חיתוך אוטומטי' : 'חיתוך ידני';
  show('camera');
  $('#cam-msg').hidden = true;
  try {
    await startStream();
  } catch (e) {
    console.warn(e);
    $('#cam-msg-text').textContent = e?.name === 'NotAllowedError'
      ? 'אין הרשאה למצלמה. אפשר לאשר בהגדרות > ספארי > מצלמה, או לצלם עם מצלמת האייפון.'
      : 'המצלמה לא זמינה כאן. אפשר לצלם עם מצלמת האייפון.';
    $('#cam-msg').hidden = false;
  }
}

async function startStream() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('getUserMedia unsupported');
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } },
  });
  cam.stream = stream;
  cam.track = stream.getVideoTracks()[0];
  video.srcObject = stream;
  await video.play().catch(() => {});
  const caps = cam.track.getCapabilities?.() || {};
  $('#cam-torch').hidden = !caps.torch;
  cam.torch = false;
  $('#cam-torch').setAttribute('aria-pressed', 'false');
  cam.shown = null;
  detectLoop();
}

function stopStream() {
  clearTimeout(cam.timer);
  cam.stream?.getTracks().forEach((t) => t.stop());
  cam.stream = null;
  cam.track = null;
  video.srcObject = null;
  clearOverlay();
}

function detectLoop() {
  clearTimeout(cam.timer);
  if (!cam.stream) return;
  if (!cam.paused && video.readyState >= 2 && video.videoWidth) {
    const q = detectOn(video, video.videoWidth, video.videoHeight);
    if (q) {
      cam.misses = 0;
      cam.shown = cam.shown ? cam.shown.map((p, i) => [p[0] * 0.5 + q[i][0] * 0.5, p[1] * 0.5 + q[i][1] * 0.5]) : q;
    } else if (++cam.misses > 3) cam.shown = null;
    drawOverlay();
  }
  cam.timer = setTimeout(detectLoop, 110);
}

function videoMap() {
  const ew = video.clientWidth, eh = video.clientHeight, vw = video.videoWidth, vh = video.videoHeight;
  const s = Math.max(ew / vw, eh / vh);
  return { s, ox: (ew - vw * s) / 2, oy: (eh - vh * s) / 2, vw, vh, ew, eh };
}

function clearOverlay() {
  const c = $('#overlay');
  c.getContext('2d').clearRect(0, 0, c.width, c.height);
}

function drawOverlay() {
  const c = $('#overlay');
  const dpr = window.devicePixelRatio || 1;
  const m = videoMap();
  if (c.width !== Math.round(m.ew * dpr)) { c.width = Math.round(m.ew * dpr); c.height = Math.round(m.eh * dpr); }
  const x = c.getContext('2d');
  x.setTransform(dpr, 0, 0, dpr, 0, 0);
  x.clearRect(0, 0, m.ew, m.eh);
  const hint = $('#cam-hint');
  if (!cam.shown) {
    hint.textContent = 'מחפש מסמך…';
    hint.classList.remove('found');
    return;
  }
  hint.textContent = 'מסמך זוהה';
  hint.classList.add('found');
  const pts = cam.shown.map(([u, v]) => [m.ox + u * m.vw * m.s, m.oy + v * m.vh * m.s]);
  const accent = getComputedStyle($('#v-camera')).getPropertyValue('--accent').trim() || '#6a8cff';
  x.beginPath();
  pts.forEach((p, i) => (i ? x.lineTo(...p) : x.moveTo(...p)));
  x.closePath();
  x.fillStyle = accent + '33';
  x.fill();
  x.lineWidth = 3;
  x.strokeStyle = accent;
  x.stroke();
}

function updateCamDone(thumbBlob) {
  const img = $('#cam-thumb'), badge = $('#cam-count');
  if (img.src) URL.revokeObjectURL(img.src);
  if (thumbBlob) { img.src = URL.createObjectURL(thumbBlob); img.hidden = false; } else { img.removeAttribute('src'); img.hidden = true; }
  badge.textContent = cam.count;
  badge.hidden = !cam.count;
}

async function shoot() {
  if (cam.busy || !video.videoWidth) return;
  cam.busy = true;
  $('#cam-shutter').disabled = true;
  const flash = $('#cam-flash');
  flash.classList.add('on');
  try {
    const frame = drawScaled(video, video.videoWidth, video.videoHeight, MAX_SRC);
    setTimeout(() => flash.classList.remove('on'), 60);
    const blob = await toBlob(frame, 0.92);
    let quad = detectOn(frame, frame.width, frame.height) || cam.shown;
    if (!prefs.get('auto', false)) {
      cam.paused = true;
      quad = await cropQuad(blob, quad || INSET);
      show('camera');
      video.play().catch(() => {});
      cam.paused = false;
      if (!quad) return;
    }
    busy();
    let page;
    try { await nextFrame(); page = await addPage(blob, quad || FULL); } finally { done(); }
    cam.count++;
    updateCamDone(page.thumb);
  } catch (e) {
    console.error(e);
    toast('הצילום נכשל, נסו שוב');
  } finally {
    cam.busy = false;
    $('#cam-shutter').disabled = false;
  }
}

async function closeCamera() {
  stopStream();
  if (S.target && (await db.getDoc(S.target))) openDoc(S.target);
  else renderHome();
}

async function toggleTorch() {
  if (!cam.track) return;
  cam.torch = !cam.torch;
  try {
    await cam.track.applyConstraints({ advanced: [{ torch: cam.torch }] });
    $('#cam-torch').setAttribute('aria-pressed', String(cam.torch));
  } catch {
    cam.torch = false;
    $('#cam-torch').hidden = true;
  }
}

// ---------- wiring ----------
let fileMode = 'home'; // where picked files go: 'home' | 'doc' | 'camera'

function pickGallery(mode) { fileMode = mode; $('#file-gallery').click(); }
function pickNative(mode) { fileMode = mode; $('#file-camera').click(); }

async function onFiles(input, askCrop) {
  const files = [...input.files];
  input.value = '';
  if (!files.length) return;
  if (fileMode === 'home') S.target = null;
  if (fileMode === 'camera') cam.paused = true;
  const added = await importFiles(files, { askCrop: askCrop && !prefs.get('auto', false) });
  if (fileMode === 'camera' && cam.stream) {
    cam.count += added;
    if (added) { const d = await db.getDoc(S.target); const p = await db.getPage(d.pageIds.at(-1)); updateCamDone(p.thumb); }
    show('camera');
    video.play().catch(() => {});
    cam.paused = false;
    return;
  }
  if (fileMode === 'camera') stopStream();
  if (S.target && (await db.getDoc(S.target))) openDoc(S.target);
  else renderHome();
}

$('#home-scan').onclick = () => { S.target = null; openCamera(); };
$('#home-import').onclick = () => pickGallery('home');
$('#file-gallery').onchange = (e) => onFiles(e.target, false);
$('#file-camera').onchange = (e) => onFiles(e.target, true);

$('#cam-close').onclick = closeCamera;
$('#cam-done').onclick = closeCamera;
$('#cam-shutter').onclick = shoot;
$('#cam-gallery').onclick = () => pickGallery('camera');
$('#cam-native').onclick = () => pickNative('camera');
$('#cam-torch').onclick = toggleTorch;
$('#cam-mode').onclick = (e) => {
  const v = !prefs.get('auto', false);
  prefs.set('auto', v);
  e.currentTarget.setAttribute('aria-pressed', String(v));
  e.currentTarget.textContent = v ? 'חיתוך אוטומטי' : 'חיתוך ידני';
  toast(v ? 'הגבולות ייחתכו אוטומטית, אפשר לתקן אחר כך' : 'אחרי כל צילום תוכלו לכוונן את הפינות');
};

$('#crop-cancel').onclick = () => crop.resolve?.(null);
$('#crop-ok').onclick = () => crop.resolve?.(crop.quad.map((p) => [...p]));
$('#crop-full').onclick = () => { crop.quad = FULL.map((p) => [...p]); drawCrop(); };
$('#crop-auto').onclick = () => {
  const q = detectOn(crop.img, crop.img.naturalWidth, crop.img.naturalHeight);
  if (q) { crop.quad = q; drawCrop(); } else toast('לא זוהו גבולות, אפשר לגרור את הפינות');
};
const stage = $('#crop-stage');
stage.addEventListener('pointerdown', onCropDown);
stage.addEventListener('pointermove', onCropMove);
stage.addEventListener('pointerup', onCropUp);
stage.addEventListener('pointercancel', onCropUp);
window.addEventListener('resize', () => { if (!$('#v-crop').hidden) layoutCrop(); });

$('#doc-back').onclick = async () => { await saveDocName(); renderHome(); };
$('#doc-name').addEventListener('change', saveDocName);
$('#doc-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
$('#doc-more').onclick = docMenu;
$('#doc-share').onclick = sharePdf;
$('#doc-add').onclick = async () => { await saveDocName(); openCamera(); };
$('#doc-import').onclick = async () => { await saveDocName(); pickGallery('doc'); };

$('#page-back').onclick = () => openDoc(S.doc.id);
$('#page-prev').onclick = () => openPage(S.pageIdx - 1);
$('#page-next').onclick = () => openPage(S.pageIdx + 1);
$('#page-rotate').onclick = () => updatePage((p) => { p.rotation = ((p.rotation || 0) + 90) % 360; });
$('#page-crop').onclick = recropPage;
$('#page-earlier').onclick = () => movePage(-1);
$('#page-later').onclick = () => movePage(1);
$('#page-delete').onclick = deletePage;
$('#page-share').onclick = sharePage;

// Swipe between pages (RTL: swipe right = next page).
let swipe = null;
$('#page-stage').addEventListener('pointerdown', (e) => { swipe = { x: e.clientX, y: e.clientY }; });
$('#page-stage').addEventListener('pointerup', (e) => {
  if (!swipe) return;
  const dx = e.clientX - swipe.x, dy = e.clientY - swipe.y;
  swipe = null;
  if (Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
  const next = S.pageIdx + (dx > 0 ? 1 : -1);
  if (next >= 0 && next < S.doc.pageIds.length) openPage(next);
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden && cam.stream) stopStream();
  else if (!document.hidden && !$('#v-camera').hidden && !cam.stream) startStream().catch(() => {});
});

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

renderHome().catch((e) => {
  console.error(e);
  toast('האחסון במכשיר לא זמין במצב הזה');
});

// Exposed for automated tests only.
window.__scan = { db, sleep };
