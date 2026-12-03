'use strict';
// CyberWatch live report. No external libraries; every chart is plain SVG.
// All data values are inserted with textContent / setAttribute, never innerHTML.

const $ = id => document.getElementById(id);
const NS = 'http://www.w3.org/2000/svg';
const C = {normal: '#0072b2', attack: '#d55e00', good: '#009e73', warn: '#e69f00', alt: '#cc79a7', ink: '#1b1b1b', ink3: '#7a7770', rule: '#ece9e2'};

const state = {snap: null, model: null, evidence: null, live: null, version: null, paused: false, busy: false, timer: null, error: null, logMode: 'all', noLive: false};

/* ---------- formatting ---------- */
const fmt = n => n === null || n === undefined || Number.isNaN(Number(n)) ? '—' : new Intl.NumberFormat('en-US').format(Math.round(Number(n)));
const dec = (n, d = 3) => n === null || n === undefined || !Number.isFinite(Number(n)) ? '—' : Number(n).toFixed(d);
const pct = (n, d = 1) => n === null || n === undefined || !Number.isFinite(Number(n)) ? '—' : (100 * Number(n)).toFixed(d) + '%';
const pp = n => !Number.isFinite(n) ? '—' : (n >= 0 ? '+' : '−') + Math.abs(100 * n).toFixed(1);
const bytes = v => {let n = Number(v || 0), i = 0; const u = ['B', 'kB', 'MB', 'GB', 'TB']; while (n >= 1000 && i < 4) {n /= 1000; i++;} return n.toFixed(i ? 2 : 0) + ' ' + u[i];};
const parseT = s => s ? Date.parse(String(s).replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1').replace(/ UTC$/, 'Z')) : NaN;
const isoShort = s => s ? String(s).replace('T', ' ').replace(/\.\d+/, '').replace(/(Z|[+-]\d\d:\d\d| UTC)$/, '').slice(0, 19) : '—';
const clock = s => s ? isoShort(s).slice(11, 19) : '—';
const dur = sec => {
  if (!Number.isFinite(sec) || sec < 0) return '—';
  if (sec < 60) return Math.round(sec) + ' s';
  if (sec < 3600) return Math.floor(sec / 60) + ' min ' + String(Math.round(sec % 60)).padStart(2, '0') + ' s';
  return Math.floor(sec / 3600) + ' h ' + String(Math.round((sec % 3600) / 60)).padStart(2, '0') + ' min';
};

/* ---------- DOM helpers ---------- */
function el(tag, text, cls) {const n = document.createElement(tag); if (text !== undefined && text !== null) n.textContent = text; if (cls) n.className = cls; return n;}
function s(tag, attrs, text) {const n = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, String(v)); if (text !== undefined) n.textContent = text; return n;}
function setText(id, value) {
  const node = $(id); if (!node) return; const v = String(value);
  if (node.textContent !== v) {const had = node.textContent !== '' && node.textContent !== '—'; node.textContent = v; if (had) {node.classList.remove('flash'); void node.offsetWidth; node.classList.add('flash');}}
}
// cols: [{h, n?:numeric, f:(row)=>string|Node, cls?}]
function fillTable(id, cols, rows, emptyText = 'No data yet.') {
  const t = $(id); const head = el('thead'); const tr = el('tr');
  for (const c of cols) tr.append(el('th', c.h, c.n ? 'n' : ''));
  head.append(tr); const body = el('tbody');
  if (!rows.length) {const r = el('tr'); const d = el('td', emptyText, 'empty'); d.colSpan = cols.length; r.append(d); body.append(r);}
  for (const row of rows) {
    const r = el('tr'); if (row._cls) r.className = row._cls;
    for (const c of cols) {const v = c.f(row); const d = el('td', undefined, [c.n ? 'n' : '', c.cls || ''].join(' ').trim()); if (v instanceof Node) d.append(v); else d.textContent = v === undefined || v === null ? '—' : String(v); r.append(d);}
    body.append(r);
  }
  t.replaceChildren(head, body);
}
const kv = (id, pairs) => fillTable(id, [{h: 'Item', f: r => r[0], cls: 'k'}, {h: 'Value', f: r => r[1], n: true}], pairs.filter(Boolean));
function bar(frac, cls = '') {const w = el('span', undefined, 'barcell'); const t = el('span', undefined, 'track'); const i = el('i', undefined, cls); i.style.width = Math.max(0, Math.min(1, frac || 0)) * 100 + '%'; t.append(i); w.append(t); return w;}
function tag(code) {return el('span', code, 'tag ' + code);}

/* ---------- statistics ---------- */
function wilson(k, n, z = 1.96) {
  if (!n) return [NaN, NaN]; const p = k / n, d = 1 + z * z / n;
  const c = (p + z * z / (2 * n)) / d, h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}
function metrics({tp = 0, fp = 0, tn = 0, fn = 0}) {
  tp = +tp; fp = +fp; tn = +tn; fn = +fn;
  const n = tp + fp + tn + fn, P = tp + fn, N = tn + fp, div = (a, b) => b ? a / b : NaN;
  const precision = div(tp, tp + fp), recall = div(tp, P), spec = div(tn, N);
  const mccDen = Math.sqrt((tp + fp) * (tp + fn) * (tn + fp) * (tn + fn));
  return {n, P, N, tp, fp, tn, fn, precision, recall, specificity: spec, fpr: div(fp, N), npv: div(tn, tn + fn),
    accuracy: div(tp + tn, n), f1: div(2 * tp, 2 * tp + fp + fn), balanced: (recall + spec) / 2,
    mcc: mccDen ? (tp * tn - fp * fn) / mccDen : NaN, prevalence: div(P, n), alertRate: div(tp + fp, n)};
}
// Binned score histogram → cumulative counts per threshold k/bins (predict attack when score >= k/bins).
function curve(hist, bins) {
  const pos = new Array(bins).fill(0), neg = new Array(bins).fill(0);
  for (const r of hist || []) {const b = Math.max(0, Math.min(bins - 1, +r.bin)); if (+r.label === 1) pos[b] += +r.n; else if (+r.label === 0) neg[b] += +r.n;}
  const P = pos.reduce((a, b) => a + b, 0), N = neg.reduce((a, b) => a + b, 0), pts = [];
  let tp = 0, fp = 0;
  for (let k = bins; k >= 0; k--) {
    if (k < bins) {tp += pos[k]; fp += neg[k];}
    pts.push({t: k / bins, tp, fp, fn: P - tp, tn: N - fp, tpr: P ? tp / P : NaN, fpr: N ? fp / N : NaN, precision: tp + fp ? tp / (tp + fp) : NaN});
  }
  let auc = 0, ap = 0;
  for (let i = 1; i < pts.length; i++) {
    auc += (pts[i].fpr - pts[i - 1].fpr) * (pts[i].tpr + pts[i - 1].tpr) / 2;
    if (Number.isFinite(pts[i].precision)) ap += (pts[i].tpr - pts[i - 1].tpr) * pts[i].precision;
  }
  return {pos, neg, P, N, pts, auc: P && N ? auc : NaN, ap: P ? ap : NaN, at: t => pts.find(p => Math.abs(p.t - t) < 1e-9) || pts.reduce((a, b) => Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a)};
}

/* ---------- chart primitives ---------- */
function niceTicks(min, max, count = 5) {
  if (!(max > min)) return [min];
  const step0 = (max - min) / count, mag = Math.pow(10, Math.floor(Math.log10(step0)));
  const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(st => st >= step0) || step0;
  const out = []; for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) out.push(+v.toFixed(10)); return out;
}
const short = v => {const a = Math.abs(v); return a >= 1e6 ? (v / 1e6).toFixed(a >= 1e7 ? 0 : 1) + 'M' : a >= 1e3 ? (v / 1e3).toFixed(a >= 1e4 ? 0 : 1) + 'k' : String(Math.round(v * 100) / 100);};
function frame(svgId, w, h, m = {l: 56, r: 16, t: 14, b: 40}) {
  const svg = $(svgId); svg.setAttribute('viewBox', `0 0 ${w} ${h}`); svg.replaceChildren();
  return {svg, w, h, m, iw: w - m.l - m.r, ih: h - m.t - m.b, add: n => (svg.append(n), n)};
}
function emptyChart(f, text) {f.add(s('text', {x: f.w / 2, y: f.h / 2, 'text-anchor': 'middle', class: 'empty'}, text));}
function axes(f, x, y, {xt, yt, xf = short, yf = short, xl, yl}) {
  for (const v of yt) {const yy = y(v); f.add(s('line', {x1: f.m.l, x2: f.w - f.m.r, y1: yy, y2: yy, class: 'grid'})); f.add(s('text', {x: f.m.l - 6, y: yy + 3.5, 'text-anchor': 'end'}, yf(v)));}
  for (const v of xt) {const xx = x(v); f.add(s('line', {x1: xx, x2: xx, y1: f.h - f.m.b, y2: f.h - f.m.b + 4, class: 'axis-line'})); f.add(s('text', {x: xx, y: f.h - f.m.b + 16, 'text-anchor': 'middle'}, xf(v)));}
  f.add(s('line', {x1: f.m.l, x2: f.w - f.m.r, y1: f.h - f.m.b, y2: f.h - f.m.b, class: 'axis-line'}));
  f.add(s('line', {x1: f.m.l, x2: f.m.l, y1: f.m.t, y2: f.h - f.m.b, class: 'axis-line'}));
  if (xl) f.add(s('text', {x: f.m.l + f.iw / 2, y: f.h - 6, 'text-anchor': 'middle', class: 'axis-title'}, xl));
  if (yl) f.add(s('text', {x: 13, y: f.m.t + f.ih / 2, 'text-anchor': 'middle', transform: `rotate(-90 13 ${f.m.t + f.ih / 2})`, class: 'axis-title'}, yl));
}
const lin = (d0, d1, r0, r1) => v => d1 === d0 ? (r0 + r1) / 2 : r0 + (v - d0) * (r1 - r0) / (d1 - d0);
const path = pts => pts.filter(p => Number.isFinite(p[0]) && Number.isFinite(p[1])).map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ',' + p[1].toFixed(1)).join('');
function legend(f, items, x, y, vertical = false) {
  let xx = x, yy = y;
  for (const [label, color, dash] of items) {
    f.add(s('line', {x1: xx, x2: xx + 16, y1: yy, y2: yy, stroke: color, 'stroke-width': 2.2, 'stroke-dasharray': dash || ''}));
    f.add(s('text', {x: xx + 21, y: yy + 3.5}, label));
    if (vertical) yy += 16; else xx += 30 + label.length * 6.6;
  }
}

