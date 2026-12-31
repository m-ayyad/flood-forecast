/* Coastal flood forecast map. Reads data/manifest.json and the files it lists (written by operational/py/ops_web.py). */
"use strict";

const DATA = "data/";
const COLORS = { p05: "#9cc4f2", p50: "#257de0", p95: "#0b3f80", envelope: "#f47230", ground: "#8a6d3b", band: "rgba(156,196,242,0.45)" };
const RUNS = [
  { key: "p50", label: "50th percentile", hint: "Most likely water level." },
  { key: "p05", label: "5th percentile", hint: "Low scenario: 95% chance the water is higher than this." },
  { key: "p95", label: "95th percentile", hint: "High scenario: 5% chance the water is higher than this." },
];
const M2FT = 3.28084;
const TZ = "America/New_York";

let manifest, map, overlays = {}, gaugeLayer, clickMarker, chart, current = "p50", ver = "";
let mode = "max", frameIdx = 0, frameTimes = [], playing = null;
const cubeCache = {};

/* ---------- formatting ---------- */
const parseUTC = (s) => new Date(s.replace(" ", "T").replace(/Z?$/, "Z"));
const fmtLocal = (d) => d.toLocaleString("en-US", { timeZone: TZ, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const fmtUTC = (d) => d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
const ft = (m) => (m * M2FT).toFixed(1);
/* display units for water depth: "ft" (default) or "m", remembered in this browser */
let UNIT = (() => { try { return localStorage.getItem("unit") === "m" ? "m" : "ft"; } catch (e) { return "ft"; } })();
const toU = (m) => (UNIT === "ft" ? m * M2FT : m);                       // metres -> display unit
const fmtU = (m) => (UNIT === "ft" ? `${ft(m)} ft (${m.toFixed(2)} m)` : `${m.toFixed(2)} m (${ft(m)} ft)`);
let lastPoint = null;

/* ---------- lat/lon -> UTM zone 18N (GRS80; NAD83 and WGS84 agree to ~1 m here) ---------- */
function toUTM18(lat, lon) {
  const a = 6378137, f = 1 / 298.257222101, k0 = 0.9996, lon0 = -75 * Math.PI / 180;
  const e2 = f * (2 - f), ep2 = e2 / (1 - e2);
  const phi = lat * Math.PI / 180, lam = lon * Math.PI / 180;
  const N = a / Math.sqrt(1 - e2 * Math.sin(phi) ** 2);
  const T = Math.tan(phi) ** 2, C = ep2 * Math.cos(phi) ** 2, A = Math.cos(phi) * (lam - lon0);
  const M = a * ((1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256) * phi
    - (3 * e2 / 8 + 3 * e2 ** 2 / 32 + 45 * e2 ** 3 / 1024) * Math.sin(2 * phi)
    + (15 * e2 ** 2 / 256 + 45 * e2 ** 3 / 1024) * Math.sin(4 * phi)
    - (35 * e2 ** 3 / 3072) * Math.sin(6 * phi));
  const x = k0 * N * (A + (1 - T + C) * A ** 3 / 6 + (5 - 18 * T + T ** 2 + 72 * C - 58 * ep2) * A ** 5 / 120) + 500000;
  const y = k0 * (M + N * Math.tan(phi) * (A ** 2 / 2 + (5 - T + 9 * C + 4 * C ** 2) * A ** 4 / 24
    + (61 - 58 * T + T ** 2 + 600 * C - 330 * ep2) * A ** 6 / 720));
  return [x, y];
}

/* ---------- water-level cube reader (layout in operational/py/ops_cube.py) ---------- */
const rangeCache = new Map();  // one download per byte range, shared by overlapping clicks
function fetchRange(url, start, end) {
  const key = `${url}|${start}|${end}`;
  if (!rangeCache.has(key)) {
    const get = async () => {
      // no-store: browsers can fail overlapping range requests that go through their cache; the ?c= version keeps data fresh
      const r = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, cache: "no-store" });
      if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
      return { buf: await r.arrayBuffer(), full: r.status === 200 };
    };
    const p = get().catch(() => new Promise((ok) => setTimeout(ok, 300)).then(get));  // one retry
    p.catch(() => rangeCache.delete(key));
    rangeCache.set(key, p);
  }
  return rangeCache.get(key);
}
async function cubeOpen(url) {
  if (cubeCache[url]) return cubeCache[url];
  const p = (async () => {
    let { buf, full } = await fetchRange(url, 0, 65535);
    const dv = new DataView(buf);
    const magic = new TextDecoder().decode(new Uint8Array(buf, 0, 8));
    if (magic !== "WSECUBE1") throw new Error("not a water-level file");
    const n = dv.getUint32(8, true);
    const h = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 12, n)));
    const nidx = h.ncx * h.ncy * 12;
    let index;
    if (full || h.index_offset + nidx <= buf.byteLength) index = buf.slice(h.index_offset, h.index_offset + nidx);
    else index = (await fetchRange(url, h.index_offset, h.index_offset + nidx - 1)).buf;
    return { h, index: new DataView(index), full: full ? buf : null, times: h.times_utc.map((t) => new Date(t)) };
  })();
  cubeCache[url] = p;
  try { return await p; } catch (e) { delete cubeCache[url]; throw e; }
}
async function inflate(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
  return await new Response(s).arrayBuffer();
}
const landCache = {};
async function cellKind(dom, x, y) {  // 1 land, 2 near-shore water (coloured lighter), 0 other water; null = unknown
  const m = dom.land_mask;
  if (!m) return null;
  if (!landCache[dom.id]) landCache[dom.id] = fetch(DATA + m.file + ver).then((r) => r.arrayBuffer()).then(inflate).then((b) => new Uint8Array(b));
  const v = await landCache[dom.id], gt = m.geotransform;
  const col = Math.floor((x - gt[0]) / gt[1]), row = Math.floor((y - gt[3]) / gt[5]);
  if (row < 0 || col < 0 || row >= m.ny || col >= m.nx) return null;
  if (!m.encoding || m.encoding.includes("packbits")) { const i = row * m.nx + col; return (v[i >> 3] >> (7 - (i & 7))) & 1; }
  return v[row * m.nx + col];
}
const blockCache = new Map();  // decoded blocks, most recent last; the oldest are dropped past BLOCK_MAX
const BLOCK_MAX = 400;
function cubeBlock(url, k) {  // Int16Array of one block (all planes), or null when the block is not stored
  const key = `${url}#${k}`;
  if (blockCache.has(key)) { const p = blockCache.get(key); blockCache.delete(key); blockCache.set(key, p); return p; }
  const p = (async () => {
    const c = await cubeOpen(url), h = c.h;
    const off = c.index.getUint32(k * 12, true) + c.index.getUint32(k * 12 + 4, true) * 2 ** 32;
    const len = c.index.getUint32(k * 12 + 8, true);
    if (len === 0) return null;
    const raw = c.full ? c.full.slice(off, off + len) : (await fetchRange(url, off, off + len - 1)).buf;
    const v = new Int16Array(await inflate(raw));
    if (h.encoding === "delta-x") {  // each row stored as differences: running sum (Int16Array wraps like the writer)
      const C = h.chunk;
      for (let r0 = 0; r0 < v.length; r0 += C) for (let j = 1; j < C; j++) v[r0 + j] = v[r0 + j - 1] + v[r0 + j];
    }
    return v;
  })();
  p.catch(() => blockCache.delete(key));
  blockCache.set(key, p);
  while (blockCache.size > BLOCK_MAX) blockCache.delete(blockCache.keys().next().value);
  return p;
}
async function cubePoint(url, x, y) {
  const c = await cubeOpen(url), h = c.h, gt = h.geotransform;
  const col = Math.floor((x - gt[0]) / gt[1]), row = Math.floor((y - gt[3]) / gt[5]);
  if (row < 0 || col < 0 || row >= h.ny || col >= h.nx) return null;
  const k = Math.floor(row / h.chunk) * h.ncx + Math.floor(col / h.chunk);
  const v = await cubeBlock(url, k);
  if (!v) return { times: c.times, ground: null, wse: null, row, col };
  const cc = h.chunk * h.chunk, i = (row % h.chunk) * h.chunk + (col % h.chunk);
  const val = (p) => (v[p * cc + i] === h.nodata || (h.hidden !== null && h.hidden !== undefined && v[p * cc + i] === h.hidden) ? null : v[p * cc + i] * h.scale);
  const hidden = h.hidden !== null && h.hidden !== undefined && v[cc + i] === h.hidden;
  const wse = [];
  for (let p = 1; p <= h.nt; p++) wse.push(val(p));
  return { times: c.times, ground: val(0), wse: hidden ? null : wse, hidden, row, col };
}

