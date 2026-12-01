'use strict';
/* =====================================================================
   Prisma UI
   ===================================================================== */
const TOKEN = new URLSearchParams(location.search).get('token') || '';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

async function api(name, ...args) {
  const r = await fetch('/api/' + name, { method: 'POST', headers: { 'X-Prisma-Token': TOKEN, 'X-Prisma-Sync': '0', 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
  const j = await r.json();
  if (!j.ok) throw new Error(j.error || 'Fehler');
  return j.result;
}

let S = null;          // full state from backend
let FRAME = null;      // last frame
const BYTES = {};      // devKey -> Uint8Array
const UI = { page: 'scenes', cat: 'Alle', q: '', editId: null, layerId: null, tab: 'effect', fxCat: null };

const TYPE_LABEL = { motherboard: 'Mainboard', dram: 'Arbeitsspeicher', gpu: 'Grafikkarte', cooler: 'Kühler', ledstrip: 'LED-Streifen', keyboard: 'Tastatur', mouse: 'Maus', mousemat: 'Mauspad', headset: 'Headset', headset_stand: 'Headset-Ständer', gamepad: 'Controller', light: 'Licht', speaker: 'Lautsprecher', virtual: 'Virtuell', storage: 'Speicher', case: 'Gehäuse', microphone: 'Mikrofon', accessory: 'Zubehör', keypad: 'Keypad' };
const TYPE_ICON = t => ICONS[t] ? t : (t === 'mousemat' ? 'accessory' : t === 'headset_stand' ? 'headset' : t === 'case' ? 'cooler' : 'devices');
const DAYS = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];

/* ------------------------------------------------------------ toasts */
function toast(msg, err = false) {
  const t = document.createElement('div');
  t.className = 'toast' + (err ? ' err' : '');
  t.innerHTML = `<i></i><span>${esc(msg)}</span>`;
  $('#toasts').appendChild(t);
  setTimeout(() => { t.style.transition = '.3s'; t.style.opacity = 0; setTimeout(() => t.remove(), 300); }, 2600);
}
async function safe(fn, ok) {
  try { const r = await fn(); if (ok) toast(ok); return r; } catch (e) { toast(e.message, true); }
}

/* ------------------------------------------------------------ helpers */
const effect = id => S.effects.find(e => e.id === id);
const scene = id => S.scenes.find(s => s.id === id);
const device = key => S.devices.find(d => d.key === key);
const devName = d => (d.cfg && d.cfg.alias) || d.name;
function palColors(v) {
  if (Array.isArray(v)) return v;
  return (S.palettes[v] || S.palettes.rainbow).colors;
}
function hexLum(h) { const n = parseInt(h.slice(1), 16); return ((n >> 16) * .3 + ((n >> 8) & 255) * .59 + (n & 255) * .11) / 255; }
function sceneColors(sc) {
  const out = [];
  for (const ly of sc.layers || []) {
    const ef = effect(ly.effect); if (!ef) continue;
    for (const p of ef.params) {
      const v = ly.params[p.key];
      if (p.type === 'palette') out.push(...palColors(v));
      else if (p.type === 'color' && p.key !== 'bg') out.push(v);
    }
    if (ly.effect === 'rainbow') out.push('#ff0040', '#ffcc00', '#00ff80', '#0080ff', '#a000ff');
    if (ly.effect === 'white' || ly.effect === 'daylight') out.push('#ffd9a8', '#fff3e0');
    if (ly.effect === 'cpu') out.push('#00ff40', '#ffd000', '#ff0000');
  }
  const uniq = [...new Set(out.map(c => c.toLowerCase()))].filter(c => hexLum(c) > .06);
  return uniq.length ? uniq.slice(0, 6) : ['#1a1a24', '#0d0d14'];
}
function gradCss(cols, dir = '120deg') { return cols.length === 1 ? cols[0] : `linear-gradient(${dir}, ${cols.join(', ')})`; }
function targetLabel(t) {
  t = t || { type: 'all' };
  if (t.type === 'all') return ['all', 'Alle Geräte'];
  if (t.type === 'fans') return ['fan', 'Alle Lüfter'];
  if (t.type === 'devtype') return [TYPE_ICON(t.dtype), 'Alle: ' + (TYPE_LABEL[t.dtype] || t.dtype)];
  const d = device(t.key);
  if (t.type === 'device') return [d ? TYPE_ICON(d.type) : 'devices', d ? devName(d) : 'Gerät nicht verbunden'];
  if (t.type === 'zone') { const z = d && d.zones[t.zone]; return ['ledstrip', d ? `${devName(d)} · ${z ? z.name : 'Zone ' + t.zone}` : 'Zone nicht verbunden']; }
  return ['all', '?'];
}

/* ===================================================================
   LIVE RIG RENDERING
   =================================================================== */
let spin = 0;
function zoneOffset(dev, zi) { let o = 0; for (let i = 0; i < zi; i++) o += dev.zones[i].leds; return o; }
// out-of-range reads (LED count just changed, frame not yet updated) give black instead of NaN
function rgbAt(bytes, i) { return bytes ? [bytes[i * 3] | 0, bytes[i * 3 + 1] | 0, bytes[i * 3 + 2] | 0] : [0, 0, 0]; }
const css = c => `rgb(${c[0] | 0},${c[1] | 0},${c[2] | 0})`;
const lum = c => (c[0] * .3 + c[1] * .59 + c[2] * .11) / 255;

function visualFor(dev, compact) {
  // returns html snippet with canvases describing how to draw this device
  const size = compact ? .78 : 1;
  if (dev.cfg.control && dev.cfg.control.startsWith('hw:')) return `<div class="hwmode">Hardware-Effekt: ${esc(dev.cfg.control.slice(3))}</div>`;
  if (dev.type === 'mouse') return `<canvas data-viz="mouse" data-dev="${esc(dev.key)}" data-w="${Math.round(74 * size)}" data-h="${Math.round(118 * size)}"></canvas>`;
  if (dev.leds <= 1 || (dev.type === 'accessory' && dev.leds <= 2)) return `<canvas data-viz="puck" data-dev="${esc(dev.key)}" data-w="${Math.round(110 * size)}" data-h="${Math.round(60 * size)}"></canvas>`;
  return dev.zones.map(z => {
    const zc = dev.cfg.zones[z.index] || {};
    if (z.leds <= 0) return '';
    let kind = zc.layout || 'strip', w, h;
    if (dev.type === 'dram') { kind = 'stick'; w = 30 * size; h = 150 * size; }
    else if (kind === 'fans') { const f = Math.max(1, Math.min(zc.fans || 1, z.leds)); const s = 104 * size; w = f * s + (f - 1) * 10; h = s; }
    else if (z.kind === 'matrix' && z.rows > 0 && z.cols > 0) { kind = 'matrix'; const cell = clamp(Math.floor(300 / z.cols), 9, 22) * size; w = z.cols * cell; h = z.rows * cell; }
    else if (kind === 'single' || z.leds === 1) { kind = 'single'; w = 46 * size; h = 46 * size; }
    else { w = clamp(z.leds * 13, 80, 460) * size; h = 26 * size; }
    return `<div class="z"><canvas data-viz="${kind}" data-dev="${esc(dev.key)}" data-zone="${z.index}" data-w="${Math.round(w)}" data-h="${Math.round(h)}"></canvas><small>${esc(z.name)}</small></div>`;
  }).join('');
}
function rigHtml(compact = false, filterKey = null) {
  if (!S.devices.length) return `<div class="empty">${icon('devices')}<div>Keine Geräte gefunden</div></div>`;
  const devs = filterKey ? S.devices.filter(d => d.key === filterKey) : S.devices;
  return `<div class="rig ${compact ? 'compact' : ''}">${devs.map(d => `<div class="dv"><div class="zones">${visualFor(d, compact)}</div><div class="name">${esc(devName(d))}</div></div>`).join('')}</div>`;
}
function setupCanvases(root = document) {
  const dpr = window.devicePixelRatio || 1;
  for (const c of $$('canvas[data-viz]', root)) {
    if (c._ready || c.dataset.viz === 'spatial') continue;
    const w = +c.dataset.w, h = +c.dataset.h;
    c.width = w * dpr; c.height = h * dpr; c.style.width = w + 'px'; c.style.height = h + 'px';
    c._ctx = c.getContext('2d'); c._ctx.scale(dpr, dpr); c._w = w; c._h = h; c._ready = true;
  }
}
function drawAll() {
  for (const c of $$('canvas[data-viz="spatial"]')) drawSpatial(c);
  for (const c of $$('canvas[data-paint-dev]')) drawPaint(c);
  drawAudioViz();
  for (const c of $$('canvas[data-viz]')) {
    if (!c._ready) continue;
    const dev = device(c.dataset.dev); if (!dev) continue;
    const bytes = DISP[dev.key] || BYTES[dev.key];
    const ctx = c._ctx; ctx.clearRect(0, 0, c._w, c._h);
    const kind = c.dataset.viz;
    if (kind === 'mouse') drawMouse(ctx, c._w, c._h, dev, bytes);
    else if (kind === 'puck') drawPuck(ctx, c._w, c._h, dev, bytes);
    else {
      const zi = +c.dataset.zone, z = dev.zones[zi]; if (!z) continue;
      const off = zoneOffset(dev, zi), cols = [];
      for (let i = 0; i < z.leds; i++) cols.push(rgbAt(bytes, off + i));
      const zc = dev.cfg.zones[zi] || {};
      if (kind === 'matrix') drawMatrix(ctx, c._w, c._h, z, cols);
      else if (kind === 'fans') drawFans(ctx, c._w, c._h, cols, Math.max(1, Math.min(zc.fans || 1, z.leds)));
      else if (kind === 'stick') drawStick(ctx, c._w, c._h, cols);
      else if (kind === 'single') drawSingle(ctx, c._w, c._h, cols[0]);
      else drawStrip(ctx, c._w, c._h, cols);
    }
  }
}
function rr(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); }
function avg(cols) { if (!cols.length) return [0, 0, 0]; const a = [0, 0, 0]; for (const c of cols) { a[0] += c[0]; a[1] += c[1]; a[2] += c[2]; } return a.map(v => Math.round(v / cols.length)); }

function drawFans(ctx, W, H, cols, fans) {
  const n = cols.length, per = n / fans, s = H, gap = 10;
  for (let f = 0; f < fans; f++) {
    const x0 = f * (s + gap), cx = x0 + s / 2, cy = s / 2, R = s * .39;
    const seg = cols.slice(Math.round(f * per), Math.round((f + 1) * per));
    const a = avg(seg);
    // housing
    rr(ctx, x0 + 1, 1, s - 2, s - 2, s * .16); ctx.fillStyle = '#0a0a11'; ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,.06)'; ctx.lineWidth = 1; ctx.stroke();
    for (const [mx, my] of [[.1, .1], [.9, .1], [.1, .9], [.9, .9]]) { ctx.beginPath(); ctx.arc(x0 + s * mx, s * my, s * .028, 0, 7); ctx.fillStyle = '#1b1b26'; ctx.fill(); }
    // inner glow
    const g = ctx.createRadialGradient(cx, cy, R * .2, cx, cy, R * 1.25);
    g.addColorStop(0, `rgba(${a[0]},${a[1]},${a[2]},.30)`); g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(cx, cy, R * 1.25, 0, 7); ctx.fill();
    // blades
    ctx.save(); ctx.translate(cx, cy); ctx.rotate(spin * (f % 2 ? 1 : 1));
    for (let b = 0; b < 7; b++) {
      ctx.rotate(Math.PI * 2 / 7);
      ctx.beginPath(); ctx.moveTo(R * .22, 0);
      ctx.quadraticCurveTo(R * .55, -R * .32, R * .86, -R * .12);
      ctx.quadraticCurveTo(R * .6, R * .02, R * .22, R * .12);
      ctx.fillStyle = `rgba(${a[0]},${a[1]},${a[2]},.10)`; ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,.07)'; ctx.lineWidth = 1; ctx.stroke();
    }
    ctx.restore();
    // LED ring
    const m = seg.length || 1, step = Math.PI * 2 / m;
    ctx.lineCap = 'round';
    for (let i = 0; i < seg.length; i++) {
      const c = seg[i], ang = -Math.PI / 2 + i * step;
      ctx.beginPath(); ctx.arc(cx, cy, R, ang + .04, ang + step - .04);
      ctx.strokeStyle = css(c); ctx.lineWidth = s * .065;
      ctx.shadowColor = css(c); ctx.shadowBlur = lum(c) > .02 ? s * .14 : 0;
      ctx.stroke();
    }
    ctx.shadowBlur = 0;
    ctx.beginPath(); ctx.arc(cx, cy, R * .2, 0, 7); ctx.fillStyle = '#101018'; ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,.08)'; ctx.stroke();
    ctx.beginPath(); ctx.arc(cx, cy, R * .07, 0, 7); ctx.fillStyle = css(a); ctx.fill();
  }
}
function drawMatrix(ctx, W, H, z, cols) {
  const cw = W / z.cols, ch = H / z.rows;
  rr(ctx, 0, 0, W, H, 6); ctx.fillStyle = '#0a0a11'; ctx.fill();
  z.matrix_map.forEach((row, r) => row.forEach((idx, c) => {
    if (idx === null || idx === undefined) return;
    const col = cols[idx] || [0, 0, 0];
    ctx.fillStyle = css(col); ctx.shadowColor = css(col); ctx.shadowBlur = lum(col) > .03 ? 6 : 0;
    rr(ctx, c * cw + 1.5, r * ch + 1.5, cw - 3, ch - 3, Math.min(3, cw / 4)); ctx.fill();
  }));
  ctx.shadowBlur = 0;
}
function drawStrip(ctx, W, H, cols) {
  const n = cols.length, gap = n > 40 ? 1 : 3, w = (W - 8 - gap * (n - 1)) / n;
  rr(ctx, 0, 2, W, H - 4, 8); ctx.fillStyle = '#0a0a11'; ctx.fill(); ctx.strokeStyle = 'rgba(255,255,255,.06)'; ctx.stroke();
  for (let i = 0; i < n; i++) {
    const c = cols[i]; ctx.fillStyle = css(c); ctx.shadowColor = css(c); ctx.shadowBlur = lum(c) > .02 ? 12 : 0;
    rr(ctx, 4 + i * (w + gap), H * .3, Math.max(1, w), H * .4, Math.min(4, w / 2)); ctx.fill();
  }
  ctx.shadowBlur = 0;
}
function drawStick(ctx, W, H, cols) {
  rr(ctx, 1, 1, W - 2, H - 2, 5);
  const g = ctx.createLinearGradient(0, 0, W, 0); g.addColorStop(0, '#16161f'); g.addColorStop(.5, '#22222e'); g.addColorStop(1, '#16161f');
  ctx.fillStyle = g; ctx.fill(); ctx.strokeStyle = 'rgba(255,255,255,.08)'; ctx.stroke();
  const n = cols.length, top = 8, bh = H * .62, h = bh / n;
  for (let i = 0; i < n; i++) {
    const c = cols[i]; ctx.fillStyle = css(c); ctx.shadowColor = css(c); ctx.shadowBlur = lum(c) > .02 ? 12 : 0;
    rr(ctx, W * .2, top + i * h + .5, W * .6, Math.max(1, h - 1.2), 2); ctx.fill();
  }
  ctx.shadowBlur = 0;
  ctx.fillStyle = 'rgba(255,255,255,.05)';
  for (let i = 0; i < 6; i++) { ctx.fillRect(W * .25, top + bh + 10 + i * 9, W * .5, 3); }
  ctx.fillStyle = '#b08a3c'; for (let i = 0; i < 8; i++) ctx.fillRect(3 + i * (W - 6) / 8, H - 6, (W - 6) / 8 - 1.5, 4);
}
function drawSingle(ctx, W, H, c) {
  const r = Math.min(W, H) / 2 - 6;
  ctx.beginPath(); ctx.arc(W / 2, H / 2, r + 4, 0, 7); ctx.fillStyle = '#0a0a11'; ctx.fill(); ctx.strokeStyle = 'rgba(255,255,255,.08)'; ctx.stroke();
  ctx.beginPath(); ctx.arc(W / 2, H / 2, r * .7, 0, 7); ctx.fillStyle = css(c); ctx.shadowColor = css(c); ctx.shadowBlur = lum(c) > .02 ? 20 : 0; ctx.fill(); ctx.shadowBlur = 0;
}
function drawMouse(ctx, W, H, dev, bytes) {
  const cx = W / 2;
  const zcol = name => { const zi = dev.zones.findIndex(z => z.name.toLowerCase().includes(name)); return zi < 0 ? null : rgbAt(bytes, zoneOffset(dev, zi)); };
  const all = []; for (let i = 0; i < dev.leds; i++) all.push(rgbAt(bytes, i));
  const a = avg(all);
  const under = dev.zones.find(z => !/logo|scroll|wheel|rad/i.test(z.name));
  const uc = under ? rgbAt(bytes, zoneOffset(dev, dev.zones.indexOf(under))) : null;
  if (uc) { ctx.shadowColor = css(uc); ctx.shadowBlur = 24; }
  ctx.beginPath(); ctx.ellipse(cx, H * .52, W * .4, H * .45, 0, 0, 7); ctx.fillStyle = '#0d0d15'; ctx.fill(); ctx.shadowBlur = 0;
  ctx.strokeStyle = `rgba(${a[0]},${a[1]},${a[2]},.35)`; ctx.lineWidth = 1.2; ctx.stroke();
  ctx.beginPath(); ctx.moveTo(cx, H * .08); ctx.lineTo(cx, H * .36); ctx.strokeStyle = 'rgba(255,255,255,.08)'; ctx.stroke();
  const sc = zcol('scroll') || zcol('wheel') || zcol('rad');
  if (sc) { rr(ctx, cx - 4, H * .17, 8, H * .14, 4); ctx.fillStyle = css(sc); ctx.shadowColor = css(sc); ctx.shadowBlur = 14; ctx.fill(); ctx.shadowBlur = 0; }
  const lc = zcol('logo') || (dev.zones.length ? rgbAt(bytes, 0) : null);
  if (lc) {
    ctx.save(); ctx.translate(cx, H * .7); ctx.fillStyle = css(lc); ctx.shadowColor = css(lc); ctx.shadowBlur = 18;
    ctx.beginPath(); for (let i = 0; i < 3; i++) { const an = i * 2.094 - 1.57; ctx.moveTo(0, 0); ctx.arc(0, 0, W * .12, an - .45, an + .45); }
    ctx.fill(); ctx.restore(); ctx.shadowBlur = 0;
  }
}
function drawPuck(ctx, W, H, dev, bytes) {
  const all = []; for (let i = 0; i < dev.leds; i++) all.push(rgbAt(bytes, i));
  const c = avg(all);
  ctx.beginPath(); ctx.ellipse(W / 2, H * .62, W * .44, H * .28, 0, 0, 7); ctx.fillStyle = css(c); ctx.shadowColor = css(c); ctx.shadowBlur = lum(c) > .02 ? 26 : 0; ctx.fill(); ctx.shadowBlur = 0;
  ctx.beginPath(); ctx.ellipse(W / 2, H * .5, W * .42, H * .3, 0, 0, 7); ctx.fillStyle = '#101018'; ctx.fill(); ctx.strokeStyle = 'rgba(255,255,255,.08)'; ctx.stroke();
  ctx.beginPath(); ctx.ellipse(W / 2, H * .46, W * .24, H * .13, 0, 0, 7); ctx.strokeStyle = 'rgba(255,255,255,.06)'; ctx.stroke();
}