/* ---------- derived series ---------- */
function commits() {
  const a = state.snap.analytics, rows = a.ingest || [], total = +state.snap.summary.total_events;
  const offset = Math.max(0, total - rows.reduce((t, r) => t + +r.events, 0));
  let cum = offset, acc = {tp: 0, fp: 0, tn: 0, fn: 0}, t0 = rows.length ? parseT(rows[0].t) : NaN, prev = null;
  return rows.map(r => {
    cum += +r.events; for (const k of ['tp', 'fp', 'tn', 'fn']) acc[k] += +r[k];
    const t = parseT(r.t), gap = prev === null ? NaN : (t - prev) / 1000; prev = t;
    return {...r, time: t, sec: (t - t0) / 1000, cum, gap, rate: gap > 0 ? +r.events / gap : NaN, run: metrics(acc), batch: metrics(r)};
  });
}
function target() {
  const s0 = state.snap.summary, m = state.model;
  if (+s0.synthetic_count === 0 && m && m.testing_rows && !$('protocol').value) return +m.testing_rows;
  return null;
}
// Rate of a server-side counter (records/s) over the last `win` seconds of 1 s pulses.
function liveRate(key, win = 10) {
  const h = state.live && state.live.history; if (!h || h.length < 2) return NaN;
  const last = h[h.length - 1]; if (last[key] === null || last[key] === undefined) return NaN;
  let first = h[0]; for (const q of h) if (last.t - q.t <= win) {first = q; break;}
  return last.t > first.t && first[key] !== null ? (last[key] - first[key]) / (last.t - first.t) : NaN;
}

/* ---------- render: status strip ---------- */
function renderStrip() {
  const d = state.snap, s0 = d.summary, m = metrics(d.analytics.outcomes), tgt = target();
  const L = state.live, filtered = !!$('protocol').value;
  const now = parseT(L ? L.at : d.generated_at), last = parseT(L && L.last_ingested ? L.last_ingested : s0.last_ingested), ago = (now - last) / 1000;
  const rate = liveRate('silver', 10), cs = commits(), lastC = cs[cs.length - 1];
  const lag = L && L.kafka_lag !== undefined ? +L.kafka_lag : NaN, pubRate = liveRate('produced', 5);
  const total = L && !filtered ? +L.silver : +s0.total_events;
  let label = 'Idle', cls = 'idle', note = 'no commits yet';
  if (state.error) {label = 'Unreachable'; cls = 'down'; note = 'backend did not answer';}
  else if (state.paused) {label = 'Paused'; cls = 'paused'; note = 'refresh paused';}
  else if (!+s0.total_events) {label = 'Waiting'; cls = 'idle'; note = 'no records stored';}
  else if (ago <= 15 || rate > 0 || lag > 0 || pubRate > 0) {label = 'Streaming'; cls = 'live'; note = 'commit ' + dur(ago) + ' ago';}
  else {const done = tgt && +s0.total_events >= tgt; label = done ? 'Complete' : 'Idle'; cls = done ? 'done' : 'idle'; note = 'last commit ' + dur(ago) + ' ago';}
  const st = $('s-state'); st.textContent = label; st.className = 'state ' + cls; $('s-state-note').textContent = note;
  setText('s-total', fmt(total));
  $('s-target').textContent = tgt ? ' / ' + fmt(tgt) : '';
  const frac = tgt ? Math.min(1, total / tgt) : (total ? 1 : 0);
  $('s-bar').style.width = frac * 100 + '%';
  $('s-progress-note').textContent = tgt ? pct(frac, 1) + ' of the test split replayed' : (+s0.synthetic_count ? 'synthetic demo data' : 'split size unknown') + ($('protocol').value ? ' · filtered' : '');
  setText('s-rate', Number.isFinite(rate) ? fmt(rate) : '—');
  $('s-rate-note').textContent = Number.isFinite(pubRate) ? 'published ' + fmt(pubRate) + '/s' : 'records / s, last 10 s';
  setText('s-lag', Number.isFinite(lag) ? fmt(lag) : '—');
  const slow = liveRate('silver', 30);
  $('s-eta').textContent = tgt && total >= tgt ? 'replay complete' : tgt && slow > 0 ? 'ETA ' + dur((tgt - total) / slow) : Number.isFinite(lag) ? 'waiting in Kafka' : 'no Kafka (local mode)';
  setText('s-alerts', fmt(s0.alert_count)); $('s-alert-rate').textContent = pct(s0.alert_rate) + ' of records';
  setText('s-pr', m.P ? pct(m.precision) + ' · ' + pct(m.recall) : '—');
  setText('s-f1', m.P ? dec(m.f1) + ' · ' + dec(m.mcc) : '—'); $('s-f1-note').textContent = m.n ? fmt(m.n) + ' labelled' : 'no labels';
  setText('s-commit', lastC ? '+' + fmt(lastC.events) : '—'); $('s-commit-note').textContent = lastC ? clock(lastC.t) + ' UTC · ' + d.analytics.ingest_granularity : '—';
  $('runline').textContent = `Backend: ${d.mode} (${d.backend}) · engine: ${d.engines.join(', ') || 'none'} · analysis query ${fmt(d.query_ms)} ms` + (L ? ` · live counters ${fmt(L.pulse_ms)} ms, every 1 s` : '') + ` · snapshot ${isoShort(d.generated_at)} UTC`;
}

/* ---------- §1 pipeline ---------- */
function renderPipeline() {
  const d = state.snap, s0 = d.summary, tgt = target(), filtered = !!$('protocol').value, lake = d.backend === 'trino';
  const stages = [
    ['Source split', tgt ? fmt(tgt) : '—', tgt ? 'UNSW-NB15 test.csv' : 'size not known'],
    [lake ? 'Kafka → Spark' : 'Python ingest', d.analytics.ingest.length + (d.analytics.ingest.length === 1 ? ' commit' : ' commits'), d.analytics.ingest_granularity + ' granularity'],
    ['Bronze', fmt(s0.bronze_count), 'unique raw payloads'],
    ['Quarantine', fmt(s0.rejected_count), 'failed validation', 'q'],
    ['Silver', fmt(s0.total_events), 'validated + scored' + (filtered ? ' (filtered)' : '')],
    ['Gold · alerts', fmt(s0.alert_count), pct(s0.alert_rate) + ' flagged'],
    [lake ? 'Trino → page' : 'SQLite → page', fmt(d.query_ms) + ' ms', 'query latency'],
  ];
  const root = $('flow'); root.replaceChildren();
  stages.forEach(([name, value, note, cls], i) => {
    if (i) root.append(el('div', '→', 'arrow'));
    const b = el('div', undefined, 'stage ' + (cls || '')); b.append(el('span', name, 'cap'), el('strong', value), el('small', note)); root.append(b);
  });
  const pending = +s0.bronze_count - +s0.total_events - +s0.rejected_count, o = d.analytics.outcomes;
  const labelled = +o.tp + +o.fp + +o.tn + +o.fn;
  kv('quality', [
    ['Unique raw records (bronze)', fmt(s0.bronze_count)],
    ['Accepted records (silver)' + (filtered ? ', filtered' : ''), fmt(s0.total_events)],
    ['Quarantined records', fmt(s0.rejected_count)],
    ['Reject ratio', pct(+s0.rejected_count / Math.max(+s0.bronze_count, 1), 2) + ' (gate: 5%)'],
    !filtered && ['Bronze not yet in silver / quarantine', fmt(Math.max(0, pending))],
    ['Records with ground-truth label', fmt(labelled) + ' (' + pct(labelled / Math.max(+s0.total_events, 1)) + ')'],
    ['Synthetic records', fmt(s0.synthetic_count)],
    ['Simulated event timestamps', fmt(s0.simulated_time_count)],
    ['Distinct protocols', fmt(s0.protocol_count)],
    ['Total bytes (src + dst)', bytes(s0.total_bytes)],
  ]);
  kv('config', [
    ['Storage / query backend', d.mode + ' · ' + d.backend],
    ['Detection engine', d.engines.join(', ') || '—'],
    ['Decision threshold', state.model && state.model.threshold !== undefined ? dec(state.model.threshold, 2) : '0.50'],
    ['Event-time range (UTC)', isoShort(s0.first_event) + ' → ' + clock(s0.last_event)],
    ['Last ingestion (UTC)', isoShort(s0.last_ingested)],
    ['Commit granularity', d.analytics.ingest_granularity + ' (' + d.analytics.ingest.length + ' shown, max 400)'],
    ['Dashboard query latency', fmt(d.query_ms) + ' ms'],
    ['Live counter refresh', state.live ? '1 s (' + fmt(state.live.pulse_ms) + ' ms)' + (state.paused ? ', paused' : '') : 'every 3 s (no live cache)'],
    ['Kafka offsets', state.live && state.live.kafka_configured ? (state.live.kafka_produced !== undefined ? 'read every second' : 'configured, not reachable') : 'not configured'],
    ['Protocol filter', $('protocol').value || 'none'],
  ]);
}