/* ---------- 5 m flood map (zoomed in): 40 m water level minus 5 m ground (operational/py/ops_fine.py) ---------- */
const maskCache = {};
function fineMask(r) {  // bit per 5 m spot: 1 = may be wet in this run (joined to the open water)
  const u = DATA + r.fine_mask + ver;
  if (!maskCache[u]) { maskCache[u] = fetch(u).then((q) => q.arrayBuffer()).then(inflate).then((b) => new Uint8Array(b)); maskCache[u].catch(() => delete maskCache[u]); }
  return maskCache[u];
}
const maskBit = (m, i) => (m[i >> 3] >> (7 - (i & 7))) & 1;
const NODATA16 = -32768, HIDDEN16 = -32767;
let fineLayer = null;
const fineTiles = new Map();
const fineZoom = () => Math.min(...manifest.domains.filter((d) => d.fine).map((d) => d.fine.zoom_min), 99);
const fineActive = () => fineLayer && map.getZoom() >= fineZoom();
let RGB = [];

async function planTile(st) {  // which 5 m spot each pixel shows, and the blocks it needs (done once per tile and run)
  const { coords } = st, z = coords.z, N = 16, S = 256 / N, W = N + 1;
  const LX = new Float64Array(W * W), LY = new Float64Array(W * W);
  for (let a = 0; a <= N; a++) for (let b = 0; b <= N; b++) {
    const ll = map.unproject(L.point(coords.x * 256 + b * S, coords.y * 256 + a * S), z);
    const [x, y] = toUTM18(ll.lat, ll.lng);
    LX[a * W + b] = x; LY[a * W + b] = y;
  }
  const xmin = Math.min(...LX), xmax = Math.max(...LX), ymin = Math.min(...LY), ymax = Math.max(...LY);
  st.parts = [];
  for (const dom of manifest.domains) {
    const F = dom.fine, r = runOf(dom, st.run);
    if (!F || !r || !r.fine_mask || !r.wse_cube) continue;
    const gt = F.geotransform, res = gt[1];
    if (xmax < gt[0] || xmin > gt[0] + F.nx * res || ymin > gt[3] || ymax < gt[3] - F.ny * res) continue;
    const gUrl = DATA + F.ground + ver, cUrl = DATA + r.wse_cube + ver;
    const [gc, cc, mask] = await Promise.all([cubeOpen(gUrl), cubeOpen(cUrl), fineMask(r)]);
    const gh = gc.h, ch = cc.h, k = F.factor;
    const P = [], GB = [], GI = [], CB = [], CI = [];
    for (let i = 0; i < 256; i++) {
      const fa = (i + 0.5) / S, a0 = Math.min(N - 1, Math.floor(fa)), ta = fa - a0;
      for (let j = 0; j < 256; j++) {
        const fb = (j + 0.5) / S, b0 = Math.min(N - 1, Math.floor(fb)), tb = fb - b0;
        const q = a0 * W + b0;
        const x = (LX[q] * (1 - tb) + LX[q + 1] * tb) * (1 - ta) + (LX[q + W] * (1 - tb) + LX[q + W + 1] * tb) * ta;
        const y = (LY[q] * (1 - tb) + LY[q + 1] * tb) * (1 - ta) + (LY[q + W] * (1 - tb) + LY[q + W + 1] * tb) * ta;
        const col = Math.floor((x - gt[0]) / res), row = Math.floor((gt[3] - y) / res);
        if (col < 0 || row < 0 || col >= F.nx || row >= F.ny) continue;
        if (!maskBit(mask, row * F.nx + col)) continue;  // never wet in this run
        const crow = Math.floor(row / k), ccol = Math.floor(col / k);
        P.push(i * 256 + j);
        GB.push(Math.floor(row / gh.chunk) * gh.ncx + Math.floor(col / gh.chunk)); GI.push((row % gh.chunk) * gh.chunk + (col % gh.chunk));
        CB.push(Math.floor(crow / ch.chunk) * ch.ncx + Math.floor(ccol / ch.chunk)); CI.push((crow % ch.chunk) * ch.chunk + (ccol % ch.chunk));
      }
    }
    if (!P.length) continue;
    const gIds = [...new Set(GB)], cIds = [...new Set(CB)];
    const [gBl, cBl] = await Promise.all([Promise.all(gIds.map((b) => cubeBlock(gUrl, b))), Promise.all(cIds.map((b) => cubeBlock(cUrl, b)))]);
    const cc2 = ch.chunk * ch.chunk;
    const cmax = cBl.map((v) => {  // highest hourly level of each cell (for the "highest flood" map)
      if (!v) return null;
      const m = new Int16Array(cc2).fill(NODATA16);
      for (let p = 1; p <= ch.nt; p++) for (let i = 0; i < cc2; i++) { const w = v[p * cc2 + i]; if (w > m[i]) m[i] = w; }
      return m;
    });
    const gSlot = new Map(gIds.map((b, i) => [b, i])), cSlot = new Map(cIds.map((b, i) => [b, i]));
    const n = P.length, part = { P: new Int32Array(n), G: new Int16Array(n), S: new Uint16Array(n), CI: new Int32Array(n),
      cBl, cmax, cc: cc2, nt: ch.nt, thr: Math.round((F.min_depth_m || 0.03) * 100) };
    let m = 0;
    for (let q = 0; q < n; q++) {
      const g = gBl[gSlot.get(GB[q])], c = cBl[cSlot.get(CB[q])];
      if (!g || !c) continue;
      const gv = g[GI[q]];
      if (gv === NODATA16) continue;
      part.P[m] = P[q]; part.G[m] = gv; part.S[m] = cSlot.get(CB[q]); part.CI[m] = CI[q]; m++;
    }
    for (const key of ["P", "G", "S", "CI"]) part[key] = part[key].subarray(0, m);
    st.parts.push(part);
  }
}
function paintTile(st) {
  const ctx = st.c.getContext("2d"), img = ctx.createImageData(256, 256), D = img.data;
  const plane = mode === "max" ? -1 : frameIdx + 1;
  for (const pt of st.parts || []) {
    if (plane > pt.nt) continue;
    for (let n = 0; n < pt.P.length; n++) {
      const s = pt.S[n];
      const v = plane < 0 ? pt.cmax[s][pt.CI[n]] : pt.cBl[s][plane * pt.cc + pt.CI[n]];
      if (v <= HIDDEN16) continue;  // no level here (dry and away from water, or withheld)
      const d = v - pt.G[n];  // cm
      if (d <= pt.thr) continue;
      const f = d * 0.01 * M2FT, cls = f < 1 ? 0 : f < 2 ? 1 : f < 3 ? 2 : 3, rgb = RGB[cls], o = pt.P[n] * 4;
      D[o] = rgb[0]; D[o + 1] = rgb[1]; D[o + 2] = rgb[2]; D[o + 3] = 220;
    }
  }
  ctx.putImageData(img, 0, 0);
}
function repaintFine() { if (fineActive()) for (const st of fineTiles.values()) if (st.parts) paintTile(st); }
function setupFine() {
  if (!manifest.domains.some((d) => d.fine)) return;
  RGB = manifest.depth_legend.map((l) => [1, 3, 5].map((i) => parseInt(l.color.slice(i, i + 2), 16)));
  const FineLayer = L.GridLayer.extend({
    createTile(coords, done) {
      const c = document.createElement("canvas"); c.width = c.height = 256;
      const st = { c, coords, run: current };
      fineTiles.set(this._tileCoordsToKey(coords), st);
      planTile(st).then(() => { paintTile(st); done(null, c); }).catch((e) => { console.error(e); done(null, c); });
      return c;
    },
  });
  map.createPane("fine").style.zIndex = 350;  // above the base map (street or satellite), below markers
  fineLayer = new FineLayer({ pane: "fine", minZoom: fineZoom(), maxZoom: 22, opacity: +document.getElementById("opacity").value, updateWhenZooming: false });
  fineLayer.on("tileunload", (e) => fineTiles.delete(fineLayer._tileCoordsToKey(e.coords)));
  fineLayer.addTo(map);
  map.on("zoomend", fineSwitch);
  fineSwitch();
}
function fineSwitch() {  // zoomed in: the 5 m layer; zoomed out: the 40 m pictures
  const op = +document.getElementById("opacity").value, on = fineActive();
  Object.values(overlays).forEach((o) => o.setOpacity(on ? 0 : op));
  document.getElementById("resnote").textContent = !fineLayer ? "" : on
    ? "Zoomed in: depths on 5 m ground."
    : "Zoomed out: 40 m model cells. Zoom in for 5 m detail at the shore.";
}

