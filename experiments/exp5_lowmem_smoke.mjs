// Regression smoke test for the v34m bounded Int16 DEM cache under ?lowmem=1.
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ROOT = path.resolve('E:/Program Files/workbuddy  file/2026-12-07-16-27-37/contour-atlas');
const OUT = 'E:/Program Files/workbuddy  file/2026-12-07-16-27-37/paper-tgis/experiments/results_exp5_lowmem_smoke.json';
const MIME = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css',
  '.json': 'application/json', '.bin': 'application/octet-stream', '.png': 'image/png', '.svg': 'image/svg+xml' };
const server = http.createServer((req, res) => {
  const rel = decodeURIComponent((req.url || '/').split('?')[0]);
  const fp = path.resolve(ROOT, '.' + (rel === '/' ? '/index.html' : rel));
  if (!fp.startsWith(ROOT + path.sep) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
  fs.createReadStream(fp).pipe(res);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port, DBG = 13500 + (PORT % 300);
const edge = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${DBG}`, `--user-data-dir=E:/apkfix/prof/smoke-${DBG}`,
  '--no-first-run', '--js-flags=--expose-gc --enable-precise-memory-info', '--window-size=1280,800', 'about:blank'], { stdio: 'ignore' });
const probe = p => new Promise(res => { const q = http.get({ host: '127.0.0.1', port: p, path: '/json/version', timeout: 2000 }, r => { r.resume(); res(r.statusCode < 400); }); q.on('error', () => res(false)); });
const get = p => new Promise(res => http.get({ host: '127.0.0.1', port: p, path: '/json/list' }, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => res(d)); }));
async function wait() { for (let i = 0; i < 80; i++) { if (await probe(DBG)) return true; await sleep(150); } return false; }
(async () => {
  if (!await wait()) process.exit(1);
  const tabs = JSON.parse(await get(DBG));
  const ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise(r => ws.onopen = r);
  let id = 0; const pend = new Map(); const exceptions = [];
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); };
  const send = (method, params = {}) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async expr => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) return { __err: r.result.exceptionDetails.exception?.description };
    return r.result?.result?.value; };
  const waitFor = async (expr, n = 600) => { for (let i = 0; i < n; i++) { const v = await ev(expr); if (v) return true; await sleep(200); } return false; };
  await send('Page.enable'); await send('Runtime.enable');
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html?lowmem=1` });
  if (!await waitFor(`!!(window.__map && window.__nav && __nav.S.ovRendered)`)) throw new Error('page not ready');
  const r = await ev(`(async()=>{
    await __nav.ensureDemTile('69_29');
    var t=__nav.NAV_DEM['69_29'];
    var e = __nav.elevAt(99.5,28.0);
    var m = __nav.measureElevWithSource(99.5,28.0,true);
    var demType = t ? t.elev.constructor.name : null;
    var demValues = t ? [t.elev[0], t.elev[100000], t.elev[t.elev.length-1]] : null;
    var keys=['70_29','69_28','70_28','68_29'];
    for(var i=0;i<keys.length;i++){ await __nav.ensureDemTile(keys[i]); }
    var coarse = __nav.measureElevWithSource(118.78,32.06,false);
    return {
      lowMem: window.__LOW_MEM,
      demKeys: Object.keys(__nav.NAV_DEM),
      demType: demType,
      demValues: demValues,
      elevAt_99_5_28_0: e,
      measuredFine: m,
      measuredCoarseFallback: coarse,
      heapMB: Math.round(performance.memory.usedJSHeapSize/1048576)
    };
  })()`);
  r.exceptions = exceptions.slice(0, 5);
  r.checkedAt = new Date().toISOString();
  fs.writeFileSync(OUT, JSON.stringify(r, null, 2));
  console.log('SMOKE:', JSON.stringify(r, null, 2));
  try { ws.close(); } catch {}
  edge.kill(); server.close(); process.exit(0);
})().catch(e => { console.error(e); edge.kill(); server.close(); process.exit(1); });