/* ---------- §2 ingestion ---------- */
function renderIngest() {
  const cs = commits(), tgt = target(), gran = state.snap.analytics.ingest_granularity;
  $('ingest-lede').textContent = gran === 'micro-batch'
    ? 'Each point is one Spark micro-batch commit. All records in a batch share one ingestion timestamp. ' + cs.length + ' commits so far.'
    : 'Local reference mode: records are grouped by ingestion second. ' + cs.length + ' buckets so far.';
  // Fig 1 cumulative
  let f = frame('fig-cumulative', 620, 260);
  if (!cs.length) emptyChart(f, 'No commits yet');
  else {
    const maxX = Math.max(10, cs[cs.length - 1].sec), maxY = Math.max(tgt || 0, cs[cs.length - 1].cum) * 1.05;
    const x = lin(0, maxX, f.m.l, f.w - f.m.r), y = lin(0, maxY, f.h - f.m.b, f.m.t);
    axes(f, x, y, {xt: niceTicks(0, maxX, 6), yt: niceTicks(0, maxY, 5), xf: v => dur(v).replace(' min ', 'm').replace(' s', 's'), xl: 'time since first commit', yl: 'records'});
    if (tgt) {f.add(s('line', {x1: f.m.l, x2: f.w - f.m.r, y1: y(tgt), y2: y(tgt), stroke: C.ink3, 'stroke-dasharray': '5 4'})); f.add(s('text', {x: f.w - f.m.r - 4, y: y(tgt) - 5, 'text-anchor': 'end'}, 'split size ' + fmt(tgt)));}
    const pts = [[x(0), y(cs[0].cum - cs[0].events)], ...cs.map(c => [x(c.sec), y(c.cum)])];
    f.add(s('path', {d: path(pts), fill: 'none', stroke: C.ink, 'stroke-width': 1.8}));
    for (const c of cs) f.add(s('circle', {cx: x(c.sec), cy: y(c.cum), r: 2.4, fill: C.ink}));
  }
  // Fig 2 per-commit stacked bars
  f = frame('fig-batches', 620, 260);
  const recent = cs.slice(-60);
  if (!recent.length) emptyChart(f, 'No commits yet');
  else {
    const maxY = Math.max(...recent.map(c => +c.events)) * 1.08, bw = f.iw / recent.length;
    const x = i => f.m.l + i * bw, y = lin(0, maxY, f.h - f.m.b, f.m.t);
    axes(f, i => x(i) + bw / 2, y, {xt: niceTicks(0, recent.length - 1, Math.min(6, recent.length)).filter(Number.isInteger), yt: niceTicks(0, maxY, 5), xf: i => '#' + (cs.length - recent.length + i + 1), xl: 'commit', yl: 'records per commit'});
    recent.forEach((c, i) => {
      const a = +c.alerts, n = +c.events - a, gap = Math.min(2, bw * 0.2);
      f.add(s('rect', {x: x(i) + gap / 2, width: Math.max(1, bw - gap), y: y(n), height: y(0) - y(n), fill: C.normal}));
      f.add(s('rect', {x: x(i) + gap / 2, width: Math.max(1, bw - gap), y: y(n + a), height: y(n) - y(n + a), fill: C.attack}));
    });
    legend(f, [['flagged', C.attack], ['not flagged', C.normal]], f.m.l + 8, f.m.t + 6);
  }
  fillTable('commits', [
    {h: '#', n: true, f: r => r.idx},
    {h: 'Committed (UTC)', f: r => isoShort(r.t), cls: 'mono'},
    {h: 'Interval', n: true, f: r => Number.isFinite(r.gap) ? r.gap.toFixed(1) + ' s' : '—'},
    {h: 'Records', n: true, f: r => fmt(r.events)},
    {h: 'Rec/s', n: true, f: r => Number.isFinite(r.rate) ? fmt(r.rate) : '—'},
    {h: 'Flagged', n: true, f: r => fmt(r.alerts)},
    {h: 'Flagged %', n: true, f: r => pct(+r.alerts / Math.max(+r.events, 1))},
    {h: 'TP / FP / TN / FN', n: true, f: r => [r.tp, r.fp, r.tn, r.fn].map(fmt).join(' / ')},
    {h: 'Batch precision', n: true, f: r => pct(r.batch.precision)},
    {h: 'Batch recall', n: true, f: r => pct(r.batch.recall)},
    {h: 'Cumulative', n: true, f: r => fmt(r.cum)},
  ], cs.map((c, i) => ({...c, idx: i + 1})).slice(-12).reverse(), 'No commits yet.');
}

/* ---------- §3 outcomes ---------- */
function cmTable(rootId, cm, title) {
  const [[tn, fp], [fn, tp]] = cm, root = $(rootId), t = el('table', undefined, 'cm');
  const r0 = el('tr'); r0.append(el('th', ''), el('th', ''), Object.assign(el('th', 'Predicted'), {colSpan: 2})); t.append(r0);
  const r1 = el('tr'); r1.append(el('th', ''), el('th', ''), el('th', 'Normal'), el('th', 'Attack')); t.append(r1);
  const cell = (n, rowTotal, code, color) => {const d = el('td'); d.append(el('b', fmt(n)), el('small', code + ' · ' + pct(n / Math.max(rowTotal, 1)))); d.style.background = color; return d;};
  const shade = (v, rgb) => `rgba(${rgb},${(0.08 + 0.42 * v).toFixed(3)})`;
  const N = tn + fp, P = fn + tp;
  const ra = el('tr'); const ax = el('th', 'Actual'); ax.rowSpan = 2; ax.className = 'axis'; ra.append(ax, el('th', 'Normal'), cell(tn, N, 'TN', shade(tn / Math.max(N, 1), '0,114,178')), cell(fp, N, 'FP', shade(fp / Math.max(N, 1), '230,159,0'))); t.append(ra);
  const rb = el('tr'); rb.append(el('th', 'Attack'), cell(fn, P, 'FN', shade(fn / Math.max(P, 1), '213,94,0')), cell(tp, P, 'TP', shade(tp / Math.max(P, 1), '0,158,115'))); t.append(rb);
  root.replaceChildren(t); if (title) root.append(el('p', title, 'muted'));
}
function renderOutcomes() {
  const a = state.snap.analytics, o = a.outcomes, m = metrics(o), M = state.model;
  const h = M && M.confusion_matrix ? metrics({tn: M.confusion_matrix[0][0], fp: M.confusion_matrix[0][1], fn: M.confusion_matrix[1][0], tp: M.confusion_matrix[1][1]}) : null;
  cmTable('cm-live', [[m.tn, m.fp], [m.fn, m.tp]], fmt(m.n) + ' labelled records' + (+o.unlabeled ? ' · ' + fmt(o.unlabeled) + ' unlabelled excluded' : '') + '.');
  const cv = curve(a.score_hist, a.score_bins);
  const ci = (k, n) => {const [lo, hi] = wilson(k, n); return Number.isFinite(lo) ? pct(lo) + ' – ' + pct(hi) : '—';};
  const rows = [
    ['Accuracy', '(TP+TN)/n', m.accuracy, ci(m.tp + m.tn, m.n), h && h.accuracy],
    ['Precision (PPV)', 'TP/(TP+FP)', m.precision, ci(m.tp, m.tp + m.fp), h && h.precision],
    ['Recall (TPR, detection rate)', 'TP/(TP+FN)', m.recall, ci(m.tp, m.P), h && h.recall],
    ['Specificity (TNR)', 'TN/(TN+FP)', m.specificity, ci(m.tn, m.N), h && h.specificity],
    ['False-positive rate', 'FP/(FP+TN)', m.fpr, ci(m.fp, m.N), h && h.fpr],
    ['Negative predictive value', 'TN/(TN+FN)', m.npv, ci(m.tn, m.tn + m.fn), h && h.npv],
    ['F1 score', '2TP/(2TP+FP+FN)', m.f1, '', h && h.f1, true],
    ['Balanced accuracy', '(TPR+TNR)/2', m.balanced, '', h && h.balanced, true],
    ['Matthews correlation', 'MCC', m.mcc, '', h && h.mcc, true],
    ['ROC AUC (50 bins)', 'trapezoid', cv.auc, '', M && M.roc_auc, true],
    ['Average precision (50 bins)', 'Σ ΔR·P', cv.ap, '', M && M.pr_auc, true],
    ['Attack prevalence', '(TP+FN)/n', m.prevalence, ci(m.P, m.n), h && h.prevalence],
    ['Alert rate', '(TP+FP)/n', m.alertRate, ci(m.tp + m.fp, m.n), h && h.alertRate],
  ];
  fillTable('metrics', [
    {h: 'Metric', f: r => r[0]}, {h: 'Definition', f: r => r[1], cls: 'mono'},
    {h: 'Live', n: true, f: r => r[5] ? dec(r[2], 3) : pct(r[2], 2)},
    {h: '95% CI', n: true, f: r => r[3]},
    {h: 'Held-out', n: true, f: r => r[4] === null || r[4] === undefined ? '—' : r[5] ? dec(r[4], 3) : pct(r[4], 2)},
    {h: 'Δ (pp)', n: true, f: r => {const v = +r[2] - +r[4]; const sp = el('span', r[4] == null ? '—' : pp(v)); if (Math.abs(v) >= 0.005) sp.className = v > 0 ? 'delta-pos' : 'delta-neg'; return sp;}},
  ], m.n ? rows : [], 'No labelled records yet.');
  // Fig 3 convergence
  const cs = commits(), f = frame('fig-convergence', 1200, 270, {l: 56, r: 130, t: 16, b: 40});
  if (!cs.length || !m.n) {emptyChart(f, 'Waiting for labelled records'); return;}
  const series = [['precision', C.normal, 'precision'], ['recall', C.attack, 'recall'], ['f1', C.good, 'F1']];
  const vals = cs.flatMap(c => series.map(([k]) => c.run[k])).concat(h ? series.map(([k]) => h[k]) : []).filter(Number.isFinite);
  const lo = Math.max(0, Math.floor((Math.min(...vals) - 0.02) * 20) / 20), maxX = cs[cs.length - 1].cum;
  const x = lin(0, Math.max(maxX, 1), f.m.l, f.w - f.m.r), y = lin(lo, 1, f.h - f.m.b, f.m.t);
  axes(f, x, y, {xt: niceTicks(0, maxX, 8), yt: niceTicks(lo, 1, 5), yf: v => v.toFixed(2), xl: 'cumulative labelled records', yl: 'metric value'});
  for (const [k, color, label] of series) {
    if (h && Number.isFinite(h[k])) f.add(s('line', {x1: f.m.l, x2: f.w - f.m.r, y1: y(h[k]), y2: y(h[k]), stroke: color, 'stroke-dasharray': '5 4', 'stroke-width': 1.2, opacity: 0.8}));
    f.add(s('path', {d: path(cs.map(c => [x(c.cum), y(c.run[k])])), fill: 'none', stroke: color, 'stroke-width': 2}));
    const lastV = cs[cs.length - 1].run[k]; f.add(s('text', {x: f.w - f.m.r + 8, y: y(lastV) + 4, fill: color}, label + ' ' + dec(lastV, 3)));
  }
  legend(f, [['live (cumulative)', C.ink], ['held-out', C.ink, '5 4']], f.w - f.m.r + 8, f.h - f.m.b - 22, true);
}

