// Experiment 4: mechanism ablation on the v34 desktop build.
// Each variant is produced by a single documented source substitution applied
// in memory by the local test server; the shipped source is never modified.
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ROOT = path.resolve('E:/Program Files/workbuddy  file/2026-12-07-16-27-37/contour-atlas');
const OUT = 'E:/Program Files/workbuddy  file/2026-12-07-16-27-37/paper-tgis/experiments/results_exp4_ablation.json';
const SRC = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const MIME = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css',
  '.json': 'application/json', '.bin': 'application/octet-stream', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.jpg': 'image/jpeg' };

function substitute(src, from, to) {
  if (!src.includes(from)) throw new Error('ablation target not found: ' + from.slice(0, 70));
  return src.replace(from, to);
}
const VARIANTS = [
  { name: 'v34_full', desc: 'baseline, all mechanisms enabled', code: SRC },
  { name: 'no_viewport_clip', desc: 'disable viewport-clipped decoding in decodeLevel',
    code: substitute(SRC, 'function decodeLevel(b64, clip, step) {', 'function decodeLevel(b64, clip, step) {\n    clip = null;') },
  { name: 'sigma1_fine', desc: 'sigma=1 (no stride subsampling) for fine tiles',
    code: substitute(SRC, 'decodeLevel(body, clip, 2)', 'decodeLevel(body, clip, 1)') },
  { name: 'budget_unbounded', desc: 'remove 8-level-per-frame progressive decode budget',
    code: substitute(SRC, 'var budget = LOW_MEM ? 24 : TILE_DECODE_BUDGET, more = false;',
                          'var budget = 9999, more = false;') },
  { name: 'ov_lvl_unbounded', desc: 'disable bounded overview level LRU (OV_LVL_MAX 8 -> 86)',
    code: substitute(SRC, 'var OV_LVL_MAX = 8;', 'var OV_LVL_MAX = 86;') },
  { name: 'unbounded_nav_dem', desc: 'pre-fix baseline: unbounded Int32 DEM cache (NAV_DEM_MAX 9999, Int32Array)',
    code: substitute(substitute(substitute(SRC,
      'var NAV_DEM_MAX = LOW_MEM ? 2 : 4;', 'var NAV_DEM_MAX = 9999;'),
      'function trimNavDem(protectKey) {', 'function trimNavDem(protectKey) { return;'),
      'var elev = new Int16Array(n), i = 0, p = 0;', 'var elev = new Int32Array(n), i = 0, p = 0;') },
];

function probe(port, urlPath) {
  return new Promise(res => {
    const q = http.get({ host: '127.0.0.1', port, path: urlPath, timeout: 2000 }, r => {
      r.resume(); res(r.statusCode < 400);
    });
    q.on('error', () => res(false));
    q.on('timeout', () => { q.destroy(); res(false); });
  });
}
function getBody(port, urlPath) {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port, path: urlPath }, r => {
      let d = ''; r.on('data', c => d += c); r.on('end', () => res(d));
    }).on('error', rej);
  });
}
async function waitProbe(port, urlPath, tries = 80) {
  for (let i = 0; i < tries; i++) { if (await probe(port, urlPath)) return true; await sleep(150); }
  return false;
}