/* ------------------------------------------------------------ frame loop */
let lastAmb = 0, polling = false, refreshing = false;
async function handleFrame(f) {
  FRAME = f;
  for (const [k, hex] of Object.entries(f.devices || {})) {
    if (!hex) { BYTES[k] = null; continue; }
    let a = BYTES[k]; if (!a || a.length !== hex.length / 2) a = BYTES[k] = new Uint8Array(hex.length / 2);
    for (let i = 0; i < a.length; i++) a[i] = parseInt(hex.substr(i * 2, 2), 16);
  }
  if (S && f.dv !== S.backend.version && !refreshing) {
    refreshing = true;
    try { await refresh(); if (!['settings', 'schedule'].includes(UI.page) && !UI.dragging) renderPage(); } finally { refreshing = false; }
  }
  if (S && f.adv !== undefined && f.adv !== UI.adv) { UI.adv = f.adv; reloadAudioDevices(); }
  updateChrome();
}
// The loopback device list is read in the background after startup and on rescan; when its
// version changes, reload it and update every device selector in place.
async function reloadAudioDevices(rescan = false) {
  try {
    S.audio_devices = await api('audio_devices', rescan);
    for (const sel of $$('[data-audiodev]')) {
      if (document.activeElement === sel) continue;  // do not close an open dropdown
      const tmp = document.createElement('div'); tmp.innerHTML = audioSelectHtml();
      sel.innerHTML = tmp.firstElementChild.innerHTML; sel.value = S.settings.audio_device || '';
    }
  } catch (e) { /* keep the old list */ }
}
// fallback transport: HTTP polling (only while the WebSocket is unavailable)
async function poll() {
  if (polling || WS.open) return; polling = true;
  try { await handleFrame(await api('frame')); } catch (e) { /* backend restarting */ }
  polling = false;
  if (!WS.open) setTimeout(poll, document.hidden ? 500 : 33);
}
/* ------------------------------------------------------------ WebSocket live stream */
const WS = { open: false, sock: null, retry: 0 };
function setWsStatus(state) {
  const el = $('#wsStatus'); if (!el) return;
  el.dataset.state = state;
  el.classList.toggle('ok', state === 'live');
  $('.txt', el).textContent = state === 'live' ? 'Live' : state === 'poll' ? 'HTTP' : state === 'offline' ? 'Getrennt' : 'Verbinde …';
  el.title = state === 'live' ? 'Live-Verbindung (WebSocket)' : state === 'poll' ? 'WebSocket nicht verfügbar – Abfrage per HTTP'
    : state === 'offline' ? 'Prisma-Dienst nicht erreichbar – klicken zum Neu laden' : 'Verbindung wird aufgebaut';
}
document.addEventListener('click', e => { if (e.target.closest('#wsStatus') && WS.sock === null && $('#wsStatus').dataset.state === 'offline') location.reload(); });
function connectWs() {
  if (!S || !S.ws_port) { setWsStatus('poll'); poll(); return; }
  let sock;
  try { sock = new WebSocket(`ws://127.0.0.1:${S.ws_port}/?token=${encodeURIComponent(TOKEN)}`); } catch (e) { setWsStatus('poll'); poll(); return; }
  WS.sock = sock; window.__prismaWs = sock;
  sock.onopen = () => { WS.open = true; WS.retry = 0; setWsStatus('live'); };
  sock.onmessage = ev => { try { handleFrame(JSON.parse(ev.data)); } catch (e) { /* ignore malformed frame */ } };
  sock.onclose = ev => {
    const was = WS.open; WS.open = false; WS.sock = null;
    if (was && ev.wasClean) { setWsStatus('connecting'); setTimeout(connectWs, 150); return; }  // orderly close: reconnect
    // abnormal close: the Prisma process ended (quit, update restart). Its port + token are gone for good,
    // so retrying would only spam failed requests – wait for the user to reconnect/reload instead.
    setWsStatus('offline');
  };
  sock.onerror = () => { /* onclose handles reconnect */ };
}
// keep loopback audio capture running while the visualizer is on screen
setInterval(() => { if (WS.open && $('[data-testid="audio-visualizer"]')) try { WS.sock.send('viz'); } catch (e) { } }, 2000);
// displayed colours glide towards the latest frame every animation frame -> fluid preview at screen refresh rate
const DISP = {};
let lastRaf = 0;
function glide(t) {
  const k = 1 - Math.pow(0.001, Math.min(0.1, (t - lastRaf) / 1000) * 6);  // ~60% per 16ms frame
  lastRaf = t;
  for (const key in BYTES) {
    const b = BYTES[key];
    if (!b) { DISP[key] = null; continue; }
    let d = DISP[key];
    if (!d || d.length !== b.length) { DISP[key] = Float32Array.from(b); continue; }
    for (let i = 0; i < b.length; i++) d[i] += (b[i] - d[i]) * k;
  }
}
function raf(t) {
  if (document.hidden) { requestAnimationFrame(raf); return; }
  glide(t);
  spin = (t / 1000) * 1.4;
  if (S) drawAll();
  if (t - lastAmb > 400) { lastAmb = t; ambient(); updateSwatches(); }
  requestAnimationFrame(raf);
}
// room light: three live LED colours (--amb1..3) that the backdrop, the preview stages and the logo
// pick up. Eased towards each new sample so fast effects do not make the UI flicker.
const AMB = [null, null, null];
function ambient() {
  const all = [];
  for (const k in BYTES) { const b = BYTES[k]; if (!b) continue; for (let i = 0; i < b.length; i += 3) all.push([b[i], b[i + 1], b[i + 2]]); }
  if (!all.length) return;
  const third = Math.ceil(all.length / 3), root = document.documentElement.style;
  for (let k = 0; k < 3; k++) {
    const part = all.slice(k * third, (k + 1) * third); if (!part.length) continue;
    const a = avg(part), m = Math.max(...a, 1), boost = m < 30 ? 0 : 255 / m;
    const target = a.map(v => v * boost * .9);
    const cur = AMB[k] = AMB[k] ? AMB[k].map((v, i) => v + (target[i] - v) * .45) : target;
    root.setProperty('--amb' + (k + 1), `rgb(${cur.map(Math.round).join(',')})`);
  }
}
function updateChrome() {
  if (!FRAME) return;
  const st = $('#status');
  st.classList.toggle('ok', !FRAME.demo);
  $('.txt', st).textContent = FRAME.demo ? 'Demo-Modus' : FRAME.status.replace('Verbunden mit OpenRGB · ', 'OpenRGB · ');
  st.title = FRAME.status;
  // the stream is the source of truth – except right after a local click (avoid flicker from in-flight frames)
  if (Date.now() - (UI.powerT || 0) > 600 && S.settings.power !== FRAME.power) { S.settings.power = !!FRAME.power; renderMaster(); }
  const power = S.settings.power;
  document.body.classList.toggle('off', !power);
  const pw = $('#pw'); if (pw) pw.classList.toggle('on', !!power);
  const m = $('#perfInfo'); if (m) m.textContent = `${Math.round(FRAME.fps)} FPS · ${FRAME.ms} ms pro Bild · CPU ${Math.round(FRAME.cpu * 100)} %`;
  const fl = $('#fpsLbl'); if (fl) fl.textContent = `${Math.round(FRAME.fps)} FPS · ${FRAME.ms} ms`;
  const tel = $('#telemetry'); if (tel) tel.innerHTML = telemetryHtml();
  if (FRAME.ambilight && S.settings.ambilight && Date.now() - (UI.ambT || 0) > 800 && FRAME.ambilight.enabled !== S.settings.ambilight.enabled) {
    S.settings.ambilight.enabled = FRAME.ambilight.enabled;
    for (const t of $$('[data-testid="ambilight-toggle"]')) t.checked = FRAME.ambilight.enabled;
  }
  if (FRAME.scene !== S.settings.active_scene && !UI.dragging && Date.now() - (UI.sceneT || 0) > 900) {
    if (FRAME.scene && !scene(FRAME.scene)) {  // created elsewhere (API, import, second window): load it first
      if (!UI.sceneRefresh) UI.sceneRefresh = refresh().then(() => { if (UI.page === 'scenes' || UI.page === 'studio') renderPage(); }).catch(() => {}).finally(() => { UI.sceneRefresh = null; });
    } else {
      S.settings.active_scene = FRAME.scene; if (UI.page === 'scenes' || UI.page === 'studio') renderPage();
    }
  }
}

/* ===================================================================
   SHELL
   =================================================================== */
const PAGES = [['scenes', 'Szenen', 'scenes'], ['studio', 'Studio', 'studio'], ['devices', 'Geräte', 'devices'], ['schedule', 'Automatik', 'schedule'], ['settings', 'Einstellungen', 'settings']];
function renderNav() {
  $('#nav').innerHTML = PAGES.map(([id, label, ic]) => {
    const count = id === 'scenes' ? S.scenes.length : id === 'devices' ? S.devices.length : id === 'schedule' ? (S.schedule.length || '') : '';
    return `<button data-go="${id}" data-testid="nav-${id}" class="${UI.page === id ? 'on' : ''}">${icon(ic)}<span>${label}</span>${count !== '' ? `<span class="count">${count}</span>` : ''}</button>`;
  }).join('');
}
function renderQuick() {
  // sidebar device list (iCUE-style) with a live colour swatch per device
  $('#quick').innerHTML = S.devices.map(d => `<button data-godev="${esc(d.key)}" class="${d.cfg.enabled === false ? 'off' : ''}" title="${esc(devName(d))}">
      ${icon(TYPE_ICON(d.type))}<span class="nm">${esc(devName(d))}</span><span class="sw" data-sw="${esc(d.key)}"></span></button>`).join('')
    || '<div class="dim" style="padding:4px 12px;font-size:12px">Keine Geräte</div>';
}
function updateSwatches() {
  for (const el of $$('[data-sw]')) {
    const b = DISP[el.dataset.sw] || BYTES[el.dataset.sw];
    if (!b || !b.length) { el.style.background = '#2a2a30'; continue; }
    let r = 0, g = 0, bl = 0, n = b.length / 3;
    for (let i = 0; i < b.length; i += 3) { r += b[i]; g += b[i + 1]; bl += b[i + 2]; }
    el.style.background = `rgb(${r / n | 0},${g / n | 0},${bl / n | 0})`;
  }
}
function renderMaster() {
  const s = S.settings;
  $('#master').innerHTML = `
    <div class="row between"><div><div class="lbl">Beleuchtung</div><div class="val">${s.power ? 'An' : 'Aus'}</div></div>
      <button class="power ${s.power ? 'on' : ''}" id="pw" title="Licht an/aus">${icon('power')}</button></div>
    <div><div class="row between"><span class="lbl">Gesamthelligkeit</span><span class="val" id="mval">${s.master}%</span></div>
      <div class="range grad"><input type="range" min="0" max="100" value="${s.master}" id="masterR" style="--p:${s.master}%"></div></div>`;
}
function go(page) { UI.page = page; renderNav(); renderPage(); $('#main').scrollTop = 0; }

async function refresh() {
  S = await api('state');
  renderNav(); renderQuick(); renderMaster();
}
function renderPage() {
  const m = $('#main');
  const fn = { scenes: pageScenes, studio: pageStudio, devices: pageDevices, schedule: pageSchedule, settings: pageSettings }[UI.page];
  const enter = UI.lastPage !== UI.page; UI.lastPage = UI.page;
  const top = m.scrollTop;
  m.innerHTML = `<div class="page ${enter ? 'enter' : ''}">${fn()}</div>`;
  if (!enter) m.scrollTop = top;
  setupCanvases(m);
  afterRender();
}
let afterHooks = [];
function afterRender() { const h = afterHooks; afterHooks = []; h.forEach(f => f()); }

/* ===================================================================
   PAGE: SCENES
   =================================================================== */
function pageScenes() {
  const act = scene(S.settings.active_scene) || S.scenes[0];
  const ORDER = ['Gaming', 'Bunt', 'Natur', 'Entspannt', 'Musik', 'Praktisch', 'Eigene'];
  const present = new Set(S.scenes.map(s => s.category || 'Eigene'));
  const cats = ['Alle', 'Favoriten', ...ORDER.filter(c => present.has(c)), ...[...present].filter(c => !ORDER.includes(c))];
  const q = UI.q.toLowerCase();
  const list = S.scenes.filter(s => (UI.cat === 'Alle' || (UI.cat === 'Favoriten' ? S.favorites.includes(s.id) : (s.category || 'Eigene') === UI.cat))
    && (!q || s.name.toLowerCase().includes(q) || (s.desc || '').toLowerCase().includes(q)));
  const cols = act ? sceneColors(act) : [];
  const fav = act ? S.favorites.includes(act.id) : false;
  return `
  <div class="page-head"><div><h1>Szenen</h1><p>${S.scenes.length} Lichtstimmungen für alle Geräte</p></div><div class="grow"></div>
    <button class="btn" data-act="import">${icon('upload')} Importieren</button>
    <button class="btn primary" data-act="new-scene">${icon('plus')} Neue Szene</button></div>
  <div class="hero">
    <div class="card stage"><div class="row between"><span class="live-badge"><i></i> Live-Vorschau</span><span class="dim" style="font-size:12px">${S.devices.length} Geräte · ${S.devices.reduce((a, d) => a + d.leds, 0)} LEDs</span></div>${rigHtml(false)}</div>
    <div class="card info">${act ? `
      <h2>${esc(act.name)}</h2>
      <div class="sub">${esc(act.category || 'Eigene')} · ${act.layers.length} ${act.layers.length === 1 ? 'Ebene' : 'Ebenen'}</div>
      <p>${esc(act.desc || 'Eigene Szene')}</p>
      <div class="palette-bar" style="background:${gradCss(cols, '90deg')};height:8px;border-radius:4px"></div>
      <div class="layers">${act.layers.slice(0, 5).map(heroLayer).join('')}${act.layers.length > 5 ? `<div class="dim">+ ${act.layers.length - 5} weitere</div>` : ''}</div>
      ${relatedHtml(act)}
      <div class="actions">
        <button class="btn primary" data-edit="${act.id}">${icon('edit')} Bearbeiten</button>
        <button class="btn" data-dup="${act.id}">${icon('copy')} Duplizieren</button>
        <button class="btn icon fav-btn ${fav ? 'on' : ''}" data-fav="${act.id}" title="${fav ? 'Aus den Favoriten entfernen' : 'Zu den Favoriten'}" aria-pressed="${fav}">${icon('star')}</button>
      </div>` : ''}</div>
  </div>
  <div class="filters">${cats.map(c => `<button class="chip ${UI.cat === c ? 'on' : ''}" data-cat="${esc(c)}">${esc(c)}</button>`).join('')}
    <div class="grow"></div><label class="search">${icon('search')}<input id="q" placeholder="Szene suchen …" value="${esc(UI.q)}"></label></div>
  <div class="scene-grid">${list.map(sceneCard).join('')}
    ${q ? (list.length ? '' : '<p class="dim">Keine Szene gefunden.</p>') : `<div class="scene new" data-act="new-scene" tabindex="0" role="button"><div>${icon('plus')}Neue Szene</div></div>`}</div>`;
}
// quick picks next to the live preview: other scenes of the same category (else favourites)
function relatedHtml(act) {
  const cat = act.category || 'Eigene';
  let list = S.scenes.filter(s => s.id !== act.id && (s.category || 'Eigene') === cat), title = `Mehr aus ${cat}`;
  if (!list.length) { list = S.scenes.filter(s => s.id !== act.id && S.favorites.includes(s.id)); title = 'Favoriten'; }
  if (!list.length) return '';
  return `<div class="related"><span class="lbl">${esc(title)}</span>${list.slice(0, 4).map(s =>
    `<button class="mini" data-scene="${s.id}" title="${esc(s.name)} aktivieren"><i style="background:${gradCss(sceneColors(s), '135deg')}"></i><span>${esc(s.name)}</span></button>`).join('')}</div>`;
}
// one row of the scene header's layer list: what the active scene is made of
function heroLayer(l) {
  const ef = effect(l.effect) || { name: l.effect, icon: 'circle' };
  const [, lbl] = targetLabel(l.target);
  const cols = sceneColors({ layers: [l] });
  return `<div class="${l.enabled === false ? 'off' : ''}"><span class="ic" style="background:${gradCss(cols.slice(0, 3), '135deg')}">${icon(ef.icon)}</span><b>${esc(ef.name)}</b><span>${esc(lbl)}</span></div>`;
}
function sceneCard(sc) {
  const cols = sceneColors(sc), on = S.settings.active_scene === sc.id, fav = S.favorites.includes(sc.id);
  const dur = 6 + (sc.id.length % 5) * 1.7;
  return `<div class="scene ${on ? 'on' : ''}" data-scene="${sc.id}" tabindex="0" role="button" aria-pressed="${on}" aria-label="Szene ${esc(sc.name)}" style="--g:${gradCss([...cols, cols[0]])};--glow:${cols[0]}88;--dur:${dur}s">
    <div class="bg"></div><span class="playing"><span class="eq"><i></i><i></i><i></i></span> AKTIV</span>
    <button class="fav ${fav ? 'on' : ''}" data-fav="${sc.id}" title="Favorit">${icon('star')}</button>
    <div class="meta2"><h3>${esc(sc.name)}</h3><span>${esc(sc.category || 'Eigene')} · ${sc.layers.length} ${sc.layers.length === 1 ? 'Ebene' : 'Ebenen'}</span></div></div>`;
}

/* ===================================================================
   PAGE: STUDIO
   =================================================================== */