/* ---------- §4 scores ---------- */
function renderScores() {
  const a = state.snap.analytics, bins = a.score_bins, cv = curve(a.score_hist, bins), th = +$('threshold').value, deployed = state.model && state.model.threshold !== undefined ? +state.model.threshold : 0.5;
  $('threshold-value').textContent = th.toFixed(2);
  $('score-lede').textContent = `Distribution of the predicted attack probability for ${fmt(cv.N)} normal and ${fmt(cv.P)} attack flows. A record is flagged when its score is at least the threshold (deployed: ${deployed.toFixed(2)}).`;
  const w = cv.at(th), dp = cv.at(deployed), wm = metrics(w);
  $('whatif').textContent = cv.P + cv.N ? `at ${th.toFixed(2)}: TP ${fmt(w.tp)} · FP ${fmt(w.fp)} · TN ${fmt(w.tn)} · FN ${fmt(w.fn)} · precision ${pct(wm.precision)} · recall ${pct(wm.recall)} · F1 ${dec(wm.f1)} · alerts ${(w.tp + w.fp - dp.tp - dp.fp >= 0 ? '+' : '−') + fmt(Math.abs(w.tp + w.fp - dp.tp - dp.fp))} vs deployed` : '';
  // Fig 4 back-to-back histogram
  let f = frame('fig-hist', 1200, 310, {l: 64, r: 16, t: 26, b: 40});
  if (!(cv.P + cv.N)) emptyChart(f, 'No labelled scores yet');
  else {
    const log = $('logscale').checked, max = Math.max(1, ...cv.pos, ...cv.neg);
    const tr = v => log ? Math.log10(1 + v) : v, T = tr(max) * 1.05, mid = f.m.t + f.ih / 2;
    const x = lin(0, 1, f.m.l, f.w - f.m.r), up = v => mid - tr(v) / T * (f.ih / 2), down = v => mid + tr(v) / T * (f.ih / 2);
    const ticks = log ? [0, 10, 100, 1000, 10000, 100000].filter(v => v <= max * 1.05) : niceTicks(0, max, 3);
    for (const v of ticks) for (const yy of [up(v), down(v)]) {f.add(s('line', {x1: f.m.l, x2: f.w - f.m.r, y1: yy, y2: yy, class: 'grid'})); f.add(s('text', {x: f.m.l - 6, y: yy + 3.5, 'text-anchor': 'end'}, short(v)));}
    const bw = f.iw / bins;
    for (let i = 0; i < bins; i++) {
      if (cv.neg[i]) f.add(s('rect', {x: x(i / bins) + 0.5, width: bw - 1, y: up(cv.neg[i]), height: mid - up(cv.neg[i]), fill: C.normal}));
      if (cv.pos[i]) f.add(s('rect', {x: x(i / bins) + 0.5, width: bw - 1, y: mid, height: down(cv.pos[i]) - mid, fill: C.attack}));
    }
    f.add(s('line', {x1: f.m.l, x2: f.w - f.m.r, y1: mid, y2: mid, class: 'axis-line'}));
    for (const v of niceTicks(0, 1, 10)) {f.add(s('line', {x1: x(v), x2: x(v), y1: f.h - f.m.b, y2: f.h - f.m.b + 4, class: 'axis-line'})); f.add(s('text', {x: x(v), y: f.h - f.m.b + 16, 'text-anchor': 'middle'}, v.toFixed(1)));}
    f.add(s('line', {x1: f.m.l, x2: f.w - f.m.r, y1: f.h - f.m.b, y2: f.h - f.m.b, class: 'axis-line'}));
    f.add(s('text', {x: f.m.l + f.iw / 2, y: f.h - 6, 'text-anchor': 'middle', class: 'axis-title'}, 'predicted attack probability (score)'));
    f.add(s('text', {x: 14, y: mid, 'text-anchor': 'middle', transform: `rotate(-90 14 ${mid})`, class: 'axis-title'}, (log ? 'log count' : 'count') + ': normal ↑ attack ↓'));
    f.add(s('line', {x1: x(deployed), x2: x(deployed), y1: f.m.t, y2: f.h - f.m.b, stroke: C.ink, 'stroke-width': 1.5}));
    f.add(s('text', {x: x(deployed) + 4, y: f.m.t + 12}, 'deployed ' + deployed.toFixed(2)));
    if (Math.abs(th - deployed) > 1e-9) {f.add(s('line', {x1: x(th), x2: x(th), y1: f.m.t, y2: f.h - f.m.b, stroke: C.ink, 'stroke-dasharray': '2 3', 'stroke-width': 1.5})); f.add(s('text', {x: x(th) + 4, y: f.h - f.m.b - 6}, 'what-if ' + th.toFixed(2)));}
    const lg = f.w - f.m.r - 330;
    f.add(s('rect', {x: lg, y: 8, width: 10, height: 10, fill: C.normal})); f.add(s('text', {x: lg + 15, y: 17}, 'normal (up) n=' + fmt(cv.N)));
    f.add(s('rect', {x: lg + 170, y: 8, width: 10, height: 10, fill: C.attack})); f.add(s('text', {x: lg + 185, y: 17}, 'attack (down) n=' + fmt(cv.P)));
  }
  // Fig 5 ROC, Fig 6 PR
  const curveFig = (id, xs, ys, xl, yl, base, note, mark) => {
    const f2 = frame(id, 620, 330, {l: 56, r: 16, t: 14, b: 42});
    if (!(cv.P && cv.N)) {emptyChart(f2, 'Needs both classes'); return;}
    const x = lin(0, 1, f2.m.l, f2.w - f2.m.r), y = lin(0, 1, f2.h - f2.m.b, f2.m.t);
    axes(f2, x, y, {xt: niceTicks(0, 1, 5), yt: niceTicks(0, 1, 5), xf: v => v.toFixed(1), yf: v => v.toFixed(1), xl, yl});
    f2.add(s('path', {d: path(base.map(p => [x(p[0]), y(p[1])])), stroke: C.ink3, 'stroke-dasharray': '2 3', fill: 'none'}));
    f2.add(s('path', {d: path(cv.pts.map(p => [x(xs(p)), y(ys(p))])), fill: 'none', stroke: C.ink, 'stroke-width': 2}));
    for (const [p, filled] of mark) if (filled || p !== mark[0][0]) f2.add(s('circle', {cx: x(xs(p)), cy: y(ys(p)), r: 5, fill: filled ? C.attack : '#fff', stroke: C.attack, 'stroke-width': 1.8}));
    f2.add(s('text', {x: f2.w - f2.m.r - 8, y: f2.h - f2.m.b - 10, 'text-anchor': 'end', class: 'axis-title'}, note));
  };
  curveFig('fig-roc', p => p.fpr, p => p.tpr, 'false-positive rate', 'true-positive rate (recall)', [[0, 0], [1, 1]], 'AUC ≈ ' + dec(cv.auc, 4) + (state.model ? ' (held-out ' + dec(state.model.roc_auc, 4) + ')' : ''), [[dp, true], [w, false]]);
  const prev = cv.P / Math.max(cv.P + cv.N, 1);
  curveFig('fig-pr', p => p.tpr, p => Number.isFinite(p.precision) ? p.precision : NaN, 'recall', 'precision', [[0, prev], [1, prev]], 'AP ≈ ' + dec(cv.ap, 4) + (state.model ? ' (held-out ' + dec(state.model.pr_auc, 4) + ')' : ''), [[dp, true], [w, false]]);
  const ths = [...new Set([0.1, 0.2, 0.3, 0.4, deployed, 0.6, 0.7, 0.8, 0.9, th].map(v => Math.round(v * 100) / 100))].sort((p, q) => p - q);
  fillTable('thresholds', [
    {h: 'Threshold', n: true, f: r => r.t.toFixed(2) + (Math.abs(r.t - deployed) < 1e-9 ? ' (deployed)' : Math.abs(r.t - th) < 1e-9 ? ' (what-if)' : '')},
    {h: 'Alerts', n: true, f: r => fmt(r.tp + r.fp)}, {h: 'TP', n: true, f: r => fmt(r.tp)}, {h: 'FP', n: true, f: r => fmt(r.fp)},
    {h: 'FN', n: true, f: r => fmt(r.fn)}, {h: 'TN', n: true, f: r => fmt(r.tn)},
    {h: 'Precision', n: true, f: r => pct(r.m.precision, 2)}, {h: 'Recall', n: true, f: r => pct(r.m.recall, 2)},
    {h: 'FPR', n: true, f: r => pct(r.m.fpr, 2)}, {h: 'F1', n: true, f: r => dec(r.m.f1)}, {h: 'MCC', n: true, f: r => dec(r.m.mcc)},
  ], cv.P + cv.N ? ths.map(t => {const p = cv.at(t); return {...p, t, m: metrics(p), _cls: Math.abs(t - deployed) < 1e-9 ? 'hl' : ''};}) : [], 'No labelled scores yet.');
}