async function runVariant(variant, idx) {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent((req.url || '/').split('?')[0]);
    if (rel === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(variant.code);
      return;
    }
    const fp = path.resolve(ROOT, '.' + (rel === '/' ? '/index.html' : rel));
    if (!fp.startsWith(ROOT + path.sep) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
    fs.createReadStream(fp).pipe(res);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const PORT = server.address().port;
  const DBG = 12500 + idx * 20 + (PORT % 15);
  const BASE = `http://127.0.0.1:${PORT}/index.html`;
  const edge = spawn(EDGE, [
    '--headless=new', `--remote-debugging-port=${DBG}`, `--user-data-dir=E:/apkfix/prof/ablation-${DBG}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu-sandbox',
    '--js-flags=--expose-gc --enable-precise-memory-info', '--window-size=1280,800', 'about:blank'
  ], { stdio: 'ignore' });
  const cleanup = () => { try { edge.kill(); } catch {} try { server.close(); } catch {} };
  try {
    if (!await waitProbe(DBG, '/json/version')) throw new Error('Edge failed');
    const tabs = JSON.parse(await getBody(DBG, '/json/list'));
    const ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
    await new Promise(r => ws.onopen = r);
    let id = 0; const pend = new Map(); const exceptions = [];
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
      if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    };
    const send = (method, params = {}) => new Promise(res => {
      const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params }));
    });
    const ev = async expr => {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.result?.exceptionDetails) return { __err: r.result.exceptionDetails.exception?.description };
      return r.result?.result?.value;
    };
    const waitFor = async (expr, ms = 180000) => {
      for (let i = 0; i < ms / 200; i++) { const v = await ev(expr); if (v) return v; await sleep(200); }
      return false;
    };
    await send('Page.enable'); await send('Runtime.enable');
    await send('Page.navigate', { url: BASE });
    if (!await waitFor(`!!(window.__nav && window.__BUILD==='v34')`)) throw new Error('page not ready');
    if (!await waitFor(`!!__nav.S.ovRendered`)) throw new Error('overview not rendered');
    if (!await waitFor(`!!window.__map`, 60000)) throw new Error('map handle not ready');
    const r = await ev(`(async()=>{
      var heap0 = performance.memory ? performance.memory.usedJSHeapSize : 0;
      var peak = heap0, stepMs = [], longTasks = [], postGc = [];
      var obs = null;
      try {
        obs = new PerformanceObserver(function(list){
          list.getEntries().forEach(function(e){ if(e.duration >= 50) longTasks.push(Math.round(e.duration)); });
        });
        obs.observe({ entryTypes: ['longtask'] });
      } catch(e) {}
      var zs = [4,5,6,7,8,9,10,11,12,11,10,9,8,7,6,5,4];
      var wall0 = Date.now(), roundsDone = 0;
      for (var round = 0; round < 10; round++) {
        if (Date.now() - wall0 > 200000) break; // guard against extreme variants
        roundsDone = round + 1;
        for (var k = 0; k < zs.length; k++) {
          var t = performance.now();
          __map.setView([28.8, 99.5], zs[k], { animate: false });
          await new Promise(function(res){ setTimeout(res, 120); });
          stepMs.push(Math.round(performance.now() - t));
          var h = performance.memory ? performance.memory.usedJSHeapSize : 0;
          if (h > peak) peak = h;
        }
        if (typeof gc === 'function') { gc(); await new Promise(function(res){ setTimeout(res, 60); }); }
        postGc.push(Math.round((performance.memory ? performance.memory.usedJSHeapSize : 0)/1048576));
      }
      if (obs) obs.disconnect();
      var sorted = stepMs.slice().sort(function(a,b){ return a-b; });
      function pct(a,p){ return a[Math.min(a.length-1, Math.floor(a.length*p))]; }
      return {
        roundsCompleted: roundsDone,
        heapStartMB: Math.round(heap0/1048576),
        peakHeapMB: Math.round(peak/1048576),
        heapEndMB: Math.round((performance.memory ? performance.memory.usedJSHeapSize : 0)/1048576),
        postGcMB: postGc,
        stepMsMedian: pct(sorted, 0.5),
        stepMsP95: pct(sorted, 0.95),
        stepMsMax: sorted[sorted.length-1],
        longTaskCount: longTasks.length,
        longTaskMaxMs: longTasks.length ? Math.max.apply(null, longTasks) : 0
      };
    })()`);
    r.name = variant.name;
    r.description = variant.desc;
    r.exceptions = exceptions.slice(0, 3);
    console.log(variant.name, 'peak=', r.peakHeapMB, 'MB, median=', r.stepMsMedian,
                'ms, P95=', r.stepMsP95, 'ms, longTasks=', r.longTaskCount);
    try { ws.close(); } catch {}
    return r;
  } finally { cleanup(); }
}

const results = [];
for (let i = 0; i < VARIANTS.length; i++) {
  try { results.push(await runVariant(VARIANTS[i], i)); }
  catch (e) { results.push({ name: VARIANTS[i].name, description: VARIANTS[i].desc, error: String(e) }); console.error(VARIANTS[i].name, 'FAILED', e); }
}
fs.writeFileSync(OUT, JSON.stringify({ schedule: 'z4->z12->z4 x10 (170 steps)', viewport: [28.8, 99.5], results }, null, 2));
console.log('saved:', OUT);