// The Studio always edits the active scene. The active scene is authoritative (it may be changed by
// the API, hotkeys or automation); only an explicit choice here (edit / duplicate / new / picker)
// activates another scene, flagged by UI.editPending.
function editScene() {
  const sc = (UI.editPending && scene(UI.editId)) || scene(S.settings.active_scene) || scene(UI.editId) || S.scenes[0];
  if (sc) UI.editId = sc.id;
  return sc;
}
async function editAndActivate(id) {
  UI.editId = id; UI.editPending = true; UI.layerId = null;
  if (S.settings.active_scene !== id && scene(id)) {
    S.settings.active_scene = id; UI.sceneT = Date.now();
    try { await api('set_scene', id); } catch (e) { toast(e.message, true); }
  }
}
// While a scene is being created/duplicated the Studio shows a placeholder, so nothing typed or
// clicked in that moment can land on the previously shown scene.
async function createScene(fn, msg) {
  UI.creating = true; UI.tab = 'effect'; UI.sceneT = Date.now();
  if (UI.page === 'studio') renderPage();
  try {
    const s = await fn();
    await refresh();
    await editAndActivate(s.id);
    if (msg) toast(msg);
  } catch (e) { toast(e.message, true); }
  finally { UI.creating = false; }
  return go('studio');
}
function pageStudio() {
  if (UI.creating) return `<div class="empty">Szene wird angelegt …</div>`;
  const sc = editScene();
  if (!sc) return `<div class="empty">Keine Szene vorhanden.</div>`;
  if (UI.editPending) {
    UI.editPending = false;
    if (S.settings.active_scene !== sc.id) { api('set_scene', sc.id); S.settings.active_scene = sc.id; UI.sceneT = Date.now(); }
  }
  trackScene(sc);
  let ly = sc.layers.find(l => l.id === UI.layerId) || sc.layers[0];
  UI.layerId = ly ? ly.id : null;
  const h = hist(sc.id);
  return `
  <div class="page-head"><div><h1>Studio</h1><p>Baue deine eigene Szene aus Ebenen – alles wirkt sofort live.</p></div><div class="grow"></div>
    <div class="row hist">
      <button class="btn icon ${h.undo.length ? '' : 'idle'}" data-testid="undo-btn" data-act="undo" title="Rückgängig (Strg+Z)">${icon('undo')}</button>
      <button class="btn icon ${h.redo.length ? '' : 'idle'}" data-testid="redo-btn" data-act="redo" title="Wiederholen (Strg+Y)">${icon('redo')}</button></div>
    <select id="scenePick" style="min-width:200px">${S.scenes.map(s => `<option value="${s.id}" ${s.id === sc.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select>
    <button class="btn primary" data-act="new-scene">${icon('plus')} Neue Szene</button>
  </div>
  <div class="studio">
    <div class="col">
      <div class="card panel scene-title">
        <input type="text" id="scName" value="${esc(sc.name)}" maxlength="40">
        <textarea id="scDesc" rows="2" placeholder="Beschreibung …">${esc(sc.desc || '')}</textarea>
        <div class="row" style="margin-top:8px"><span class="dim" style="font-size:12px">Kategorie</span><input type="text" id="scCat" list="catList" value="${esc(sc.category || 'Eigene')}" style="flex:1;padding:5px 9px">
          <datalist id="catList">${[...new Set(S.scenes.map(s => s.category || 'Eigene'))].map(c => `<option value="${esc(c)}">`).join('')}</datalist></div>
      </div>
      <div class="card panel">
        <h4><span class="row" style="gap:8px">Ebenen <span class="info-dot" title="Ebenen werden von oben nach unten übereinander gemischt (Mischmodus + Deckkraft). Ziehen zum Umsortieren.">i</span></span><button class="btn sm" data-act="add-layer">${icon('plus')} Ebene</button></h4>
        <div class="layer-list" data-testid="layer-list">${sc.layers.map(l => layerItem(l)).join('') || '<div class="dim">Noch keine Ebene.</div>'}</div>
        <span class="hint">Ziehen zum Umsortieren – untere Ebenen liegen oben.</span>
      </div>
      <div class="card panel"><div class="row wrap">
        <button class="btn sm" data-dup="${sc.id}">${icon('copy')} Duplizieren</button>
        <button class="btn sm" data-act="export">${icon('download')} Exportieren</button>
        <button class="btn sm danger" data-act="del-scene">${icon('trash')} Löschen</button></div></div>
    </div>
    <div class="col center">
      <div class="card preview-stage">
        <div class="row between"><span class="live-badge"><i></i> Live · 2D-Canvas</span><span class="dim mono" style="font-size:12px" id="fpsLbl" data-testid="fps-label">${FRAME ? Math.round(FRAME.fps) + ' FPS' : '0 FPS'}</span></div>
        ${spatialHtml()}
        <span class="hint">Geräte ziehen = verschieben · Ecke ziehen = Größe · Doppelklick = um 15° drehen. Effekte mit 2D-Bewegung und Ambilight nutzen diese Anordnung.</span>
        ${rigHtml(true)}
      </div>
      ${liveToolsHtml()}
    </div>
    <div class="col">${ly ? inspector(sc, ly) : '<div class="card panel dim">Füge eine Ebene hinzu.</div>'}</div>
  </div>`;
}
function layerItem(l) {
  const ef = effect(l.effect) || { name: l.effect, icon: 'circle' };
  const [, lbl] = targetLabel(l.target);
  const cols = sceneColors({ layers: [l] });
  const blend = BLENDS.find(b => b[0] === (l.blend || 'normal')) || BLENDS[0];
  const op = Math.round((l.opacity ?? 1) * 100);
  const meta = `${lbl}${l.span === 'group' ? ' · durchgehend' : ''} · ${blend[1]}${op < 100 ? ` ${op} %` : ''}`;
  return `<div class="layer ${l.id === UI.layerId ? 'on' : ''} ${l.enabled === false ? 'disabled' : ''}" data-layer="${l.id}" data-testid="layer-item">
    <span class="grip" title="Ziehen zum Umsortieren">${icon('grip')}</span>
    <div class="ic" style="--c:${cols[0]};background:${gradCss(cols.slice(0, 3), '135deg')}">${icon(ef.icon)}</div>
    <div class="tx"><b>${esc(ef.name)}</b><span title="${esc(meta)}">${esc(meta)}</span></div>
    <label class="switch" title="Ebene aktiv"><input type="checkbox" data-lyen="${l.id}" ${l.enabled !== false ? 'checked' : ''}><span></span></label></div>`;
}
const BLENDS = [['normal', 'Normal'], ['add', 'Addieren'], ['screen', 'Negativ multiplizieren'], ['multiply', 'Multiplizieren'], ['alpha', 'Alpha (Helligkeit)']];
function inspector(sc, ly) {
  const tab = (id, label) => `<button class="${UI.tab === id ? 'on' : ''}" data-tab="${id}" data-testid="tab-${id}">${label}</button>`;
  const tabs = `<div class="tabs-inline">${tab('effect', 'Effekt')}${tab('params', 'Einstellungen')}${tab('target', 'Ziel')}${tab('paint', 'Malen')}</div>`;
  const op = Math.round((ly.opacity ?? 1) * 100);
  const head = `<div class="layer-mix">
      <div class="field"><span class="lbl">Mischmodus</span><select data-testid="layer-blend-select" data-lyblend>${BLENDS.map(([v, l]) => `<option value="${v}" ${(ly.blend || 'normal') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div class="field"><span class="lbl">Deckkraft</span><div class="range"><input type="range" min="0" max="100" step="1" value="${op}" data-testid="layer-opacity-slider" data-lyop style="--p:${op}%"><output>${op}%</output></div></div></div>`;
  let body = '';
  if (UI.tab === 'effect') {
    const cats = [...new Set(S.effects.map(e => e.category))];
    body = cats.map(c => `<div class="fx-cat">${esc(c)}</div><div class="fx-grid">${S.effects.filter(e => e.category === c).map(e => `<button class="fx ${e.id === ly.effect ? 'on' : ''}" data-fx="${e.id}" title="${esc(e.desc)}">${icon(e.icon)}<span>${esc(e.name)}</span></button>`).join('')}</div>`).join('');
  } else if (UI.tab === 'params') {
    const ef = effect(ly.effect);
    const COMMON = ['speed', 'flow', 'reverse', 'brightness'];
    const own = ef.params.filter(p => !COMMON.includes(p.key)), common = ef.params.filter(p => COMMON.includes(p.key));
    body = `<p class="muted" style="margin:0 0 16px;font-size:12.5px"><b style="color:var(--text)">${esc(ef.name)}</b> – ${esc(ef.desc)}${ef.audio ? ' Reagiert auf alles, was über deine Lautsprecher läuft.' : ''}</p>
      <div class="params">${own.map(p => paramHtml(p, ly.params[p.key])).join('')}
        ${common.length ? `<div class="param-group">Bewegung & Helligkeit</div>${common.map(p => paramHtml(p, ly.params[p.key])).join('')}` : ''}</div>
      <div class="row" style="margin-top:18px"><button class="btn sm ghost" data-act="reset-params">${icon('refresh')} Standardwerte</button></div>`;
  } else if (UI.tab === 'paint') {
    body = paintHtml(sc, ly);
  } else {
    body = targetEditor(ly);
  }
  return `<div class="card panel">${head}${tabs}${body}</div>`;
}

/* ------------------------------------------------------------ 2D spatial canvas */
function spatialHtml() {
  const boxes = S.devices.map(d => {
    const c = d.cfg.canvas || { x: 0, y: 0, w: .2, h: .2, rotation: 0 };
    return `<div class="sp-dev ${d.cfg.enabled === false ? 'off' : ''}" data-canvas-dev="${esc(d.key)}" title="${esc(devName(d))}"
      style="left:${c.x * 100}%;top:${c.y * 100}%;width:${c.w * 100}%;height:${c.h * 100}%;transform:rotate(${c.rotation || 0}deg)">
      <span>${esc(devName(d))}</span><i class="sp-rs" data-sp-resize></i></div>`;
  }).join('');
  return `<div class="spatial" data-testid="spatial-canvas"><canvas data-viz="spatial" class="sp-canvas"></canvas>${boxes}</div>`;
}
function drawSpatial(c) {
  const box = c.parentElement.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1, W = Math.max(10, box.width), H = Math.max(10, box.height);
  if (c._w !== W || c._h !== H) { c.width = W * dpr; c.height = H * dpr; c._w = W; c._h = H; c._ctx = c.getContext('2d'); c._ctx.setTransform(dpr, 0, 0, dpr, 0, 0); }
  const ctx = c._ctx;
  ctx.fillStyle = '#0b0b10'; ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = 'rgba(255,255,255,.045)'; ctx.lineWidth = 1;
  for (let i = 1; i < 10; i++) { ctx.beginPath(); ctx.moveTo(i * W / 10, 0); ctx.lineTo(i * W / 10, H); ctx.stroke(); ctx.beginPath(); ctx.moveTo(0, i * H / 10); ctx.lineTo(W, i * H / 10); ctx.stroke(); }
  for (const d of S.devices) {
    const xy = d.xy || [], bytes = DISP[d.key] || BYTES[d.key];
    if (!xy.length) continue;
    const c0 = d.cfg.canvas || { w: .2, h: .2 };
    const r = clamp(Math.sqrt((c0.w * W * c0.h * H) / Math.max(1, xy.length)) * .32, 2, 9);
    for (let i = 0; i < xy.length; i++) {
      const col = rgbAt(bytes, i), x = xy[i][0] * W, y = xy[i][1] * H;
      ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fillStyle = css(col);
      ctx.shadowColor = css(col); ctx.shadowBlur = lum(col) > .03 ? r * 3 : 0; ctx.fill();
    }
    ctx.shadowBlur = 0;
  }
}

/* ------------------------------------------------------------ live tools: audio visualizer, ambilight, telemetry */
function audioSelectHtml() {
  const devs = S.audio_devices || [], cur = S.settings.audio_device;
  const stale = cur && !devs.some(d => d.id === cur);
  return `<select data-testid="audio-device-select" data-audiodev title="Audioquelle für Musik-Effekte">
    <option value="" ${!cur ? 'selected' : ''}>Standard-Ausgabegerät</option>
    ${devs.map(d => `<option value="${esc(d.id)}" ${cur === d.id ? 'selected' : ''}>${esc(d.name)}${d.is_default ? ' (Standard)' : ''}</option>`).join('')}
    ${stale ? `<option value="${esc(cur)}" selected>${esc(cur)} (nicht verbunden)</option>` : ''}</select>`;
}
function ambToggleHtml() {
  const a = S.settings.ambilight || {};
  return `<label class="switch" title="Ambilight an/aus"><input type="checkbox" data-testid="ambilight-toggle" data-ambon ${a.enabled ? 'checked' : ''}><span></span></label>`;
}
function liveToolsHtml() {
  const a = S.settings.ambilight || {};
  return `<div class="card panel live-tools">
    <div class="lt-row"><div class="lt-head"><b>${icon('music')} Audio</b>${audioSelectHtml()}</div>
      <canvas class="audio-viz" data-testid="audio-visualizer" width="320" height="64"></canvas></div>
    <div class="lt-row"><div class="lt-head"><b>${icon('monitor')} Ambilight</b>
      <div class="seg sm">${[['edge', 'Rand'], ['full', 'Ganzes Bild']].map(([v, l]) => `<button data-ambmode="${v}" class="${a.mode === v ? 'on' : ''}">${l}</button>`).join('')}</div>${ambToggleHtml()}</div>
      <span class="hint">${S.ambilight && S.ambilight.available === false ? 'Bildschirmaufnahme nicht verfügbar – Ambilight bleibt dunkel.' : 'Ebene mit Effekt „Ambilight“ hinzufügen – Farben folgen dem Bildschirm (Monitor & Glättung unter Einstellungen).'}</span></div>
    <div class="telemetry" id="telemetry">${telemetryHtml()}</div></div>`;
}
function telemetryHtml() {
  const f = FRAME || {}, m = f.media || S.media || {}, g = S.gpu || {};
  const gpu = (g.available || f.gpu > 0) ? `GPU ${Math.round(+f.gpu || 0)} %${Number.isFinite(f.gpu_temp) ? ` · ${Math.round(f.gpu_temp)} °C` : ''}` : 'GPU-Sensor nicht verfügbar';
  const song = m.title ? `${esc(m.title)}${m.artist ? ' – ' + esc(m.artist) : ''}` : 'Keine Wiedergabe';
  const cols = (m.colors || []).map(c => `<i style="background:${esc(c)}"></i>`).join('');
  return `<span>${icon('cpu')} ${gpu}</span><span class="np">${icon('disc')} ${song} <span class="np-cols">${cols}</span></span>${f.active_app ? `<span>${icon('target')} ${esc(f.active_app)}</span>` : ''}`;
}
function drawAudioViz() {
  const c = $('[data-testid="audio-visualizer"]'); if (!c) return;
  const box = c.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  const W = Math.max(10, box.width), H = Math.max(10, box.height);
  if (c._w !== W || c._h !== H) { c.width = W * dpr; c.height = H * dpr; c._w = W; c._h = H; c._ctx = c.getContext('2d'); c._ctx.setTransform(dpr, 0, 0, dpr, 0, 0); }
  const ctx = c._ctx, bands = (FRAME && FRAME.bands) || [];
  UI.vizB = UI.vizB || new Array(16).fill(0);
  ctx.fillStyle = '#0b0b10'; ctx.fillRect(0, 0, W, H);
  const n = 16, gap = 3, bw = (W - gap * (n - 1)) / n;
  if (FRAME && FRAME.beat) UI.vizBeat = 1;
  UI.vizBeat = (UI.vizBeat || 0) * .9;
  for (let i = 0; i < n; i++) {
    const v = clamp(+bands[i] || 0, 0, 1);
    UI.vizB[i] = Math.max(v, UI.vizB[i] * .9);
    const h = Math.max(2, UI.vizB[i] * (H - 4));
    const g = ctx.createLinearGradient(0, H, 0, H - h);
    g.addColorStop(0, '#7c4dff'); g.addColorStop(1, `hsl(${190 + i * 8},100%,${55 + UI.vizBeat * 20}%)`);
    ctx.fillStyle = g; ctx.fillRect(i * (bw + gap), H - h, bw, h);
  }
}

/* ------------------------------------------------------------ per-LED paint */
function paintDevice(ly) {
  if (ly && ly.effect === 'paint' && ly.target && ly.target.key && device(ly.target.key)) return device(ly.target.key);
  return device(UI.paintDev) || S.devices.find(d => d.zones.some(z => z.kind === 'matrix')) || S.devices.find(d => d.leds > 1) || S.devices[0];
}
function paintLayout(dev) {
  // cells per zone: matrix zones use their real grid (holes stay empty), linear zones wrap at 24 per row
  const rows = [];
  let top = 0, cols = 1;
  for (const z of dev.zones) {
    if (z.leds <= 0) continue;
    if (z.kind === 'matrix' && z.matrix_map) { rows.push({ z, top, map: z.matrix_map, cols: z.cols }); top += z.rows; cols = Math.max(cols, z.cols); }
    else {
      const per = Math.min(24, z.leds), nr = Math.ceil(z.leds / per), map = [];
      for (let r = 0; r < nr; r++) map.push(Array.from({ length: per }, (_, c) => (r * per + c < z.leds ? r * per + c : null)));
      rows.push({ z, top, map, cols: per }); top += nr; cols = Math.max(cols, per);
    }
  }
  return { blocks: rows, rows: Math.max(1, top), cols };
}
function paintHtml(sc, ly) {
  const dev = paintDevice(ly);
  const isPaint = ly && ly.effect === 'paint';
  if (!dev) return '<div class="dim">Keine Geräte.</div>';
  const L = paintLayout(dev);
  UI.paintColor = UI.paintColor || '#ff00aa';
  return `<div class="paint">
    <p class="muted" style="margin:0;font-size:12.5px">${isPaint ? 'Male einzelne LEDs dieser Mal-Ebene.' : 'Die gewählte Ebene ist keine Mal-Ebene – beim ersten Strich wird eine neue Mal-Ebene für das Gerät angelegt.'}</p>
    <div class="row wrap">
      <select data-paintdev ${isPaint && ly.target && ly.target.type === 'device' ? 'disabled' : ''}>${S.devices.filter(d => d.leds > 0).map(d => `<option value="${esc(d.key)}" ${d.key === dev.key ? 'selected' : ''}>${esc(devName(d))} (${d.leds} LEDs)</option>`).join('')}</select>
      <input type="color" data-testid="paint-color" data-paintcolor value="${esc(UI.paintColor)}" title="Farbe">
    </div>
    <div class="seg">
      <button data-ptool="brush" class="${UI.ptool !== 'eraser' ? 'on' : ''}">${icon('brush')} Pinsel</button>
      <button data-ptool="eraser" data-testid="paint-eraser" class="${UI.ptool === 'eraser' ? 'on' : ''}">${icon('trash')} Radierer</button>
      <button data-act="paint-fill" data-testid="paint-fill">${icon('droplet')} Füllen</button>
      <button data-act="paint-clear">Leeren</button></div>
    <canvas class="paint-canvas" data-testid="paint-canvas" data-paint-dev="${esc(dev.key)}" style="aspect-ratio:${L.cols} / ${L.rows}"></canvas>
    <span class="hint">Klicken oder ziehen zum Malen. Radierte LEDs werden ${isPaint && (ly.params.transparent ?? true) ? 'durchsichtig (darunterliegende Ebenen scheinen durch)' : 'mit der Hintergrundfarbe der Ebene gefüllt'}.</span>
  </div>`;
}
function paintLayerFor(sc, dev, create) {
  let ly = curLayer();
  if (ly && ly.effect === 'paint') return ly;
  const ex = sc.layers.find(l => l.effect === 'paint' && l.target && l.target.key === dev.key);
  if (ex) { UI.layerId = ex.id; return ex; }
  if (!create) return null;
  ly = { id: Math.random().toString(16).slice(2, 12), target: { type: 'device', key: dev.key }, effect: 'paint',
    params: { ...(UI.paintDefaults || {}), transparent: false, bg: '#000000' }, paint: {}, span: 'zone', blend: 'normal', opacity: 1, enabled: true };
  sc.layers.push(ly); UI.layerId = ly.id;
  return ly;
}
function paintPixels(ly, dev, zi) {
  ly.paint = ly.paint || {};
  const k = `${dev.key}:${zi}`, n = dev.zones[zi].leds;
  let a = ly.paint[k];
  if (!Array.isArray(a)) a = [];
  if (a.length < n) a = a.concat(new Array(n - a.length).fill(''));
  ly.paint[k] = a.slice(0, n);
  return ly.paint[k];
}
function drawPaint(c) {
  const dev = device(c.dataset.paintDev); if (!dev) return;
  const L = paintLayout(dev);
  const box = c.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  const W = Math.max(10, box.width), H = Math.max(10, box.height);
  if (c._w !== W || c._h !== H) { c.width = W * dpr; c.height = H * dpr; c._w = W; c._h = H; c._ctx = c.getContext('2d'); c._ctx.setTransform(dpr, 0, 0, dpr, 0, 0); }
  const ctx = c._ctx, cw = W / L.cols, ch = H / L.rows, ly = curLayer();
  const isPaint = ly && ly.effect === 'paint';
  ctx.fillStyle = '#08080c'; ctx.fillRect(0, 0, W, H);
  const bytes = DISP[dev.key] || BYTES[dev.key];
  for (const b of L.blocks) {
    const zi = dev.zones.indexOf(b.z), off = zoneOffset(dev, zi);
    const px = isPaint && ly.paint ? (ly.paint[`${dev.key}:${zi}`] || []) : [];
    b.map.forEach((row, r) => row.forEach((idx, col) => {
      if (idx === null || idx === undefined) return;
      const x = col * cw, y = (b.top + r) * ch;
      const live = rgbAt(bytes, off + idx);
      ctx.fillStyle = css(live); rr(ctx, x + 1.5, y + 1.5, cw - 3, ch - 3, Math.min(5, cw / 5)); ctx.fill();
      const p = px[idx];
      ctx.lineWidth = p ? 2 : 1; ctx.strokeStyle = p ? 'rgba(255,255,255,.85)' : 'rgba(255,255,255,.08)'; ctx.stroke();
    }));
  }
}
function paintHit(c, ev) {
  const dev = device(c.dataset.paintDev); if (!dev) return null;
  const L = paintLayout(dev), b = c.getBoundingClientRect();
  const col = Math.floor((ev.clientX - b.left) / b.width * L.cols), row = Math.floor((ev.clientY - b.top) / b.height * L.rows);
  for (const bl of L.blocks) {
    if (row >= bl.top && row < bl.top + bl.map.length) {
      const idx = (bl.map[row - bl.top] || [])[col];
      if (idx === null || idx === undefined) return null;
      return { dev, zi: dev.zones.indexOf(bl.z), idx };
    }
  }
  return null;
}
function paintAt(c, ev) {
  const hit = paintHit(c, ev); if (!hit) return;
  const sc = editScene(), ly = paintLayerFor(sc, hit.dev, true);
  const px = paintPixels(ly, hit.dev, hit.zi);
  const v = UI.ptool === 'eraser' ? '' : UI.paintColor;
  if (px[hit.idx] === v) return;
  px[hit.idx] = v;
  saveScene(false, 'stroke' + UI.strokeId);
}
function paintBulk(fill) {
  const sc = editScene(), dev = paintDevice(curLayer()); if (!dev) return;
  const ly = paintLayerFor(sc, dev, true);
  dev.zones.forEach((z, zi) => { if (z.leds > 0) { const px = paintPixels(ly, dev, zi); px.fill(fill ? UI.paintColor : ''); } });
  saveScene(true);
}

/* ------------------------------------------------------------ undo / redo (per scene) */
const HIST = {};
function hist(sid) { return HIST[sid] || (HIST[sid] = { undo: [], redo: [], last: null, key: null, t: 0 }); }
function trackScene(sc) {
  const h = hist(sc.id), now = JSON.stringify(sc);
  if (h.last !== now && !h.pending) h.last = now;  // external change (API, other window): new baseline
}
function commit(sc, key) {
  const h = hist(sc.id), now = JSON.stringify(sc);
  if (h.last === null) { h.last = now; return; }
  if (now === h.last) return;
  const merge = key && h.key === key && Date.now() - h.t < 2000;
  if (!merge) { h.undo.push(h.last); if (h.undo.length > 150) h.undo.shift(); h.redo = []; }
  h.last = now; h.key = key || null; h.t = Date.now();
}
function restoreScene(sc, json) {
  const snap = JSON.parse(json);
  for (const k of Object.keys(sc)) delete sc[k];
  Object.assign(sc, snap);
  if (!sc.layers.some(l => l.id === UI.layerId)) UI.layerId = sc.layers[0] ? sc.layers[0].id : null;
  clearTimeout(saveT);
  hist(sc.id).pending = true;
  api('save_scene', sc).catch(e => toast(e.message, true)).finally(() => { hist(sc.id).pending = false; });
  renderPage(); renderQuick();
}
function undo() {
  const sc = editScene(); if (!sc) return;
  const h = hist(sc.id); if (!h.undo.length) return;
  const cur = JSON.stringify(sc);
  h.redo.push(cur); const prev = h.undo.pop(); h.last = prev; h.key = null;
  restoreScene(sc, prev);
}
function redo() {
  const sc = editScene(); if (!sc) return;
  const h = hist(sc.id); if (!h.redo.length) return;
  h.undo.push(JSON.stringify(sc)); const nxt = h.redo.pop(); h.last = nxt; h.key = null;
  restoreScene(sc, nxt);
}
function targetEditor(ly) {
  const t = ly.target || { type: 'all' };
  const types = [...new Set(S.devices.map(d => d.type))];
  let extra = '';
  if (t.type === 'devtype') extra = `<select data-tgt="dtype">${types.map(x => `<option value="${x}" ${t.dtype === x ? 'selected' : ''}>${esc(TYPE_LABEL[x] || x)}</option>`).join('')}</select>`;
  if (t.type === 'device' || t.type === 'zone') extra = `<select data-tgt="key">${S.devices.map(d => `<option value="${esc(d.key)}" ${t.key === d.key ? 'selected' : ''}>${esc(devName(d))}</option>`).join('')}</select>`;
  if (t.type === 'zone') { const d = device(t.key) || S.devices[0]; extra += `<select data-tgt="zone">${(d ? d.zones : []).map(z => `<option value="${z.index}" ${+t.zone === z.index ? 'selected' : ''}>${esc(z.name)} (${z.leds} LEDs)</option>`).join('')}</select>`; }
  const opts = [['all', 'Alle Geräte'], ['fans', 'Alle Lüfter'], ['devtype', 'Gerätetyp'], ['device', 'Ein Gerät'], ['zone', 'Eine Zone']];
  return `<div class="params">
    <div class="field"><span class="lbl">Wirkt auf</span><div class="seg">${opts.map(([v, l]) => `<button data-ttype="${v}" class="${t.type === v ? 'on' : ''}">${l}</button>`).join('')}</div>${extra}</div>
    <div class="field"><span class="lbl">Verteilung</span><div class="seg"><button data-span="zone" class="${ly.span !== 'group' ? 'on' : ''}">Jede Zone einzeln</button><button data-span="group" class="${ly.span === 'group' ? 'on' : ''}">Durchgehend über alle</button></div>
      <span class="hint">„Durchgehend“ verbindet alle Ziel-LEDs zu einer langen Kette, sodass Wellen von Gerät zu Gerät fließen.</span></div>
    <div class="field"><span class="lbl">Ebene</span><div class="row"><button class="btn sm danger" data-act="del-layer">${icon('trash')} Ebene löschen</button><button class="btn sm" data-act="dup-layer">${icon('copy')} Duplizieren</button></div></div>
  </div>`;
}
function paramHtml(p, v) {
  if (v === undefined) v = p.default;
  const lab = `<label>${esc(p.label)}</label>`;
  switch (p.type) {
    case 'range': {
      const pct = ((v - p.min) / (p.max - p.min)) * 100;
      return `<div class="field">${lab}<div class="range"><input type="range" data-p="${p.key}" min="${p.min}" max="${p.max}" step="${p.step}" value="${v}" style="--p:${pct}%"><output>${fmt(v, p)}</output></div></div>`;
    }
    case 'color': return `<div class="field"><div class="lbl"><span>${esc(p.label)}</span><span class="mono dim">${esc(v)}</span></div><div class="row"><button class="swatch" data-color="${p.key}" style="--c:${v}"></button>${['#ff0040', '#ff7a00', '#ffd600', '#00ff80', '#00e5ff', '#2060ff', '#9b4dff', '#ff2bd6', '#ffffff', '#000000'].map(c => `<button class="swatch" data-setcolor="${p.key}" data-v="${c}" style="--c:${c};width:22px;height:22px;border-radius:7px;border-width:1px"></button>`).join('')}</div></div>`;
    case 'palette': {
      const cols = palColors(v), isPreset = typeof v === 'string';
      return `<div class="field palette-edit"><div class="lbl"><span>${esc(p.label)}</span><span class="dim">${isPreset ? esc(S.palettes[v]?.name || '') : 'Eigene Farben'}</span></div>
        <div class="palette-bar" style="background:${gradCss(cols, '90deg')}"></div>
        <div class="stops">${cols.map((c, i) => `<button class="swatch" data-stop="${p.key}" data-i="${i}" style="--c:${c}">${cols.length > 1 ? `<span class="x" data-rmstop="${p.key}" data-i="${i}">×</span>` : ''}</button>`).join('')}
          ${cols.length < 10 ? `<button class="add" data-addstop="${p.key}" title="Farbe hinzufügen">${icon('plus')}</button>` : ''}</div>
        <details class="pal-more" ${UI.palOpen === p.key ? 'open' : ''} data-palopen="${p.key}"><summary>Vorlagen-Paletten (${Object.keys(S.palettes).length})</summary>
        <div class="pal-presets">${Object.entries(S.palettes).map(([id, pl]) => `<button data-pal="${p.key}" data-v="${id}" class="${v === id ? 'on' : ''}"><i style="background:${gradCss(pl.colors, '90deg')}"></i>${esc(pl.name)}</button>`).join('')}</div></details></div>`;
    }
    case 'select': return `<div class="field">${lab}<div class="seg">${p.options.map(o => `<button data-sel="${p.key}" data-v="${esc(o.value)}" class="${o.value === v ? 'on' : ''}">${esc(o.label)}</button>`).join('')}</div></div>`;
    case 'bool': return `<div class="set-row"><div class="t"><b style="font-size:13px;font-weight:550">${esc(p.label)}</b></div><label class="switch"><input type="checkbox" data-bool="${p.key}" ${v ? 'checked' : ''}><span></span></label></div>`;
  }
  return '';
}
function fmt(v, p) { const n = +v; return (p.step < 1 ? n.toFixed(2).replace(/\.?0+$/, '') : Math.round(n)) + (p.unit || ''); }

let saveT = null;
function curLayer() { const sc = editScene(); return sc && sc.layers.find(l => l.id === UI.layerId); }
function saveScene(rerender = false, key = null) {
  clearTimeout(saveT);
  const sc = editScene();
  commit(sc, key);
  const h = hist(sc.id); h.pending = true;
  saveT = setTimeout(() => api('save_scene', sc).catch(e => toast(e.message, true)).finally(() => { h.pending = false; }), 90);
  if (rerender) { renderPage(); renderQuick(); }
  else { const u = $('[data-testid="undo-btn"]'); if (u) u.classList.toggle('idle', !h.undo.length); }
}
function setParam(key, val, rerender = false, coalesce = false) { const ly = curLayer(); if (!ly) return; ly.params[key] = val; saveScene(rerender, coalesce ? 'p:' + ly.id + ':' + key : null); }

/* ===================================================================
   COLOR PICKER POPOVER
   =================================================================== */
function hexToHsv(h) {
  const n = parseInt(h.slice(1), 16), r = (n >> 16) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let hh = 0; if (d) { hh = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; hh /= 6; if (hh < 0) hh += 1; }
  return [hh, mx ? d / mx : 0, mx];
}
function hsvToHex(h, s, v) {
  const f = n => { const k = (n + h * 6) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
  return '#' + [f(5), f(3), f(1)].map(x => Math.round(x * 255).toString(16).padStart(2, '0')).join('');
}
let pop = null;
function openPicker(anchor, value, onChange) {
  closePicker();
  let [h, s, v] = hexToHsv(/^#[0-9a-f]{6}$/i.test(value) ? value : '#ffffff');
  const el = document.createElement('div'); el.className = 'pop';
  const presets = ['#ff0000', '#ff4d00', '#ff9900', '#ffd600', '#b6ff00', '#00ff44', '#00ffaa', '#00e5ff', '#0090ff', '#2040ff', '#6a00ff', '#a000ff', '#ff00d4', '#ff0080', '#ffffff', '#ffd9a8', '#808080', '#000000'];
  el.innerHTML = `<div class="sv"><div class="knob"></div></div><div class="hue"><div class="knob"></div></div>
    <div class="row"><span class="swatch" style="width:38px;height:38px"></span><input type="text" class="mono" maxlength="7" style="flex:1"></div>
    <div class="presets">${presets.map(c => `<button data-v="${c}" style="background:${c}"></button>`).join('')}</div>`;
  document.body.appendChild(el);
  const r = anchor.getBoundingClientRect();
  el.style.left = clamp(r.left - 120, 10, innerWidth - 290) + 'px';
  el.style.top = (r.bottom + 300 > innerHeight ? r.top - 312 : r.bottom + 8) + 'px';
  const sv = $('.sv', el), hue = $('.hue', el), inp = $('input', el), sw = $('.swatch', el);
  const paint = (emit = true) => {
    const hex = hsvToHex(h, s, v);
    sv.style.background = `linear-gradient(to top,#000,transparent),linear-gradient(to right,#fff,${hsvToHex(h, 1, 1)})`;
    $('.knob', sv).style.left = s * 100 + '%'; $('.knob', sv).style.top = (1 - v) * 100 + '%';
    $('.knob', hue).style.left = h * 100 + '%';
    sw.style.setProperty('--c', hex); if (document.activeElement !== inp) inp.value = hex;
    if (emit) onChange(hex);
  };
  const drag = (area, fn) => area.addEventListener('pointerdown', e => {
    area.setPointerCapture(e.pointerId);
    const mv = ev => { const b = area.getBoundingClientRect(); fn(clamp((ev.clientX - b.left) / b.width, 0, 1), clamp((ev.clientY - b.top) / b.height, 0, 1)); paint(); };
    mv(e); area.onpointermove = mv; area.onpointerup = () => { area.onpointermove = null; };
  });
  drag(sv, (x, y) => { s = x; v = 1 - y; });
  drag(hue, x => { h = Math.min(.999, x); });
  inp.addEventListener('input', () => { if (/^#[0-9a-f]{6}$/i.test(inp.value)) { [h, s, v] = hexToHsv(inp.value); paint(); } });
  el.addEventListener('click', e => { const b = e.target.closest('[data-v]'); if (b) { [h, s, v] = hexToHsv(b.dataset.v); paint(); } });
  paint(false);
  pop = el;
  setTimeout(() => document.addEventListener('pointerdown', outside), 0);
}
function outside(e) { if (pop && !pop.contains(e.target)) closePicker(); }
function closePicker() { if (pop) { pop.remove(); pop = null; document.removeEventListener('pointerdown', outside); } }

/* ===================================================================
   PAGE: DEVICES
   =================================================================== */
let conflictCache = [];
function pageDevices() {
  afterHooks.push(async () => { conflictCache = await api('conflicts').catch(() => []); const b = $('#conflicts'); if (b) b.innerHTML = conflictBanner(); });
  return `
  <div class="page-head"><div><h1>Geräte</h1><p>Lüfter, Arbeitsspeicher, Maus & Co. – Anordnung, LED-Anzahl und Steuerung.</p></div><div class="grow"></div>
    <button class="btn" data-act="rescan">${icon('refresh')} Neu scannen</button></div>
  ${S.backend.demo ? `<div class="banner info">${icon('info')}<div class="grow"><b>Demo-Modus – deine Hardware als Nachbildung</b><span>Prisma steuert die echten Geräte über den OpenRGB-Dienst. Sobald er läuft, erscheinen hier deine echten Geräte.</span></div><button class="btn primary" data-go="settings">${icon('plug')} Einrichten</button></div>` : ''}
  <div id="conflicts">${conflictBanner()}</div>
  ${backendsPanel()}
  <div class="dev-grid">${S.devices.map(deviceCard).join('')}</div>`;
}
function conflictBanner() {
  if (!conflictCache.length) return '';
  return `<div class="banner">${icon('warn')}<div class="grow"><b>Andere RGB-Programme laufen gerade</b><span>${conflictCache.map(c => esc(c.label)).join(', ')} – diese können sich mit Prisma um die LEDs streiten und Flackern verursachen.</span></div><button class="btn" data-act="kill-conflicts">Jetzt beenden</button></div>`;
}
function deviceCard(d) {
  const cfg = d.cfg, ctl = cfg.control || 'prisma';
  const mode = ctl.startsWith('hw:') ? 'hw' : ctl;
  return `<div class="card dev" data-dev="${esc(d.key)}">
    <div class="dev-head"><div class="ic">${icon(TYPE_ICON(d.type))}</div>
      <div class="grow"><h3>${esc(devName(d))}</h3><div class="sub">${esc(d.vendor || '')}${d.vendor ? ' · ' : ''}${esc(TYPE_LABEL[d.type] || d.type)} · ${d.leds} LEDs · ${d.zones.length} ${d.zones.length === 1 ? 'Zone' : 'Zonen'}</div></div>
      <button class="btn sm" data-ident="${esc(d.key)}" title="Gerät kurz blinken lassen">${icon('eye')} Finden</button>
      <label class="switch" title="Gerät aktiv"><input type="checkbox" data-dev-en ${cfg.enabled !== false ? 'checked' : ''}><span></span></label></div>
    <div class="dev-body">
      <div class="dev-preview">${rigHtml(true, d.key)}</div>
      <div class="field"><span class="lbl">Steuerung</span><div class="row wrap"><div class="seg">
        <button data-ctl="prisma" class="${mode === 'prisma' ? 'on' : ''}">Prisma-Effekte</button>
        <button data-ctl="hw" class="${mode === 'hw' ? 'on' : ''}" ${d.modes.length ? '' : 'disabled'}>Hardware-Effekt</button>
        <button data-ctl="off" class="${mode === 'off' ? 'on' : ''}">Aus</button></div>
        ${mode === 'hw' ? `<select data-hwmode>${d.modes.filter(m => m.toLowerCase() !== 'direct').map(m => `<option ${ctl === 'hw:' + m ? 'selected' : ''}>${esc(m)}</option>`).join('')}</select>` : ''}</div>
        ${mode === 'hw' ? '<span class="hint">Der Effekt läuft direkt im Gerät – spart CPU, aber ohne Prisma-Szenen.</span>' : ''}</div>
      <div class="field"><div class="lbl"><span>Helligkeit dieses Geräts</span><span class="dim">über 100 % = Boost für dunkle Szenen</span></div><div class="range"><input type="range" min="0" max="200" value="${cfg.brightness}" data-dev-bri style="--p:${cfg.brightness / 2}%"><output>${cfg.brightness}%</output></div></div>
      ${['wled', 'hue', 'yeelight', 'govee'].includes(d.backend) ? `<div class="field"><div class="lbl"><span>Max. Bildrate</span><span class="dim">0 = automatisch (Protokoll-Limit)</span></div><input type="number" min="0" max="240" value="${cfg.max_fps || 0}" data-dev-maxfps style="width:110px"></div>` : ''}
      ${/wireless|lightspeed|hyperspeed|slipstream/i.test(d.name) ? `<div class="note">Funkgerät: max. 25 FPS, Farben werden jede Sekunde aufgefrischt. Die Grundhelligkeit stellst du am Gerät selbst ein (Helligkeitstaste).</div>` : ''}
      ${d.zones.map(z => zoneRow(d, z)).join('')}
    </div></div>`;
}
function zoneRow(d, z) {
  const zc = d.cfg.zones[z.index] || {};
  const lay = zc.layout || 'strip';
  const open = UI.zoneOpen && UI.zoneOpen.has(d.key + '#' + z.index);
  const summary = z.leds === 0 ? (z.resizable ? 'Nicht eingerichtet – LED-Assistent starten' : 'Keine LEDs')
    : z.leds === 1 ? 'Einzelne LED'
    : lay === 'fans' ? `${z.leds} LEDs · ${zc.fans || 1} ${(zc.fans || 1) === 1 ? 'Lüfter' : 'Lüfter'}` : `${z.leds} LEDs · Leiste`;
  const canEdit = z.leds > 1 || z.resizable;
  return `<div class="zone-row" data-zone="${z.index}">
    <div><h5>${esc(z.name)}</h5><span class="dim" style="font-size:12px">${summary}${zc.reverse ? ' · umgekehrt' : ''}</span></div>
    <div class="row">${z.resizable ? `<button class="btn sm ${z.leds === 0 ? 'primary' : ''}" data-wizard="${z.index}">${icon('sparkles')} Assistent</button>` : ''}<button class="btn sm ghost" data-identz="${z.index}" title="Blinken lassen">${icon('eye')}</button>${canEdit ? `<button class="btn sm ghost" data-zopen="${z.index}">${open ? 'Schließen' : 'Anpassen'}</button>` : ''}<label class="switch" title="Zone aktiv"><input type="checkbox" data-zen ${zc.enabled !== false ? 'checked' : ''}><span></span></label></div>
    ${open ? `<div class="opts">
      ${z.resizable ? `<div class="field"><span class="lbl">LED-Anzahl</span><div class="stepper"><button data-zsize="-1">−</button><input type="number" data-zsizev value="${z.leds}" min="${z.min ?? 0}" max="${z.max ?? 1024}"><button data-zsize="1">+</button></div></div>` : ''}
      ${z.leds > 1 ? `<div class="field"><span class="lbl">Bauform</span><div class="seg"><button data-zlay="fans" class="${lay === 'fans' ? 'on' : ''}">Lüfter</button><button data-zlay="strip" class="${lay === 'strip' ? 'on' : ''}">Leiste</button></div></div>` : ''}
      ${lay === 'fans' && z.leds > 1 ? `<div class="field"><span class="lbl">Anzahl Lüfter</span><div class="stepper"><button data-zfans="-1">−</button><input type="number" data-zfansv value="${zc.fans || 1}" min="1" max="12"><button data-zfans="1">+</button></div><span class="hint">${Math.round(z.leds / Math.max(1, zc.fans || 1) * 10) / 10} LEDs je Lüfter</span></div>` : ''}
      ${z.leds > 1 ? `<div class="field"><span class="lbl">Startpunkt</span><div class="range"><input type="range" min="0" max="100" value="${zc.offset || 0}" data-zoff style="--p:${zc.offset || 0}%"><output>${zc.offset || 0}%</output></div></div>
      <div class="set-row" style="align-self:end;padding-bottom:6px"><span class="lbl muted" style="font-size:12px;font-weight:600">Richtung umkehren</span><label class="switch"><input type="checkbox" data-zrev ${zc.reverse ? 'checked' : ''}><span></span></label></div>` : ''}
    </div>` : ''}</div>`;
}

/* ------------------------------------------------------------ LED wizard */
let WZ = null;
async function wizardOpen(key, zone) {
  conflictCache = await api('conflicts').catch(() => []);
  WZ = { key, zone, step: 0, fans: 1, k: 8, total: 0 };
  wizardRender();
}
function wizardRender() {
  let bg = $('#wizard');
  if (!WZ) { if (bg) bg.remove(); return; }
  if (!bg) { bg = document.createElement('div'); bg.id = 'wizard'; bg.className = 'modal-bg'; document.body.appendChild(bg); }
  const dv = device(WZ.key), z = dv && dv.zones[WZ.zone];
  const dots = [0, 1, 2, 3].map(i => `<i class="${i <= WZ.step ? 'on' : ''}"></i>`).join('');
  let body = '';
  if (WZ.step === 0) {
    body = `<p class="muted">Wir finden heraus, welche Lüfter an <b>${esc(z ? z.name : '')}</b> hängen und wie viele LEDs sie haben. Schau dabei in dein Gehäuse.</p>
      ${conflictCache.length ? `<div class="banner" style="margin:0">${icon('warn')}<div class="grow"><b>Erst ${esc(conflictCache.map(c => c.label).join(', '))} beenden</b><span>Sonst überschreibt es die Test-Farben und der Assistent zeigt Unsinn.</span></div><button class="btn" data-wz="kill">Beenden</button></div>` : '<div class="note">Kein anderes RGB-Programm stört – los geht’s.</div>'}
      <div class="row between"><button class="btn ghost" data-wz="cancel">Abbrechen</button><button class="btn primary" data-wz="start" ${conflictCache.length ? 'disabled' : ''}>Start</button></div>`;
  } else if (WZ.step === 1) {
    body = `<p class="muted">Alle LEDs an <b>${esc(z.name)}</b> blinken jetzt <b>weiß</b>. Wie viele Lüfter blinken?</p>
      <div class="wz-big"><button class="btn icon" data-wz="fans-">−</button><b>${WZ.fans}</b><button class="btn icon" data-wz="fans+">+</button></div>
      <div class="row between"><button class="btn ghost" data-wz="none">Nichts blinkt</button><button class="btn primary" data-wz="next1">Weiter</button></div>`;
  } else if (WZ.step === 2) {
    body = `<p class="muted">Die LEDs füllen sich <b style="color:#3cb4ff">blau</b>, die nächste LED ist <b style="color:#ff4d6d">rot</b>.<br>Erhöhe, bis <b>alle ${WZ.fans} Lüfter komplett blau</b> sind und <b>kein roter Punkt</b> mehr zu sehen ist – dann eine Stufe zurück, bis der rote Punkt gerade verschwunden ist.</p>
      <div class="wz-big"><button class="btn" data-wz="k-5">−5</button><button class="btn icon" data-wz="k-">−</button><b>${WZ.k}</b><button class="btn icon" data-wz="k+">+</button><button class="btn" data-wz="k+5">+5</button></div>
      <div class="range"><input type="range" min="1" max="240" value="${WZ.k}" data-wzk style="--p:${(WZ.k - 1) / 239 * 100}%"><output>${WZ.k} LEDs</output></div>
      <div class="hint">Typisch: 8–24 LEDs pro Lüfter. Bei ${WZ.fans} Lüftern also etwa ${WZ.fans * 8}–${WZ.fans * 24}.</div>
      <div class="row between"><button class="btn ghost" data-wz="back">Zurück</button><button class="btn primary" data-wz="next2">Alle komplett blau</button></div>`;
  } else {
    const per = Math.round(WZ.k / WZ.fans * 10) / 10;
    body = `<p class="muted"><b>${WZ.k}</b> LEDs an ${esc(z.name)}, verteilt auf <b>${WZ.fans}</b> Lüfter (≈ ${per} LEDs je Lüfter).</p>
      <div class="note">Gleich leuchtet jeder Lüfter testweise in einer eigenen Farbe. Wenn nicht alles stimmt, kannst du die Werte jederzeit unter Geräte anpassen.</div>
      <div class="row between"><button class="btn ghost" data-wz="back">Zurück</button><button class="btn primary" data-wz="save">${icon('check')} Speichern</button></div>`;
  }
  bg.innerHTML = `<div class="modal"><div class="row between"><h3>LED-Assistent</h3><div class="wz-dots">${dots}</div></div>${body}</div>`;
}
async function wizardAction(a) {
  const w = WZ; if (!w) return;
  switch (a) {
    case 'cancel': WZ = null; wizardRender(); if (w.step > 0) { await api('probe_cancel'); await refresh(); renderPage(); } return;
    case 'kill': await api('kill_conflicts', conflictCache.map(c => c.name)); conflictCache = await api('conflicts'); return wizardRender();
    case 'start': await api('probe_start', w.key, w.zone); w.step = 1; return wizardRender();
    case 'fans-': w.fans = Math.max(1, w.fans - 1); return wizardRender();
    case 'fans+': w.fans = Math.min(12, w.fans + 1); return wizardRender();
    case 'none': WZ = null; wizardRender(); await api('probe_finish', w.key, w.zone, 0, 0); await refresh(); renderPage(); return toast('Anschluss als unbenutzt gespeichert');
    case 'next1': w.step = 2; w.k = w.fans * 8; await api('probe_set', 'count', w.k); return wizardRender();
    case 'k-': case 'k+': case 'k-5': case 'k+5': {
      const step = { 'k-': -1, 'k+': 1, 'k-5': -5, 'k+5': 5 }[a];
      w.k = clamp(w.k + step, 1, 240); await api('probe_set', 'count', w.k); return wizardRender();
    }
    case 'back': w.step -= 1; await api('probe_set', w.step === 1 ? 'all' : 'count', w.k); return wizardRender();
    case 'next2': w.step = 3; return wizardRender();
    case 'save': {
      WZ = null; wizardRender();
      await api('probe_finish', w.key, w.zone, w.k, w.fans);
      // show each fan in its own colour so the user can verify the split
      if (scene('cascade')) await api('set_scene', 'cascade');
      await refresh();
      renderPage();
      toast(`Gespeichert: ${w.k} LEDs auf ${w.fans} Lüfter – jeder Lüfter zeigt jetzt eine eigene Farbe`);
      return;
    }
  }
}
document.addEventListener('click', e => {
  const zo = e.target.closest('[data-zopen]');
  if (zo) {
    UI.zoneOpen = UI.zoneOpen || new Set();
    const id = zo.closest('[data-dev]').dataset.dev + '#' + zo.dataset.zopen;
    UI.zoneOpen.has(id) ? UI.zoneOpen.delete(id) : UI.zoneOpen.add(id);
    return renderPage();
  }
  const gd = e.target.closest('[data-godev]');
  if (gd) {
    if (UI.page !== 'devices') go('devices');
    const card = $$('.dev[data-dev]').find(c => c.dataset.dev === gd.dataset.godev);
    if (card) { card.scrollIntoView({ behavior: 'smooth', block: 'start' }); card.animate([{ borderColor: 'var(--accent)' }, { borderColor: 'var(--line)' }], 1200); }
    return;
  }
  const b = e.target.closest('[data-wz]'); if (b) { wizardAction(b.dataset.wz); return; }
  const o = e.target.closest('[data-wizard]'); if (o) wizardOpen(o.closest('[data-dev]').dataset.dev, +o.dataset.wizard);
});
document.addEventListener('input', e => {
  if (e.target.dataset && e.target.dataset.wzk !== undefined && WZ) {
    WZ.k = +e.target.value; e.target.nextElementSibling.textContent = WZ.k + ' LEDs';
    e.target.style.setProperty('--p', ((WZ.k - 1) / 239 * 100) + '%');
    throttle('wzk', () => api('probe_set', 'count', WZ ? WZ.k : 1), 50);
    const big = $('#wizard .wz-big b'); if (big) big.textContent = WZ.k;
  }
});

/* ===================================================================
   PAGE: AUTOMATIK (schedule + smart automation + hotkeys)
   =================================================================== */
const AUTO_STATE_ACTIONS = [['none', 'Nichts tun'], ['off', 'Licht aus'], ['dim', 'Dimmen'], ['scene', 'Szene wechseln']];
const HK_ACTIONS = [['scene', 'Szene aktivieren'], ['power_toggle', 'Licht an/aus'], ['power_on', 'Licht an'], ['power_off', 'Licht aus'], ['bright_up', 'Heller (+10 %)'], ['bright_down', 'Dunkler (−10 %)'], ['next_scene', 'Nächste Szene']];
function sceneOptions(sel, allowNone = false) {
  return (allowNone ? `<option value="">– Szene wählen –</option>` : '') +
    S.scenes.map(s => `<option value="${s.id}" ${sel === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('') +
    (sel && !scene(sel) ? `<option value="${esc(sel)}" selected>(gelöschte Szene)</option>` : '');
}
function autoCfg() { return S.settings.automation || (S.settings.automation = { enabled: false, app_rules: [], hotkeys: [] }); }
function pageSchedule() {
  const list = S.schedule, a = autoCfg(), st = S.automation || {};
  UI.newHk = UI.newHk || { combo: '', action: 'scene', scene: S.scenes[0] ? S.scenes[0].id : '' };
  const sel = (attr, opts, v) => `<select ${attr}>${opts.map(([k, l]) => `<option value="${k}" ${v === k ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
  return `
  <div class="page-head"><div><h1>Automatik</h1><p>Zeitplan, Spiele-Profile, Sperrbildschirm, Leerlauf und globale Tastenkürzel.</p></div><div class="grow"></div>
    <div class="set-row auto-master"><div class="t"><b>Automatik aktiv</b><span id="autoState">${autoStateText(st)}</span></div><label class="switch"><input type="checkbox" data-auto="enabled" ${a.enabled ? 'checked' : ''}><span></span></label></div></div>
  ${a.enabled ? '' : `<div class="banner info">${icon('info')}<div class="grow"><b>Automatik ist aus</b><span>Regeln, Sperrbildschirm-, Leerlauf-Verhalten und Tastenkürzel greifen erst, wenn du sie oben einschaltest. Der Zeitplan läuft immer.</span></div></div>`}
  <div class="auto-grid">
    <div class="card panel"><h4>${icon('lock')} Sperrbildschirm</h4>
      <div class="field"><span class="lbl">Wenn Windows gesperrt ist</span>${sel('data-testid="automation-lock-select" data-auto="lock_action"', AUTO_STATE_ACTIONS, a.lock_action || 'none')}</div>
      ${a.lock_action === 'scene' ? `<div class="field"><span class="lbl">Szene</span><select data-auto="lock_scene">${sceneOptions(a.lock_scene, true)}</select></div>` : ''}
      ${a.lock_action === 'dim' ? `<span class="hint">Dimmt auf die Leerlauf-Helligkeit (${a.idle_dim ?? 20} %).</span>` : ''}
    </div>
    <div class="card panel"><h4>${icon('moon')} Leerlauf</h4>
      <div class="row"><div class="field" style="width:120px"><span class="lbl">Nach Minuten</span><input type="number" min="1" max="1440" value="${a.idle_minutes ?? 10}" data-auto="idle_minutes"></div>
        <div class="field grow"><span class="lbl">Aktion</span>${sel('data-auto="idle_action"', AUTO_STATE_ACTIONS, a.idle_action || 'none')}</div></div>
      ${['dim'].includes(a.idle_action) || a.lock_action === 'dim' ? `<div class="field"><span class="lbl">Helligkeit beim Dimmen</span><div class="range"><input type="range" min="0" max="100" value="${a.idle_dim ?? 20}" data-auto="idle_dim" style="--p:${a.idle_dim ?? 20}%"><output>${a.idle_dim ?? 20}%</output></div></div>` : ''}
      ${a.idle_action === 'scene' ? `<div class="field"><span class="lbl">Szene</span><select data-auto="idle_scene">${sceneOptions(a.idle_scene, true)}</select></div>` : ''}
      <span class="hint">Sobald du die Maus bewegst, kehrt das vorherige Licht zurück.</span>
    </div>
    <div class="card panel span2"><h4>${icon('target')} Spiele & Apps</h4>
      <div class="row add-rule"><input type="text" data-testid="automation-app-process" id="newProc" placeholder="Prozess, z. B. spiel.exe" value="${esc(UI.newProc || '')}" style="flex:1">
        <button class="btn sm ghost" data-act="auto-cur-app" title="Aktuell aktive App übernehmen">${icon('target')} Aktive App</button>
        <button class="btn sm primary" data-testid="automation-add-app" data-act="auto-add-app">${icon('plus')} Regel</button></div>
      <div class="rules">${a.app_rules.map((r, i) => `<div class="rule" data-rule="${i}">
          <input type="text" data-app-proc value="${esc(r.process)}" placeholder="z. B. spiel.exe">
          <span class="dim">→</span><select data-rule-scene>${sceneOptions(r.scene, true)}</select>
          <label class="switch"><input type="checkbox" data-rule-en ${r.enabled !== false ? 'checked' : ''}><span></span></label>
          <button class="btn icon ghost danger sm" data-rule-del>${icon('trash')}</button></div>`).join('') || '<div class="dim" style="font-size:12.5px">Noch keine Regeln. Wenn das Programm im Vordergrund ist, wechselt Prisma automatisch die Szene.</div>'}</div>
    </div>
    <div class="card panel span2"><h4>${icon('bolt')} Globale Tastenkürzel</h4>
      <div class="row add-rule"><input type="text" readonly data-testid="automation-hotkey-input" data-hkrec placeholder="Hier klicken und Tasten drücken, z. B. Strg+Alt+F9" value="${esc(UI.newHk.combo)}" style="flex:1">
        <select data-newhk="action">${HK_ACTIONS.map(([k, l]) => `<option value="${k}" ${UI.newHk.action === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
        ${UI.newHk.action === 'scene' ? `<select data-newhk="scene">${sceneOptions(UI.newHk.scene)}</select>` : ''}
        <button class="btn sm primary" data-act="auto-add-hk">${icon('plus')} Kürzel</button></div>
      <div class="rules">${a.hotkeys.map((h, i) => {
        const reg = (st.hotkeys || []).find(x => x.id === h.id);
        return `<div class="rule" data-hk="${i}"><span class="kbd">${esc(h.combo || '–')}</span>
          <select data-hk-action>${HK_ACTIONS.map(([k, l]) => `<option value="${k}" ${h.action === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
          ${h.action === 'scene' ? `<select data-hk-scene>${sceneOptions(h.scene, true)}</select>` : '<span></span>'}
          <span class="dim" style="font-size:11.5px">${a.enabled && h.enabled ? (reg && reg.registered ? 'aktiv' : 'belegt/ungültig') : 'aus'}</span>
          <label class="switch"><input type="checkbox" data-hk-en ${h.enabled !== false ? 'checked' : ''}><span></span></label>
          <button class="btn icon ghost danger sm" data-hk-del>${icon('trash')}</button></div>`;
      }).join('') || '<div class="dim" style="font-size:12.5px">Noch keine Tastenkürzel. Sie funktionieren systemweit – auch in Spielen.</div>'}</div>
    </div>
  </div>
  <div class="page-sub"><h2>${icon('schedule')} Zeitplan</h2><div class="grow"></div>
    <button class="btn" data-act="sched-templates">${icon('sparkles')} Vorlagen</button>
    <button class="btn primary" data-act="sched-add">${icon('plus')} Eintrag</button></div>
  <div class="sched">${list.length ? list.map((e, i) => schedItem(e, i)).join('') : `<div class="card empty">${icon('schedule')}<div>Noch keine Einträge. Lege einen an oder nimm eine Vorlage.</div></div>`}</div>`;
}
function autoStateText(st) {
  if (!st) return '';
  const parts = [];
  if (st.locked) parts.push('Windows gesperrt');
  parts.push(`Leerlauf ${Math.round(+st.idle_s || 0)} s`);
  if (st.active_app) parts.push('Vordergrund: ' + esc(st.active_app));
  return parts.join(' · ');
}
const autoDirty = new Set();
// Sends only the fields changed here (patch keys plus `field` for in-place list edits), so a change
// made elsewhere in the meantime (API, hotkey, second window) is not overwritten by a stale copy.
// Sent right away (not debounced) and strictly in order, so a click here is never applied after a
// change that happened later elsewhere. Rapid input (slider) is throttled by its caller.
let autoQ = Promise.resolve();
function saveAuto(patch, rerender = true, field = null) {
  Object.assign(autoCfg(), patch);
  Object.keys(patch).forEach(k => autoDirty.add(k));
  if (field) autoDirty.add(field);
  const a = autoCfg(), send = {};
  autoDirty.forEach(k => { send[k] = a[k]; }); autoDirty.clear();
  const body = JSON.parse(JSON.stringify(send));  // snapshot: later local edits go in their own request
  autoQ = autoQ.then(async () => {
    try {
      const r = await api('set_automation', body);
      if (r && !autoDirty.size && autoQ === mine) S.settings.automation = r;  // newer edits pending: keep them
      if (rerender && UI.page === 'schedule' && autoQ === mine) renderPage();
    }
    catch (e) { toast(e.message, true); }
  });
  const mine = autoQ;
  if (rerender) renderPage();
}
function comboFromEvent(e) {
  const k = e.key;
  if (['Control', 'Alt', 'Shift', 'Meta', 'AltGraph'].includes(k)) return null;
  let key = k.length === 1 ? k.toUpperCase() : k;
  const map = { ' ': 'Space', ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down', Escape: 'Esc', '+': 'Plus', '-': 'Minus' };
  key = map[k] || key;
  const mods = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Win'].filter(Boolean);
  return mods.length ? [...mods, key].join('+') : null;
}

/* ===================================================================
   LAN BACKENDS (Devices page)
   =================================================================== */
const BK_KINDS = [['wled', 'WLED'], ['hue', 'Philips Hue'], ['yeelight', 'Yeelight'], ['govee', 'Govee LAN']];
const BK_PORTS = { wled: 21324, hue: 80, yeelight: 55443, govee: 4003 };
const BK_HINTS = {
  hue: 'Prisma sendet max. 10 Updates/s an die Bridge.',
  yeelight: 'Yeelight: „LAN-Steuerung“ in der Yeelight-App aktivieren. Farben werden max. 1×/s aktualisiert (Gerätelimit).',
  govee: 'Govee: „LAN Control“ in der Govee-Home-App aktivieren. Max. 25 Updates/s.',
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
function bkInput(f, ph, type = 'text', extra = '') {
  return `<input type="${type}" data-bk="${f}" data-testid="backend-${f}-input" value="${esc(UI.bk[f] ?? '')}" placeholder="${esc(ph)}" ${extra}>`;
}
const bkField = (label, html, cls = '') => `<label class="field ${cls}"><span class="lbl">${label}</span>${html}</label>`;
function backendsPanel() {
  UI.bk = UI.bk || { kind: 'wled', name: '', host: '', port: '', leds: '30', protocol: 'udp', user: '', light_id: '1' };
  const b = UI.bk, list = S.backends || [];
  return `<div class="card panel lan"><h4>${icon('wifi')} Netzwerk-Geräte <span class="dim">WLED · Philips Hue · Yeelight · Govee</span></h4>
    <div class="lan-form">
      ${bkField('Typ', `<select data-testid="backend-kind-select" data-bk="kind">${BK_KINDS.map(([k, l]) => `<option value="${k}" ${b.kind === k ? 'selected' : ''}>${l}</option>`).join('')}</select>`)}
      ${bkField(b.kind === 'hue' ? 'Bridge-IP' : 'IP-Adresse', bkInput('host', 'z. B. 192.168.1.50'), 'wide')}
      ${bkField('Port', bkInput('port', String(BK_PORTS[b.kind]), 'number', 'min="1" max="65535"'), 'num')}
      ${b.kind === 'wled' ? bkField('LEDs', bkInput('leds', '30', 'number', 'min="1" max="4096"'), 'num')
        + bkField('Protokoll', `<select data-bk="protocol"><option value="udp" ${b.protocol !== 'ddp' ? 'selected' : ''}>UDP (DRGB/DNRGB)</option><option value="ddp" ${b.protocol === 'ddp' ? 'selected' : ''}>DDP</option></select>`, 'proto') : ''}
      ${b.kind === 'hue' ? bkField('Lampe', hueLightField()) : ''}
      ${bkField('Name', bkInput('name', 'optional'), 'wide')}
    </div>
    ${b.kind === 'hue' ? huePairHtml() : ''}
    <div class="row wrap lan-actions">
      <button class="btn primary" data-testid="backend-add-btn" data-act="backend-add">${icon('plus')} Hinzufügen</button>
      <button class="btn" data-testid="backend-discover-btn" data-act="backend-discover" ${UI.discovering ? 'disabled' : ''}>${icon('search')} ${UI.discovering ? 'Suche …' : 'Im Netzwerk suchen'}</button>
      ${BK_HINTS[b.kind] ? `<span class="hint grow">${BK_HINTS[b.kind]}</span>` : ''}
    </div>
    ${UI.found && UI.found.length ? `<div class="found">${UI.found.map((f, i) => `<div class="rule"><b>${esc(f.name)}</b><span class="dim">${esc(f.kind)} · ${esc(f.host)}:${f.port}</span><button class="btn sm" data-found="${i}">${icon('plus')} Übernehmen</button></div>`).join('')}</div>` : UI.found ? '<span class="hint">Keine neuen Geräte gefunden.</span>' : ''}
    <div class="rules">${list.map(x => `<div class="rule"><span class="bk-dot ${x.status === 'offline' ? 'bad' : x.status === 'deaktiviert' ? '' : 'ok'}"></span>
        <b>${esc(x.name)}</b><span class="dim">${esc((BK_KINDS.find(k => k[0] === x.kind) || [, x.kind])[1])} · ${esc(x.host)}:${x.port}${x.kind === 'wled' ? ` · ${x.leds} LEDs · ${String(x.protocol || 'udp').toUpperCase()}` : ''}${x.kind === 'hue' ? ` · Lampe ${esc(x.light_id)}` : ''}</span>
        <span class="dim" title="${esc(x.error || '')}">${esc(x.status || '')}</span>
        <button class="btn icon ghost danger sm" data-testid="backend-remove-btn" data-backend-del="${esc(x.id)}" title="Entfernen">${icon('trash')}</button></div>`).join('')}</div>
  </div>`;
}

/* ------------------------------------------------------------ Philips Hue: link-button pairing */
// UI.huePair: { until } while waiting for the link button, { error } after a failure, else null.
// UI.hueLights: lights of the paired bridge (for the picker); UI.hueBridge: "host:port" they belong to.
const hueAddr = () => `${String(UI.bk.host || '').trim()}:${+UI.bk.port || BK_PORTS.hue}`;
function hueLightField() {
  const b = UI.bk, L = UI.hueLights;
  if (!L || !L.length || UI.hueBridge !== hueAddr()) return bkInput('light_id', 'ID, z. B. 1');
  const used = new Set((S.backends || []).filter(x => x.kind === 'hue' && `${x.host}:${x.port}` === hueAddr()).map(x => String(x.light_id)));
  return `<select data-bk="light_id" data-testid="hue-light-select">${L.map(l => `<option value="${esc(l.id)}" ${String(b.light_id) === l.id ? 'selected' : ''}>${esc(l.name)}${used.has(l.id) ? ' – bereits hinzugefügt' : ''}</option>`).join('')}</select>`;
}
function huePairHtml() {
  const b = UI.bk, P = UI.huePair || {};
  const lights = UI.hueBridge === hueAddr() ? UI.hueLights : null;
  let cls = '', body, btns;
  if (P.until) {
    cls = 'busy';
    body = `<b>Jetzt die Link-Taste an der Bridge drücken</b><span>Prisma wartet auf die Bridge … noch <span data-hue-left>${Math.max(0, Math.ceil((P.until - Date.now()) / 1000))}</span> s</span>`;
    btns = `<button class="btn sm" data-testid="hue-pair-cancel" data-act="hue-pair-cancel">Abbrechen</button>`;
  } else if (b.user) {
    cls = 'ok';
    body = lights ? `<b>Mit der Bridge gekoppelt</b><span>${lights.length} ${lights.length === 1 ? 'Lampe' : 'Lampen'} gefunden – oben auswählen und hinzufügen.</span>`
      : `<b>Benutzer eingetragen</b><span>Lampen der Bridge abrufen, um eine aus der Liste zu wählen.</span>`;
    btns = `${lights ? '' : `<button class="btn sm" data-testid="hue-lights-btn" data-act="hue-lights">${icon('refresh')} Lampen laden</button>`}
      <button class="btn sm ghost" data-testid="hue-pair-btn" data-act="hue-pair">${icon('link')} Neu koppeln</button>`;
  } else {
    body = `<b>Noch nicht gekoppelt</b><span>Einmalig nötig: Prisma fragt die Bridge um Erlaubnis, du bestätigst mit ihrer Link-Taste.</span>`;
    btns = `<button class="btn sm primary" data-testid="hue-pair-btn" data-act="hue-pair">${icon('link')} Mit Bridge koppeln</button>`;
  }
  return `<div class="hue-pair ${cls}" data-testid="hue-pair"><span class="bk-dot ${b.user ? 'ok' : ''}"></span><div class="t">${body}</div>${btns}</div>
    ${P.error ? `<span class="hint err" data-testid="hue-pair-error">${esc(P.error)}</span>` : ''}
    <details class="adv"${b.user && !lights ? ' open' : ''}><summary>Benutzernamen manuell eintragen</summary><div>${bkField('API-Benutzername', bkInput('user', 'aus der Hue-API'))}</div></details>`;
}
async function huePair() {
  const b = UI.bk;
  if (!String(b.host || '').trim()) { UI.huePair = { error: 'Bitte zuerst die IP-Adresse der Bridge eintragen.' }; return renderPage(); }
  const run = UI.huePair = { until: Date.now() + 30000 }, addr = hueAddr();
  renderPage();
  while (UI.huePair === run && Date.now() < run.until) {
    let r;
    try { r = await api('hue_pair', b.host.trim(), +b.port || BK_PORTS.hue); }
    catch (e) { if (UI.huePair === run) { UI.huePair = { error: e.message }; if (UI.page === 'devices') renderPage(); } return; }
    if (UI.huePair !== run) return;  // cancelled, or the form switched to another bridge/type
    if (r && r.user) {
      b.user = r.user; UI.huePair = null; UI.hueBridge = addr;
      toast('Mit der Hue-Bridge gekoppelt');
      return hueLoadLights();
    }
    await sleep(1000);
    const left = $('[data-hue-left]'); if (left) left.textContent = Math.max(0, Math.ceil((run.until - Date.now()) / 1000));
  }
  if (UI.huePair === run) {
    UI.huePair = { error: 'Keine Link-Taste erkannt. Taste an der Bridge drücken und erneut koppeln.' };
    if (UI.page === 'devices') renderPage();
  }
}
async function hueLoadLights() {
  const b = UI.bk, addr = hueAddr();
  try {
    const L = await api('hue_lights', b.host.trim(), +b.port || BK_PORTS.hue, b.user);
    UI.hueLights = L; UI.hueBridge = addr; UI.huePair = null;
    if (L.length && !L.some(l => l.id === String(b.light_id))) b.light_id = L[0].id;
  } catch (e) { UI.hueLights = null; UI.huePair = { error: e.message }; }
  if (UI.page === 'devices') renderPage();
}
async function backendAdd(cfg) {
  const kind = cfg.kind;
  const host = String(cfg.host || '').trim();
  const port = cfg.port === '' || cfg.port === undefined ? BK_PORTS[kind] : +cfg.port;
  if (!host || /\s/.test(host)) return toast('Bitte eine gültige IP-Adresse oder einen Hostnamen eingeben', true);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return toast('Port muss zwischen 1 und 65535 liegen', true);
  const out = { name: String(cfg.name || '').trim() || `${(BK_KINDS.find(k => k[0] === kind) || [, kind])[1]} ${host}`, host, port };
  if (kind === 'wled') {
    const leds = +cfg.leds || 30;
    if (!Number.isInteger(leds) || leds < 1 || leds > 4096) return toast('LED-Anzahl muss zwischen 1 und 4096 liegen', true);
    out.leds = leds; out.protocol = cfg.protocol === 'ddp' ? 'ddp' : 'udp';
  }
  if (kind === 'hue') {
    out.user = String(cfg.user || '').trim(); out.light_id = String(cfg.light_id || '1').trim();
    if (!out.user) return toast('Erst mit der Bridge koppeln (oder den Benutzernamen manuell eintragen)', true);
    const l = UI.hueBridge === `${host}:${port}` && (UI.hueLights || []).find(x => x.id === out.light_id);
    if (l && !String(cfg.name || '').trim()) out.name = `Hue ${l.name}`;
  }
  try {
    await api('backend_add', kind, out);
    toast(`${out.name} hinzugefügt`);
    if (kind === 'hue') {
      // stay on the bridge: the next light of the same bridge is one click away
      const used = new Set([...(S.backends || []).filter(x => x.kind === 'hue' && x.host === host && +x.port === port).map(x => String(x.light_id)), out.light_id]);
      const next = (UI.hueLights || []).find(x => !used.has(x.id));
      UI.bk = { ...UI.bk, name: '', light_id: next ? next.id : out.light_id };
    } else UI.bk = { ...UI.bk, name: '', host: '' };
    await refresh(); renderPage();
  } catch (e) { toast(e.message, true); }
}

/* ===================================================================
   SETTINGS: ambilight + audio
   =================================================================== */
function ambilightPanel() {
  const a = S.settings.ambilight || {}, st = S.ambilight || {};
  return `<div class="card panel"><h4>${icon('monitor')} Ambilight</h4>
    <div class="set-row"><div class="t"><b>Bildschirmfarben auf die LEDs</b><span>${st.available === false ? 'Bildschirmaufnahme nicht verfügbar.' : 'DXGI-Aufnahme (dxcam) mit bis zu 240 FPS, Fallback mss.'}${st.error ? ' ' + esc(st.error) : ''}</span></div>${ambToggleHtml()}</div>
    <div class="row"><div class="field" style="width:120px"><span class="lbl">Monitor</span><input type="number" min="0" max="15" value="${a.monitor ?? 0}" data-ambset="monitor"></div>
      <div class="field grow"><span class="lbl">Bildbereich</span><div class="seg">${[['edge', 'Bildrand (TV)'], ['full', 'Ganzes Bild (2D)']].map(([v, l]) => `<button data-ambmode="${v}" class="${a.mode === v ? 'on' : ''}">${l}</button>`).join('')}</div></div></div>
    <div class="set-row"><div class="t"><b>Schwarze Balken ignorieren</b><span>Letterbox/Pillarbox bei Filmen erkennen und abschneiden.</span></div><label class="switch"><input type="checkbox" data-ambset="black_bars" ${a.black_bars ? 'checked' : ''}><span></span></label></div>
    <div class="field"><div class="lbl"><span>Glättung</span></div><div class="range"><input type="range" min="0" max="95" value="${Math.round((a.smoothing ?? .35) * 100)}" data-ambset="smoothing" style="--p:${(a.smoothing ?? .35) * 100 / .95}%"><output>${Math.round((a.smoothing ?? .35) * 100)}%</output></div></div>
    <div class="field"><span class="lbl">Aufnahmerate</span><div class="seg">${[30, 60, 120].map(f => `<button data-ambfps="${f}" class="${+a.fps === f ? 'on' : ''}">${f} FPS</button>`).join('')}</div>
      <span class="hint">Die LEDs werden mit der Bildrate der Engine aktualisiert; Positionen kommen aus dem 2D-Canvas im Studio.</span></div>
  </div>`;
}
function audioPanel() {
  return `<div class="field"><span class="lbl">Audioquelle (Loopback)</span>${audioSelectHtml()}<span class="hint">Musik-Effekte und der Visualizer hören auf dieses Ausgabegerät.</span></div>`;
}
let ambQ = Promise.resolve();
function setAmb(patch) {
  UI.ambT = Date.now();
  Object.assign(S.settings.ambilight, patch);
  ambQ = ambQ.then(() => api('set_ambilight', patch)).then(r => { if (r) { S.ambilight = r; } }).catch(e => toast(e.message, true));
  return ambQ;
}
function schedItem(e, i) {
  const days = e.days || [0, 1, 2, 3, 4, 5, 6];
  const act = e.action || 'scene';
  return `<div class="card sched-item" data-si="${i}">
    <label class="switch"><input type="checkbox" data-sen ${e.enabled !== false ? 'checked' : ''}><span></span></label>
    <input type="time" data-stime value="${esc(e.time || '20:00')}">
    <div class="row wrap">
      <select data-sact><option value="scene" ${act === 'scene' ? 'selected' : ''}>Szene wechseln</option><option value="brightness" ${act === 'brightness' ? 'selected' : ''}>Helligkeit setzen</option><option value="off" ${act === 'off' ? 'selected' : ''}>Licht aus</option><option value="on" ${act === 'on' ? 'selected' : ''}>Licht an</option></select>
      ${act === 'scene' ? `<select data-sscene>${S.scenes.map(s => `<option value="${s.id}" ${e.scene === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select>` : ''}
      ${act === 'brightness' ? `<div class="range" style="min-width:200px"><input type="range" min="0" max="100" value="${e.value ?? 50}" data-sval style="--p:${e.value ?? 50}%"><output>${e.value ?? 50}%</output></div>` : ''}
    </div>
    <div class="days">${DAYS.map((d, k) => `<button data-sday="${k}" class="${days.includes(k) ? 'on' : ''}">${d}</button>`).join('')}</div>
    <button class="btn icon ghost danger" data-sdel>${icon('trash')}</button></div>`;
}
function saveSchedule(rerender = true) { api('set_schedule', S.schedule).catch(e => toast(e.message, true)); if (rerender) { renderPage(); renderNav(); } }

/* ===================================================================
   PAGE: SETTINGS
   =================================================================== */
function pageSettings() {
  const s = S.settings, demo = S.backend.demo;
  const sw = (key, title, sub) => `<div class="set-row"><div class="t"><b>${title}</b><span>${sub}</span></div><label class="switch"><input type="checkbox" data-set="${key}" ${s[key] ? 'checked' : ''}><span></span></label></div>`;
  const rg = (key, title, min, max, step, unit, v) => `<div class="field"><div class="lbl"><span>${title}</span></div><div class="range"><input type="range" data-setr="${key}" min="${min}" max="${max}" step="${step}" value="${v ?? s[key]}" style="--p:${((v ?? s[key]) - min) / (max - min) * 100}%" data-unit="${unit}"><output>${fmtS(v ?? s[key], step, unit)}</output></div></div>`;
  return `
  <div class="page-head"><div><h1>Einstellungen</h1><p>Verbindung, Farbkorrektur, Leistung und Verhalten der App.</p></div></div>
  <div class="set-grid">
    <div class="card panel"><h4>${icon('plug')} Hardware-Verbindung (OpenRGB)</h4>
      <div class="conn ${demo ? '' : 'ok'}"><span class="big"></span><div class="grow"><b>${demo ? 'Nicht verbunden' : 'Verbunden'}</b><div class="dim" style="font-size:12px">${esc(S.backend.status)}</div></div>
        <button class="btn sm" data-act="reconnect">${icon('refresh')} Verbinden</button></div>
      <div class="field"><span class="lbl">Pfad zu OpenRGB.exe</span><div class="row"><input type="text" id="orgbPath" value="${esc(s.openrgb_path)}" placeholder="z. B. C:\\OpenRGB\\OpenRGB.exe" style="flex:1">
        <button class="btn sm" data-act="find-orgb" title="Automatisch suchen">${icon('search')}</button><button class="btn sm web-hide" data-act="pick-orgb" title="Auswählen">${icon('folder')}</button></div></div>
      <div class="row"><button class="btn primary" data-act="launch-orgb" ${s.openrgb_path ? '' : 'disabled'}>${icon('play')} OpenRGB-Dienst starten</button></div>
      <details class="adv"><summary>Erweitert</summary><div>
      ${sw('openrgb_autostart', 'Dienst automatisch starten', 'Startet OpenRGB unsichtbar im Hintergrund, wenn Prisma startet.')}
      ${sw('openrgb_admin', 'Als Administrator starten', 'Nötig für RAM und Mainboard. Läuft über die Windows-Aufgabe „Prisma\\OpenRGB“ ohne Abfrage.')}
      <div class="row"><div class="field grow"><span class="lbl">Host</span><input type="text" data-sett="openrgb_host" value="${esc(s.openrgb_host)}"></div><div class="field" style="width:110px"><span class="lbl">Port</span><input type="number" data-sett="openrgb_port" value="${s.openrgb_port}"></div></div>
      </div></details>
      ${demo ? `<div class="note"><b>So verbindest du deine echte Hardware:</b><ol class="steps">
        <li>OpenRGB herunterladen von <b>openrgb.org</b> (kostenlos, Open Source) und den Ordner entpacken, z. B. nach <span class="mono">C:\\OpenRGB</span>.</li>
        <li>Oben den Pfad setzen (${icon('search')} sucht automatisch) und „OpenRGB-Dienst starten“.</li>
        <li><b>RGB Fusion, iCUE und Synapse beenden</b>, damit sie sich nicht mit Prisma streiten.</li>
        <li>Unter <b>Geräte</b> die LED-Anzahl deiner Lüfteranschlüsse (D_LED) einstellen.</li></ol></div>` : ''}
    </div>
    <div class="card panel"><h4>${icon('palette')} Farbkorrektur</h4>
      ${rg('gamma', 'Gamma (Kontrast dunkler Töne)', .5, 2.5, .05, '')}
      ${rg('saturation', 'Sättigung', 0, 150, 1, '%')}
      <div class="field"><span class="lbl">Weißabgleich</span>
        ${['r', 'g', 'b'].map((c, i) => `<div class="range"><span style="width:14px;color:${['#ff5c7a', '#5cff9a', '#5cb6ff'][i]};font-weight:700">${c.toUpperCase()}</span><input type="range" data-setr="wb_${c}" min="40" max="100" step="1" value="${s['wb_' + c]}" style="--p:${(s['wb_' + c] - 40) / 60 * 100}%;--fill:${['#ff5c7a', '#5cff9a', '#5cb6ff'][i]}" data-unit="%"><output>${s['wb_' + c]}%</output></div>`).join('')}
        <span class="hint">Wenn Weiß bläulich wirkt, Blau etwas senken.</span></div>
      <div class="row"><button class="btn sm ghost" data-act="reset-color">${icon('refresh')} Zurücksetzen</button></div>
    </div>
    <div class="card panel"><h4>${icon('gauge')} Leistung & Übergänge</h4>
      <div class="field"><span class="lbl">Bildrate</span><div class="seg">${[30, 45, 60].map(f => `<button data-fps="${f}" class="${+s.fps === f ? 'on' : ''}">${f} FPS</button>`).join('')}</div><span class="hint">60 FPS = am flüssigsten. RAM wird automatisch auf 40, Funkgeräte auf 25 FPS begrenzt.</span></div>
      ${rg('smoothing', 'Bewegungsglättung', 0, 80, 1, '%')}
      <span class="hint" id="perfInfo" style="margin-top:-8px"></span>
      ${rg('transition_ms', 'Überblendzeit beim Szenenwechsel', 0, 3000, 50, ' ms')}
      ${rg('audio_gain', 'Musik-Empfindlichkeit', 0, 300, 5, '%')}
      ${audioPanel()}
      ${S.audio.error ? `<div class="note warn">${esc(S.audio.error)}</div>` : ''}
    </div>
    ${ambilightPanel()}
    <div class="card panel"><h4>${icon('download')} Updates</h4>${updatePanel()}
      ${sw('auto_update', 'Updates automatisch installieren', 'Prisma prüft alle 6 Stunden auf GitHub und aktualisiert sich selbst. Einstellungen und Szenen bleiben erhalten.')}
    </div>
    <div class="card panel"><h4>${icon('app')} App-Verhalten</h4>
      <div class="set-row"><div class="t"><b>Mit Windows starten</b><span>Prisma startet minimiert im Infobereich.</span></div><label class="switch"><input type="checkbox" data-act-autostart ${S.autostart ? 'checked' : ''}><span></span></label></div>
      ${sw('tray', 'Beim Schließen im Infobereich bleiben', 'Das Licht läuft weiter, auch wenn das Fenster zu ist.')}
      ${sw('start_minimized', 'Minimiert starten', 'Fenster beim Start nicht anzeigen.')}
      <hr class="sep">
      <div class="row wrap"><button class="btn" data-act="reset-scenes">${icon('refresh')} Standard-Szenen wiederherstellen</button>
        <button class="btn danger web-hide" data-act="quit">${icon('power')} Prisma beenden</button></div>
      <div class="dim" style="font-size:12px">Prisma ${esc(S.version || '')} · Daten in <span class="mono">%USERPROFILE%\\.prisma</span></div>
    </div>
  </div>`;
}
function updatePanel() {
  const u = S.update || {};
  const state = u.installing ? 'Update wird installiert – Prisma startet gleich neu …'
    : u.checking ? 'Suche nach Updates …'
    : u.available ? `Version ${esc(u.latest)} ist verfügbar`
    : u.error ? esc(u.error)
    : u.latest ? 'Du hast die neueste Version' : 'Noch nicht geprüft';
  return `<div class="upd ${u.available ? 'new' : ''}"><div class="grow"><b>Prisma ${esc(S.version)}</b><div class="dim" style="font-size:12px">${state}</div></div>
    ${u.available && !u.installing ? `<button class="btn primary sm" data-act="upd-install">${icon('download')} Installieren</button>` : `<button class="btn sm" data-act="upd-check" ${u.checking || u.installing ? 'disabled' : ''}>${icon('refresh')} Prüfen</button>`}</div>
    ${u.available && u.notes ? `<div class="note" style="white-space:pre-wrap;max-height:140px;overflow:auto">${esc(u.notes)}</div>` : ''}`;
}
function fmtS(v, step, unit) { return (step < 1 ? (+v).toFixed(2) : Math.round(v)) + unit; }

/* ===================================================================
   EVENTS
   =================================================================== */
document.addEventListener('click', async e => {
  const t = e.target.closest('[data-go],[data-scene],[data-fav],[data-cat],[data-act],[data-edit],[data-dup],[data-layer],[data-tab],[data-fx],[data-sel],[data-pal],[data-color],[data-setcolor],[data-stop],[data-addstop],[data-rmstop],[data-ttype],[data-span],[data-ctl],[data-ident],[data-identz],[data-zlay],[data-zsize],[data-zfans],[data-fps],[data-sday],[data-sdel],[data-win],#pw');
  if (!t) return;
  const d = t.dataset;
  // --- remove palette stop (inside a swatch)
  if (e.target.closest('[data-rmstop]')) {
    const x = e.target.closest('[data-rmstop]'), ly = curLayer(); const cols = [...palColors(ly.params[x.dataset.rmstop])]; cols.splice(+x.dataset.i, 1);
    return setParam(x.dataset.rmstop, cols, true);
  }
  if (d.win) { if (d.win === 'close') return api('win', 'close'); return api('win', d.win); }
  if (t.id === 'pw') { const on = !S.settings.power; S.settings.power = on; UI.powerT = Date.now(); renderMaster(); updateChrome(); return api('set_power', on); }
  if (d.go) return go(d.go);
  if (d.fav !== undefined && t.matches('[data-fav]')) { e.stopPropagation(); const on = !S.favorites.includes(d.fav); S.favorites = await api('set_favorite', d.fav, on); renderQuick(); if (UI.page === 'scenes') renderPage(); return; }
  if (d.scene && t.matches('[data-scene]')) { S.settings.active_scene = d.scene; S.settings.power = true; UI.sceneT = UI.powerT = Date.now(); await api('set_scene', d.scene); renderQuick(); renderMaster(); if (UI.page === 'scenes') renderPage(); return; }
  if (d.cat) { UI.cat = d.cat; return renderPage(); }
  if (d.edit) { await editAndActivate(d.edit); UI.tab = 'effect'; return go('studio'); }
  if (d.dup) return createScene(() => api('duplicate_scene', d.dup, true), 'Szene dupliziert');
  if (d.layer && !e.target.closest('.switch')) { UI.layerId = d.layer; return renderPage(); }
  if (d.tab) { UI.tab = d.tab; return renderPage(); }
  if (d.fx) {
    const ly = curLayer(); if (!ly || ly.effect === d.fx) return;
    const def = await api('effect_defaults', d.fx);
    const keep = {}; for (const k of ['brightness', 'speed', 'palette', 'flow', 'reverse']) if (k in def && k in ly.params) keep[k] = ly.params[k];
    ly.effect = d.fx; ly.params = { ...def, ...keep };
    return saveScene(true);
  }
  if (d.sel) return setParam(d.sel, coerce(d.v), true);
  if (d.pal) return setParam(d.pal, d.v, true);
  if (d.setcolor) return setParam(d.setcolor, d.v, true);
  if (d.color) { const ly = curLayer(); return openPicker(t, ly.params[d.color], hex => { ly.params[d.color] = hex; t.style.setProperty('--c', hex); saveScene(); }); }
  if (d.stop !== undefined && t.matches('[data-stop]')) {
    const ly = curLayer(), key = d.stop, i = +d.i;
    return openPicker(t, palColors(ly.params[key])[i], hex => { const cols = [...palColors(ly.params[key])]; cols[i] = hex; ly.params[key] = cols; t.style.setProperty('--c', hex); const bar = t.closest('.palette-edit').querySelector('.palette-bar'); bar.style.background = gradCss(cols, '90deg'); saveScene(); });
  }
  if (d.addstop) { const ly = curLayer(); const cols = [...palColors(ly.params[d.addstop])]; cols.push(cols[cols.length - 1] || '#ffffff'); return setParam(d.addstop, cols, true); }
  if (d.ttype) {
    const ly = curLayer(); const t0 = { type: d.ttype };
    if (d.ttype === 'devtype') t0.dtype = S.devices[0]?.type || 'motherboard';
    if (d.ttype === 'device' || d.ttype === 'zone') t0.key = (ly.target && ly.target.key) || S.devices[0]?.key;
    if (d.ttype === 'zone') t0.zone = 0;
    ly.target = t0; return saveScene(true);
  }
  if (d.span) { curLayer().span = d.span; return saveScene(true); }
  if (d.ctl) {
    const card = t.closest('[data-dev]'), dv = device(card.dataset.dev);
    let ctl = d.ctl; if (ctl === 'hw') ctl = 'hw:' + (dv.modes.find(m => m.toLowerCase() !== 'direct') || '');
    dv.cfg.control = ctl; await api('set_device', dv.key, { control: ctl }); return renderPage();
  }
  if (d.ident) return api('identify', d.ident);
  if (d.identz !== undefined) { const key = t.closest('[data-dev]').dataset.dev; return api('identify', key, +d.identz); }
  if (d.zlay) { const { dv, zi } = zoneCtx(t); dv.cfg.zones[zi].layout = d.zlay; await api('set_zone', dv.key, zi, { layout: d.zlay }); return renderPage(); }
  if (d.zfans) { const { dv, zi } = zoneCtx(t); const zc = dv.cfg.zones[zi]; zc.fans = clamp((zc.fans || 1) + +d.zfans, 1, 12); await api('set_zone', dv.key, zi, { fans: zc.fans }); return renderPage(); }
  if (d.zsize) { const { dv, zi } = zoneCtx(t); const z = dv.zones[zi]; const n = clamp(z.leds + +d.zsize, z.min ?? 0, z.max ?? 1024); await api('resize_zone', dv.key, zi, n); await refresh(); return renderPage(); }
  if (d.fps) { S.settings.fps = +d.fps; await api('set_settings', { fps: +d.fps }); return renderPage(); }
  if (d.sday !== undefined) { const i = +t.closest('[data-si]').dataset.si, e2 = S.schedule[i]; const days = new Set(e2.days || [0, 1, 2, 3, 4, 5, 6]); days.has(+d.sday) ? days.delete(+d.sday) : days.add(+d.sday); e2.days = [...days].sort(); return saveSchedule(); }
  if (d.sdel !== undefined) { S.schedule.splice(+t.closest('[data-si]').dataset.si, 1); return saveSchedule(); }
  if (d.act) return action(d.act, t);
});
function coerce(v) { return v === 'true' ? true : v === 'false' ? false : (v !== '' && !isNaN(v) ? +v : v); }
function zoneCtx(t) { const dv = device(t.closest('[data-dev]').dataset.dev); const zi = +t.closest('[data-zone]').dataset.zone; return { dv, zi }; }

async function action(a, t) {
  const sc = editScene();
  switch (a) {
    case 'new-scene': return createScene(() => api('new_scene', 'Neue Szene', true));
    case 'add-layer': {
      const l = { id: Math.random().toString(16).slice(2, 12), target: { type: 'fans' }, effect: 'rotor', params: await api('effect_defaults', 'rotor'), span: 'zone', blend: 'normal', opacity: 1, enabled: true, paint: {} };
      sc.layers.push(l); UI.layerId = l.id; UI.tab = 'effect'; return saveScene(true);
    }
    case 'del-layer': sc.layers = sc.layers.filter(l => l.id !== UI.layerId); UI.layerId = null; return saveScene(true);
    case 'dup-layer': { const l = JSON.parse(JSON.stringify(curLayer())); l.id = Math.random().toString(16).slice(2, 12); sc.layers.push(l); UI.layerId = l.id; return saveScene(true); }
    case 'reset-params': { const ly = curLayer(); ly.params = await api('effect_defaults', ly.effect); return saveScene(true); }
    case 'del-scene': if (!confirm(`Szene „${sc.name}“ wirklich löschen?`)) return; await api('delete_scene', sc.id); UI.editId = null; await refresh(); toast('Szene gelöscht'); return renderPage();
    case 'export': {
      const blob = new Blob([JSON.stringify({ prisma: 1, scene: sc }, null, 1)], { type: 'application/json' });
      const aEl = document.createElement('a'); aEl.href = URL.createObjectURL(blob); aEl.download = sc.name.replace(/[^\w\- äöüÄÖÜß]/g, '') + '.prisma.json'; aEl.click(); return toast('Szene exportiert');
    }
    case 'import': {
      const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.json';
      inp.onchange = async () => { try { const j = JSON.parse(await inp.files[0].text()); const s = await api('import_scene', j.scene || j); await api('set_scene', s.id); UI.sceneT = Date.now(); await refresh(); UI.editId = s.id; UI.layerId = null; toast('Szene importiert'); go('studio'); } catch (e) { toast('Ungültige Datei', true); } };
      return inp.click();
    }
    case 'rescan': await api('openrgb_rescan'); await refresh(); toast('Geräte neu eingelesen'); return renderPage();
    case 'kill-conflicts': { const k = await api('kill_conflicts', conflictCache.map(c => c.name)); conflictCache = await api('conflicts'); toast(k.length ? 'Beendet: ' + k.join(', ') : 'Nichts beendet (evtl. Adminrechte nötig)', !k.length); return renderPage(); }
    case 'reconnect': await api('openrgb_reconnect'); toast('Verbinde mit OpenRGB …'); setTimeout(async () => { await refresh(); renderPage(); }, 1500); return;
    case 'find-orgb': { const p = await api('openrgb_find'); if (p) { S.settings.openrgb_path = p; toast('Gefunden: ' + p); } else toast('OpenRGB.exe nicht gefunden', true); return renderPage(); }
    case 'pick-orgb': { const p = await api('pick_openrgb'); if (p) { S.settings.openrgb_path = p; renderPage(); } return; }
    case 'launch-orgb': { const r = await api('openrgb_launch'); toast(r.msg, !r.ok); setTimeout(async () => { await refresh(); renderPage(); }, 5000); return; }
    case 'reset-color': await api('set_settings', { gamma: 1, saturation: 100, wb_r: 100, wb_g: 100, wb_b: 100 }); await refresh(); return renderPage();
    case 'reset-scenes': if (!confirm('Alle Standard-Szenen auf Werkszustand zurücksetzen? Eigene Szenen bleiben erhalten.')) return; await api('reset_scenes'); await refresh(); toast('Standard-Szenen wiederhergestellt'); return renderPage();
    case 'quit': return api('win', 'quit');
    case 'undo': return undo();
    case 'redo': return redo();
    case 'paint-fill': return paintBulk(true);
    case 'paint-clear': return paintBulk(false);
    case 'backend-add': return backendAdd(UI.bk);
    case 'hue-pair': return huePair();
    case 'hue-pair-cancel': UI.huePair = null; return renderPage();
    case 'hue-lights': return hueLoadLights();
    case 'backend-discover': {
      UI.discovering = true; renderPage();
      try { UI.found = await api('backend_discover', UI.bk.kind); } catch (e) { UI.found = []; toast(e.message, true); }
      UI.discovering = false; return renderPage();
    }
    case 'auto-cur-app': { const st = await api('automation_status'); UI.newProc = st.active_app || ''; const i = $('#newProc'); if (i) i.value = UI.newProc; if (!st.active_app) toast('Keine Vordergrund-App erkannt', true); return; }
    case 'auto-add-app': {
      const a = autoCfg(), proc = (($('#newProc') || {}).value || '').trim();
      a.app_rules.push({ process: proc, scene: S.settings.active_scene || (S.scenes[0] && S.scenes[0].id), enabled: true });
      UI.newProc = ''; return saveAuto({}, true, 'app_rules');
    }
    case 'auto-add-hk': {
      const h = UI.newHk; if (!h.combo) return toast('Erst ins Feld klicken und die Tastenkombination drücken', true);
      autoCfg().hotkeys.push({ combo: h.combo, action: h.action, scene: h.action === 'scene' ? (h.scene || (S.scenes[0] && S.scenes[0].id)) : null, enabled: true });
      UI.newHk = { ...h, combo: '' }; return saveAuto({}, true, 'hotkeys');
    }
    case 'upd-check': S.update = await api('update_check'); return renderPage();
    case 'upd-install': S.update = await api('update_install'); toast('Update wird installiert …'); return renderPage();
    case 'sched-add': S.schedule.push({ time: '22:00', action: 'scene', scene: 'night', days: [0, 1, 2, 3, 4, 5, 6], enabled: true }); return saveSchedule();
    case 'sched-templates':
      S.schedule.push({ time: '08:00', action: 'scene', scene: 'daylight', days: [0, 1, 2, 3, 4], enabled: true },
        { time: '21:30', action: 'scene', scene: 'candles', days: [0, 1, 2, 3, 4, 5, 6], enabled: true },
        { time: '23:30', action: 'scene', scene: 'night', days: [0, 1, 2, 3, 4, 5, 6], enabled: true },
        { time: '01:00', action: 'off', days: [0, 1, 2, 3, 4, 5, 6], enabled: true });
      toast('4 Vorlagen hinzugefügt'); return saveSchedule();
  }
}

document.addEventListener('input', e => {
  const t = e.target;
  if (t.type === 'range') { t.style.setProperty('--p', ((t.value - t.min) / (t.max - t.min) * 100) + '%'); }
  const d = t.dataset;
  if (t.id === 'masterR') { $('#mval').textContent = t.value + '%'; S.settings.master = +t.value; throttle('master', () => api('set_settings', { master: +t.value })); return; }
  if (t.id === 'q') { UI.q = t.value; const pos = t.selectionStart; renderPage(); const n = $('#q'); n.focus(); n.setSelectionRange(pos, pos); return; }
  if (d.p) { const ef = effect(curLayer().effect); const p = ef.params.find(x => x.key === d.p); t.nextElementSibling.textContent = fmt(t.value, p); return setParam(d.p, +t.value, false, true); }
  if (t.id === 'scName' || t.id === 'scDesc' || t.id === 'scCat') { const sc = editScene(); sc[{ scName: 'name', scDesc: 'desc', scCat: 'category' }[t.id]] = t.value; saveScene(false, 'meta:' + t.id); throttle('quick', renderQuick, 300); return; }
  if (d.setr) { const step = +t.step; t.nextElementSibling.textContent = fmtS(t.value, step, d.unit || ''); S.settings[d.setr] = +t.value; throttle('set' + d.setr, () => api('set_settings', { [d.setr]: +t.value })); return; }
  if (d.devBri !== undefined) { const dv = device(t.closest('[data-dev]').dataset.dev); t.nextElementSibling.textContent = t.value + '%'; dv.cfg.brightness = +t.value; throttle('db' + dv.key, () => api('set_device', dv.key, { brightness: +t.value })); return; }
  if (d.zoff !== undefined) { const { dv, zi } = zoneCtx(t); t.nextElementSibling.textContent = t.value + '%'; dv.cfg.zones[zi].offset = +t.value; throttle('zo' + dv.key + zi, () => api('set_zone', dv.key, zi, { offset: +t.value })); return; }
  if (d.sval !== undefined) { const i = +t.closest('[data-si]').dataset.si; S.schedule[i].value = +t.value; t.nextElementSibling.textContent = t.value + '%'; throttle('sv', () => saveSchedule(false), 300); return; }
});
document.addEventListener('change', async e => {
  const t = e.target, d = t.dataset;
  if (t.id === 'scenePick') { await editAndActivate(t.value); return renderPage(); }
  if (d.lyen) { const ly = editScene().layers.find(l => l.id === d.lyen); ly.enabled = t.checked; return saveScene(true); }
  if (d.bool) return setParam(d.bool, t.checked, true);
  if (d.tgt) { const ly = curLayer(); ly.target[d.tgt] = d.tgt === 'zone' ? +t.value : t.value; if (d.tgt === 'key' && ly.target.type === 'zone') ly.target.zone = 0; return saveScene(true); }
  if (d.set) { S.settings[d.set] = t.checked; return api('set_settings', { [d.set]: t.checked }); }
  if (d.sett) { const v = t.type === 'number' ? +t.value : t.value; S.settings[d.sett] = v; return api('set_settings', { [d.sett]: v }); }
  if (t.id === 'orgbPath') { S.settings.openrgb_path = t.value.trim(); await api('set_settings', { openrgb_path: t.value.trim() }); return renderPage(); }
  if (d.actAutostart !== undefined) { S.autostart = await api('set_autostart', t.checked); toast(S.autostart ? 'Startet jetzt mit Windows' : 'Autostart entfernt'); return; }
  if (d.devEn !== undefined) { const dv = device(t.closest('[data-dev]').dataset.dev); dv.cfg.enabled = t.checked; return api('set_device', dv.key, { enabled: t.checked }); }
  if (d.hwmode !== undefined) { const dv = device(t.closest('[data-dev]').dataset.dev); dv.cfg.control = 'hw:' + t.value; return api('set_device', dv.key, { control: dv.cfg.control }); }
  if (d.zen !== undefined) { const { dv, zi } = zoneCtx(t); dv.cfg.zones[zi].enabled = t.checked; return api('set_zone', dv.key, zi, { enabled: t.checked }); }
  if (d.zrev !== undefined) { const { dv, zi } = zoneCtx(t); dv.cfg.zones[zi].reverse = t.checked; return api('set_zone', dv.key, zi, { reverse: t.checked }); }
  if (d.zsizev !== undefined) { const { dv, zi } = zoneCtx(t); await api('resize_zone', dv.key, zi, +t.value); await refresh(); return renderPage(); }
  if (d.zfansv !== undefined) { const { dv, zi } = zoneCtx(t); const v = clamp(+t.value, 1, 12); dv.cfg.zones[zi].fans = v; await api('set_zone', dv.key, zi, { fans: v }); return renderPage(); }
  if (d.sen !== undefined) { S.schedule[+t.closest('[data-si]').dataset.si].enabled = t.checked; return saveSchedule(false); }
  if (d.stime !== undefined) { S.schedule[+t.closest('[data-si]').dataset.si].time = t.value; return saveSchedule(false); }
  if (d.sact !== undefined) { const e2 = S.schedule[+t.closest('[data-si]').dataset.si]; e2.action = t.value; if (t.value === 'scene' && !e2.scene) e2.scene = S.scenes[0].id; return saveSchedule(); }
  if (d.sscene !== undefined) { S.schedule[+t.closest('[data-si]').dataset.si].scene = t.value; return saveSchedule(false); }
});
document.addEventListener('toggle', e => { const t = e.target; if (t.dataset && t.dataset.palopen !== undefined) UI.palOpen = t.open ? t.dataset.palopen : null; }, true);
const thr = {};
function throttle(k, fn, ms = 60) { if (thr[k]) { thr[k].fn = fn; return; } thr[k] = { fn }; setTimeout(() => { const f = thr[k].fn; delete thr[k]; f(); }, ms); }
document.addEventListener('keydown', e => { if (e.key === 'Escape') closePicker(); });

/* ===================================================================
   EVENTS: studio 2.0, paint, spatial canvas, automation, LAN backends
   =================================================================== */
document.addEventListener('click', async e => {
  if (UI.suppressClick && Date.now() - UI.suppressClick < 300) { e.stopImmediatePropagation(); e.preventDefault(); UI.suppressClick = 0; return; }
  const t = e.target.closest('[data-ptool],[data-ambmode],[data-ambfps],[data-backend-del],[data-found],[data-rule-del],[data-hk-del]');
  if (!t) return;
  const d = t.dataset;
  if (d.ptool) { UI.ptool = d.ptool; for (const b of $$('[data-ptool]')) b.classList.toggle('on', b.dataset.ptool === d.ptool); return; }
  if (d.ambmode) { setAmb({ mode: d.ambmode }); for (const b of $$('[data-ambmode]')) b.classList.toggle('on', b.dataset.ambmode === d.ambmode); return; }
  if (d.ambfps) { setAmb({ fps: +d.ambfps }); for (const b of $$('[data-ambfps]')) b.classList.toggle('on', b.dataset.ambfps === d.ambfps); return; }
  if (d.backendDel) {
    await api('backend_remove', d.backendDel).catch(err => toast(err.message, true));
    await refresh(); toast('Gerät entfernt'); return renderPage();
  }
  if (d.found !== undefined) {
    const f = UI.found[+d.found]; UI.found.splice(+d.found, 1);
    if (f.kind === 'hue') {
      UI.bk = { ...UI.bk, kind: 'hue', host: f.host, port: String(f.port || ''), name: '', user: '' }; UI.huePair = null;
      toast('Bridge übernommen – jetzt koppeln'); return renderPage();
    }
    return backendAdd({ ...UI.bk, ...f, leds: UI.bk.leds });
  }
  if (d.ruleDel !== undefined) { const a = autoCfg(); a.app_rules.splice(+t.closest('[data-rule]').dataset.rule, 1); return saveAuto({}, true, 'app_rules'); }
  if (d.hkDel !== undefined) { const a = autoCfg(); a.hotkeys.splice(+t.closest('[data-hk]').dataset.hk, 1); return saveAuto({}, true, 'hotkeys'); }
}, true);

document.addEventListener('input', e => {
  const t = e.target, d = t.dataset;
  if (d.lyop !== undefined) {
    const ly = curLayer(); if (!ly) return;
    const v = clamp(+t.value, 0, 100);
    ly.opacity = Math.round(v) / 100; t.nextElementSibling.textContent = Math.round(v) + '%';
    return saveScene(false, 'op:' + ly.id);
  }
  if (d.paintcolor !== undefined) { UI.paintColor = t.value; return; }
  if (d.bk) { UI.bk[d.bk] = t.value; return; }
  if (t.id === 'newProc') { UI.newProc = t.value; return; }
  if (d.ambset === 'smoothing') { t.nextElementSibling.textContent = t.value + '%'; throttle('ambsm', () => setAmb({ smoothing: +t.value / 100 }), 120); return; }
  if (d.auto === 'idle_dim') { t.nextElementSibling.textContent = t.value + '%'; autoCfg().idle_dim = +t.value; throttle('autodim', () => saveAuto({}, false, 'idle_dim'), 200); return; }
});

document.addEventListener('change', async e => {
  const t = e.target, d = t.dataset;
  if (d.lyblend !== undefined) { const ly = curLayer(); if (!ly) return; ly.blend = t.value; return saveScene(true); }
  if (d.lyop !== undefined) { const ly = curLayer(); if (ly) { ly.opacity = clamp(+t.value, 0, 100) / 100; saveScene(false, 'op:' + ly.id); } return; }
  if (d.paintcolor !== undefined) { UI.paintColor = t.value; return; }
  if (d.paintdev !== undefined) { UI.paintDev = t.value; const ly = curLayer(); if (ly && ly.effect === 'paint' && ly.target && ly.target.type !== 'device') UI.paintDev = t.value; return renderPage(); }
  if (d.audiodev !== undefined) {
    const v = t.value || null; S.settings.audio_device = v;
    for (const o of $$('[data-audiodev]')) if (o !== t) o.value = t.value;
    return api('set_audio_device', v).catch(err => toast(err.message, true));
  }
  if (d.ambon !== undefined) { for (const o of $$('[data-ambon]')) o.checked = t.checked; return setAmb({ enabled: t.checked }); }
  if (d.ambset) {
    const v = t.type === 'checkbox' ? t.checked : t.type === 'range' ? +t.value / 100 : +t.value;
    return setAmb({ [d.ambset]: v });
  }
  if (d.bk) {
    UI.bk[d.bk] = t.value;
    if (d.bk === 'kind') { UI.bk.port = ''; UI.found = null; UI.huePair = null; renderPage(); }
    else if (UI.bk.kind === 'hue' && (d.bk === 'host' || d.bk === 'port' || d.bk === 'user')) {
      // re-render only when the pairing box changes (keeps the DOM stable while the form is filled in)
      let dirty = d.bk === 'user' || !!UI.huePair || (!!UI.hueLights && UI.hueBridge !== hueAddr());
      if (d.bk !== 'user' && UI.bk.user && UI.hueBridge && UI.hueBridge !== hueAddr()) { UI.bk.user = ''; dirty = true; }  // paired with another bridge
      UI.huePair = null;
      if (dirty) renderPage();
    }
    return;
  }
  if (d.auto) {
    const v = t.type === 'checkbox' ? t.checked : t.type === 'number' || t.type === 'range' ? +t.value : (t.value || null);
    const patch = { [d.auto]: v };
    if (d.auto === 'lock_action' && v === 'scene' && !autoCfg().lock_scene) patch.lock_scene = (scene('night') || S.scenes[0] || {}).id || null;
    if (d.auto === 'idle_action' && v === 'scene' && !autoCfg().idle_scene) patch.idle_scene = (scene('night') || S.scenes[0] || {}).id || null;
    return saveAuto(patch);
  }
  if (d.appProc !== undefined) { autoCfg().app_rules[+t.closest('[data-rule]').dataset.rule].process = t.value.trim(); return saveAuto({}, false, 'app_rules'); }
  if (d.ruleScene !== undefined) { autoCfg().app_rules[+t.closest('[data-rule]').dataset.rule].scene = t.value || null; return saveAuto({}, false, 'app_rules'); }
  if (d.ruleEn !== undefined) { autoCfg().app_rules[+t.closest('[data-rule]').dataset.rule].enabled = t.checked; return saveAuto({}, false, 'app_rules'); }
  if (d.hkAction !== undefined) { const h = autoCfg().hotkeys[+t.closest('[data-hk]').dataset.hk]; h.action = t.value; if (t.value === 'scene' && !h.scene) h.scene = S.scenes[0] && S.scenes[0].id; return saveAuto({}, true, 'hotkeys'); }
  if (d.hkScene !== undefined) { autoCfg().hotkeys[+t.closest('[data-hk]').dataset.hk].scene = t.value || null; return saveAuto({}, false, 'hotkeys'); }
  if (d.hkEn !== undefined) { autoCfg().hotkeys[+t.closest('[data-hk]').dataset.hk].enabled = t.checked; return saveAuto({}, true, 'hotkeys'); }
  if (d.newhk) { UI.newHk[d.newhk] = t.value; if (d.newhk === 'action') renderPage(); return; }
  if (d.devMaxfps !== undefined) { const dv = device(t.closest('[data-dev]').dataset.dev); const v = clamp(+t.value || 0, 0, 240); dv.cfg.max_fps = v; return api('set_device', dv.key, { max_fps: v }); }
});

/* ------------------------------------------------------------ keyboard: undo/redo + hotkey recorder */
document.addEventListener('keydown', e => {
  const t = e.target;
  // scene tiles act like buttons: Enter/Space activates the focused tile
  if ((e.key === 'Enter' || e.key === ' ') && t && t.matches && t.matches('.scene[data-scene], .scene[data-act]')) {
    e.preventDefault(); t.click(); return;
  }
  if (t && t.dataset && t.dataset.hkrec !== undefined) {
    if (e.key === 'Tab') return;
    e.preventDefault();
    if (e.key === 'Backspace' || e.key === 'Delete') { UI.newHk.combo = ''; t.value = ''; return; }
    const c = comboFromEvent(e); if (c) { UI.newHk.combo = c; t.value = c; }
    return;
  }
  const typing = t && (t.isContentEditable || (t.tagName === 'INPUT' && !['range', 'checkbox', 'color', 'button'].includes(t.type)) || t.tagName === 'TEXTAREA');
  if (UI.page !== 'studio' || typing || !(e.ctrlKey || e.metaKey)) return;
  const k = e.key.toLowerCase();
  if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
  else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); redo(); }
});

/* ------------------------------------------------------------ pointer: layer drag & drop, spatial canvas, paint */
// opening an audio device selector re-reads the device list (new headphones etc.); the result
// arrives through the frame's device-list version and reloadAudioDevices()
document.addEventListener('focusin', e => {
  if (e.target.matches && e.target.matches('[data-audiodev]')) api('audio_devices', true).catch(() => {});
});
document.addEventListener('pointerdown', e => {
  if (e.button !== 0) return;
  const t = e.target;
  // paint strokes
  const pc = t.closest('canvas[data-paint-dev]');
  if (pc) {
    e.preventDefault();
    UI.strokeId = (UI.strokeId || 0) + 1;
    UI.painting = pc; paintAt(pc, e);
    return;
  }
  // spatial canvas: move / resize device rectangles
  const box = t.closest('.sp-dev');
  if (box) {
    e.preventDefault();
    const sp = box.closest('.spatial'), r = sp.getBoundingClientRect(), dv = device(box.dataset.canvasDev);
    if (!dv) return;
    UI.spDrag = { box, dv, sp: r, x0: e.clientX, y0: e.clientY, c0: { ...dv.cfg.canvas }, resize: !!t.closest('[data-sp-resize]'), moved: false };
    UI.dragging = true;
    return;
  }
  // layer list reordering
  const item = t.closest('[data-testid="layer-item"]');
  if (item && !t.closest('.switch')) UI.lDrag = { id: item.dataset.layer, x0: e.clientX, y0: e.clientY, active: false, el: item };
});
document.addEventListener('pointermove', e => {
  if (UI.painting) { if (e.buttons & 1) paintAt(UI.painting, e); return; }
  const sd = UI.spDrag;
  if (sd) {
    const dx = (e.clientX - sd.x0) / sd.sp.width, dy = (e.clientY - sd.y0) / sd.sp.height;
    if (Math.abs(dx) + Math.abs(dy) > .002) sd.moved = true;
    const c = { ...sd.c0 };
    if (sd.resize) { c.w = clamp(sd.c0.w + dx, .03, 1 - c.x); c.h = clamp(sd.c0.h + dy, .03, 1 - c.y); }
    else { c.x = clamp(sd.c0.x + dx, 0, 1 - c.w); c.y = clamp(sd.c0.y + dy, 0, 1 - c.h); }
    sd.c = c;
    Object.assign(sd.box.style, { left: c.x * 100 + '%', top: c.y * 100 + '%', width: c.w * 100 + '%', height: c.h * 100 + '%' });
    return;
  }
  const ld = UI.lDrag;
  if (ld) {
    if (!ld.active && Math.hypot(e.clientX - ld.x0, e.clientY - ld.y0) > 5) { ld.active = true; ld.el.classList.add('dragging'); UI.dragging = true; }
    if (ld.active) {
      const over = document.elementFromPoint(e.clientX, e.clientY);
      const tgt = over && over.closest('[data-testid="layer-item"]');
      for (const it of $$('[data-testid="layer-item"]')) it.classList.toggle('drop', it === tgt && it !== ld.el);
    }
  }
});
document.addEventListener('pointerup', async e => {
  if (UI.painting) { UI.painting = null; renderPage(); return; }
  const sd = UI.spDrag;
  if (sd) {
    UI.spDrag = null; UI.dragging = false;
    if (!sd.moved || !sd.c) return;
    sd.dv.cfg.canvas = sd.c;
    try { const r = await api('set_device_layout', sd.dv.key, sd.c); if (r) { sd.dv.cfg.canvas = r.canvas; sd.dv.xy = r.xy; } } catch (err) { toast(err.message, true); }
    return;
  }
  const ld = UI.lDrag; UI.lDrag = null;
  if (!ld || !ld.active) return;
  UI.dragging = false; UI.suppressClick = Date.now();
  const over = document.elementFromPoint(e.clientX, e.clientY);
  const tgt = over && over.closest('[data-testid="layer-item"]');
  const sc = editScene();
  if (tgt && sc && tgt.dataset.layer !== ld.id) {
    const from = sc.layers.findIndex(l => l.id === ld.id), to = sc.layers.findIndex(l => l.id === tgt.dataset.layer);
    if (from >= 0 && to >= 0) { const [m] = sc.layers.splice(from, 1); sc.layers.splice(to, 0, m); return saveScene(true); }
  }
  renderPage();
});
document.addEventListener('dblclick', async e => {
  const box = e.target.closest('.sp-dev'); if (!box) return;
  const dv = device(box.dataset.canvasDev); if (!dv) return;
  const c = { ...dv.cfg.canvas, rotation: ((dv.cfg.canvas.rotation || 0) + 15) % 360 };
  box.style.transform = `rotate(${c.rotation}deg)`;
  const r = await api('set_device_layout', dv.key, c).catch(err => toast(err.message, true));
  if (r) { dv.cfg.canvas = r.canvas; dv.xy = r.xy; }
});

/* ------------------------------------------------------------ boot */
function initWin() {
  const ic = { min: 'min', max: 'max', close: 'close' };
  $$('[data-win]').forEach(b => b.innerHTML = icon(ic[b.dataset.win]));
  window.addEventListener('pywebviewready', () => document.body.classList.remove('web'));
  if (window.pywebview) document.body.classList.remove('web');
}
(async function boot() {
  initWin();
  try { await refresh(); } catch (e) { $('#main').innerHTML = `<div class="page"><div class="empty">${icon('warn')}<div>Verbindung zum Prisma-Dienst fehlgeschlagen.</div></div></div>`; return; }
  renderPage();
  connectWs();
  requestAnimationFrame(raf);
})();