/* ---------- §5 categories ---------- */
function renderCategories() {
  const rows = state.snap.analytics.categories.map(r => ({...r, events: +r.events, flagged: +r.flagged, normal: r.attack_cat === 'Normal'}));
  const total = rows.reduce((a, r) => a + r.events, 0);
  rows.forEach(r => {r.rate = r.flagged / Math.max(r.events, 1); r.ci = wilson(r.flagged, r.events);});
  fillTable('categories', [
    {h: 'True category', f: r => r.attack_cat},
    {h: 'Records', n: true, f: r => fmt(r.events)},
    {h: 'Share', n: true, f: r => pct(r.events / Math.max(total, 1))},
    {h: 'Flagged', n: true, f: r => fmt(r.flagged)},
    {h: 'Not flagged', n: true, f: r => fmt(r.events - r.flagged)},
    {h: 'Flagged share', f: r => bar(r.rate, r.normal ? 'n' : '')},
    {h: 'Flagged %', n: true, f: r => pct(r.rate, 2)},
    {h: '95% CI', n: true, f: r => pct(r.ci[0]) + ' – ' + pct(r.ci[1])},
    {h: 'Mean score', n: true, f: r => dec(r.mean_score)},
    {h: 'Min – max score', n: true, f: r => dec(r.min_score, 2) + ' – ' + dec(r.max_score, 2)},
    {h: 'Reads as', f: r => r.attack_cat === '(unlabelled)' ? '—' : r.normal ? 'false-positive rate' : 'recall for this category'},
  ], rows, 'No records yet.');
  // Fig 7 dot + CI
  const sorted = [...rows].filter(r => r.attack_cat !== '(unlabelled)').sort((p, q) => q.rate - p.rate);
  let f = frame('fig-cat', 620, Math.max(160, 40 + sorted.length * 26), {l: 118, r: 118, t: 10, b: 40});
  if (!sorted.length) emptyChart(f, 'No records yet');
  else {
    const x = lin(0, 1, f.m.l, f.w - f.m.r), rh = f.ih / sorted.length;
    axes(f, x, () => 0, {xt: niceTicks(0, 1, 5), yt: [], xf: v => (v * 100) + '%', xl: 'share flagged as attack'});
    sorted.forEach((r, i) => {
      const yy = f.m.t + rh * (i + 0.5), color = r.normal ? C.normal : C.attack;
      f.add(s('text', {x: f.m.l - 8, y: yy + 3.5, 'text-anchor': 'end', class: 'axis-title'}, r.attack_cat));
      f.add(s('line', {x1: f.m.l, x2: f.w - f.m.r, y1: yy, y2: yy, class: 'grid'}));
      f.add(s('line', {x1: x(r.ci[0]), x2: x(r.ci[1]), y1: yy, y2: yy, stroke: color, 'stroke-width': 2}));
      for (const v of r.ci) f.add(s('line', {x1: x(v), x2: x(v), y1: yy - 5, y2: yy + 5, stroke: color, 'stroke-width': 1.5}));
      f.add(s('circle', {cx: x(r.rate), cy: yy, r: 4, fill: color}));
      f.add(s('text', {x: f.w - f.m.r + 8, y: yy + 3.5}, pct(r.rate) + '  n=' + fmt(r.events)));
    });
  }
  // Fig 8 flagged vs not flagged counts
  const byCount = [...rows].sort((p, q) => q.events - p.events);
  f = frame('fig-composition', 620, Math.max(160, 40 + byCount.length * 26), {l: 118, r: 16, t: 24, b: 40});
  if (!byCount.length) {emptyChart(f, 'No records yet'); return;}
  const max = Math.max(...byCount.map(r => r.events)), x = lin(0, max, f.m.l, f.w - f.m.r), rh = f.ih / byCount.length;
  axes(f, x, () => 0, {xt: niceTicks(0, max, 5), yt: [], xl: 'records'});
  byCount.forEach((r, i) => {
    const yy = f.m.t + rh * i + 3, h = rh - 6;
    f.add(s('text', {x: f.m.l - 8, y: yy + h / 2 + 3.5, 'text-anchor': 'end', class: 'axis-title'}, r.attack_cat));
    f.add(s('rect', {x: x(0), y: yy, width: x(r.flagged) - x(0), height: h, fill: C.attack}));
    f.add(s('rect', {x: x(r.flagged), y: yy, width: x(r.events) - x(r.flagged), height: h, fill: C.normal}));
    const label = fmt(r.flagged) + ' / ' + fmt(r.events - r.flagged), inside = x(r.events) + 8 + label.length * 6.5 > f.w - f.m.r;
    f.add(s('text', inside ? {x: x(r.events) - 6, y: yy + h / 2 + 3.5, 'text-anchor': 'end', fill: '#fff'} : {x: x(r.events) + 5, y: yy + h / 2 + 3.5}, label));
  });
  legend(f, [['flagged', C.attack], ['not flagged', C.normal]], f.m.l + 6, 12);
}

/* ---------- §6 traffic ---------- */
function renderTraffic() {
  const d = state.snap, rows = d.timeline, total = +d.summary.total_events;
  $('traffic-lede').textContent = `Accepted flows by protocol, service and connection state. ${fmt(d.summary.protocol_count)} distinct protocols. Event times are ${+d.summary.simulated_time_count ? 'simulated replay times (the split has no original timestamps)' : 'original flow start times'}.`;
  const f = frame('fig-timeline', 1200, 240, {l: 56, r: 16, t: 14, b: 40});
  if (!rows.length) emptyChart(f, 'No traffic yet');
  else {
    const max = Math.max(1, ...rows.map(r => +r.events)) * 1.08, x = lin(0, Math.max(rows.length - 1, 1), f.m.l, f.w - f.m.r), y = lin(0, max, f.h - f.m.b, f.m.t);
    const idx = niceTicks(0, rows.length - 1, 8).filter(Number.isInteger);
    axes(f, x, y, {xt: idx, yt: niceTicks(0, max, 4), xf: i => String(rows[i] ? rows[i].minute : '').slice(11, 16), xl: 'event minute (UTC)', yl: 'flows / minute'});
    f.add(s('path', {d: path(rows.map((r, i) => [x(i), y(+r.events)])), fill: 'none', stroke: C.normal, 'stroke-width': 1.8}));
    f.add(s('path', {d: path(rows.map((r, i) => [x(i), y(+r.alerts)])), fill: 'none', stroke: C.attack, 'stroke-width': 1.8}));
    legend(f, [['all flows', C.normal], ['flagged', C.attack]], f.m.l + 10, f.m.t + 6);
  }
  $('timeline-caption').replaceChildren(el('b', 'Fig. 9.'), document.createTextNode(` Flows and alerts per event-time minute, latest ${rows.length} minutes, from the gold minute aggregate.`));
  const group = (list, key, top) => {
    const norm = list.map(r => ({name: r[key], events: +r.events, alerts: +r.alerts})); if (norm.length <= top) return norm;
    const rest = norm.slice(top); return norm.slice(0, top).concat([{name: `other (${rest.length})`, events: rest.reduce((a, r) => a + r.events, 0), alerts: rest.reduce((a, r) => a + r.alerts, 0)}]);
  };
  const cols = [{h: 'Value', f: r => r.name}, {h: 'Records', n: true, f: r => fmt(r.events)}, {h: 'Share', n: true, f: r => pct(r.events / Math.max(total, 1))}, {h: 'Flagged', n: true, f: r => fmt(r.alerts)}, {h: 'Flagged %', n: true, f: r => pct(r.alerts / Math.max(r.events, 1))}];
  fillTable('t-proto', cols, group(d.protocols, 'proto', 10));
  fillTable('t-service', cols, group(d.analytics.services, 'name', 10));
  fillTable('t-state', cols, group(d.analytics.states, 'name', 10));
  const sel = $('protocol'), cur = sel.value;
  if (!cur && sel.options.length !== d.protocols.length + 1) {sel.replaceChildren(new Option('All', '')); for (const r of d.protocols) sel.append(new Option(`${r.proto} (${fmt(r.events)})`, r.proto));}
}

