// Capture Figure 8: real v35 application rendering of the Hengduan Mountains at z8.
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ROOT = path.resolve('E:/Program Files/workbuddy  file/2026-12-07-16-27-37/contour-atlas');
const OUT = 'E:/Program Files/workbuddy  file/2026-12-07-16-27-37/paper-tgis/figures/fig8_hengduan_z8.png';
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
const PORT = server.address().port, DBG = 13700 + (PORT % 200);
const edge = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${DBG}`, `--user-data-dir=E:/apkfix/prof/fig8-${DBG}`,
  '--no-first-run', '--disable-gpu-sandbox', '--hide-scrollbars', '--window-size=1800,1100', 'about:blank'], { stdio: 'ignore' });
const probe = p => new Promise(res => { const q = http.get({ host: '127.0.0.1', port: p, path: '/json/version', timeout: 2000 }, r => { r.resume(); res(r.statusCode < 400); }); q.on('error', () => res(false)); });
const get = p => new Promise(res => http.get({ host: '127.0.0.1', port: p, path: '/json/list' }, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => res(d)); }));
async function wait() { for (let i = 0; i < 80; i++) { if (await probe(DBG)) return true; await sleep(150); } return false; }
(async () => {
  if (!await wait()) throw new Error('Edge failed');
  const tabs = JSON.parse(await get(DBG));
  const ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise(r => ws.onopen = r);
  let id = 0; const pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  const send = (method, params = {}) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async expr => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result?.result?.value;
  const waitFor = async (expr, n = 600) => { for (let i = 0; i < n; i++) { if (await ev(expr)) return true; await sleep(200); } return false; };
  await send('Page.enable'); await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1800, height: 1100, deviceScaleFactor: 1, mobile: false });
  await send('Page.addScriptToEvaluateOnNewDocument', { source:
    "document.addEventListener('DOMContentLoaded',function(){var s=document.createElement('style');"
    + "s.textContent='#sidebar,#perfHud{display:none!important}.leaflet-top.leaflet-right{display:none!important}';"
    + "document.head.appendChild(s);});" });
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html` });
  if (!await waitFor(`!!(window.__map && window.__nav && __nav.S.ovRendered && window.__BUILD==='v35')`)) throw new Error('v35 page not ready');
  await ev(`__map.setView([28.8,99.5],8,{animate:false})`);
  await sleep(4000);
  const info = await ev(`({build:window.__BUILD, zoom:__map.getZoom(), center:__map.getCenter(),
    renderer:__nav.USE_WEBGL()?'WebGL':'Canvas', ovSig:__nav.S.ovRendered&&__nav.S.ovRendered.sig})`);
  const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  fs.writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'));
  console.log('FIG8:', JSON.stringify(info), 'saved', OUT, fs.statSync(OUT).size, 'bytes');
  try { ws.close(); } catch {}
  edge.kill(); server.close(); process.exit(0);
})().catch(e => { console.error(e); edge.kill(); server.close(); process.exit(1); });
