// Experiment 3 (partial): controlled repeated-zoom benchmark on v34 desktop build.
// Fixed schedule z4 -> z12 -> z4 repeated 20 times over a complex mountain viewport.
// Reports peak JS heap, median/P95/max step time, long-task counts, and time-to-first-contour.
// Profile directory is placed on E: drive by design (never C:).
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ROOT = path.resolve('E:/Program Files/workbuddy  file/2026-12-07-16-27-37/contour-atlas');
const OUT = 'E:/Program Files/workbuddy  file/2026-12-07-16-27-37/paper-tgis/experiments/results_exp3_desktop.json';
const MIME = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css',
  '.json': 'application/json', '.bin': 'application/octet-stream', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.jpg': 'image/jpeg' };

const server = http.createServer((req, res) => {
  const rel = decodeURIComponent((req.url || '/').split('?')[0]);
  const fp = path.resolve(ROOT, '.' + (rel === '/' ? '/index.html' : rel));
  if (!fp.startsWith(ROOT + path.sep) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
    res.writeHead(404); res.end('not found'); return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
  fs.createReadStream(fp).pipe(res);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;
const DBG = 12300 + (PORT % 500);
const BASE = `http://127.0.0.1:${PORT}/index.html`;
const profDir = `E:/apkfix/prof/paperbench-${DBG}`;
const edge = spawn(EDGE, [
  '--headless=new', `--remote-debugging-port=${DBG}`, `--user-data-dir=${profDir}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu-sandbox',
  '--js-flags=--expose-gc --enable-precise-memory-info', '--window-size=1280,800', 'about:blank'
], { stdio: 'ignore' });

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
function finish(code) {
  try { edge.kill(); } catch {}
  try { server.close(); } catch {}
  process.exit(code);
}

(async () => {
  if (!await waitProbe(DBG, '/json/version')) { console.error('Edge failed'); finish(1); }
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
    return null;
  };
  await send('Page.enable'); await send('Runtime.enable');
  const t0 = Date.now();
  await send('Page.navigate', { url: BASE });
  if (!await waitFor(`!!(window.__nav && window.__BUILD==='v34')`)) { console.error('page v34 not ready'); finish(1); }
  if (!await waitFor(`!!__nav.S.ovRendered && !!__nav.S.natOverview`)) { console.error('overview not rendered'); finish(1); }
  if (!await waitFor(`!!window.__map`, 60000)) { console.error('map handle not ready'); finish(1); }
  const ttfc = Date.now() - t0;
  console.log('page ready, time-to-first-contour:', ttfc, 'ms');

  const result = await ev(`(async()=>{
    var heap0 = performance.memory ? performance.memory.usedJSHeapSize : 0;
    var peak = heap0, samples = [], stepMs = [], longTasks = [], postGc = [];
    var obs = null;
    if (typeof PerformanceObserver !== 'undefined') {
      try {
        obs = new PerformanceObserver(function(list){
          list.getEntries().forEach(function(e){ if(e.duration >= 50) longTasks.push(Math.round(e.duration)); });
        });
        obs.observe({ entryTypes: ['longtask'] });
      } catch(e) {}
    }
    var zs = [4,5,6,7,8,9,10,11,12,11,10,9,8,7,6,5,4];
    var center = [28.8, 99.5]; // Hengduan Mountains, complex relief
    for (var round = 0; round < 20; round++) {
      for (var k = 0; k < zs.length; k++) {
        var t = performance.now();
        __map.setView(center, zs[k], { animate: false });
        await new Promise(function(r){ setTimeout(r, 120); });
        var d = performance.now() - t;
        stepMs.push(Math.round(d));
        var h = performance.memory ? performance.memory.usedJSHeapSize : 0;
        if (h > peak) peak = h;
        samples.push(Math.round(h / 1048576));
      }
      if (typeof gc === 'function') { gc(); await new Promise(function(r){ setTimeout(r, 60); }); }
      postGc.push(Math.round((performance.memory ? performance.memory.usedJSHeapSize : 0) / 1048576));
      if (round % 5 === 4) console.log('round ' + (round+1) + '/20 peak=' + Math.round(peak/1048576) + 'MB postGc=' + postGc[postGc.length-1] + 'MB');
    }
    if (obs) obs.disconnect();
    var sorted = stepMs.slice().sort(function(a,b){ return a-b; });
    function pct(arr, p){ return arr[Math.min(arr.length-1, Math.floor(arr.length*p))]; }
    return {
      build: window.__BUILD,
      viewport: center,
      schedule: 'z4->z12->z4 x20 (340 steps)',
      heapStartMB: Math.round(heap0/1048576),
      peakHeapMB: Math.round(peak/1048576),
      heapEndMB: Math.round((performance.memory ? performance.memory.usedJSHeapSize : 0)/1048576),
      postGcMB: postGc,
      stepMsMedian: pct(sorted, 0.5),
      stepMsP95: pct(sorted, 0.95),
      stepMsMax: sorted[sorted.length-1],
      longTaskCount: longTasks.length,
      longTaskP95ms: longTasks.length ? longTasks.sort(function(a,b){return a-b;})[Math.floor(longTasks.length*0.95)] : 0,
      longTaskMaxMs: longTasks.length ? Math.max.apply(null,longTasks) : 0,
      exceptions: 0
    };
  })()`);
  result.timeToFirstContourMs = ttfc;
  result.exceptions = exceptions.slice(0, 5);
  result.measuredAt = new Date().toISOString();
  result.environment = 'Headless Edge (Windows), 1280x800, --enable-precise-memory-info, WebGL/Canvas dual backend';
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
  console.log('RESULT:', JSON.stringify(result, null, 2));
  console.log('saved:', OUT);
  finish(0);
})().catch(e => { console.error(e); finish(1); });