/* ---------- §7 classification log ---------- */
function outcome(r) {if (r.label === null || r.label === undefined) return 'NA'; return +r.predicted_label ? (+r.label ? 'TP' : 'FP') : (+r.label ? 'FN' : 'TN');}
function renderLog() {
  const a = state.snap.analytics, q = $('search').value.trim().toLowerCase();
  let rows = state.logMode === 'alerts' ? state.snap.alerts : a.recent;
  if (state.logMode === 'errors') rows = rows.filter(r => ['FP', 'FN'].includes(outcome(r)));
  if (q) rows = rows.filter(r => [r.event_id, r.proto, r.service, r.attack_cat, r.reason, outcome(r)].join(' ').toLowerCase().includes(q));
  $('log-count').textContent = `${rows.length} rows shown · ${state.logMode === 'alerts' ? 'latest alerts by event time' : 'latest stored records'} · max 100`;
  fillTable('log', [
    {h: 'Ingested (UTC)', f: r => clock(r.ingested_at), cls: 'mono'},
    {h: 'Event time (UTC)', f: r => isoShort(r.event_time), cls: 'mono'},
    {h: 'Record', f: r => String(r.event_id).slice(0, 12), cls: 'mono'},
    {h: 'Proto', f: r => r.proto}, {h: 'Service', f: r => r.service},
    {h: 'Score', n: true, f: r => dec(r.score)},
    {h: '', f: r => bar(+r.score, +r.score >= 0.5 ? '' : 'n')},
    {h: 'Decision', f: r => +r.predicted_label ? 'attack' : 'normal'},
    {h: 'True category', f: r => r.attack_cat || '—'},
    {h: 'Outcome', f: r => tag(outcome(r))},
    {h: 'Engine', f: r => r.engine, cls: 'mono'},
  ], rows, 'No records match this view.');
}

/* ---------- §8 model ---------- */
function renderModel() {
  const M = state.model, S = state.evidence && state.evidence.spark_evaluation;
  if (!M || M.available === false) {$('model-lede').textContent = 'No evaluation report found (reports/evaluation.json). Train a model to populate this section.'; return;}
  const short64 = v => v ? String(v).slice(0, 16) + '…' : '—';
  kv('model-setup', [
    ['Dataset', M.dataset], ['Engine', M.engine + (M.sklearn ? ' ' + M.sklearn : '')],
    ['Random seed', M.seed], ['Training rows (after de-duplication)', fmt(M.training_rows)],
    ['Training rows (original)', fmt(M.original_training_rows)], ['Train rows also in test, removed', fmt(M.cross_split_duplicates_removed)],
    ['Held-out test rows', fmt(M.testing_rows)], ['Decision threshold', dec(M.threshold, 2) + ' (fixed, not tuned on test)'],
    ['Input features', (M.feature_names || []).length], ['Training time', M.elapsed_seconds + ' s'],
    ['Portable-forest max error', M.portable_max_error !== undefined ? Number(M.portable_max_error).toExponential(2) : '—'],
    ['Training file SHA-256', short64(M.training_sha256)], ['Test file SHA-256', short64(M.testing_sha256)],
    ['Report generated', isoShort(M.generated_at)],
  ]);
  const fromCm = cm => cm ? metrics({tn: cm[0][0], fp: cm[0][1], fn: cm[1][0], tp: cm[1][1]}) : {};
  const hm = fromCm(M.confusion_matrix), sm = S ? fromCm(S.confusion_matrix) : null;
  // AUC values come from the saved reports; the rest is derived from each confusion matrix.
  const val = (m, report, key, asPct) => {const v = key.includes('auc') ? report && report[key] : m && m[key]; return v === undefined || v === null || !Number.isFinite(+v) ? '—' : asPct ? pct(v, 2) : dec(v, 4);};
  const rows = [['Precision', 'precision', true], ['Recall', 'recall', true], ['F1', 'f1'], ['Specificity', 'specificity', true], ['False-positive rate', 'fpr', true], ['Balanced accuracy', 'balanced', true], ['MCC', 'mcc'], ['ROC AUC', 'roc_auc'], ['Average precision', 'pr_auc']]
    .map(([label, key, asPct]) => ({label, dep: val(hm, M, key, asPct), spark: S ? val(sm, S, key, asPct) : '—'}));
  rows.push({label: 'Training / test rows', dep: fmt(M.training_rows) + ' / ' + fmt(M.testing_rows), spark: S ? fmt(S.training_rows) + ' / ' + fmt(S.testing_rows) : '—'});
  fillTable('model-compare', [{h: 'Metric', f: r => r.label}, {h: 'scikit-learn RF (deployed)', n: true, f: r => r.dep}, {h: 'Spark ML RF', n: true, f: r => r.spark}], rows);
  cmTable('cm-heldout', M.confusion_matrix, 'Held-out confusion matrix of the deployed model, ' + fmt(M.testing_rows) + ' records.' + (S ? ' The Spark ML model was trained on a ' + fmt(S.training_rows) + '-row sample.' : ''));
  // Fig 10
  const imp = (M.feature_importance || []).slice(0, 12), f = frame('fig-importance', 620, 40 + imp.length * 24, {l: 120, r: 60, t: 8, b: 38});
  if (!imp.length) emptyChart(f, 'No feature importance in report');
  else {
    const max = Math.max(...imp.map(r => r.importance)) * 1.05, x = lin(0, max, f.m.l, f.w - f.m.r), rh = f.ih / imp.length;
    axes(f, x, () => 0, {xt: niceTicks(0, max, 5), yt: [], xf: v => (v * 100).toFixed(0) + '%', xl: 'importance (mean decrease in impurity)'});
    imp.forEach((r, i) => {const yy = f.m.t + rh * i + 3; f.add(s('text', {x: f.m.l - 8, y: yy + rh / 2 + 1, 'text-anchor': 'end', class: 'axis-title'}, r.feature)); f.add(s('rect', {x: x(0), y: yy, width: x(r.importance) - x(0), height: rh - 6, fill: C.ink})); f.add(s('text', {x: x(r.importance) + 5, y: yy + rh / 2 + 1}, pct(r.importance)));});
  }
  const fn = M.feature_names || [];
  $('features').textContent = `${fn.length} inputs: ${fn.filter(n => !n.includes('=')).length} numeric flow statistics (log1p-transformed: ${fn.filter(n => !n.includes('=')).join(', ')}) and ${fn.filter(n => n.includes('=')).length} one-hot indicators for protocol, service and state. Labels, attack categories, addresses, record IDs and split names are excluded from the inputs.`;
  const ul = $('limits'); ul.replaceChildren(...(M.limitations || []).map(t => el('li', t)), el('li', 'About 55% of the test split are attacks, so the alert rate is high by design of the dataset.'));
}

/* ---------- §9 evidence ---------- */
function renderEvidence() {
  const E = state.evidence || {}, M = state.model || {}, P = E.provenance;
  const files = P && P.files ? P.files.map(f => ({path: f.path, rows: f.rows, sha: f.sha256, mirror: f.mirror_filename}))
    : [{path: 'train.csv (from evaluation report)', rows: M.original_training_rows, sha: M.training_sha256}, {path: 'test.csv (from evaluation report)', rows: M.testing_rows, sha: M.testing_sha256}];
  fillTable('provenance', [{h: 'File', f: r => r.path, cls: 'mono'}, {h: 'Rows', n: true, f: r => fmt(r.rows)}, {h: 'SHA-256 (prefix)', f: r => r.sha ? String(r.sha).slice(0, 16) : '—', cls: 'mono'}, {h: 'Mirror file name', f: r => r.mirror || '—', cls: 'mono'}], files);
  const yes = v => el('span', v === true ? 'pass' : v === false ? 'fail' : String(v), v === false ? 'no' : 'ok');
  const k = E.kafka_integration || {}, sp = E.spark_integration || {}, av = E.application_validation || {};
  const checks = [
    k.kafka_partitions !== undefined && ['Kafka topic partitions', k.kafka_partitions],
    k.kafka_replay_deduplicated !== undefined && ['Kafka replay de-duplicated', yes(k.kafka_replay_deduplicated)],
    k.portable_forest_parity_error !== undefined && ['Spark vs Python forest parity error', String(k.portable_forest_parity_error)],
    sp.duplicate_replay_deduplicated !== undefined && ['Spark duplicate replay de-duplicated', yes(sp.duplicate_replay_deduplicated)],
    sp.rule_parity !== undefined && ['Rule parity (Spark vs Python)', yes(sp.rule_parity)],
    sp.file_stream_and_checkpoint_restart !== undefined && ['Checkpoint restart without loss', yes(sp.file_stream_and_checkpoint_restart)],
    sp.fail_closed_quality_gate !== undefined && ['Quality gate fails closed', yes(sp.fail_closed_quality_gate)],
    sp.real_iceberg_snapshots !== undefined && ['Iceberg snapshots written in test', sp.real_iceberg_snapshots],
    av.core && ['Unit tests', av.core.passed + ' / ' + av.core.unittest_cases + ' passed'],
  ].filter(Boolean);
  fillTable('checks', [{h: 'Check', f: r => r[0]}, {h: 'Result', n: true, f: r => r[1]}], checks, 'No saved integration reports.');
  const runs = [];
  for (const [key, name] of [['spark_real_sample', 'Spark batch, UNSW sample'], ['stream_latest', 'Spark streaming, last micro-batch']]) {
    const r = E[key]; if (r) runs.push({name, backend: r.backend, rows: r.received, elapsed: r.elapsed_seconds, rate: r.received / Math.max(r.elapsed_seconds, 1e-9), when: r.generated_at});
  }
  const lb = E.local_benchmark; if (lb && lb.results) for (const r of lb.results) runs.push({name: 'Local ' + r.mode.replace('_', ' '), backend: 'SQLite', rows: r.rows, elapsed: r.elapsed_seconds, rate: r.records_per_second, when: null});
  fillTable('runs', [{h: 'Run', f: r => r.name}, {h: 'Backend', f: r => r.backend, cls: 'mono'}, {h: 'Records', n: true, f: r => fmt(r.rows)}, {h: 'Elapsed', n: true, f: r => dec(r.elapsed, 2) + ' s'}, {h: 'Rec/s', n: true, f: r => fmt(r.rate)}, {h: 'Recorded', f: r => r.when ? isoShort(r.when) : '—', cls: 'mono'}], runs, 'No saved run reports.');
}