/* ---------- CSV ---------- */
async function csv(url) {
  const t = await (await fetch(url)).text();
  const lines = t.trim().split(/\r?\n/);
  const head = lines[0].split(",");
  return lines.slice(1).map((l) => { const q = l.split(","); const o = {}; head.forEach((k, i) => (o[k] = q[i])); return o; });
}

/* ---------- map ---------- */
function runOf(dom, key) { return dom.runs.find((r) => r.id === `${dom.id}_${key}`); }

function overlayUrl(r) {
  if (mode === "max") return DATA + r.depth_png + ver;
  if (!r.frames_dir) return null;
  return DATA + r.frames_dir + String(frameIdx).padStart(3, "0") + ".png" + ver;
}
function setFrame(i) {
  frameIdx = Math.max(0, Math.min(frameTimes.length - 1, i));
  document.getElementById("timeslider").value = frameIdx;
  const t = frameTimes[frameIdx];
  document.getElementById("timelabel").textContent = `${fmtLocal(t)} ET (${fmtUTC(t)})`;
  for (const dom of manifest.domains) {
    const r = runOf(dom, current);
    if (r && overlays[dom.id]) { const u = overlayUrl(r); if (u) overlays[dom.id].setUrl(u); }
  }
  repaintFine();
  if (chart) chart.update("none");
}
const loaded = new Set();
function preload(from = frameIdx, n = 12) {  // the next few frames, so playing does not flicker
  for (const dom of manifest.domains) {
    const r = runOf(dom, current);
    if (!r || !r.frames_dir) continue;
    for (let k = 0; k < n; k++) {
      const i = (from + k) % frameTimes.length, u = DATA + r.frames_dir + String(i).padStart(3, "0") + ".png" + ver;
      if (!loaded.has(u)) { loaded.add(u); const im = new Image(); im.src = u; }
    }
  }
}
function setMode(m) {
  mode = m;
  document.querySelectorAll("#modepick button").forEach((b) => { const on = b.dataset.mode === m; b.className = on ? "on" : ""; b.setAttribute("aria-checked", on); });
  document.getElementById("timebox").style.display = m === "time" ? "" : "none";
  const w = manifest.run_window_utc.map(parseUTC);
  document.getElementById("modehint").textContent = m === "max"
    ? `The map shows the deepest water each place reaches at any time during the forecast (${fmtLocal(w[0])} – ${fmtLocal(w[1])} ET). Places do not all flood at the same time; use “At a chosen time” to see when.`
    : "The map shows the flood depth on land at the chosen time. Move the slider or press play.";
  document.getElementById("legend-title").textContent = m === "max" ? "Highest flood depth on land during the forecast" : "Flood depth on land at the chosen time";
  if (m === "time") preload(); else stop();
  drawOverlays();
  repaintFine();
  if (chart) chart.update("none");
}
function stop() { if (playing) { clearInterval(playing); playing = null; } document.getElementById("play").textContent = "▶"; }
function togglePlay() {
  if (playing) return stop();
  document.getElementById("play").textContent = "❚❚";
  const step = frameTimes.length > 200 ? 150 : 400;  // 15-min frames play faster
  playing = setInterval(() => { setFrame(frameIdx >= frameTimes.length - 1 ? 0 : frameIdx + 1); preload(frameIdx + 1); }, step);
}
function drawOutlines() {
  for (const dom of manifest.domains) {
    if (!dom.outline_latlon) continue;
    // dark dashes on a white halo: visible on both the street map and satellite
    L.polygon(dom.outline_latlon, { color: "#ffffff", weight: 5, opacity: 0.9, fill: false, interactive: false }).addTo(map);
    L.polygon(dom.outline_latlon, { color: "#1a1a1a", weight: 2.5, dashArray: "8 6", fill: false, interactive: false }).addTo(map);
    const top = dom.outline_latlon.reduce((a, p) => (p[0] > a[0] ? p : a));
    L.marker(top, { icon: L.divIcon({ className: "domain-label", html: dom.label, iconSize: null }), interactive: false }).addTo(map);
  }
}

