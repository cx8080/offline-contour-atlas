// Experiment 8: N independent repeated-zoom benchmarks (v35) + low-memory profile.
// Each run uses a FRESH Edge process and a FRESH user-data-dir on E: drive to
// avoid renderer-process and Service Worker carryover between runs.
// Usage: node exp8_repeated_benchmark.mjs [runs] [lowmem=0|1]
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ROOT = path.resolve('E:/Program Files/workbuddy  file/2026-12-07-16-27-37/contour-atlas');
const RUNS = Number(process.argv[2] || 5);
const LOWMEM = process.argv[3] === '1';
const OUT = `E:/Program Files/workbuddy  file/2026-12-07-16-27-37/paper-tgis/experiments/results_exp8_${LOWMEM ? 'lowmem' : 'desktop'}_repeated.json`;
const MIME = { '.html':'text/html', '.js':'application/javascript', '.css':'text/css', '.json':'application/json', '.bin':'application/octet-stream' };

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
const URL_BASE = `http://127.0.0.1:${PORT}/index.html${LOWMEM ? '?lowmem=1' : ''}`;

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
async function waitProbe(port, p, tries=100) {
  for (let i=0;i<tries;i++){ if (await probe(port,p)) return true; await sleep(150); }
  return false;
}
function mannKendall(x) {
  const n = x.length; let s = 0;
  for (let i=0;i<n-1;i++) for (let j=i+1;j<n;j++) s += Math.sign(x[j]-x[i]);
  const varS = n*(n-1)*(2*n+5)/18;
  const z = varS > 0 ? (s - Math.sign(s)) / Math.sqrt(varS) : 0;
  return { S: s, z: Number(z.toFixed(3)), trend: z > 1.96 ? 'increasing' : (z < -1.96 ? 'decreasing' : 'no_significant_trend') };
}
function summary(a) {
  const mean = a.reduce((s,v)=>s+v,0)/a.length;
  const sd = Math.sqrt(a.reduce((s,v)=>s+(v-mean)**2,0)/(a.length-1));
  return { mean: Number(mean.toFixed(1)), sd: Number(sd.toFixed(1)), min: Math.min(...a), max: Math.max(...a) };
}

async function runOne(run) {
  const DBG = 15000 + (PORT % 200) * 10 + run + (LOWMEM ? 500 : 0);
  const profDir = `E:/apkfix/prof/paperbench-ind-${LOWMEM ? 'lm' : 'dt'}-${DBG}`;
  const edge = spawn(EDGE, [
    '--headless=new', `--remote-debugging-port=${DBG}`, `--user-data-dir=${profDir}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu-sandbox',
    '--js-flags=--expose-gc --enable-precise-memory-info', '--window-size=1280,800', 'about:blank'
  ], { stdio:'ignore' });
  let ws = null;
  try {
    if (!await waitProbe(DBG, '/json/version')) throw new Error('Edge failed to start');
    const tabs = JSON.parse(await getBody(DBG, '/json/list'));
    ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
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
    await send('Page.navigate', { url: URL_BASE });
    if (!await waitFor(`!!(window.__nav && window.__BUILD==='v35')`)) throw new Error('page v35 not ready');
    if (!await waitFor(`!!__nav.S.ovRendered && !!__nav.S.natOverview`)) throw new Error('overview not rendered');
    if (!await waitFor(`!!window.__map`, 60000)) throw new Error('map handle not ready');
    const ttfc = Date.now() - t0;
    const r = await ev(`(async()=>{
      var heap0 = performance.memory ? performance.memory.usedJSHeapSize : 0;
      var peak = heap0, stepMs = [], postGc = [], longTasks = [];
      var obs = null;
      try {
        obs = new PerformanceObserver(function(list){
          list.getEntries().forEach(function(e){ if(e.duration >= 50) longTasks.push(Math.round(e.duration)); });
        });
        obs.observe({ entryTypes:['longtask'] });
      } catch(e) {}
      var zs = [4,5,6,7,8,9,10,11,12,11,10,9,8,7,6,5,4];
      for (var round=0; round<20; round++) {
        for (var k=0; k<zs.length; k++) {
          var t = performance.now();
          __map.setView([28.8, 99.5], zs[k], { animate: false });
          await new Promise(function(r){ setTimeout(r, 120); });
          stepMs.push(Math.round(performance.now() - t));
          var h = performance.memory ? performance.memory.usedJSHeapSize : 0;
          if (h > peak) peak = h;
        }
        if (typeof gc === 'function') { gc(); await new Promise(function(r){ setTimeout(r, 60); }); }
        postGc.push(Math.round((performance.memory ? performance.memory.usedJSHeapSize : 0)/1048576));
      }
      if (obs) obs.disconnect();
      var sorted = stepMs.slice().sort(function(a,b){return a-b;});
      function pct(a,p){ return a[Math.min(a.length-1, Math.floor(a.length*p))]; }
      return {
        peakHeapMB: Math.round(peak/1048576),
        stepMsMedian: pct(sorted,0.5), stepMsP95: pct(sorted,0.95),
        longTaskCount: longTasks.length, postGcMB: postGc
      };
    })()`);
    r.run = run; r.ttfcMs = ttfc; r.exceptions = exceptions.slice(0,5);
    console.log(`run ${run}/${RUNS} (lowmem=${LOWMEM}) peak=${r.peakHeapMB}MB postGcEnd=${r.postGcMB[19]}MB median=${r.stepMsMedian}ms TTFC=${ttfc}ms`);
    return r;
  } finally {
    try { ws?.close(); } catch {}
    try { edge.kill(); } catch {}
    await sleep(400);
  }
}

(async () => {
  const runs = [];
  for (let run = 1; run <= RUNS; run++) runs.push(await runOne(run));
  const out = {
    profile: LOWMEM ? 'lowmem=1 (mobile-like bounds simulated in desktop Edge)' : 'desktop default (v35)',
    isolation: 'fresh Edge process and fresh user-data-dir per run',
    schedule: 'z4->z12->z4 x20 (340 steps per run)', viewport: [28.8, 99.5],
    runs: RUNS,
    summary: {
      peakHeapMB: summary(runs.map(r => r.peakHeapMB)),
      finalPostGcMB: summary(runs.map(r => r.postGcMB[19])),
      stepMsMedian: summary(runs.map(r => r.stepMsMedian)),
      stepMsP95: summary(runs.map(r => r.stepMsP95)),
      ttfcMs: summary(runs.map(r => r.ttfcMs)),
      longTaskCount: summary(runs.map(r => r.longTaskCount)),
    },
    trendTests: runs.map(r => ({ run: r.run, ...mannKendall(r.postGcMB) })),
    individual: runs,
    measuredAt: new Date().toISOString(),
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log('SUMMARY:', JSON.stringify(out.summary, null, 2));
  console.log('TRENDS:', JSON.stringify(out.trendTests, null, 2));
  server.close();
  process.exit(0);
})().catch(e => { console.error(e); server.close(); process.exit(1); });