/* ---------- provenance banner ---------- */
function renderNote() {
  const s0 = state.snap.summary, syn = +s0.synthetic_count, n = +s0.total_events;
  $('data-note').textContent = !n ? 'No records stored yet. Start the replay; this page refreshes automatically.'
    : syn === n ? 'Synthetic demonstration data. These records are illustrative and are not a detection benchmark.'
    : syn ? `Mixed data: ${fmt(syn)} synthetic records are included. Live metrics are not a clean benchmark.`
    : 'UNSW-NB15 historical laboratory data replayed as a stream. Event times are simulated. Labels are used only to measure the predictions, never as model input.';
}

/* ---------- §0 live stream ---------- */
const live = {nodes: null, backend: null, dots: [], links: [], raster: [], pending: [], sampleKey: null, last: performance.now(), scale: 1};
function pipelineSpec(backend) {
  return backend === 'trino' ? [
    {id: 'src', title: 'Replay producer', sub: 'UNSW-NB15 test.csv'},
    {id: 'kafka', title: 'Kafka topic', sub: 'cyberwatch.flows', store: true},
    {id: 'spark', title: 'Spark streaming', sub: 'validate + score'},
    {id: 'bronze', title: 'Iceberg bronze', sub: 'raw payloads', store: true},
    {id: 'silver', title: 'Iceberg silver', sub: 'scored flows', store: true},
    {id: 'gold', title: 'Iceberg gold', sub: 'alerts + aggregates', store: true},
    {id: 'page', title: 'Trino → page', sub: 'SQL, 1 s counters'},
  ] : [
    {id: 'src', title: 'CSV / generator', sub: 'local file'},
    {id: 'spark', title: 'Python ingest', sub: 'validate + score'},
    {id: 'bronze', title: 'SQLite bronze', sub: 'raw payloads', store: true},
    {id: 'silver', title: 'SQLite silver', sub: 'scored flows', store: true},
    {id: 'gold', title: 'Alerts', sub: 'flagged flows', store: true},
    {id: 'page', title: 'SQLite → page', sub: 'SQL, 1 s counters'},
  ];
}
function buildPipeline(backend) {
  const spec = pipelineSpec(backend), nodes = {};
  const svg = $('fig-pipeline'), W = 1200, H = 150, n = spec.length, gap = 34, w = (W - 20 - gap * (n - 1)) / n, h = 78, y = 34;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.replaceChildren();
  live.links = [];
  spec.forEach((nd, i) => {
    const x = 10 + i * (w + gap);
    if (i) {
      const x0 = x - gap, line = s('line', {x1: x0, x2: x, y1: y + h / 2, y2: y + h / 2, class: 'link'}); svg.append(line);
      svg.append(s('path', {d: `M${x - 6},${y + h / 2 - 4} L${x},${y + h / 2} L${x - 6},${y + h / 2 + 4}`, class: 'link'}));
      const rate = s('text', {x: x0 + gap / 2, y: y + h + 18, 'text-anchor': 'middle', class: 'rate'}, '');
      svg.append(rate); live.links.push({x0, x1: x, y: y + h / 2, rateEl: rate, from: spec[i - 1].id, to: nd.id, acc: 0});
    }
    const g = s('g', {class: 'node' + (nd.store ? ' store' : '') + (nd.off ? ' off' : '')});
    g.append(s('rect', {x, y, width: w, height: h, rx: 2}));
    g.append(s('text', {x: x + 9, y: y + 17, class: 'title'}, nd.title));
    const val = s('text', {x: x + 9, y: y + 41, class: 'val'}, '—'), sub = s('text', {x: x + 9, y: y + 59, class: 'sub'}, nd.sub), sub2 = s('text', {x: x + 9, y: y + 71, class: 'sub'}, '');
    g.append(val, sub, sub2); svg.append(g); nodes[nd.id] = {val, sub, sub2};
  });
  live.dotLayer = s('g'); svg.append(live.dotLayer);
  live.scaleEl = s('text', {x: W - 10, y: 16, 'text-anchor': 'end', class: 'rate'}, ''); svg.append(live.scaleEl);
  svg.append(s('text', {x: 10, y: 16, class: 'rate'}, backend === 'trino' ? 'Kubernetes / Docker: Kafka → Spark Structured Streaming → Iceberg (S3) → Trino' : 'Local reference: no Kafka, Spark or Iceberg'));
  live.nodes = nodes; live.backend = backend; live.dots = [];
}
function linkRates() {
  const L = state.live || {}, d = state.snap, alertShare = d ? +d.summary.alert_rate || 0 : 0;
  const silver = Math.max(0, liveRate('silver', 2) || 0);
  return {
    'src>kafka': Math.max(0, liveRate('produced', 3) || 0), 'kafka>spark': Math.max(0, liveRate('consumed', 4) || 0),
    'spark>bronze': Math.max(0, liveRate('bronze', 4) || 0), 'bronze>silver': silver,
    'silver>gold': silver * alertShare, 'gold>page': L.at ? 1 : 0,
    // Local mode: ingest writes straight from the file into SQLite.
    'src>spark': state.snap && state.snap.backend !== 'trino' ? silver : 0,
  };
}
function renderLive() {
  const d = state.snap; if (!d) return;
  if (live.backend !== d.backend) buildPipeline(d.backend);
  const L = state.live || {}, N = live.nodes, s0 = d.summary, kafka = L.kafka_produced !== undefined;
  const put = (id, val, sub2) => {if (!N[id]) return; N[id].val.textContent = val; N[id].sub2.textContent = sub2 || '';};
  const pub = liveRate('produced', 5);
  if (d.backend === 'trino') {
    put('src', Number.isFinite(pub) ? fmt(pub) + ' /s' : '—', 'published rate');
    put('kafka', kafka ? fmt(L.kafka_produced) : 'n/a', kafka ? 'lag ' + fmt(L.kafka_lag) + ' · ' + L.kafka_partitions + ' parts' : 'offsets not reachable');
    const consumed = liveRate('consumed', 10);
    put('spark', kafka ? fmt(L.kafka_consumed) : fmt(L.bronze), consumed > 0 ? 'reading ' + fmt(consumed) + '/s' : 'offsets consumed · idle');
  } else {
    put('src', fmt(L.bronze !== undefined ? L.bronze : s0.bronze_count), 'records read');
    put('spark', Number.isFinite(liveRate('silver', 10)) ? fmt(liveRate('silver', 10)) + ' /s' : '—', 'rejected ' + fmt(L.rejected));
  }
  put('bronze', fmt(L.bronze !== undefined ? L.bronze : s0.bronze_count), 'quarantine ' + fmt(L.rejected !== undefined ? L.rejected : s0.rejected_count));
  put('silver', fmt(L.silver !== undefined ? L.silver : s0.total_events), Number.isFinite(liveRate('silver', 10)) ? fmt(liveRate('silver', 10)) + ' /s (10 s)' : '');
  put('gold', fmt(s0.alert_count), pct(s0.alert_rate) + ' flagged');
  put('page', fmt(d.query_ms) + ' ms', 'counters ' + (L.pulse_ms !== undefined ? fmt(L.pulse_ms) + ' ms' : '—'));
  const rates = linkRates(), peak = Math.max(1, ...live.links.map(l => rates[l.from + '>' + l.to] || 0));
  live.scale = Math.max(1, Math.ceil(peak / 10));
  live.scaleEl.textContent = '1 dot ≈ ' + fmt(live.scale) + ' record' + (live.scale > 1 ? 's' : '');
  for (const l of live.links) {const r = rates[l.from + '>' + l.to]; l.rate = r || 0; l.rateEl.textContent = l.to === 'page' ? '1 query/s' : r > 0 ? fmt(r) + '/s' : '';}
  renderRates();
}
function renderRates() {
  const h = (state.live && state.live.history) || [], f = frame('fig-rates', 620, 300, {l: 52, r: 56, t: 22, b: 40});
  if (h.length < 3) {emptyChart(f, 'Collecting 1 s samples…'); return;}
  const now = h[h.length - 1].t, rate = (key, i) => {const win = key === 'silver' ? 10 : 5; let j = i; while (j > 0 && h[i].t - h[j].t < win) j--; return h[i][key] !== null && h[j][key] !== null && h[i].t > h[j].t ? Math.max(0, (h[i][key] - h[j][key]) / (h[i].t - h[j].t)) : NaN;};
  const pts = h.map((p, i) => ({x: p.t - now, pub: rate('produced', i), sto: rate('silver', i), lag: p.produced !== null && p.consumed !== null ? Math.max(0, p.produced - p.consumed) : NaN}));
  const maxR = Math.max(10, ...pts.flatMap(p => [p.pub, p.sto]).filter(Number.isFinite)) * 1.1, maxL = Math.max(10, ...pts.map(p => p.lag).filter(Number.isFinite)) * 1.1;
  const x = lin(-180, 0, f.m.l, f.w - f.m.r), y = lin(0, maxR, f.h - f.m.b, f.m.t), yl = lin(0, maxL, f.h - f.m.b, f.m.t);
  axes(f, x, y, {xt: [-180, -120, -60, 0], yt: niceTicks(0, maxR, 4), xf: v => v ? v + ' s' : 'now', xl: 'time', yl: 'records / s'});
  const lagPts = pts.filter(p => Number.isFinite(p.lag) && p.x >= -180);
  if (lagPts.length > 1) {
    f.add(s('path', {d: path(lagPts.map(p => [x(p.x), yl(p.lag)])) + `L${x(lagPts[lagPts.length - 1].x)},${yl(0)}L${x(lagPts[0].x)},${yl(0)}Z`, fill: C.attack, 'fill-opacity': 0.12, stroke: 'none'}));
    for (const v of niceTicks(0, maxL, 4)) f.add(s('text', {x: f.w - f.m.r + 6, y: yl(v) + 3.5, fill: C.attack}, short(v)));
    f.add(s('text', {x: f.w - 8, y: f.m.t - 8, 'text-anchor': 'end', fill: C.attack}, 'lag'));
  }
  const vis = pts.filter(p => p.x >= -180);
  f.add(s('path', {d: path(vis.map(p => [x(p.x), y(p.pub)])), fill: 'none', stroke: C.normal, 'stroke-width': 1.8}));
  f.add(s('path', {d: path(vis.map(p => [x(p.x), y(p.sto)])), fill: 'none', stroke: C.ink, 'stroke-width': 1.8}));
  legend(f, (h.some(p => p.produced !== null) ? [['published to Kafka', C.normal]] : []).concat([['stored in silver', C.ink]]), f.m.l + 8, 10);
}
// Queue the latest commit's records so they appear spread over the commit interval.
function queueSample() {
  const d = state.snap, a = d && d.analytics; if (!a || !a.sample || !a.sample.length) return;
  const key = d.summary.last_ingested + '|' + d.summary.total_events; if (key === live.sampleKey) return;
  live.sampleKey = key;
  const gaps = commits().slice(-5).map(c => c.gap).filter(g => Number.isFinite(g) && g > 0);
  const spread = Math.min(12, Math.max(1, gaps.length ? gaps.reduce((p, q) => p + q, 0) / gaps.length : 3));
  // Draw a random subset of at most 150 flows per commit so the raster stays readable.
  const now = performance.now() / 1000, rows = [...a.sample].sort(() => Math.random() - 0.5).slice(0, 150);
  rows.forEach((r, i) => live.pending.push({at: now + spread * i / rows.length, score: +r.score, o: outcome(r), j: (Math.random() - 0.5) * 0.012}));
}
const OUT_COLOR = {TP: C.good, FP: C.warn, TN: '#a8a49b', FN: C.attack, NA: C.ink3};
function drawRaster(now) {
  const cv = $('raster'), dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight; if (!W) return;
  if (cv.width !== Math.round(W * dpr)) {cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);}
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const m = {l: 42, r: 10, t: 24, b: 26}, x = t => W - m.r - (now - t) / 60 * (W - m.l - m.r), y = v => H - m.b - v * (H - m.t - m.b);
  while (live.pending.length && live.pending[0].at <= now) live.raster.push(live.pending.shift());
  live.pending.sort((p, q) => p.at - q.at);
  live.raster = live.raster.filter(p => now - p.at <= 60);
  g.font = '10.5px "SF Mono", ui-monospace, Menlo, monospace'; g.fillStyle = '#4a4a4a'; g.strokeStyle = '#ece9e2'; g.lineWidth = 1;
  for (const v of [0, 0.25, 0.5, 0.75, 1]) {g.beginPath(); g.moveTo(m.l, y(v)); g.lineTo(W - m.r, y(v)); g.stroke(); g.textAlign = 'right'; g.fillText(v.toFixed(2), m.l - 6, y(v) + 3.5);}
  g.textAlign = 'center'; for (const t of [60, 45, 30, 15, 0]) g.fillText(t ? '−' + t + ' s' : 'now', x(now - t), H - 8);
  g.strokeStyle = '#1b1b1b'; g.setLineDash([4, 3]); g.beginPath(); g.moveTo(m.l, y(0.5)); g.lineTo(W - m.r, y(0.5)); g.stroke(); g.setLineDash([]);
  const counts = {TP: 0, FP: 0, TN: 0, FN: 0};
  for (const p of live.raster) {
    if (counts[p.o] !== undefined) counts[p.o]++;
    const age = (now - p.at) / 60; g.globalAlpha = Math.max(0.25, 1 - age * 0.7); g.fillStyle = OUT_COLOR[p.o] || C.ink3;
    g.beginPath(); g.arc(x(p.at), y(Math.min(1, Math.max(0, p.score + p.j))), age < 0.02 ? 3.2 : 2.2, 0, Math.PI * 2); g.fill();
  }
  g.globalAlpha = 1; g.textAlign = 'left'; let lx = m.l;
  for (const k of ['TP', 'FP', 'TN', 'FN']) {g.fillStyle = OUT_COLOR[k]; g.fillRect(lx, 8, 9, 9); g.fillStyle = '#1b1b1b'; const t = `${k} ${counts[k]}`; g.fillText(t, lx + 13, 16); lx += 22 + g.measureText(t).width;}
  g.fillStyle = '#7a7770'; g.textAlign = 'right'; g.fillText('score ↑   ' + live.raster.length + ' flows in 60 s window', W - m.r, 16);
}
function animate(t) {
  const now = t / 1000, dt = Math.min(0.1, now - live.last / 1000); live.last = t;
  if (live.dotLayer && !state.paused) {
    for (const l of live.links) {
      l.acc += (l.to === 'page' ? 1 : l.rate / live.scale) * dt;
      while (l.acc >= 1) {l.acc -= 1; const c = s('circle', {r: 2.4, cy: l.y, cx: l.x0, fill: l.to === 'page' ? C.ink3 : C.normal}); live.dotLayer.append(c); live.dots.push({el: c, l, born: now});}
    }
    live.dots = live.dots.filter(dot => {const k = (now - dot.born) / 0.9; if (k >= 1) {dot.el.remove(); return false;} dot.el.setAttribute('cx', (dot.l.x0 + (dot.l.x1 - dot.l.x0) * k).toFixed(1)); return true;});
    if (live.dots.length > 400) live.dots.splice(0, live.dots.length - 400).forEach(dd => dd.el.remove());
  }
  if (!state.paused) drawRaster(now);
  requestAnimationFrame(animate);
}