function drawOverlays() {
  Object.values(overlays).forEach((o) => map.removeLayer(o));
  overlays = {};
  const op = +document.getElementById("opacity").value;
  for (const dom of manifest.domains) {
    const r = runOf(dom, current);
    if (!r || !r.depth_png) continue;
    const url = overlayUrl(r);
    if (url) overlays[dom.id] = L.imageOverlay(url, r.bounds_latlon, { opacity: fineActive() ? 0 : op, interactive: false }).addTo(map);
  }
}

function drawGauges() {
  if (gaugeLayer) map.removeLayer(gaugeLayer);
  gaugeLayer = L.layerGroup();
  for (const dom of manifest.domains) {
    for (const g of dom.gauges || []) {
      if (g.virtual || !g.latlon) continue;
      const pk = g.peaks && g.peaks.val;
      const tip = pk ? `${g.name}<br>50th-percentile peak ${pk.peak_m.toFixed(2)} m (${ft(pk.peak_m)} ft)` : `${g.name}<br>Forecast gauge (click for the modelled water level)`;
      const m = L.circleMarker(g.latlon, { radius: 6, color: "#fff", weight: 2, fillColor: "#0b3f80", fillOpacity: 1 })
        .bindTooltip(tip, { className: "gauge-label" });
      m.on("click", (e) => {
        L.DomEvent.stopPropagation(e);
        if (dom.gauges_csv && g.peaks) showGauge(dom, g);
        else showPoint(L.latLng(g.latlon), g.name).catch(console.error);
      });
      m.addTo(gaugeLayer);
    }
  }
  if (document.getElementById("showgauges").checked) gaugeLayer.addTo(map);
}

