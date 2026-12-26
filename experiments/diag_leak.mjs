// Diagnostic: identify which retained structure grows during repeated zoom on v34.
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ROOT = path.resolve('E:/Program Files/workbuddy  file/2026-12-07-16-27-37/contour-atlas');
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
const PORT = server.address().port, DBG = 13100 + (PORT % 300);
const edge = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${DBG}`, `--user-data-dir=E:/apkfix/prof/diag-${DBG}`,
  '--no-first-run', '--js-flags=--expose-gc --enable-precise-memory-info', '--window-size=1280,800', 'about:blank'], { stdio: 'ignore' });
const probe = p => new Promise(res => { const q = http.get({ host: '127.0.0.1', port: p, path: '/json/version', timeout: 2000 }, r => { r.resume(); res(r.statusCode < 400); }); q.on('error', () => res(false)); });
const get = p => new Promise(res => http.get({ host: '127.0.0.1', port: p, path: '/json/list' }, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => res(d)); }));
async function wait() { for (let i = 0; i < 80; i++) { if (await probe(DBG)) return true; await sleep(150); } return false; }
(async () => {
  if (!await wait()) process.exit(1);
  const tabs = JSON.parse(await get(DBG));
  const ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise(r => ws.onopen = r);
  let id = 0; const pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  const send = (method, params = {}) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async expr => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result?.result?.value;
  const waitFor = async (expr, n = 600) => { for (let i = 0; i < n; i++) { if (await ev(expr)) return true; await sleep(200); } return false; };
  await send('Page.enable'); await send('Runtime.enable');
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html` });
  if (!await waitFor(`!!(window.__map && window.__nav && __nav.S.ovRendered)`)) { console.error('not ready'); process.exit(1); }
  const stats = await ev(`(async()=>{
    var out=[];
    function snap(tag){
      var F=window.FINE_TILES||{}, S=__nav.S, fkeys=Object.keys(F);
      var b64=0, lines=0, dec2=0, boxes=0, boxKeys=0;
      fkeys.forEach(function(k){
        var t=F[k];
        (t.data||[]).forEach(function(e){ if(typeof e[1]==='string') b64+=e[1].length; });
        if(t._lines) t._lines.forEach(function(v){ if(v&&v[1]) lines+=v[1].length; });
        if(t._dec2) Object.keys(t._dec2).forEach(function(tk){
          var d=t._dec2[tk]; Object.keys(d).forEach(function(lv){ if(d[lv]){dec2++; d[lv].forEach(function(x){ if(x&&x.length) dec2+=0; });} });
        });
        if(t._boxes){ boxKeys+=Object.keys(t._boxes).length; }
      });
      var ov=S.natOverview&&S.natOverview._lvl||{}, ovL=Object.keys(ov).length, ovV=0, ovDec=0;
      Object.keys(ov).forEach(function(k){ var c=ov[k]; if(c.lines) c.lines.forEach(function(l){ovV+=l.length;}); ovDec+=Object.keys(c.dec||{}).length; });
      var ly=0;
      if(S.fineTileLayer) S.fineTileLayer.eachLayer(function(){ly++;});
      out.push({tag:tag, heapMB:Math.round(performance.memory.usedJSHeapSize/1048576),
        fineKeys:fkeys.join('|'), b64MB:Math.round(b64/1048576), fineLineVerts:lines,
        dec2Keys:dec2, boxKeys:boxKeys, ovLayers:ovL, ovVerts:ovV, ovDecKeys:ovDec,
        leafletLayers:ly, gl:__nav.glStats(), demTiles:Object.keys(__nav.NAV_DEM||{}).length});
    }
    var zs=[4,5,6,7,8,9,10,11,12,11,10,9,8,7,6,5,4];
    snap('start');
    for(var r=0;r<8;r++){
      for(var k=0;k<zs.length;k++){ __map.setView([28.8,99.5],zs[k],{animate:false}); await new Promise(function(x){setTimeout(x,100);}); }
      if(typeof gc==='function') gc();
      await new Promise(function(x){setTimeout(x,80);});
      snap('round'+(r+1));
    }
    return out;
  })()`);
  console.log(JSON.stringify(stats, null, 1));
  try { ws.close(); } catch {}
  edge.kill(); server.close(); process.exit(0);
})().catch(e => { console.error(e); edge.kill(); server.close(); process.exit(1); });