/* ---------- main loop ---------- */
/* ---------- main loop ---------- */
function renderAll() {
  const steps = [renderNote, renderStrip, renderPipeline, renderIngest, renderOutcomes, renderScores, renderCategories, renderTraffic, renderLog, renderModel, renderEvidence];
  for (const fn of steps) {try {fn();} catch (e) {console.error(fn.name, e);}}
}
async function getJSON(url) {const r = await fetch(url, {cache: 'no-store'}); const d = await r.json(); if (!r.ok) throw new Error(d.detail || d.error || r.statusText); return d;}
async function refresh() {
  if (state.busy) return; state.busy = true; $('refresh').disabled = true;
  try {
    const q = $('protocol').value ? '?proto=' + encodeURIComponent($('protocol').value) : '';
    const data = await getJSON('/api/dashboard' + q);
    state.snap = data; state.version = data.version; state.error = null; $('error').hidden = true;
    renderAll(); queueSample(); renderLive();
    $('last-update').textContent = 'Analysis snapshot ' + new Date().toLocaleTimeString('en-GB') + ' local · backend ' + data.backend;
  } catch (e) {
    state.error = e.message; $('error').textContent = 'Could not load data: ' + e.message + '. Retrying automatically.'; $('error').hidden = false;
    if (state.snap) renderStrip(); else {const st = $('s-state'); st.textContent = 'Unreachable'; st.className = 'state down';}
  } finally {state.busy = false; $('refresh').disabled = false;}
}
// Every second: read the server's cached counters (fast), and reload the full
// analysis only when the server reports a new snapshot version.
async function pulse() {
  clearTimeout(state.timer);
  if (!state.paused) {
    try {
      if (state.noLive) await refresh();
      else {
        const L = await getJSON('/api/live');
        state.live = L;
        if (L.error) {state.error = L.error; $('error').textContent = 'Backend error: ' + L.error + '. Showing the last good snapshot.'; $('error').hidden = false;}
        else if (state.error && state.snap) {state.error = null; $('error').hidden = true;}
        if (!state.snap || L.version !== state.version) await refresh();
        else {renderStrip(); renderLive();}
      }
    } catch (e) {
      if (/disabled|Not found/i.test(e.message)) state.noLive = true;
      else {state.error = e.message; $('error').textContent = 'Dashboard server not reachable: ' + e.message + '. Retrying.'; $('error').hidden = false; if (state.snap) renderStrip();}
    }
  }
  state.timer = setTimeout(pulse, state.noLive ? 3000 : 1000);
}

$('pause').addEventListener('click', () => {state.paused = !state.paused; $('pause').textContent = state.paused ? 'Resume' : 'Pause'; $('pause').classList.toggle('on', state.paused); if (state.snap) renderStrip(); pulse();});
$('refresh').addEventListener('click', refresh);
$('protocol').addEventListener('change', () => refresh());
$('threshold').addEventListener('input', () => state.snap && renderScores());
$('logscale').addEventListener('change', () => state.snap && renderScores());
$('search').addEventListener('input', () => state.snap && renderLog());
document.querySelectorAll('[data-log]').forEach(b => b.addEventListener('click', () => {state.logMode = b.dataset.log; document.querySelectorAll('[data-log]').forEach(x => x.classList.toggle('on', x === b)); if (state.snap) renderLog();}));
$('controls').addEventListener('submit', e => e.preventDefault());

(async () => {
  const [model, evidence] = await Promise.allSettled([getJSON('/api/model'), getJSON('/api/evidence')]);
  state.model = model.status === 'fulfilled' && model.value.available !== false ? model.value : null;
  state.evidence = evidence.status === 'fulfilled' ? evidence.value : null;
  requestAnimationFrame(animate);
  pulse();
})();