/* ---------- chart ---------- */
const nowLine = {
  id: "nowLine",
  afterDatasetsDraw(c) {
    if (mode !== "time" || !frameTimes.length) return;
    const x = c.scales.x.getPixelForValue(frameTimes[frameIdx].getTime());
    if (x < c.chartArea.left || x > c.chartArea.right) return;
    const g = c.ctx; g.save(); g.strokeStyle = "#e31a1c"; g.lineWidth = 1.5; g.setLineDash([4, 3]);
    g.beginPath(); g.moveTo(x, c.chartArea.top); g.lineTo(x, c.chartArea.bottom); g.stroke(); g.restore();
  },
};
function setChart(datasets, title, ylabel, unit) {
  document.getElementById("series-title").textContent = title;
  if (chart) chart.destroy();
  chart = new Chart(document.getElementById("chart"), {
    type: "line", plugins: [nowLine],
    data: { datasets },
    options: {
      animation: false, maintainAspectRatio: false, parsing: false, spanGaps: false,
      interaction: { mode: "index", intersect: false },
      elements: { point: { radius: 0, hitRadius: 6 }, line: { borderWidth: 2 } },
      scales: {
        x: { type: "time", time: { tooltipFormat: "MMM d, HH:mm" }, adapters: { date: { zone: "UTC" } },
             ticks: { maxRotation: 0, autoSkipPadding: 12, font: { size: 10 } }, grid: { color: "#eee" } },
        y: { beginAtZero: unit === "depth", suggestedMax: unit === "depth" ? (UNIT === "ft" ? 1 : 0.3) : undefined, title: { display: true, text: ylabel, font: { size: 11 } }, ticks: { font: { size: 10 } }, grid: { color: "#eee" } },
      },
      plugins: {
        legend: { position: "bottom", labels: { boxWidth: 14, font: { size: 11 }, filter: (i) => !i.text.startsWith("_") } },
        tooltip: { callbacks: {
          title: (it) => { const d = new Date(it[0].parsed.x); return `${fmtLocal(d)} ET (${fmtUTC(d)})`; },
          label: (c) => c.dataset.label.startsWith("_") ? null : unit === "depth"
            ? `${c.dataset.label}: ${fmtU(UNIT === "ft" ? c.parsed.y / M2FT : c.parsed.y)} of water`
            : `${c.dataset.label}: ${c.parsed.y.toFixed(2)} m (${ft(c.parsed.y)} ft)`,
        } },
      },
    },
  });
}

