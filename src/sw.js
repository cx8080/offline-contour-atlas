/* 等高线地图 - Service Worker（离线优先）
   缓存：应用外壳 + 等高线数据（WGS84，本地）
        在线底图瓦片（可选）按请求缓存，供离线回放 */
const SHELL_CACHE = 'contour-atlas-shell-v34';
const BASE_CACHE = 'contour-atlas-basemap-v1';
const SHELL_FILES = [
  './', './index.html', './styles.css', './app.js', './cities.js', './capacitor-shim.js',
  './manifest.json', './icon.svg',
  './vendor/leaflet.js', './vendor/leaflet.css', './vendor/webgl-contour.js',
  './peaks.js', './terrain_features.js', './sea_data.js', './data/nanjing_contours.js',
  './data/nanjing_gcj_contours.js', './data/china_rivers_wgs84.js', './data/china_rivers_gcj.js',
  './data/water_polygons.js', './data/water_polygons_gcj.js',
  './data/crossings.js', './data/crossings_gcj.js',
  './data/tint_meta.js', './data/tint_grid.bin', './data/tint_rel.bin',
  './data/tint_grid.js', './data/tint_rel.js', './data/fine_tiles/index.js',
  // 旧版 500m 粗包（各 27MB）已停用，不再预载；全国概览按需加载
  './data/fine_tiles/index.json',
  // 导航栅格：DEM 高程 + 水面/过河通道掩膜（按需 fetch，不预载具体瓦片）
  './data/dem/index.json', './data/navmask/index.json'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then((cache) => Promise.all(SHELL_FILES.map((f) =>
        cache.add(f).catch(() => undefined))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL_CACHE && k !== BASE_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'CLEAR_BASE') {
    event.waitUntil(caches.delete(BASE_CACHE).then(() => event.ports[0] && event.ports[0] && event.ports[0].postMessage({ done: true })));
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // 同源应用文件：网络（本地磁盘）优先。
  // 这里必须是 network-first：以前用 cache-first + 后台更新，在 file:// 下后台 fetch
  // 失败导致缓存永远停在旧 app.js，磁盘文件更新了软件却一直跑旧代码。
  // 桌面版/APK 的这些文件本来就在本地，读盘零成本，缓存只作离线兜底。
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(req).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(SHELL_CACHE).then((c) => c.put(req, copy)).catch(() => undefined);
        }
        return res;
      }).catch(() => caches.match(req).then((cached) => cached ||
        (req.mode === 'navigate' ? caches.match('./index.html') : Response.error())))
    );
    return;
  }

  // 在线底图瓦片：缓存优先 + 后台写入，离线回放
  if (url.hostname.endsWith('tianditu.gov.cn') || url.hostname.endsWith('autonavi.com')) {
    event.respondWith(
      caches.open(BASE_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        if (cached) return cached;
        try {
          const res = await fetch(req);
          if (res && (res.ok || res.type === 'opaque')) cache.put(req, res.clone()).catch(() => undefined);
          return res;
        } catch (err) {
          return cached || new Response('', { status: 504, statusText: '离线且无缓存' });
        }
      })
    );
  }
});
