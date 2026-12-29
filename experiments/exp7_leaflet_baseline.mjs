// Experiment 7: external-tool baseline — standard Leaflet Canvas renderer with
// eager full-level decoding, no viewport clipping, no DP, no budget, no bounded cache.
// Same national overview and same 340-step zoom schedule as exp3/exp8.
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ROOT = path.resolve('E:/Program Files/workbuddy  file/2026-12-07-16-27-37/contour-atlas');
const BASE_HTML = 'E:/Program Files/workbuddy  file/2026-12-07-16-27-37/paper-tgis/experiments/baseline/baseline_leaflet.html';
const OUT = 'E:/Program Files/workbuddy  file/2026-12-07-16-27-37/paper-tgis/experiments/results_exp7_leaflet_baseline.json';
const MIME = { '.html':'text/html', '.js':'application/javascript', '.css':'text/css', '.json':'application/json', '.bin':'application/octet-stream' };

const server = http.createServer((req, res) => {
  const rel = decodeURIComponent((req.url || '/').split('?')[0]);
  if (rel === '/' || rel === '/baseline.html') {
    res.writeHead(200, { 'Content-Type':'text/html' });
    fs.createReadStream(BASE_HTML).pipe(res);
    return;
  }
  const fp = path.resolve(ROOT, '.' + rel);
  if (!fp.startsWith(ROOT + path.sep) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
    res.writeHead(404); res.end('not found'); return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
  fs.createReadStream(fp).pipe(res);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;
const DBG = 13400 + (PORT % 400);
const profDir = `E:/apkfix/prof/paperbench-leaflet-${DBG}`;
const edge = spawn(EDGE, [
  '--headless=new', `--remote-debugging-port=${DBG}`, `--user-data-dir=${profDir}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu-sandbox',
  '--js-flags=--expose-gc --enable-precise-memory-info', '--window-size=1280,800', 'about:blank'
], { stdio:'ignore' });

function probe(port, p) {
  return new Promise(res => {
    const q = http.get({ host:'127.0.0.1', port, path:p, timeout:2000 }, r => { r.resume(); res(r.statusCode < 400); });
    q.on('error', () => res(false)); q.on('timeout', () => { q.destroy(); res(false); });
  });
}
function getBody(port, p) {
  return new Promise((res, rej) => http.get({ host:'127.0.0.1', port, path:p }, r => {
    let d=''; r.on('data',c=>d+=c); r.on('end',()=>res(d));
  }).on('error', rej));
}
async function waitProbe(port, p, tries=80) {
  for (let i=0;i<tries;i++){ if (await probe(port,p)) return true; await sleep(150); }
  return false;
}
function finish(code){ try{edge.kill();}catch{} try{server.close();}catch{} process.exit(code); }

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
  const send = (method, params={}) => new Promise(res => { const i=++id; pend.set(i,res); ws.send(JSON.stringify({id:i,method,params})); });
  const ev = async expr => {
    const r = await send('Runtime.evaluate', { expression:expr, returnByValue:true, awaitPromise:true });
    if (r.result?.exceptionDetails) return { __err: r.result.exceptionDetails.exception?.description };
    return r.result?.result?.value;
  };
  const waitFor = async (expr, ms=180000) => {
    for (let i=0;i<ms/200;i++){ const v=await ev(expr); if (v) return v; await sleep(200); }
    return null;
  };
  await send('Page.enable'); await send('Runtime.enable');
  const t0 = Date.now();
  await send('Page.navigate', { url:`http://127.0.0.1:${PORT}/baseline.html` });
  if (!await waitFor(`!!(window.__baseline && window.__baseline.ready)`)) { console.error('baseline not ready'); finish(1); }
  const ttfc = Date.now() - t0;
  console.log('leaflet baseline ready, TTFC:', ttfc, 'ms');

  const result = await ev(`(async()=>{
    var heap0 = performance.memory ? performance.memory.usedJSHeapSize : 0;
    var peak = heap0, stepMs = [], postGc = [], verts = [];
    var obs = null;
    try {
      obs = new PerformanceObserver(function(list){
        list.getEntries().forEach(function(e){ if(e.duration >= 50) longTasks.push(Math.round(e.duration)); });
      });
      var longTasks = [];
      obs.observe({ entryTypes:['longtask'] });
      window.__lt = longTasks;
    } catch(e) { window.__lt = []; }
    var zs = [4,5,6,7,8,9,10,11,12,11,10,9,8,7,6,5,4];
    for (var round=0; round<20; round++) {
      for (var k=0; k<zs.length; k++) {
        var t = performance.now();
        var v = __baseline.renderStep(zs[k]);
        await new Promise(function(r){ setTimeout(r, 120); });
        stepMs.push(Math.round(performance.now() - t));
        verts.push(v);
        var h = performance.memory ? performance.memory.usedJSHeapSize : 0;
        if (h > peak) peak = h;
      }
      if (typeof gc === 'function') { gc(); await new Promise(function(r){ setTimeout(r, 60); }); }
      postGc.push(Math.round((performance.memory ? performance.memory.usedJSHeapSize : 0)/1048576));
      if (round % 5 === 4) console.log('round ' + (round+1) + '/20 peak=' + Math.round(peak/1048576) + 'MB postGc=' + postGc[postGc.length-1] + 'MB');
    }
    if (obs) obs.disconnect();
    var sorted = stepMs.slice().sort(function(a,b){return a-b;});
    function pct(a,p){ return a[Math.min(a.length-1, Math.floor(a.length*p))]; }
    return {
      baseline: 'Leaflet 1.x Canvas + eager full-level varint decode (no clip/DP/budget/LRU)',
      schedule: 'z4->z12->z4 x20 (340 steps)', viewport: [28.8, 99.5],
      heapStartMB: Math.round(heap0/1048576),
      peakHeapMB: Math.round(peak/1048576),
      postGcMB: postGc,
      stepMsMedian: pct(sorted,0.5), stepMsP95: pct(sorted,0.95), stepMsMax: sorted[sorted.length-1],
      longTaskCount: window.__lt.length,
      verticesPerStepMax: Math.max.apply(null, verts)
    };
  })()`);
  result.timeToFirstContourMs = ttfc;
  result.exceptions = exceptions.slice(0,5);
  result.measuredAt = new Date().toISOString();
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
  console.log('RESULT:', JSON.stringify(result, null, 2));
  finish(0);
})().catch(e => { console.error(e); finish(1); });