let clickSeq = 0;  // only the latest click may draw: an older, slower request is dropped
async function showPoint(latlng, name) {
  lastPoint = [latlng, name];
  const my = ++clickSeq, stale = () => my !== clickSeq;
  const dom = manifest.domains.find((d) => {
    const b = L.latLngBounds((d.runs.find((r) => r.bounds_latlon) || {}).bounds_latlon || [[0, 0], [0, 0]]);
    return b.contains(latlng);
  });
  if (clickMarker) map.removeLayer(clickMarker);
  clickMarker = L.circleMarker(latlng, { radius: 6, color: "#f47230", weight: 3, fill: false }).addTo(map);
  const note = document.getElementById("series-note");
  if (!dom) { note.textContent = "This point is outside the two model domains."; if (chart) chart.destroy(); return; }
  note.textContent = "Loading…";
  const [x, y] = toUTM18(latlng.lat, latlng.lng);
  const order = ["p95", "p50", "p05"];
  const res = await Promise.all(order.map(async (k) => {
    const r = runOf(dom, k);
    if (!r || !r.wse_cube) return null;
    try { return { k, r, s: await cubePoint(DATA + r.wse_cube + ver, x, y) }; } catch (e) { console.error(e); return null; }
  }));
  if (stale()) return;
  const ok = res.filter((q) => q && q.s);
  if (!ok.length) { note.textContent = "This point is outside the model grid."; if (chart) chart.destroy(); return; }
  const ground = ok.map((q) => q.s.ground).find((g) => g !== null && g !== undefined);
  if (ok.some((q) => q.s.hidden)) {
    if (chart) chart.destroy();
    note.textContent = "Open water: here the model holds the water level to the forecast at the nearby gauges, so no series is shown. Click on land or the shoreline.";
    document.getElementById("series-title").textContent = "Water depth at a point";
    return;
  }
  let kind = null;
  try { kind = await cellKind(dom, x, y); } catch (e) { console.error(e); }
  if (stale()) return;
  // 5 m: ground of this spot and whether the water can reach it in each run (as on the zoomed-in map)
  let fine = null;
  if (dom.fine && kind) {
    try {
      const gp = await cubePoint(DATA + dom.fine.ground + ver, x, y);
      if (gp) {
        const fi = gp.row * dom.fine.nx + gp.col;
        const masks = await Promise.all(ok.map((q) => (q.r.fine_mask ? fineMask(q.r) : null)));
        fine = { ground: gp.ground, thr: dom.fine.min_depth_m || 0.03 };
        ok.forEach((q, i) => (q.reach = masks[i] ? !!maskBit(masks[i], fi) : null));
      }
    } catch (e) { console.error(e); fine = null; }
    if (stale()) return;
  }
  if (fine && fine.ground !== null && fine.ground <= 0) {  // not mapped: ground at or below 0 m NAVD88
    if (chart) chart.destroy();
    document.getElementById("series-title").textContent = "Water depth at a point";
    note.textContent = `Water, creek or tidal flat: the ground here is ${fine.ground.toFixed(2)} m NAVD88, at or below 0 m (roughly mean sea level). Flood depths are shown only on ground above 0 m, so no series is shown. Click on land.`;
    return;
  }
  if (fine && fine.ground !== null && kind === 2) kind = 1;  // land part of a shore cell
  const gnd = fine && fine.ground !== null ? fine.ground : ground;
  const water = kind === 0 || kind === 2;
  const t = ok[0].s.times;
  // water depth above the ground at this spot, in the display unit; 0 = dry
  const depthFt = (q) => q.s.wse.map((v) => {
    if (v === null || gnd === undefined || gnd === null) return 0;
    if (fine && q.reach !== null && q.reach !== undefined) return q.reach && v - gnd > fine.thr ? toU(v - gnd) : 0;
    if (fine && fine.ground === null) return 0;  // high ground left out of the 5 m file: dry
    return toU(Math.max(0, v - gnd));
  });
  const ds = [];
  for (const q of ok) {  // a spot that is never wet has no stored levels: its series is all 0
    const d = q.s.wse ? depthFt(q) : t.map(() => 0);
    ds.push({ label: RUNS.find((r) => r.key === q.k).label, borderColor: COLORS[q.k], backgroundColor: COLORS[q.k],
      data: d.map((y, i) => ({ x: t[i].getTime(), y })) });
  }
  const where = name ? `at ${name}` : `at ${latlng.lat.toFixed(4)}, ${latlng.lng.toFixed(4)}`;
  setChart(ds, `Water depth ${where}`, water ? `water depth (${UNIT})` : `water depth above the ground (${UNIT})`, "depth");
  if (ds.every((q) => q.data.every((p) => !(p.y > 0)))) {
    note.textContent = "This spot stays dry in every scenario: the water depth is 0 throughout the forecast." +
      (gnd !== undefined && gnd !== null ? ` (For specialists: ground elevation here ${gnd.toFixed(2)} m NAVD88${fine && fine.ground !== null ? ", 5 m lidar" : ""}.)` : "");
    return;
  }
  const p50 = ok.find((q) => q.k === "p50");
  let msg = "";
  if (p50 && p50.s.wse) {
    const d = depthFt(p50);
    const im = d.reduce((m, v, i) => (v > d[m] ? i : m), 0);
    const stepH = t.length > 1 ? (t[1] - t[0]) / 3.6e6 : 1;
    const wetH = d.filter((v) => v > 0).length * stepH, totH = d.length * stepH;
    msg = d[im] > 0
      ? (water
        ? `Most likely (50th percentile): the water here is at most ${fmtU(UNIT === "ft" ? d[im] / M2FT : d[im])} deep, around ${fmtLocal(t[im])} ET.`
        : `Most likely (50th percentile): up to ${fmtU(UNIT === "ft" ? d[im] / M2FT : d[im])} of water here, deepest around ${fmtLocal(t[im])} ET; under water for about ${Math.round(wetH)} of the ${Math.round(totH)} forecast hours.`)
      : "Dry in the most likely (50th percentile) scenario; wet only in the high (95th percentile) scenario.";
  }
  const step = t.length > 1 ? Math.round((t[1] - t[0]) / 60000) : 60;
  const g = gnd !== undefined && gnd !== null ? ` (For specialists: ground elevation here ${gnd.toFixed(2)} m NAVD88${fine && fine.ground !== null ? ", 5 m lidar" : ""}.)` : "";
  const what = kind === 2
    ? " This spot is water or tidal flat at the shore (a creek, the bay edge or a beach that the tide covers). The map colours it in a lighter shade so the shoreline is continuous, but the depth here is the water over the bottom, which rises and falls with every tide, not flooding of land; 0 means it is exposed at low tide."
    : water
    ? " This spot is water away from the shore, so the map does not colour it. The chart shows the water depth over the bottom here, which rises and falls with every tide."
    : " Depth is the water above the ground at this spot; 0 means dry.";
  note.textContent = msg + what + ` Model values every ${step >= 60 ? step / 60 + " h" : step + " min"}.` + g;
}

async function showGauge(dom, g) {
  if (clickMarker) map.removeLayer(clickMarker);
  const note = document.getElementById("series-note");
  note.textContent = "Loading…";
  const rows = await csv(DATA + dom.gauges_csv + ver);
  const pts = (tag) => rows.map((r) => ({ x: parseUTC(r.time_utc).getTime(), y: r[`${g.id}_${tag}`] === "" ? null : +r[`${g.id}_${tag}`] }));
  setChart([
    { label: "_band", data: pts("p95"), borderWidth: 0, backgroundColor: COLORS.band, fill: "+1" },
    { label: "_band_low", data: pts("p05"), borderWidth: 0, backgroundColor: COLORS.band, fill: false },
    { label: "95th percentile", data: pts("p95"), borderColor: COLORS.p95, backgroundColor: COLORS.p95, borderWidth: 1.2 },
    { label: "50th percentile", data: pts("p50"), borderColor: COLORS.p50, backgroundColor: COLORS.p50 },
    { label: "5th percentile", data: pts("p05"), borderColor: COLORS.p05, backgroundColor: COLORS.p05, borderWidth: 1.2 },
  ], `${g.name}: forecast`, "water level (m NAVD88)");
  const pk = g.peaks.val;
  note.textContent = `Stevens forecast at this gauge (10-min values). 50th-percentile peak ${pk.peak_m.toFixed(2)} m (${ft(pk.peak_m)} ft) at ` +
    `${fmtLocal(parseUTC(pk.time_utc))} ET; 5th–95th: ${g.peaks.lower.peak_m.toFixed(2)}–${g.peaks.upper.peak_m.toFixed(2)} m.`;
}

/* ---------- panel ---------- */
function drawPicker() {
  const box = document.getElementById("runpick");
  box.innerHTML = "";
  for (const r of RUNS) {
    if (!manifest.domains.some((d) => runOf(d, r.key))) continue;
    const b = document.createElement("button");
    b.textContent = r.label; b.setAttribute("role", "radio");
    b.className = r.key === current ? "on" : ""; b.setAttribute("aria-checked", r.key === current);
    b.onclick = () => { current = r.key; drawPicker(); drawOverlays(); drawSummary(); if (fineLayer) fineLayer.redraw(); if (mode === "time") preload(); };
    box.appendChild(b);
  }
  document.getElementById("runhint").textContent = RUNS.find((r) => r.key === current).hint;
}

function drawLegend() {
  const m = (f) => (f ? (f / M2FT).toFixed(1) : "0");
  const lab = (l) => UNIT === "ft" ? l.label.replace(">=", "≥ ")
    : (l.max_ft == null ? `≥ ${m(l.min_ft)} m` : `${m(l.min_ft)}–${m(l.max_ft)} m`);
  document.getElementById("legend-items").innerHTML = manifest.depth_legend.map((l) =>
    `<div><span class="sw" style="background:${l.color}"></span>${lab(l)}</div>`).join("") +
    `<p class="note" style="grid-column:1/-1;margin:4px 0 0">Only ground above 0 m NAVD88 (roughly mean sea level) is coloured: water, creeks and tidal flats are not.</p>`;
}

function drawSummary() {
  let html = "";
  for (const dom of manifest.domains) {
    html += `<table><caption>${dom.label}</caption><tr><th>Scenario</th><th>km²</th><th>${UNIT === "ft" ? "≥ 3 ft" : "≥ 0.9 m"} km²</th><th>Max ${UNIT}</th><th>Largest extent (ET)</th></tr>`;
    for (const R of RUNS) {
      const r = runOf(dom, R.key);
      if (!r) continue;
      const style = R.key === current ? ' style="font-weight:600"' : "";
      if (r.flooded_km2 === undefined) { html += `<tr${style}><td>${R.label}</td><td colspan="4">${r.state}</td></tr>`; continue; }
      const t = r.peak_area_time_utc ? fmtLocal(parseUTC(r.peak_area_time_utc + ":00")) : "";
      html += `<tr${style}><td>${R.label}</td><td>${r.flooded_km2.toFixed(1)}</td><td>${(r.by_class_km2[">=3 ft"] || 0).toFixed(1)}</td>` +
        `<td>${toU(r.max_depth_m).toFixed(UNIT === "ft" ? 1 : 2)}</td><td>${t}</td></tr>`;
    }
    html += "</table>";
  }
  const warn = (manifest.messages || []).filter((m) => m.level !== "info");
  if (warn.length) html += `<p class="note warn">Data checks: ${warn.map((m) => m.text).join("; ")}</p>`;
  html += `<p class="note">Flooded land includes tidal marsh and beach that flood at ordinary high tides.</p>`;
  document.getElementById("summary").innerHTML = html;
}

function drawHeader() {
  const c = manifest.cycle_time_utc ? parseUTC(manifest.cycle_time_utc) : null;
  const w = manifest.run_window_utc.map(parseUTC);
  document.getElementById("cycle").innerHTML =
    `Forecast cycle <b>${c ? fmtUTC(c) : manifest.cycle}</b>${manifest.final ? "" : " (runs still going)"}<br>` +
    `Covers ${fmtLocal(w[0])} – ${fmtLocal(w[1])} ET &middot; updated ${fmtLocal(parseUTC(manifest.written_utc))} ET`;
}

/* ---------- start ---------- */
async function main() {
  map = L.map("map", { zoomControl: true }).setView([40.1, -74.1], 9);
  const osm = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  });
  const sat = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 19, attribution: "Imagery &copy; Esri, Maxar, Earthstar Geographics",
  });
  osm.addTo(map);  // street map is the default
  L.control.layers({ "Street map": osm, "Satellite": sat }, null, { position: "topright" }).addTo(map);
  L.control.scale({ imperial: true }).addTo(map);
  try {
    manifest = await (await fetch(DATA + "manifest.json", { cache: "no-store" })).json();
  } catch (e) {
    document.getElementById("cycle").textContent = "No forecast available yet.";
    return;
  }
  ver = "?c=" + encodeURIComponent(manifest.written_utc);
  const all = L.latLngBounds([]);
  manifest.domains.forEach((d) => d.runs.forEach((r) => r.bounds_latlon && all.extend(r.bounds_latlon)));
  if (all.isValid()) map.fitBounds(all, { padding: [10, 10] });
  const fr = manifest.domains.flatMap((d) => d.runs).find((r) => r.frame_times_utc);
  frameTimes = fr ? fr.frame_times_utc.map((t) => new Date(t)) : [];
  if (!frameTimes.length) document.querySelector('#modepick [data-mode="time"]').disabled = true;
  const sl = document.getElementById("timeslider");
  sl.max = Math.max(0, frameTimes.length - 1);
  sl.oninput = (e) => { stop(); setFrame(+e.target.value); preload(frameIdx + 1, 4); };
  document.getElementById("play").onclick = togglePlay;
  document.querySelectorAll("#modepick button").forEach((b) => (b.onclick = () => setMode(b.dataset.mode)));
  const setUnit = (u) => {
    UNIT = u; try { localStorage.setItem("unit", u); } catch (e) {}
    document.querySelectorAll("#unitpick button").forEach((b) => { const on = b.dataset.unit === u; b.className = on ? "on" : ""; b.setAttribute("aria-checked", on); });
    drawLegend(); drawSummary();
    if (lastPoint && chart) showPoint(...lastPoint);
  };
  document.querySelectorAll("#unitpick button").forEach((b) => (b.onclick = () => setUnit(b.dataset.unit)));
  setUnit(UNIT);
  if (frameTimes.length) {  // start the slider at the hour of the largest 50th-percentile flood, else the first hour
    const r = runOf(manifest.domains[0], "p50");
    const k = r && r.peak_area_time_utc ? frameTimes.findIndex((t) => t.getTime() === parseUTC(r.peak_area_time_utc + ":00").getTime()) : -1;
    frameIdx = k >= 0 ? k : 0;
  }
  drawHeader(); drawPicker(); drawLegend(); drawSummary(); drawOutlines(); setupFine(); setMode("max"); drawGauges();
  if (frameTimes.length) setFrame(frameIdx);
  if (!manifest.domains.some((d) => (d.gauges || []).length)) document.getElementById("showgauges").parentElement.style.display = "none";
  map.on("click", (e) => {
    // phones: the chart sits below the map, so bring it into view after a tap
    if (window.matchMedia("(max-width: 800px)").matches)
      setTimeout(() => document.getElementById("series").scrollIntoView({ behavior: "smooth", block: "start" }), 150);
  });
  map.on("click", (e) => showPoint(e.latlng).catch((err) => {
    console.error(err); document.getElementById("series-note").textContent = "Could not read the water levels here.";
  }));
  document.getElementById("opacity").oninput = (e) => { if (fineLayer) fineLayer.setOpacity(+e.target.value); fineSwitch(); };
  document.getElementById("showgauges").onchange = (e) => (e.target.checked ? gaugeLayer.addTo(map) : map.removeLayer(gaugeLayer));
}
main();
