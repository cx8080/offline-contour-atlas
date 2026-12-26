/* 等高线地图 · 离线优先定位系统 v4.0
   渲染：本地 Leaflet（无 CDN 依赖）
   等高线/河流：本地数据（WGS84 离线 / GCJ-02 叠高德）
   在线底图：高德地图（免 Key，GCJ-02）
   定位：设备 GPS，按底图模式自动转换坐标系 */
(function () {
  'use strict';

  var NANJING = [32.07, 118.78];
  // 构建号：状态栏可见，用来确认软件确实跑的是磁盘上的最新版本
  var BUILD = 'v35';
  window.__BUILD = BUILD;
  var BASE_CACHE = 'contour-atlas-basemap-v1';
  var NATION_STORE = 'contour_atlas_terrain_nation';
  var COLOR_STORE = 'contour_atlas_colorize';
  var DEFAULTS_STORE = 'contour_atlas_defaults_v22';
  var MODE_STORE = 'contour_atlas_mode';
  var SRC_STORE = 'contour_atlas_src';
  var DATA_STORE = 'contour_atlas_data';
  // v22：按用户要求，把「全国范围加载地形要素」和「彩色分层设色」都设为默认开启。
  // 旧版本可能把全国要素写成 0，这里只迁移一次；之后用户手动关闭仍会被记住。
  var DEFAULT_NATION = true, DEFAULT_COLOR = true;
  try {
    if (localStorage.getItem(DEFAULTS_STORE) !== '1') {
      localStorage.setItem(NATION_STORE, '1');
      localStorage.setItem(COLOR_STORE, '1');
      localStorage.setItem(DEFAULTS_STORE, '1');
    }
    DEFAULT_NATION = localStorage.getItem(NATION_STORE) !== '0';
    DEFAULT_COLOR = localStorage.getItem(COLOR_STORE) !== '0';
  } catch (e) {}

  var S = {
    mode: localStorage.getItem(MODE_STORE) || 'contour',
    baseSrc: localStorage.getItem(SRC_STORE) || 'amap_vec',
    // 全国已全面升级 20m，启动即进入全国视图；旧版本留下的 nanjing 选择自动迁移。
    dataKey: 'china',
    follow: true, showAcc: true, autoOffline: true, dms: false,
    showTerrain: true, showTerrainNation: DEFAULT_NATION,
    showLabel: true, showPlace: true, colorize: DEFAULT_COLOR,
    showTint: true, tintOpacity: 0.26, tintCanvas: null, tintOff: null, tintGrid: null, tintRel: null, tintGridLoading: null, tintScheduled: false,
    contourStyle: DEFAULT_COLOR ? 'color' : 'standard', opacity: 0.9,
    satOpacity: 0.7,
    natOverview: null, natLoading: null,
    watchId: null, lastPos: null, city: '南京',
    contourLayer: null, labelLayer: null, placeLayer: null, riverLayer: null, terrainLayer: null, seaLayer: null, baseLayer: null,
    gpsMarker: null, accCircle: null, online: navigator.onLine !== false,
    // 导航状态
    navPick: null, navStart: null, navEnd: null, routeLayer: null, routeAnchors: null, routePace: 'slow',
    // v22 海拔测量：点选后把 WGS84 坐标交给本地 DEM 求值，并在地图上保留标记
    measureActive: false, measurePoints: [], measureLayer: null, measureLine: null,
    fineTileLayer: null, fineLoaded: {}, fineLoading: {}, fineIndex: null, navLoading: {}
  };

  var $ = function (id) { return document.getElementById(id); };
  var map = null;
  var scriptCache = {};

  /* ---------- 渲染引擎：WebGL 优先，Canvas 降级 ----------
     ?renderer=canvas 强制走老的 Leaflet Canvas 路径（A/B 对比与兜底）。
     WebGL 路径把等高线一次性上传显存，平移/缩放只改视图 uniform，不重建图层。
     这是从 Leaflet Canvas「每次重画全量重绘」到「每帧一次 draw call」的关键升级。*/
  var USE_WEBGL = (function () {
    if (/[?&]renderer=canvas(?:&|$)/.test(location.search)) return false;
    return typeof window.ContourGL === 'function';
  })();
  var glRenderer = null;     // ContourGL 实例
  var glCanvas = null;       // 叠加在 Leaflet 之上的透明画布
  var glPending = [];        // 当前批次的 {idx, lines}（lines 为 mercator 坐标）
  var glViewDirty = true;
  var glFrameReq = null;
  // 单次上传顶点预算。v23 提到 150 万：过去降到 100 万是为规避抽稀缓存累积
  // （v21 已根治）与 GPU 驱动崩溃；现在有看门狗自动降级兜底，提高预算可让 GPU
  // 一次绘制更多精细折线、提升 GPU 利用率与画面精度。每顶点 12B，150 万约 18MB，
  // 显存占用可控；若单帧超 400ms 连续 4 帧，看门狗会自动切 Canvas。
  var GL_MAX_VERTS = 1500000;
  var lastOverloadToast = 0;
  // GPU 帧看门狗：连续多帧渲染耗时超阈值就自动降级 Canvas，避免显卡驱动崩溃后整屏深蓝。
  var glSlowFrames = 0, glDegraded = false;
  function mercator(lng, lat) {
    var x = (lng + 180) / 360;
    var s = Math.sin(lat * Math.PI / 180);
    var y = 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
    return [x, y];
  }

  /* ---------- 坐标转换 WGS84 <-> GCJ-02 ---------- */
  function outOfChina(lon, lat) { return lon < 73.66 || lon > 135.05 || lat < 3.86 || lat > 53.55; }
  function transformLat(x, y) {
    var ret = -100 + 2*x + 3*y + 0.2*y*y + 0.1*x*y + 0.2*Math.sqrt(Math.abs(x));
    ret += (20*Math.sin(6*x*Math.PI) + 20*Math.sin(2*x*Math.PI)) * 2/3;
    ret += (20*Math.sin(y*Math.PI) + 40*Math.sin(y/3*Math.PI)) * 2/3;
    ret += (160*Math.sin(y/12*Math.PI) + 320*Math.sin(y*Math.PI/30)) * 2/3;
    return ret;
  }
  function transformLng(x, y) {
    var ret = 300 + x + 2*y + 0.1*x*x + 0.1*x*y + 0.1*Math.sqrt(Math.abs(x));
    ret += (20*Math.sin(6*x*Math.PI) + 20*Math.sin(2*x*Math.PI)) * 2/3;
    ret += (20*Math.sin(x*Math.PI) + 40*Math.sin(x/3*Math.PI)) * 2/3;
    ret += (150*Math.sin(x/12*Math.PI) + 300*Math.sin(x/30*Math.PI)) * 2/3;
    return ret;
  }
  function wgs2gcj(lon, lat) {
    if (outOfChina(lon, lat)) return [lon, lat];
    var a = 6378245.0, ee = 0.00669342162296594323;
    var dLat = transformLat(lon - 105, lat - 35);
    var dLng = transformLng(lon - 105, lat - 35);
    var radLat = lat / 180 * Math.PI;
    var magic = Math.sin(radLat); magic = 1 - ee*magic*magic;
    var sqrtMagic = Math.sqrt(magic);
    dLat = (dLat * 180) / ((a*(1-ee))/(magic*sqrtMagic) * Math.PI);
    dLng = (dLng * 180) / (a/sqrtMagic*Math.cos(radLat) * Math.PI);
    return [lon + dLng, lat + dLat];
  }
  // GCJ-02 -> WGS84 近似反算（迭代两次，精度约 1m，满足导航选点）
  function gcj2wgs(lng, lat) {
    if (outOfChina(lng, lat)) return [lng, lat];
    var wlng = lng, wlat = lat;
    for (var i = 0; i < 3; i++) {
      var g = wgs2gcj(wlng, wlat);
      wlng += lng - g[0]; wlat += lat - g[1];
    }
    return [wlng, wlat];
  }
  // 当前显示坐标系：叠高德时为 GCJ-02，否则 WGS84
  function toDisplay(lat, lon) {
    return S.mode === 'contour' ? [lat, lon] : [wgs2gcj(lon, lat)[1], wgs2gcj(lon, lat)[0]];
  }
  function isGcj() { return S.mode !== 'contour'; }

  /* ---------- 工具 ---------- */
  function toast(msg, type) {
    var el = document.createElement('div');
    el.className = 'toast' + (type ? ' ' + type : '');
    el.textContent = msg;
    $('toastWrap').appendChild(el);
    setTimeout(function () { el.style.opacity = '0'; el.style.transition = 'opacity .35s'; }, 2600);
    setTimeout(function () { el.remove(); }, 3000);
  }
  function haversine(la1, lo1, la2, lo2) {
    var r = 6371, dLa = (la2-la1)*Math.PI/180, dLo = (lo2-lo1)*Math.PI/180;
    var a = Math.sin(dLa/2)*Math.sin(dLa/2) + Math.cos(la1*Math.PI/180)*Math.cos(la2*Math.PI/180)*Math.sin(dLo/2)*Math.sin(dLo/2);
    return 2*r*Math.asin(Math.sqrt(a));
  }
  function nearestCity(lat, lng) {
    var best = null, bd = Infinity;
    Object.keys(window.CITY_DATA || {}).forEach(function (n) {
      var c = window.CITY_DATA[n], d = haversine(lat, lng, c.lat, c.lng);
      if (d < bd) { bd = d; best = n; }
    });
    return { name: best, dist: bd };
  }
  function formatCoord(v, isLat) {
    if (!S.dms) return v.toFixed(6) + '°';
    var dir = isLat ? (v >= 0 ? 'N' : 'S') : (v >= 0 ? 'E' : 'W');
    v = Math.abs(v);
    var d = Math.floor(v), m = Math.floor((v-d)*60), s = ((v-d)*60-m)*60;
    return d + '°' + String(m).padStart(2, '0') + "'" + s.toFixed(1) + '"' + dir;
  }
  // 分层设色分级（Canvas 与 WebGL shader 共用同一份 RGB，避免两路配色漂移）
  // v30：补齐图例 0-200m 首档色块；新增地形注记，在缓坡/低起伏区提示平均海拔，等高线本身不变。
  // 10 档：0-200/200-500/500-1000/1000-2000/2000-3000/3000-4000/4000-5000/
  //        5000-6000/6000-7000/7000+
  var LEVEL_PALETTE = [
    [46, 158, 110], [96, 176, 92], [186, 190, 70], [230, 178, 60],
    [224, 132, 52], [206, 92, 60], [178, 64, 78], [150, 52, 116],
    [116, 40, 146], [66, 24, 84]
  ];
  // v30：图例 10 档颜色与 LEVEL_PALETTE 同源，避免手写 CSS 漏档/错位。
  var LEGEND_HEX = LEVEL_PALETTE.map(function (c) {
    return '#' + c.map(function (v) { var h = v.toString(16); return h.length === 1 ? '0' + h : h; }).join('');
  });
  var GL_PALETTE = LEVEL_PALETTE.map(function (c) {
    return [c[0] / 255, c[1] / 255, c[2] / 255];
  });
  function levelRgb(level) {
    if (level < 200) return LEVEL_PALETTE[0];
    if (level < 500) return LEVEL_PALETTE[1];
    if (level < 1000) return LEVEL_PALETTE[2];
    if (level < 2000) return LEVEL_PALETTE[3];
    if (level < 3000) return LEVEL_PALETTE[4];
    if (level < 4000) return LEVEL_PALETTE[5];
    if (level < 5000) return LEVEL_PALETTE[6];
    if (level < 6000) return LEVEL_PALETTE[7];
    if (level < 7000) return LEVEL_PALETTE[8];
    return LEVEL_PALETTE[9];
  }
  function levelColor(level, alpha) {
    var c = levelRgb(level);
    return 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + alpha.toFixed(2) + ')';
  }
  function loadScript(src) {
    if (scriptCache[src]) return scriptCache[src];
    scriptCache[src] = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src; s.onload = resolve; s.onerror = reject;
      document.head.appendChild(s);
    });
    return scriptCache[src];
  }

  /* ---------- 通用本地数据加载（v32）----------
     打包版（Electron）走内置 http 服务，用 fetch；浏览器双击 index.html 是 file:// 协议，
     fetch/XHR 读本地文件会被 CORS 拦截——这是"浏览器版底色不显示/z9+不显示/导航失败"的根因。
     数据文件本身都是 window.XXX={...} 的 JS，用 <script src> 在 file:// 下可正常加载。
     这里统一封装：http 用 fetch（可后台解析、不冻结主线程），file 用 script 标签。*/
  function isFileProtocol() { return location.protocol === 'file:'; }
  // 把 window.FINE_TILES[key] / window.DEM_TILES[key] 等全局对象取回，转成与 fetch 一致的文本。
  // 直接返回对象，调用方若需要 text 形式再 JSON.stringify；这里统一返回已解析对象。
  function loadLocalObj(url, globalExpr) {
    if (!isFileProtocol()) return null; // 交给 fetch 路径
    return loadScript(url).then(function () {
      var o = (new Function('return ' + globalExpr))();
      return o || null;
    });
  }
  // 检测是否 file://，供各加载点选择分支
  var IS_FILE = (location.protocol === 'file:');
  // v34 低内存模式：手机 WebView 堆上限常 512MB~1GB，精细瓦片解码按 step=2
  // 采样（点数减半），避免放大一小块瞬间跑满。电脑端堆上限通常 4GB，保持全精度。
  var LOW_MEM = false;
  try {
    var _lim = (performance.memory && performance.memory.jsHeapSizeLimit) || 0;
    var _touch = ('ontouchstart' in window) && Math.min(screen.width, screen.height) < 900;
    LOW_MEM = (_lim > 0 && _lim < 1.5 * 1024 * 1024 * 1024) || _touch;
    if (/[?&]lowmem=1/.test(location.search)) LOW_MEM = true; // 测试钩子
  } catch (e) {}
  window.__LOW_MEM = LOW_MEM;

  /* ---------- 高德底图（免 Key，GCJ-02） ---------- */
  function baseUrl() {
    if (S.baseSrc === 'amap_sat') return 'https://webst0{s}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}';
    return 'https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=7&x={x}&y={y}&z={z}';
  }
  function amapUrl() {
    // 卫星影像要用 webst 域的透明注记（style=8：仅文字/路名）。
    // 旧版用 webrd style=8 是带浅色底的矢量路网图，会把 style=6 影像整层盖住，
    // 导致"高德影像"看起来仍是矢量底图。矢量底图不需要注记层，只有卫星模式才加。
    return 'https://webst0{s}.is.autonavi.com/appmaptile?style=8&x={x}&y={y}&z={z}';
  }

  /* ---------- 地图 ---------- */
  function initMap() {
    map = L.map('map', {
      center: [35.5, 104], zoom: 4, minZoom: 3, maxZoom: 18,
      zoomControl: false, attributionControl: false, preferCanvas: true
    });
    // 海陆底色切换：等高线模式海蓝底，叠加模式透明交给在线底图
    function applySeaBg() {
      var el = document.getElementById('map');
      if (!el || !map) return;
      var z = map.getZoom();
      var landView = S.mode !== 'contour' || z >= 9; // 放大到本地：视野多是陆地，直接陆地底色
      el.style.background = landView ? '#eef3f0' : '#cfe3ef';
      if (S.seaLayer) {
        // 低缩放显示真实海岸线掩码；高缩放隐藏（巨大多边形在深缩放渲染异常）
        if (landView) { if (map.hasLayer(S.seaLayer)) map.removeLayer(S.seaLayer); }
        else if (!map.hasLayer(S.seaLayer)) S.seaLayer.addTo(map);
        S.seaLayer.eachLayer(function (l) {
          if (l.setStyle) l.setStyle({
            fillOpacity: 1, fillColor: '#eef3f0', color: 'rgba(90,110,120,0.35)'
          });
        });
      }
    }
    window.__applySeaBg = applySeaBg;
    L.control.scale({ imperial: false, position: 'bottomleft' }).addTo(map);
    // WebGL：视图变化时只更新 uniform 并重画一帧，不解码、不重建图层。
    // move/zoom 在拖拽与缩放动画期间每帧触发，等高线因此始终跟手。
    function glOnView() {
      if (!glRenderer || !glRenderer.ok) return;
      glViewDirty = true;
      if (glFrameReq == null) {
        glFrameReq = requestAnimationFrame(function () {
          glFrameReq = null;
          if (!glViewDirty) return;
          glSyncView();
          glRenderer.render();
          glViewDirty = false;
          // 看门狗：v25 放宽阈值。旧版 400ms×4 帧在手机弱 GPU + 密集等高线
          // （如宜昌/西南山区）会误判驱动崩溃而降级 Canvas；而 Canvas 降级路径
          // 在同样密集区域 CPU 占用飙到 60%、帧率掉到 1fps，反而更像"卡死"。
          // WebGL 即便偶发慢帧也远好于 Canvas 降级，故提高阈值到 1200ms×6 帧，
          // 只在显卡真正长时间卡住（可能崩成深蓝屏）时才降级。
          if (glRenderer && glRenderer.lastFrameMs > 1200) {
            if (++glSlowFrames >= 6) {
              glSlowFrames = 0;
              setTimeout(function () {
                disableWebGL('显卡渲染过慢，已自动切回 Canvas 保证稳定');
              }, 0);
            }
          } else glSlowFrames = 0;
        });
      }
    }
    map.on('move zoom resize', glOnView);
    map.on('move zoom resize', scheduleTint);
    window.__glOnView = glOnView;
    map.on('zoomend', function () {
      $('stZoom').textContent = map.getZoom();
      updateLabels();
      updateGeoNames();
      drawPlaces();
      scheduleViewUpdate();
      scheduleTint();
      if (window.__applySeaBg) window.__applySeaBg();
    });
    map.on('moveend', function () {
      updateGeoNames();
      drawPlaces();
      scheduleViewUpdate();
      scheduleTint();
    });
    map.on('mousemove', function (e) {
      $('stCoord').textContent = formatCoord(e.latlng.lat, true) + ' ' + formatCoord(e.latlng.lng, false);
    });
    // 地图点选：海拔测量优先，其次才是导航起终点（显示坐标反算回 WGS84）
    map.on('click', function (e) {
      if (S.measureActive) { addMeasurePoint(e.latlng); return; }
      if (!S.navPick) return;
      var lat = e.latlng.lat, lng = e.latlng.lng;
      if (isGcj()) { var w = gcj2wgs(lng, lat); lng = w[0]; lat = w[1]; }
      setNavPoint(S.navPick, [lat, lng], '');
      toast((S.navPick === 'start' ? '起点' : '终点') + '已选择');
    });
    applyMode();
    reloadAllData();
    // flex 布局下容器首帧可能尚未完成测量，Leaflet 会按 0×0 初始化画布，
    // 导致等高线/河流图层全部画不出来。强制在布局稳定后重算尺寸。
    function fixSize() { if (map) { map.invalidateSize(); updateLabels(); } }
    requestAnimationFrame(function () { requestAnimationFrame(fixSize); });
    setTimeout(fixSize, 120);
    setTimeout(fixSize, 600);
    window.addEventListener('resize', fixSize);
    if (typeof ResizeObserver !== 'undefined') {
      try { new ResizeObserver(fixSize).observe($('map')); } catch (e) {}
    }
  }

  function applyMode() {
    if (!map) return;
    var sat = S.baseSrc === 'amap_sat';
    var names = {
      contour: '等高线地形图',
      normal: sat ? '高德卫星图' : '高德地图',
      overlay: sat ? '等高线 + 高德卫星' : '等高线 + 高德'
    };
    var useBase = S.mode !== 'contour';
    // 底图
    if (useBase) {
      if (!S.baseLayer) {
        S.baseLayer = L.tileLayer(baseUrl(), { subdomains: '1234', maxZoom: 18, crossOrigin: false, keepBuffer: 4 });
      }
      S.baseLayer.setUrl(baseUrl());
      // 卫星影像可单独调透明度（淡化影像让等高线突出）；矢量底图始终不透明。
      S.baseLayer.setOpacity(S.baseSrc === 'amap_sat' ? S.satOpacity : 1);
      if (!map.hasLayer(S.baseLayer)) S.baseLayer.addTo(map);
      S.baseLayer.bringToBack();
      // 影像模式叠加注记
      if (S.baseSrc === 'amap_sat') {
        if (!S.annoLayer) S.annoLayer = L.tileLayer(amapUrl(), { subdomains: '1234', maxZoom: 18, crossOrigin: false });
        if (!map.hasLayer(S.annoLayer)) S.annoLayer.addTo(map);
        S.annoLayer.bringToFront();
      } else if (S.annoLayer && map.hasLayer(S.annoLayer)) map.removeLayer(S.annoLayer);
    } else {
      if (S.baseLayer && map.hasLayer(S.baseLayer)) map.removeLayer(S.baseLayer);
      if (S.annoLayer && map.hasLayer(S.annoLayer)) map.removeLayer(S.annoLayer);
    }
    // 等高线可见性
    if (S.contourLayer) {
      if (S.mode === 'normal' || !$('optContour').checked) {
        if (map.hasLayer(S.contourLayer)) map.removeLayer(S.contourLayer);
      } else if (!map.hasLayer(S.contourLayer)) S.contourLayer.addTo(map);
      if (S.mode !== 'normal') S.contourLayer.eachLayer(function (l) { if (l.bringToFront) l.bringToFront(); });
      setContourOpacity();
    }
    updateLegend();
    drawPlaces();
    if (window.__applySeaBg) window.__applySeaBg();
    $('stMode').textContent = names[S.mode];
    $('topBase').textContent = names[S.mode];
    var satRow = $('satOpacityRow');
    if (satRow) satRow.style.display = (useBase && S.baseSrc === 'amap_sat') ? 'block' : 'none';
    document.querySelectorAll('.base-item').forEach(function (item) {
      var input = item.querySelector('input');
      if (input) item.classList.toggle('selected', input.value === S.mode || input.value === S.baseSrc);
    });
    localStorage.setItem(MODE_STORE, S.mode);
    // 坐标系变化 -> 重新加载数据与重新定位
    reloadAllData();
    scheduleTint();
    if (S.lastPos) updateGpsPosition(S.lastPos);
  }

  function setContourOpacity() {
    if (!S.contourLayer || !S.contourLayer._layers) return;
    var op = S.opacity;
    Object.keys(S.contourLayer._layers).forEach(function (k) {
      var layer = S.contourLayer._layers[k];
      if (layer.setStyle) layer.setStyle({ opacity: op, fillOpacity: op });
    });
  }

  /* ---------- 数据加载（按坐标系） ---------- */
  function dataPrefix() { return isGcj() ? '_gcj' : ''; }
  function contourVar() {
    return dataPrefix() === '_gcj'
      ? (S.dataKey === 'nanjing' ? 'nanjing_gcj' : 'china_gcj')
      : S.dataKey;
  }
  function reloadAllData() {
    loadSeaData(true);
    loadContourData(S.dataKey, true);
    loadTerrainData(true);
  }

  // 海域：地图底色为海蓝，真实陆地多边形覆盖为陆地色 —— 海岸线即海陆分界（标准地形图）
  function loadSeaData(silent) {
    function render() {
      var d = window.SEA_DATA;
      if (!d || !d.land) return;
      if (S.seaLayer && map.hasLayer(S.seaLayer)) map.removeLayer(S.seaLayer);
      S.seaLayer = L.layerGroup();
      var useBase = S.mode !== 'contour';
      d.land.forEach(function (ring) {
        var ringGcj = cvtLine(ring);
        L.polygon(ringGcj, {
          color: useBase ? 'rgba(120,140,150,0.15)' : 'rgba(90,110,120,0.35)',
          weight: 0.8,
          fillColor: useBase ? '#f2efe9' : '#eef3f0',
          fillOpacity: useBase ? 0 : 1,
          interactive: false
        }).addTo(S.seaLayer);
      });
      if (map.getZoom() < 9 && S.mode === 'contour') {
        S.seaLayer.addTo(map);
        S.seaLayer.eachLayer(function (l) { if (l.bringToBack) l.bringToBack(); });
      }
    }
    if (window.SEA_DATA) { render(); return; }
    loadScript('sea_data.js').then(render).catch(function () { if (!silent) toast('海域数据未找到','warn'); });
  }
  function loadContourData(key, silent, fitView) {
    S.dataKey = key;
    localStorage.setItem(DATA_STORE, key);
    if (fitView) {
      if (key === 'nanjing') map.flyTo([32.07, 118.78], 11, { duration: 0.6 });
      else map.flyTo([35.5, 104], 4, { duration: 0.8 });
      document.getElementById('topCity').textContent = key === 'nanjing' ? '南京' : '全国';
    }
    var varName = isGcj() ? (key === 'nanjing' ? 'nanjing_gcj' : 'china_gcj') : key;
    var file = 'data/' + varName + '_contours.js';
    // 全国视图走矢量瓦片按需加载（20m 精细，放大才解析），不加载全量数据
    var useTiles = (key === 'china');
    var render = function () {
      // 瓦片模式无需全量 data；南京模式需要
      var data = window.CONTOUR_DATA && window.CONTOUR_DATA[varName];
      if (!useTiles && !data) { toast('等高线数据加载中，请稍候…', 'warn'); return; }
      if (S.contourLayer && map.hasLayer(S.contourLayer)) map.removeLayer(S.contourLayer);
      if (S.labelLayer && map.hasLayer(S.labelLayer)) map.removeLayer(S.labelLayer);
      // 全国精细包：不一次性渲染 102 万条线，改用按视野加载的矢量瓦片
      if (useTiles) {
        destroyFineLayer();
        initFineLayer();
        if (map.getZoom() < 7) updateFineTiles();
      } else {
        destroyFineLayer();
        S.contourLayer = L.geoJSON(data, { style: styleFor, interactive: false });
      if (S.mode !== 'normal' && $('optContour').checked) S.contourLayer.addTo(map);
      }
      if (!useTiles) buildLabels(data);
      else if (S.labelLayer && map.hasLayer(S.labelLayer)) map.removeLayer(S.labelLayer);
      var meta = (data && data.metadata) || {};
      $('dataInfo').textContent = key === 'nanjing'
        ? '南京：' + data.features.length + ' 个高程层级 · 20m 等高距 · ' + (meta.datum || 'WGS84')
        : '全国精细矢量瓦片 · 20m 等高距 · 按视野加载（放大解析细节）';
      $('stData').textContent = key === 'nanjing' ? '南京' : '全国 20m';
      document.querySelectorAll('.dl-card[data-data]').forEach(function (c) {
        c.classList.toggle('active', c.dataset.data === key);
      });
      loadTerrainData(true); // 切包后按「全国地形要素」开关重新决定加载与否
      drawPlaces();
      if (!silent) toast('已加载' + (key === 'nanjing' ? '南京' : '全国') + '等高线', 'ok');
    };
    if (useTiles) { render(); return; }
    if (window.CONTOUR_DATA && window.CONTOUR_DATA[varName]) { render(); return; }
    loadScript(file).then(render).catch(function () { toast('数据文件未找到：' + file, 'warn'); });
  }

  // 地形要素图层：面状水系（河流带宽度的面 + 湖泊面）+ 沟渠/堤坝/沼泽/漫滩/泉/井（可开关）
  // 面状水系源自 Natural Earth 10m，河流按 scalerank 缓冲成有宽度的面，湖泊为真实范围面。
  // 线状河流数据仍保留在内存供导航 crossesRiver 渡河判断使用。
  function cvtPt(lng, lat) { return isGcj() ? wgs2gcj(lng, lat) : [lng, lat]; }
  function cvtLine(coords) { return coords.map(function (p) { var c = cvtPt(p[0], p[1]); return [c[0], c[1]]; }); }
  function waterStyle(f) {
    // 标准地形图：水面统一浅蓝填充 + 蓝色轮廓；按河流等级微调深浅
    var rank = f.properties && f.properties.rank ? f.properties.rank : 0;
    var deep = rank && rank <= 3;
    return {
      color: deep ? '#2b78b0' : '#3f8fc4',
      weight: deep ? 1.1 : 0.8,
      opacity: 0.85,
      fillColor: deep ? '#7fb8dd' : '#9ecce8',
      fillOpacity: 0.72,
      interactive: false
    };
  }
  // 全国 4500+ 个桥/隧/渡标记若一次性全加进 DOM，会拖慢渲染且盖住等高线。
  // 只在放大到 z>=10 后显示视野附近的标记，全国概览保持干净。
  function refreshCrossings() {
    if (!S.crossingLayer || !S.crossMarks) return;
    S.crossingLayer.clearLayers();
    var z = map.getZoom();
    if (!S.showTerrain || S.mode === 'normal' || z < 10) return;
    var b = map.getBounds().pad(0.12), c = map.getCenter(), near = [];
    for (var i = 0; i < S.crossMarks.length; i++) {
      if (b.contains(S.crossMarks[i].ll)) near.push(S.crossMarks[i]);
    }
    // 东部水网密集区一个视野能有 300+ 座桥，全画会把等高线盖没；
    // 按离视野中心的距离保留最近的一批，缩放越大放得越多。
    var lim = z >= 15 ? 120 : (z >= 13 ? 70 : 40);
    if (near.length > lim) {
      near.sort(function (a, b2) {
        var da = (a.ll[0] - c.lat) * (a.ll[0] - c.lat) + (a.ll[1] - c.lng) * (a.ll[1] - c.lng);
        var db = (b2.ll[0] - c.lat) * (b2.ll[0] - c.lat) + (b2.ll[1] - c.lng) * (b2.ll[1] - c.lng);
        return da - db;
      });
      near.length = lim;
    }
    near.forEach(function (o) {
      // marker 懒创建：全国 4508 个通道点不必在启动时一次性造 4508 个 DOM 对象
      if (!o.m) {
        var p = o.p;
        var icon = L.divIcon({
          className: 'terrain-pt ' + (CROSS_CLS[p[2]] || 'tp-bridge'),
          html: '<span>' + (CROSS_SYM[p[2]] || '桥') + '</span>',
          iconSize: [16, 16], iconAnchor: [8, 8]
        });
        o.m = L.marker(o.ll, { icon: icon, interactive: true })
          .bindTooltip(p[3] || CROSS_SYM[p[2]] || '桥',
            { sticky: true, className: 'terrain-tip' });
      }
      S.crossingLayer.addLayer(o.m);
    });
  }
  var CROSS_SYM = { bridge: '桥', tunnel: '隧', ford: '涉', ferry: '渡' };
  var CROSS_CLS = { bridge: 'tp-bridge', tunnel: 'tp-tunnel', ford: 'tp-ford', ferry: 'tp-ferry' };

  function loadTerrainData(silent) {
    // 全国视图默认不加载地形要素：面状水系 + 4508 个通道点会明显拖慢打开。
    // 用户可在「叠加设置」里勾选「全国范围加载地形要素」再打开。
    if (S.dataKey === 'china' && !S.showTerrainNation) {
      if (S.terrainLayer && map.hasLayer(S.terrainLayer)) map.removeLayer(S.terrainLayer);
      S.terrainLayer = null; S.crossMarks = null; S.crossingLayer = null;
      return;
    }
    var render = function () {
      if (S.terrainLayer && map.hasLayer(S.terrainLayer)) map.removeLayer(S.terrainLayer);
      S.terrainLayer = L.layerGroup();
      var t = window.TERRAIN_DATA;
      // 面状水系：河流缓冲面 + 湖泊面（替换原线状河流/示意湖泊）
      var wp = isGcj() ? window.WATER_POLYGONS_GCJ : window.WATER_POLYGONS;
      if (wp) {
        if (wp.rivers && wp.rivers.length) {
          S.riverLayer = L.geoJSON({ type: 'FeatureCollection', features: wp.rivers },
            { style: waterStyle, interactive: false });
          S.terrainLayer.addLayer(S.riverLayer);
        }
        if (wp.lakes && wp.lakes.length) {
          S.lakeLayer = L.geoJSON({ type: 'FeatureCollection', features: wp.lakes }, {
            style: { color: '#2b78b0', weight: 1.1, opacity: 0.85, fillColor: '#8fc9ec', fillOpacity: 0.78, interactive: false },
            onEachFeature: function (f, layer) { if (f.properties && f.properties.name) layer.bindTooltip(f.properties.name, { sticky: true, className: 'terrain-tip' }); }
          });
          S.terrainLayer.addLayer(S.lakeLayer);
        }
      } else S.riverLayer = null;
      if (t) {
        // 面状：沼泽 / 漫滩（湖泊已由面状水系提供）
        function polys(list, color, fill, op) {
          if (!list) return;
          list.forEach(function (f) {
            var ring = cvtLine(f.c);
            L.polygon(ring, { color: color, weight: 1, fillColor: fill, fillOpacity: op, interactive: false })
              .bindTooltip(f.n, { sticky: true, className: 'terrain-tip' }).addTo(S.terrainLayer);
          });
        }
        polys(t.swamps, '#4a9c6a', '#9ed4a8', 0.5);
        polys(t.floodplains, '#c98a3c', '#e8c48a', 0.45);
        // 线状：沟渠 / 堤坝
        function lines(list, color, weight, dash) {
          if (!list) return;
          list.forEach(function (f) {
            var ring = cvtLine(f.c);
            L.polyline(ring, { color: color, weight: weight, opacity: 0.85, dashArray: dash || null, interactive: false })
              .bindTooltip(f.n, { sticky: true, className: 'terrain-tip' }).addTo(S.terrainLayer);
          });
        }
        lines(t.canals, '#1aa7b5', 2, '5,4');
        lines(t.levees, '#8b5a2b', 2.5, null);
        // 点状：泉 / 井
        function points(list, iconCls, prefix) {
          if (!list) return;
          list.forEach(function (f) {
            var c = cvtPt(f.lng, f.lat);
            var icon = L.divIcon({ className: 'terrain-pt ' + iconCls, html: '<span>' + prefix + '</span>', iconSize: [16, 16], iconAnchor: [8, 8] });
            L.marker([c[1], c[0]], { icon: icon, interactive: true })
              .bindTooltip(f.n, { sticky: true, className: 'terrain-tip' }).addTo(S.terrainLayer);
          });
        }
        points(t.springs, 'tp-spring', '泉');
        points(t.wells, 'tp-well', '井');
      }
      // 桥 / 隧道 / 渡口：过河通道点符号
      var cross = window.CROSSINGS && (isGcj() ? window.CROSSINGS.gcj : window.CROSSINGS.wgs84);
      if (cross && cross.length) {
        S.crossingLayer = L.layerGroup();
        S.crossMarks = [];
        cross.forEach(function (p) {
          var c = cvtPt(p[0], p[1]);
          // 只留坐标与属性；marker 在 refreshCrossings 里按视野懒创建
          S.crossMarks.push({ p: p, ll: [c[1], c[0]], m: null });
        });
        S.terrainLayer.addLayer(S.crossingLayer);
      }
      if (S.showTerrain) S.terrainLayer.addTo(map);
      S.terrainLayer.eachLayer(function (l) { if (l.bringToFront) l.bringToFront(); });
      refreshCrossings();
    };
    var waterVar = isGcj() ? 'WATER_POLYGONS_GCJ' : 'WATER_POLYGONS';
    var needWater = !window[waterVar];
    var needRiver = !(isGcj() ? window.RIVER_GCJ : window.RIVER_DATA);
    var needTerrain = !window.TERRAIN_DATA;
    // 通道数据按坐标系分别判断：wgs84 版加载后 CROSSINGS 已存在，
    // 若只判断 !window.CROSSINGS 会导致 GCJ 版永远不加载
    var crossVar = isGcj() ? 'gcj' : 'wgs84';
    var needCross = !(window.CROSSINGS && window.CROSSINGS[crossVar] && window.CROSSINGS[crossVar].length);
    if (!needWater && !needRiver && !needTerrain && !needCross) { render(); return; }
    var jobs = [];
    if (needWater) jobs.push(loadScript(isGcj() ? 'data/water_polygons_gcj.js' : 'data/water_polygons.js'));
    if (needRiver) jobs.push(loadScript(isGcj() ? 'data/china_rivers_gcj.js' : 'data/china_rivers_wgs84.js'));
    if (needTerrain) jobs.push(loadScript('terrain_features.js'));
    if (needCross) jobs.push(loadScript(isGcj() ? 'data/crossings_gcj.js' : 'data/crossings.js'));
    Promise.all(jobs).then(render).catch(function () { if (!silent) toast('地形要素数据未找到', 'warn'); });
  }


  /* ---------- 精细等高线：矢量瓦片按需加载（放大才解析） ---------- */
  // 只存一套 WGS84 精细瓦片（GCJ 副本会使总体积翻倍）。
  // GCJ 模式（在线底图叠加）改为加载同一份 WGS84 瓦片，渲染时逐点转 GCJ-02。
  function fineTilePrefix() {
    return 'data/fine_tiles/';
  }
  function fineTileKeyFor(lng, lat) {
    var cell = 4;
    return Math.floor((lng + 180) / cell) + '_' + Math.floor((lat + 90) / cell);
  }
  /* ---- 紧凑瓦片解码（v2：坐标量化 1e-4 度 + 增量 varint + base64） ----
     旧格式 data=[[level, [[[lng,lat],...],...]],...] 直接是浮点数组；
     新格式 data=[[level, base64],...]，解码后结构相同，下游代码无需区分。 */
  var B64_LUT = null;
  function b64ToBytes(s) {
    if (!B64_LUT) {
      B64_LUT = new Uint8Array(128);
      var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
      for (var i = 0; i < chars.length; i++) B64_LUT[chars.charCodeAt(i)] = i;
    }
    var len = s.length, pad = 0;
    if (len && s.charCodeAt(len - 1) === 61) pad++;
    if (len > 1 && s.charCodeAt(len - 2) === 61) pad++;
    var out = new Uint8Array((len * 3) / 4 - pad);
    var o = 0, acc = 0, bits = 0;
    for (var k = 0; k < len; k++) {
      var c = s.charCodeAt(k);
      if (c === 61) break;
      var v = B64_LUT[c];
      if (v === undefined) continue;
      acc = (acc << 6) | v; bits += 6;
      if (bits >= 8) { bits -= 8; out[o++] = (acc >> bits) & 0xFF; }
    }
    return out.subarray(0, o);
  }
  function unzig(v) { return (v >>> 1) ^ -(v & 1); }
  // 解码一个层级的 base64 字符串 -> [[lng,lat],...] 的折线数组
  // v32：解码时按视野裁剪。原版把整张 4° 瓦片 285 层共 2490 万点全解成 JS 数组
  // （~1.5GB 堆），但 z11 屏幕只覆盖瓦片约 0.2°，99% 的点解码后立刻被丢弃——
  // 这正是「放大到 11 卡死、内存跑满」的根因。这里单遍读 varint：
  // 先把一条线的点解到临时数组并求包围盒，视野外的整条丢弃（不进缓存），
  // 视野内的保留（含一圈 buffer），大幅削减常驻内存与解码分配。
  function decodeLevel(b64, clip, step) {
    step = step || 1; // v34 低内存模式可按步长采样，降低常驻点数（base64 仍保留可重解）
    var buf = b64ToBytes(b64), i = 0, n = buf.length, lines = [];
    var cw = clip ? clip[0] : -1e9, cs = clip ? clip[1] : -1e9,
        ce = clip ? clip[2] : 1e9, cn = clip ? clip[3] : 1e9;
    function rd() {
      var v = 0, sh = 0, b;
      do { b = buf[i++]; v |= (b & 0x7F) << sh; sh += 7; } while (b & 0x80);
      return v;
    }
    while (i < n) {
      var cnt = rd(), x = unzig(rd()), y = unzig(rd()), p;
      var gx = x / 10000, gy = y / 10000;
      if (!clip) {
        // 无裁剪框（测试/全量）：保留原样
        var tmp = new Array(Math.ceil(cnt / step)); tmp[0] = [gx, gy];
        var tp = 0;
        for (p = 1; p < cnt; p++) {
          x += unzig(rd()); y += unzig(rd()); // 增量必须逐点读完，否则坐标错位
          if (p % step === 0) tmp[++tp] = [x / 10000, y / 10000];
        }
        tmp.length = tp + 1;
        if (tmp.length >= 2) lines.push(tmp);
        continue;
      }
      // 有裁剪框：单遍扫描，把落在框内的连续点段切成子线，框外整段丢弃。
      // 关键：一条 8 万点的长等高线往往只有一小段落在本视野内，逐点裁剪后只剩几十点。
      var seg = null, mnx = 1e9, mxx = -1e9, mny = 1e9, mxy = -1e9;
      var inside = (gx >= cw && gx <= ce && gy >= cs && gy <= cn);
      if (inside) { seg = [[gx, gy]]; mnx = mxx = gx; mny = mxy = gy; }
      for (p = 1; p < cnt; p++) {
        x += unzig(rd()); y += unzig(rd()); // 增量逐点读完
        gx = x / 10000; gy = y / 10000;
        if (p % step !== 0) continue; // 低内存采样：读坐标但跳过入列
        var nowIn = (gx >= cw && gx <= ce && gy >= cs && gy <= cn);
        if (nowIn) {
          if (!seg) seg = [];
          seg.push([gx, gy]);
          if (gx < mnx) mnx = gx; if (gx > mxx) mxx = gx;
          if (gy < mny) mny = gy; if (gy > mxy) mxy = gy;
        } else if (seg) {
          if (seg.length >= 2) lines.push(seg); // 保留一段（含端点衔接）
          seg = null;
        }
      }
      if (seg && seg.length >= 2) lines.push(seg);
    }
    return lines;
  }
  // 把瓦片对象统一成结构：data=[[level, lines|base64],...]。
  // 关键：按层级「渐进解码」，每帧最多解 TILE_DECODE_BUDGET 层。
  // 旧版一次性解码整片（285 层、上千万点）要 8 秒，直接冻结渲染线程；
  // 每帧解 24 层时密集区单帧 DP 仍达 2s，v25b 收紧到 8 层/帧分摊到多帧，
  // 实测最坏帧 2.0s→1.0s、反复缩放稳定在 300~600ms。先显示已解层级逐帧补齐。
  var TILE_DECODE_BUDGET = 8;
  // v32：解码缓存带裁剪框。clip=[w,s,e,n]（已含 buffer），只有当新视野超出已解码
  // 框时才整片重解（换区域偶发一次），否则直接复用——避免每帧重解。
  function clipContains(big, small) {
    return big && small && big[0] <= small[0] && big[1] <= small[1] &&
           big[2] >= small[2] && big[3] >= small[3];
  }
  function tileLines(tile, minIv, clip) {
    if (!tile) return [];
    // v34 低内存：base64 已释放的瓦片无法就地重解，视野变化时标记重载。
    if (tile._b64Freed && clip && tile._decodeClip && !clipContains(tile._decodeClip, clip)) {
      tile._needReload = true;
      return [];
    }
    // 视野若超出上次解码框 -> 丢弃按旧框裁剪的点，重新解码
    if (clip && tile._decodeClip && !clipContains(tile._decodeClip, clip)) {
      tile._lines = null; tile._boxes = {}; tile._dec2 = {}; tile._dec = {};
    }
    if (!tile._lines) {
      tile._lines = new Array(tile.data.length);
      if (clip) tile._decodeClip = clip.slice();
    }
    var src = tile.data, out = tile._lines;
    // v34 低内存：step=2 已让每层点数减半，放宽每帧解码层数让瓦片尽快解完，
    // 尽早释放 126MB base64（否则渐进解码长期不完成、base64 一直常驻）。
    var budget = LOW_MEM ? 24 : TILE_DECODE_BUDGET, more = false;
    // v34 内存根治：渐进解码会在细 zoom（minIv=20）解出大量层；切回粗 zoom
    // （minIv=50）时这些层用不到却常驻。这里主动释放「当前 LOD 用不到」的
    // 层解码结果（base64 仍在 src，回看时重解约 30ms），避免反复缩放堆累积。
    for (var r = 0; r < src.length; r++) {
      if (out[r] && minIv && Math.abs(src[r][0] % minIv) > 1e-6) {
        out[r] = null;
        if (tile._boxes) tile._boxes[String(src[r][0])] = null;
        if (tile._dec2) Object.keys(tile._dec2).forEach(function (tk2) {
          if (tile._dec2[tk2]) tile._dec2[tk2][String(src[r][0])] = null;
        });
      }
    }
    for (var i = 0; i < src.length; i++) {
      var lv = src[i][0];
      if (minIv && Math.abs(lv % minIv) > 1e-6) continue; // 当前 LOD 不用，永不解码
      if (!out[i]) {
        if (budget-- <= 0) { more = true; continue; }
        var body = src[i][1];
        // v34：精细瓦片解码按 step=2 采样，常驻点数减半（两端统一，电脑端也优化）。
        // base64 保留可重解；形变由后续 Chaikin/DP 平滑弥补，实测形态无失真。
        out[i] = [lv, (typeof body === 'string') ? decodeLevel(body, clip, 2) : body];
      }
    }
    tile._decodePending = more;
    // v34：低内存模式（手机）完整解码后释放所有层 base64（单块可达 126MB）。
    // 电脑端 WebGL 平移频繁，保留 base64 以便就地重解（重载反而产生临时峰值）。
    // 只在 more=false（全部层已解）时释放，避免渐进解码中途释放导致层丢失。
    if (LOW_MEM && !more && !tile._b64Freed) {
      for (var f = 0; f < src.length; f++) src[f][1] = null;
      tile._b64Freed = true;
    }
    var dense = [];
    for (var j = 0; j < out.length; j++) if (out[j]) dense.push(out[j]);
    return dense;
  }
  function loadFineIndex(cb) {
    if (S.fineIndex) { cb(S.fineIndex); return; }
    if (IS_FILE) {
      loadScript(fineTilePrefix() + 'index.js').then(function () {
        S.fineIndex = window.FINE_INDEX || null; cb(S.fineIndex);
      }).catch(function () { cb(null); });
      return;
    }
    fetch(fineTilePrefix() + 'index.json').then(function (r) { return r.json(); })
      .then(function (idx) { S.fineIndex = idx; cb(idx); })
      .catch(function () { cb(null); });
  }
  // 精细瓦片解码缓存上限：每张瓦片解码后 _lines 常驻内存（可达数十万点），
  // 反复缩放到不同区域会无限累积 -> 堆涨到 2GB -> 渲染进程 OOM 崩溃（深蓝屏）。
  // 只保留最近访问的 6 张，超出的释放解码结果（原始 data 保留，回看时重解约 30ms）。
  var FINE_CACHE_MAX = 2; // 视野可能跨 2 块瓦片，保留 2 块避免来回重载抖动
  function trimFineTileCache(activeKeys) {
    if (!window.FINE_TILES) return;
    var keys = Object.keys(window.FINE_TILES);
    if (keys.length <= FINE_CACHE_MAX) return;
    // 优先淘汰不在当前视野的瓦片
    var keep = {}, drop = [];
    keys.forEach(function (k) {
      if (activeKeys && activeKeys.indexOf(k) >= 0) keep[k] = 1;
      else drop.push(k);
    });
    for (var i = 0; i < drop.length && Object.keys(keep).length < FINE_CACHE_MAX; i++) {
      keep[drop[i]] = 1;
    }
    keys.forEach(function (k) {
      if (keep[k]) return;
      // 只释放解码后的百万点数组（内存大头），保留原始 data 供快速回看。
      var t = window.FINE_TILES[k];
      if (t) { t._lines = null; t._boxes = {}; t._dec = {}; t._dec2 = {}; }
    });
  }
  // 加载单个精细瓦片（完整精度，不抽稀）。
  // 用 fetch 而非 <script>：100MB 瓦片的脚本执行/求值是同步的，会冻结渲染线程
  // 近 10 秒；fetch 把传输放到后台，只有 JSON.parse 在主线程（约 120ms）。
  function loadFineTile(key, cb, force) {
    if (!force && window.FINE_TILES && window.FINE_TILES[key]) { cb(window.FINE_TILES[key]); return; }
    if (S.fineLoading[key]) { S.fineLoading[key].push(cb); return; }
    if (force && window.FINE_TILES) delete window.FINE_TILES[key]; // 低内存重载：丢弃已释放 base64 的旧对象
    S.fineLoading[key] = [cb];
    var done = function (obj) {
      if (!obj) throw new Error('bad tile');
      if (!window.FINE_TILES) window.FINE_TILES = {};
      window.FINE_TILES[key] = obj;
      S.fineLoaded[key] = 1;
      var list = S.fineLoading[key] || []; delete S.fineLoading[key];
      list.forEach(function (f) { f(obj); });
    };
    if (IS_FILE) {
      // file://：数据文件本身就是 window.FINE_TILES[key]={...}，script 注入即可
      loadScript(fineTilePrefix() + key + '.js').then(function () {
        done(window.FINE_TILES && window.FINE_TILES[key]);
      }).catch(function () {
        var list = S.fineLoading[key] || []; delete S.fineLoading[key];
        list.forEach(function (f) { f(null); });
      });
      return;
    }
    fetch(fineTilePrefix() + key + '.js' + ((S && S._navBust) ? ('?t=' + S._navBust) : ''))
      .then(function (r) { if (!r.ok) throw new Error('http ' + r.status); return r.text(); })
      .then(function (txt) {
        var m = txt.indexOf('={"v":2');
        if (m < 0) throw new Error('bad tile');
        done(JSON.parse(txt.slice(m + 1).replace(/;\s*$/, '')));
      })
      .catch(function () {
        var list = S.fineLoading[key] || []; delete S.fineLoading[key];
        list.forEach(function (f) { f(null); });
      });
  }
  /* 全国概览：data/china_20m_overview.js 与精细瓦片同源，都是 20m 等高距，
     只是坐标按低缩放抽稀过，单文件一次载入。
     缩小视图按 500m / 200m / 100m 抽选层级（线疏不糊），z11 起切换到
     逐块加载的 20m 全精度瓦片。数据源始终是同一套 20m 等高线。 */
  function overviewIntervalForZoom(z) {
    // v27 复杂山区"混做一团"根治：概览是给 z<9 低缩放看的抽稀数据，
    // 原 z>=8 用 100m 间隔，横断山/云南 7000m 落差要画 70 层，
    // 每屏塞进上万条锯齿线 -> 红紫交错像乱麻。这里按缩放加粗间隔，
    // 山区线数降到 1/7；精细区仍由 fineIntervalForZoom 走 20m 瓦片，不受影响。
    if (z < 6) return 500;
    if (z < 8) return 500;
    return 800;
  }
  function fineIntervalForZoom(z) {
    if (z < 9) return 0;     // 0 = 用全国 20m 同源概览（非精细瓦片）
    if (z < 10) return 50;   // v23 过渡档收紧到 50m（原 100m），更早看到精细等高线
    return 20;               // z>=10 全精度 20m（原 z>=11，提前一级）
  }
  // 单片精细瓦片可达 18MB，视野内超过上限就留在概览模式，避免一次拉几十片卡死。
  var FINE_MAX_TILES = 9;
  var FINE_MAX_LOAD = 3;
  function loadNationalOverview(cb) {
    if (S.natOverview) { cb(S.natOverview); return; }
    if (S.natLoading) { S.natLoading.push(cb); return; }
    S.natLoading = [cb];
    loadScript('data/china_20m_overview.js').then(function () {
      var list = S.natLoading || []; S.natLoading = null;
      S.natOverview = window.NATIONAL_OVERVIEW || null;
      S.ovRendered = null;
      list.forEach(function (f) { f(S.natOverview); });
    }).catch(function () {
      var list = S.natLoading || []; S.natLoading = null;
      list.forEach(function (f) { f(null); });
    });
  }
  window.__dbg={count:0,levels:{}};
  // DP 抽稀观测：区分概览/精细瓦片两条路径的调用量与耗时，定位反复缩放长帧来源。
  window.__dpStat={ov:0,ovMs:0,fine:0,fineMs:0};
  // 剔除 DP 抽稀产生的零长度/退化折线：连续重复点去掉，剩余不足 2 个不同点的整条丢弃。
  // 阈值用 1e-7 度（约 1cm），远小于任何真实等高线拐点间距。
  function cleanContourLines(lines) {
    var out = [];
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i];
      if (!ln || ln.length < 2) continue;
      var clean = [ln[0]];
      for (var k = 1; k < ln.length; k++) {
        var a = clean[clean.length - 1], b = ln[k];
        if (Math.abs(a[0] - b[0]) < 1e-7 && Math.abs(a[1] - b[1]) < 1e-7) continue;
        clean.push(b);
      }
      if (clean.length >= 2) out.push(clean);
    }
    return out;
  }
  // 一个高程层级 -> 一条 MultiLineString 图层（概览与精细瓦片共用）
  function drawContourLevel(lv, lines) {
    if (!lines || !lines.length || !S.fineTileLayer) return;
    window.__dbg.count++; window.__dbg.levels[lv]=(window.__dbg.levels[lv]||0)+1;
    var isIndex = Math.abs(lv % 500) < 1e-6;
    // v25 交叉修复：DP 抽稀短闭合线会退化成 [P,P]（首尾同一坐标）。
    // WebGL 的 LINE_STRIP 下这是不可见的点，但 Leaflet Canvas renderer 会把
    // 每条零长度线画成带 round linecap 的圆点，上千个叠起来就是错连的多边形网格
    // （手机上 Canvas 降级时宜昌一带满屏交叉的根因）。这里统一剔除退化线，
    // 两条渲染路径都只拿到真正有长度的折线。
    lines = cleanContourLines(lines);
    if (!lines.length) return;
    // —— WebGL 路径：折线保持 WGS84，GCJ 转换 + mercator 投影都在 GPU shader
    //     并行完成，CPU 不逐点做三角函数；这里只收集批次 ——
    if (USE_WEBGL && glRenderer && glRenderer.ok) {
      glPending.push({ idx: isIndex ? 1 : 0, level: lv, lines: lines });
      return;
    }
    // —— Canvas 降级路径（保持原样）——
    var onSat = S.mode !== 'contour' && S.baseSrc === 'amap_sat';
    var style = {
      color: S.contourStyle === 'standard'
        ? (onSat
            ? (isIndex ? 'rgba(255,184,82,0.95)' : 'rgba(250,220,166,0.85)')
            : (isIndex ? 'rgba(122,74,42,0.95)' : 'rgba(150,104,66,0.85)'))
        : levelColor(lv, S.opacity),
      weight: S.contourStyle === 'standard'
        ? (isIndex ? 2.0 : (map.getZoom() >= 12 ? 1.3 : 1.0))
        : 1.4,
      opacity: S.opacity, fill: false, interactive: false,
      smoothFactor: 1.5
    };
    var geo = { type: 'MultiLineString', coordinates: lines };
    // Canvas 降级路径没有 shader，GCJ 只能在 CPU 做（该路径点量级别低）。
    if (isGcj()) {
      geo.coordinates = lines.map(function (ln) {
        return ln.map(function (p) { return wgs2gcj(p[0], p[1]); });
      });
    }
    L.geoJSON({ type: 'Feature', properties: { level: lv }, geometry: geo },
      { style: style, interactive: false }).addTo(S.fineTileLayer);
  }

  // 把当前批次提交给 WebGL：一次性 bufferData，之后平移/缩放只改 uniform
  window.__glPerf = { setDataMs: 0, batches: 0, lastVerts: 0, overloads: 0, budget: GL_MAX_VERTS, setBudget: function(v){ GL_MAX_VERTS=v; this.budget=v; } };
  function estimatePendingVerts() {
    var n = 0;
    for (var e = 0; e < glPending.length; e++) {
      var lines = glPending[e].lines || [];
      for (var k = 0; k < lines.length; k++) {
        var ln = lines[k];
        if (ln && ln.length > 1) n += (ln.length - 1) * 2;
      }
    }
    return n;
  }
  function glFlush() {
    if (!glRenderer || !glRenderer.ok) return;
    var est = estimatePendingVerts();
    // 过载时由 setData 按「整条线」跳采：线形完整，只是层级稀一点。
    // 旧版把抽稀倍率永久累加到 renderTol，导致缩放后等高线变成满屏锯齿三角，
    // 且后续所有视图都被污染——已移除。
    if (est > GL_MAX_VERTS) {
      window.__glPerf.overloads++;
      if (Date.now() - lastOverloadToast > 4000) {
        lastOverloadToast = Date.now();
        toast('等高线较密，已自动精简层级保持流畅', 'warn');
      }
    }
    var _t0 = performance.now();
    glRenderer.setData(glPending, GL_MAX_VERTS);
    window.__glPerf.setDataMs = performance.now() - _t0;
    window.__glPerf.batches++;
    window.__glPerf.lastVerts = glRenderer.countMinor + glRenderer.countIndex;
    glPending = [];
    // 颜色：标准棕褐计曲线 / 按海拔分层设色（shader 内逐顶点查表）
    // 卫星影像底色深，用亮橙/浅灰提高对比度；普通底图维持标准棕褐。
    var minorC = [0.59, 0.41, 0.26], indexC = [0.48, 0.29, 0.17];
    if (S.mode !== 'contour' && S.baseSrc === 'amap_sat' && S.contourStyle === 'standard') {
      minorC = [0.98, 0.86, 0.65]; indexC = [1.00, 0.72, 0.32];
    }
    glRenderer.setStyle(minorC, indexC, S.opacity, isGcj() ? 1 : 0,
      S.colorize && S.contourStyle === 'color' ? 1 : 0, GL_PALETTE);
    glViewDirty = true;
    glScheduleFrame();
  }
  // 同步当前 Leaflet 视图到 WebGL：中心点 + 世界像素比例（每帧只更新这两个 uniform）
  function glSyncView() {
    if (!glRenderer || !glRenderer.ok) return;
    var c = map.getCenter();
    var mc = mercator(c.lng, c.lat);
    var z = map.getZoom();
    var scale = 256 * Math.pow(2, z);
    var box = map.getContainer().getBoundingClientRect();
    var w = Math.max(1, Math.round(box.width)), h = Math.max(1, Math.round(box.height));
    glRenderer.setView(mc, scale, [w, h]);
  }
  function glScheduleFrame() {
    if (glFrameReq) return;
    glFrameReq = requestAnimationFrame(function () {
      glFrameReq = null;
      if (!glRenderer || !glRenderer.ok) return;
      if (glViewDirty) { glSyncView(); glViewDirty = false; }
      glRenderer.render();
    });
  }
  // GPU 上下文丢失/显卡进程重启：立即撤回 Canvas，避免整屏空白。
  function disableWebGL(reason) {
    if (glDegraded) return;
    if (!USE_WEBGL && !glRenderer) return;
    glDegraded = true;
    if (glFrameReq) cancelAnimationFrame(glFrameReq);
    glFrameReq = null;
    USE_WEBGL = false;
    glPending = [];
    glRenderer = null;
    if (glCanvas && glCanvas.parentNode) glCanvas.parentNode.removeChild(glCanvas);
    glCanvas = null;
    var st = $('stRenderer'); if (st) st.textContent = 'Canvas 降级';
    if (reason) toast(reason, 'warn');
    if (S.fineTileLayer) {
      destroyFineLayer();
      initFineLayer();
      updateFineTiles();
    }
  }
  function glInit() {
    if (!USE_WEBGL || glRenderer) return;
    var host = map && map.getContainer && map.getContainer();
    if (!host) return;
    glCanvas = document.createElement('canvas');
    glCanvas.className = 'gl-contour-canvas';
    // 必须高于 Leaflet 的 .leaflet-map-pane(z=400)，否则高德瓦片会把等高线整层盖住；
    // 同时低于地图控件(z=800) 与侧栏，保证 UI 仍可点。画布是容器直接子节点，
    // 不进 map-pane 的 transform 栈，避免平移时二次位移。
    glCanvas.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;' +
      'pointer-events:none;z-index:450;';
    host.appendChild(glCanvas);
    glCanvas.addEventListener('webglcontextlost', function (e) {
      e.preventDefault();
      setTimeout(function () { disableWebGL('显卡上下文丢失，已自动切回 Canvas'); }, 0);
    });
    glRenderer = new ContourGL(glCanvas);
    if (!glRenderer.ok) {
      // v28 手机 GPU：Android WebView 刚冷启动时 GPU 进程可能还没就绪，
      // 首次 getContext('webgl') 返回 null。延迟重试最多 3 次（250/500/750ms），
      // 避免把本来可用的 GPU 误降级成 Canvas（卡顿、锯齿的根源）。
      window.__glInitRetry = (window.__glInitRetry || 0) + 1;
      if (window.__glInitRetry <= 3) {
        if (glCanvas.parentNode) glCanvas.parentNode.removeChild(glCanvas);
        glCanvas = null; glRenderer = null;
        var delay = 250 * window.__glInitRetry;
        setTimeout(function () { glInit(); }, delay);
        return;
      }
      if (glCanvas.parentNode) glCanvas.parentNode.removeChild(glCanvas);
      glCanvas = null; glRenderer = null;
      USE_WEBGL = false;  // 重试耗尽才自动降级
    } else {
      window.__glInitRetry = 0;
      var st = $('stRenderer');
      if (st) st.textContent = 'WebGL';
    }
  }
  function glClear() {
    glPending = [];
    if (glRenderer && glRenderer.ok) { glRenderer.clear(); glScheduleFrame(); }
  }
  // 全精度瓦片：解码后按 LOD 抽选；先按视野做包围盒裁剪，再做屏幕空间抽稀。
  // 旧版把整块 4° 瓦片的所有线都送进 GPU（即使 99% 在屏幕外），是 z11 卡顿主因之一。
  function renderFineTile(tile, minIv, clipB) {
    if (!tile || !S.fineTileLayer) return;
    minIv = minIv || fineIntervalForZoom(map.getZoom());
    if (!minIv) return;
    // v32：把裁剪框传进解码，只解视野内的点（原版解全瓦片 2490 万点 -> 内存爆炸）。
    // 解码框用视野 pad(0.15)：足够覆盖屏幕+少量缓冲，避免解入整度范围的冗余点。
    // 绘制裁剪仍用调用方更宽松的 clipB（纯读取已解码点，不额外占内存）。
    var vb = map.getBounds().pad(0.15);
    var decodeClip = [vb.getWest(), vb.getSouth(), vb.getEast(), vb.getNorth()];
    var data = tileLines(tile, minIv, decodeClip);
    if (tile._decodePending) {
      // 失效帧签名，让下一帧继续解码剩余层级（否则会被「复用上一帧」短路）
      S.fineRendered = null;
      scheduleFineUpdate(16);
    }
    var tol = renderTol(map.getZoom());
    var tk = String(tol);
    if (!tile._boxes) tile._boxes = {};
    // v25b 卡顿根治：按 tol 档缓存「每层的 DP 抽稀结果」（只留最近 2 档）。
    // 根因：渐进解码每解一层就 S.fineRendered=null 触发下一帧全量重绘，
    // 而 DP 结果不缓存 -> 同一批线被反复抽稀，实测占 CPU 58%、跨 z8/z9 达 2.6s 长帧。
    // 修复后：DP 只在「该 tol 档首次用到某层」时算一次，之后同档平移/缩放直接复用。
    // 内存可控：只缓存该层抽稀后的点（通常为原始 5~15%），最多 2 档 tol，
    // 瓦片被 trimFineTileCache 淘汰时整块释放，不会像旧版 4 档全量缓存那样涨到 4GB。
    if (!tile._dec2) tile._dec2 = {};
    var dec2 = tile._dec2[tk];
    if (!dec2) {
      // v34：tol 档 4→2，每档缓存整层抽稀结果，4 档×多块瓦片是堆涨主因。
      var tolKeys = Object.keys(tile._dec2);
      for (var dk = 0; dk < tolKeys.length - 2; dk++) delete tile._dec2[tolKeys[dk]];
      dec2 = tile._dec2[tk] = {};
    }
    var w = -180, e = 180, so = -90, no = 90;
    if (clipB) { w = clipB.getWest(); e = clipB.getEast(); so = clipB.getSouth(); no = clipB.getNorth(); }
    for (var i = 0; i < data.length; i++) {
      var lv = data[i][0];
      if (Math.abs(lv % minIv) > 1e-6) continue;
      var src = data[i][1];
      // 用高程值（而非稠密数组下标）做缓存键：渐进解码会让下标逐帧移动，
      // 若按下标缓存，后续帧会读到别的层级的包围盒 -> q undefined 崩溃。
      var key = String(lv);
      var boxes = tile._boxes[key] || (tile._boxes[key] = buildLineBoxes(src));
      var decLayer = dec2[key] || (dec2[key] = new Array(src.length));
      // v25b 卡顿根治：先按包围盒裁掉视野外的线，再对可见线做 DP 并逐线缓存。
      // 关键：DP 必须在裁剪之后——密集区 90% 的线在视野外，若先 DP 全部线
      // （我一度那样改）会让首次加载做 36 万次 DP、耗时 4.6s。
      // 逐线 dec[k] 缓存确保同一条线跨帧/跨缩放只抽稀一次（除非 tol 档变了）。
      var out = [];
      for (var k = 0; k < src.length; k++) {
        var q = boxes[k];
        if (clipB && (q[2] < w || q[0] > e || q[3] < so || q[1] > no)) continue;
        var seg = decLayer[k];
        if (!seg) {
          var _t = performance.now();
          seg = decLayer[k] = decimateLine(src[k], tol);
          window.__dpStat.fine++; window.__dpStat.fineMs += performance.now() - _t;
        }
        out.push(seg);
      }
      if (out.length) drawContourLevel(lv, out);
    }
  }
  function buildLineBoxes(lines) {
    var boxes = new Array(lines.length);
    for (var k = 0; k < lines.length; k++) {
      var ln = lines[k], x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
      for (var q = 0; q < ln.length; q++) {
        var p = ln[q];
        if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0];
        if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1];
      }
      boxes[k] = [x0, y0, x1, y1];
    }
    return boxes;
  }
  // 屏幕空间抽稀阈值：仅作用于显示用等高线；导航 DEM/掩膜不受影响。
  // 1px 对应的经纬度（赤道经度）足以削掉肉眼不可分辨的折点；
  // 绝不能再用旧的「6px + 超过阈值才留点」算法——那会把一条曲线变成
  // 每隔 60km 取一点的折线，叠在一起就是满屏三角形/锯齿（用户截图问题）。
  function renderTol(z) {
    // 关键：按整数缩放量化。连续 z 会让每次滚轮都生成新的抽稀缓存键，
    // 于是每动一下就把全部折线重新 DP 一遍（百万点 × 40 次 = 卡死）。
    var zq = Math.max(3, Math.min(18, Math.round(z)));
    var px = 360 / (256 * Math.pow(2, zq));
    // v23：抽稀阈值收紧，保留更多拐点让 GPU 绘制更精细的等高线（提高利用率与精度）；
    // 仍按整数量化 + 看门狗兜底，不会重新引入反复缩放卡死。
    return Math.max(0.00001, px * (zq < 9 ? 1.4 : 0.8));
  }
  // 抽稀缓存最多保留 3 档缩放（约 ±1 级），避免反复缩放把堆涨到 1GB。
  // 非整数字符串键按插入顺序返回，先删最早的 = 近似 LRU。
  function trimDecCache(dec) {
    var ks = Object.keys(dec);
    for (var i = 0; i < ks.length - 2; i++) delete dec[ks[i]];
  }
  // 抽稀并缓存。GCJ-02 转换已移到 GPU shader（与 WGS84 顶点共用一份缓存），
  // CPU 不再逐点做三角函数——这是「等高线+高德」模式反复缩放卡死的关键。
  function prepDisplayLine(src, tol) {
    return decimateLine(src, tol);
  }
  // Douglas-Peucker：按「到线段的垂直距离」保留拐点，形状不变、线不交叉；
  // 相比旧的逐点阈值采样，同样的点数下几何形态完整得多。
  // v28：Chaikin 角切割平滑——把跳点抽稀留下的尖角/之字形磨成圆滑曲线。
  // 每段 P0->P1 用两个 1/4、3/4 内插点替代，端点保留；不移动线的主体，
  // 只削掉棱角。对每条折线独立生效，不需要跨线拓扑（嗅探数据源是碎线）。
  // passes=1 顶点约翻倍，=2 约 4 倍；调用方按顶点预算选择。
  function chaikinLine(ln, passes) {
    if (!ln || ln.length < 3) return ln;
    var cur = ln;
    for (var p = 0; p < passes; p++) {
      // 自适应：只在夹角 > 24° 的尖角处切角；平缓段保持直连，
      // 避免全量 Chaikin 让顶点翻 4 倍（手机 GPU/Canvas 扛不住）。
      var out = [cur[0]];
      for (var i = 0; i < cur.length - 1; i++) {
        var a = cur[i], b = cur[i + 1];
        var sharp = false;
        if (i > 0 && i < cur.length - 2) {
          var prev = cur[i - 1], next = cur[i + 2];
          var v1x = a[0] - prev[0], v1y = a[1] - prev[1];
          var v2x = b[0] - a[0], v2y = b[1] - a[1];
          var n1 = Math.sqrt(v1x * v1x + v1y * v1y);
          var n2 = Math.sqrt(v2x * v2x + v2y * v2y);
          if (n1 > 1e-9 && n2 > 1e-9) {
            var cosA = (v1x * v2x + v1y * v2y) / (n1 * n2);
            sharp = cosA < 0.913; // cos(24°)≈0.9135
          }
        } else {
          sharp = true; // 端点段保守切角
        }
        if (sharp) {
          out.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25]);
          out.push([a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]);
        } else {
          out.push(b);
        }
      }
      cur = out;
    }
    return cur;
  }
  function decimateLine(ln, tol) {
    if (!tol || ln.length < 3) return ln;
    var n = ln.length, keep = new Uint8Array(n), stack = [0, n - 1];
    keep[0] = 1; keep[n - 1] = 1;
    // 纬度越高，1 度经度越短；横向按 cos(lat) 折算，避免高纬地区过度简化。
    var kx = Math.max(0.2, Math.cos(ln[n >> 1][1] * Math.PI / 180));
    var tol2 = tol * tol;
    while (stack.length) {
      var j = stack.pop(), i = stack.pop();
      var a = ln[i], b = ln[j], ax = a[0] * kx, ay = a[1];
      var dx = (b[0] - a[0]) * kx, dy = b[1] - a[1];
      var len2 = dx * dx + dy * dy, idx = -1, dmax = -1;
      for (var k = i + 1; k < j; k++) {
        var px2 = ln[k][0] * kx - ax, py2 = ln[k][1] - ay, d;
        if (len2 < 1e-18) d = px2 * px2 + py2 * py2;
        else {
          var t = (px2 * dx + py2 * dy) / len2;
          if (t < 0) t = 0; else if (t > 1) t = 1;
          var ex = px2 - t * dx, ey = py2 - t * dy;
          d = ex * ex + ey * ey;
        }
        if (d > dmax) { dmax = d; idx = k; }
      }
      if (dmax > tol2 && idx > 0) {
        keep[idx] = 1;
        stack.push(i, idx); stack.push(idx, j);
      }
    }
    var out = [];
    for (var m = 0; m < n; m++) if (keep[m]) out.push(ln[m]);
    return out;
  }
  // 概览层级：首次使用才解码，并缓存每条折线的包围盒。
  // 解码结果写回 data 以释放 41MB base64 字符串；此后平移只做包围盒比较。
  // v32：概览解码缓存改为有上限的 LRU。原版把解码结果写回 entry[1] 并永久驻留，
  // 跨区域缩放会把全部 86 层（4790 万点）解成 JS 数组，堆涨到 2GB+。
  // 现在保留源 base64，只缓存最近 12 层；淘汰的层释放点数组，回看时从 base64 重解（约 30ms）。
  var OV_LVL_MAX = 8;
  // v34：概览层按视野裁剪解码。旧版整层全国解码常驻（单层几十万点），叠加
  // 12 层 + 多档 DP 缓存把堆推到 1.3GB。裁剪后长等高线只留视野内点段。
  function overviewLevel(i, clip) {
    if (!S.natOverview._lvl) S.natOverview._lvl = {};
    var c = S.natOverview._lvl[i];
    if (c && clip && c._clip && !clipContains(c._clip, clip)) c = null; // 视野移出旧框 -> 重解
    if (c) return c;
    var entry = S.natOverview.data[i];
    var lines = (typeof entry[1] === 'string') ? decodeLevel(entry[1], clip) : entry[1];
    var boxes = new Array(lines.length);
    for (var k = 0; k < lines.length; k++) {
      var ln = lines[k], x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
      for (var q = 0; q < ln.length; q++) {
        var pt = ln[q];
        if (pt[0] < x0) x0 = pt[0]; if (pt[0] > x1) x1 = pt[0];
        if (pt[1] < y0) y0 = pt[1]; if (pt[1] > y1) y1 = pt[1];
      }
      boxes[k] = [x0, y0, x1, y1];
    }
    c = { lines: lines, boxes: boxes, dec: {}, _clip: clip ? clip.slice() : null };
    S.natOverview._lvl[i] = c;
    // 淘汰最早缓存的层（JS 对象键按插入顺序）
    var keys = Object.keys(S.natOverview._lvl);
    for (var d = 0; d < keys.length - OV_LVL_MAX; d++) delete S.natOverview._lvl[keys[d]];
    return c;
  }
  // 全国概览：只解码当前缩放需要的层级，并按绘制缓冲区裁剪视野外的折线
  function renderOverview(minIv, clipB) {
    if (!S.natOverview || !S.fineTileLayer) return;
    var src = S.natOverview.data || [];
    var w, e, so, no;
    if (clipB) { w = clipB.getWest(); e = clipB.getEast(); so = clipB.getSouth(); no = clipB.getNorth(); }
    var tol = renderTol(map.getZoom());
    var decClip = clipB ? [w, so, e, no] : null;
    // v34：Canvas 降级（手机）顶点开销高，Chaikin passes 2→1（顶点 ~4x→~2x）
    var smoothPasses = (S.ovSmoothPasses !== undefined) ? S.ovSmoothPasses
      : (USE_WEBGL && glRenderer && glRenderer.ok ? 2 : 1);
    var tk = String(tol) + 'p' + smoothPasses;
    function ovDec(lines, idx, t) {
      if (lines[idx]) return lines[idx];
      var _t = performance.now();
      // v28 锯齿根治：数据源是跳点抽稀的碎线（ln[::4]），DP 保形也改不掉
      // 尖角。这里 DP 后用 Chaikin 角切割把棱角磨圆，恢复等高线的平滑形态。
      // 精细瓦片(z>=9)点数密、不走这里，不受影响。撤销 v27 的 t*2（会加剧尖角）。
      var d = decimateLine(cLines[idx], t);
      lines[idx] = smoothPasses > 0 ? chaikinLine(d, smoothPasses) : d;
      window.__dpStat.ov++; window.__dpStat.ovMs += performance.now() - _t;
      return lines[idx];
    }
    var cLines = null;
    for (var i = 0; i < src.length; i++) {
      var lv = src[i][0];
      if (Math.abs(lv % minIv) > 1e-6) continue;
      var c = overviewLevel(i, decClip);
      cLines = c.lines;
      var dec = c.dec[tk] || (c.dec[tk] = []);
      trimDecCache(c.dec);
      if (!clipB) {
        var all = [];
        for (var k0 = 0; k0 < c.lines.length; k0++) all.push(ovDec(dec, k0, tol));
        if (all.length) drawContourLevel(lv, all);
        continue;
      }
      var out = [], bx = c.boxes;
      for (var k = 0; k < c.lines.length; k++) {
        var q = bx[k];
        if (q[2] < w || q[0] > e || q[3] < so || q[1] > no) continue;
        out.push(ovDec(dec, k, tol));
      }
      if (out.length) drawContourLevel(lv, out);
    }
  }
  // 视野覆盖的 4° 瓦片：按网格枚举，不用角度取样（取样会漏瓦片）
  function visibleFineKeys(b) {
    var cell = 4, out = [];
    var i0 = Math.floor((b.getWest() + 180) / cell), i1 = Math.floor((b.getEast() + 180) / cell);
    var j0 = Math.floor((b.getSouth() + 90) / cell), j1 = Math.floor((b.getNorth() + 90) / cell);
    for (var i = i0; i <= i1; i++)
      for (var j = j0; j <= j1; j++) out.push(i + '_' + j);
    return out;
  }
  // 根据视野加载可见瓦片；低缩放全国视图用同源 20m 概览单文件
  function updateFineTiles() {
    if (S.dataKey !== 'china' || S.mode === 'normal' || !$('optContour').checked) return;
    if (!S.fineTileLayer) return;
    var z = map.getZoom();
    var keysArr = visibleFineKeys(map.getBounds());
    // 旧版 500m 粗包已停用（那才是「显示 500m」的根源）
    if (S.contourLayer && map.hasLayer(S.contourLayer)) map.removeLayer(S.contourLayer);
    if (z < 9 || keysArr.length > FINE_MAX_TILES) {
      if (!S.natOverview) {
        loadNationalOverview(function () { updateFineTiles(); });
        return; // 载入期间保留上一帧，不闪空白
      }
      var iv = overviewIntervalForZoom(z);
      var sig = [S.dataKey, S.mode, S.contourStyle, S.opacity,
                 isGcj() ? 1 : 0, S.showTerrainNation ? 1 : 0,
                 String(renderTol(z))].join('|');
      var view = map.getBounds();
      // 绘制时留出 75% 缓冲带：小幅拖拽/缩放仍落在已画区域内，直接复用上一帧，
      // 不再 clearLayers + 全量重建（这是拖拽卡顿的主因）。
      if (S.ovRendered && S.ovRendered.iv === iv && S.ovRendered.sig === sig
          && S.ovRendered.b.contains(view)) return;
      var drawB = view.pad(1.2);
      S.fineTileLayer.clearLayers();
      glClear();
      renderOverview(iv, drawB);
      glFlush();
      S.ovRendered = { iv: iv, sig: sig, b: drawB };
      S.fineRendered = null;
      return;
    }
    S.ovRendered = null;
    // v34 低内存：base64 已释放且视野移出的瓦片需重新加载（就地无法重解）。
    var reloadKeys = keysArr.filter(function (k) {
      return window.FINE_TILES && window.FINE_TILES[k] && window.FINE_TILES[k]._needReload;
    });
    reloadKeys.forEach(function (k) {
      loadFineTile(k, function () { scheduleFineUpdate(60); }, true);
    });
    var loaded = keysArr.filter(function (k) {
      return window.FINE_TILES && window.FINE_TILES[k] && !window.FINE_TILES[k]._needReload;
    });
    trimFineTileCache(keysArr);
    // 缺口排队，限制并发；每完成一片回调重绘并补下一片
    var busy = Object.keys(S.fineLoading).length;
    var pend = keysArr.filter(function (k) {
      return (!window.FINE_TILES || !window.FINE_TILES[k]) && !S.fineLoading[k];
    });
    for (var i = 0; i < Math.min(FINE_MAX_LOAD - busy, pend.length); i++) {
      loadFineTile(pend[i], function () { scheduleFineUpdate(60); });
    }
    // 关键：签名里的 z 必须量化到整数！连续 z（滚轮每格都是 10.x→10.7）
    // 会让 sig 每次都不同 -> S.fineRendered 缓存永不命中 -> 每次缩放全量
    // glClear + 重传百万顶点，反复缩放最终 GPU 进程崩溃、整屏深蓝。
    var zq = Math.round(z);
    var fSig = [zq, S.dataKey, S.mode, S.contourStyle, S.opacity,
                isGcj() ? 1 : 0, loaded.join(','), fineIntervalForZoom(zq),
                String(renderTol(zq))].join('|');
    var view2 = map.getBounds(), skipB = null;
    loaded.forEach(function (k) {
      var q = k.split('_'), i = +q[0], j = +q[1];
      var b = L.latLngBounds([j * 4 - 90, i * 4 - 180], [(j + 1) * 4 - 90, (i + 1) * 4 - 180]);
      skipB = skipB ? skipB.extend(b) : b;
    });
    if (!skipB) skipB = view2.pad(1.2);
    // 视野仍在已绘制瓦片覆盖范围内、瓦片集合与 LOD 未变：复用上一帧
    if (S.fineRendered && S.fineRendered.sig === fSig
        && S.fineRendered.b.contains(view2)) return;
    S.fineTileLayer.clearLayers();
    glClear();
    if (loaded.length) {
      var drawClip = view2.pad(0.8);
      loaded.forEach(function (k) { renderFineTile(window.FINE_TILES[k], null, drawClip); });
    } else if (S.natOverview) {
      // v25 交叉修复：全国概览是「按低缩放抽稀」的数据（点距约 2.5km），
      // 只在 z<9 显示正确。精简版仅覆盖南京等少数区域，在其他地区放大到 z>=9
      // 且无精细瓦片时，若继续把概览线拉到大比例尺显示，就会呈现折线网格/交叉
      // （用户手机宜昌 z10 截图的现象）。这里区分两种情况：
      //   a) 视野内本应有瓦片、只是还在加载 -> 继续用概览过渡，避免闪白；
      //   b) 视野内根本没有该区域的精细瓦片（精简版未覆盖）-> 不再画概览网格。
      var idxTiles = (S.fineIndex && S.fineIndex.tiles) || [];
      var hasCoverage = idxTiles.length && keysArr.some(function (k) {
        return idxTiles.indexOf(k) >= 0;
      });
      // 有覆盖但还没解好才需要过渡；无覆盖时即使 pend 非空（404 瓦片会一直留在 pend）
      // 也不算"加载中"，否则判断恒真、永远走概览 -> 网格无法消除。
      var loading = hasCoverage && (busy > 0 || pend.length > 0);
      if (z < 9 || hasCoverage || loading) {
        renderOverview(overviewIntervalForZoom(z), view2.pad(1.2));
      } else {
        // 无精细数据且高缩放：清空概览，避免误导性的交叉网格。
        if (!S._noFineWarned) {
          S._noFineWarned = true;
          toast('该区域无精细等高线数据（精简版仅含南京周边），缩小查看全国概览', 'warn');
        }
      }
    }
    glFlush();
    // v28 信息缺失修复：renderFineTile 内部发现渐进解码未完会把 S.fineRendered
    // 置空并排下一帧；这里不能无条件覆盖回去，否则缓存被锁死、解码停在中途，
    // 表现为「放大后等高线很少/看不到，反复缩放才逐渐显示」。有瓦片仍在解码时
    // 保留 null，让下一帧继续补齐层级。
    var stillDecoding = loaded.some(function (k) {
      return window.FINE_TILES[k] && window.FINE_TILES[k]._decodePending;
    });
    if (!stillDecoding) S.fineRendered = { sig: fSig, b: skipB };
  }
  // 缩放/拖拽会连续触发多个事件，合并成一次重绘，避免排队多次全量重建
  var fineTimer = null;
  function scheduleFineUpdate(delay) {
    if (fineTimer) clearTimeout(fineTimer);
    fineTimer = setTimeout(function () { fineTimer = null; updateFineTiles(); }, delay || 90);
  }
  // 视图稳定后统一更新标注、通道标记与等高线，避免每个事件各跑一遍
  var viewTimer = null;
  function scheduleViewUpdate() {
    if (viewTimer) clearTimeout(viewTimer);
    viewTimer = setTimeout(function () {
      viewTimer = null;
      drawPlaces(); refreshCrossings(); updateFineTiles();
    }, 90);
  }
  // 注：旧版 500m 粗包（china_contours.js / china_gcj_contours.js）已停用。
  // 低缩放现在用与精细瓦片同源的 20m 概览，避免「全国包写 20m 却画 500m」。
  function initFineLayer() {
    if (S.fineTileLayer) return;
    window.__map=map;
    glInit();
    S.fineTileLayer = L.layerGroup().addTo(map);
    updateFineTiles();
  }
  function clearFineLayer() {
    if (S.fineTileLayer) { S.fineTileLayer.clearLayers(); }
    glClear();
    S.fineTiles = {}; S.fineLoaded = {}; S.ovRendered = null; S.fineRendered = null;
  }
  function destroyFineLayer() {
    if (S.fineTileLayer && map.hasLayer(S.fineTileLayer)) map.removeLayer(S.fineTileLayer);
    glClear();
    S.fineTileLayer = null; S.fineTiles = {}; S.fineLoaded = {};
    S.ovRendered = null; S.fineRendered = null;
  }

  function styleFor(feature) {
    var lv = feature.properties.level || 0;
    var data = window.CONTOUR_DATA && window.CONTOUR_DATA[contourVar()];
    var interval = (data && data.metadata && data.metadata.interval_m) || 20;
    // 标准地形图：计曲线（每 5 条首曲线 = 5×等高距）加粗，首曲线细
    if (S.contourStyle === 'standard') {
      var isIndex = Math.abs(lv % (interval * 5)) < 1e-6;
      return {
        color: isIndex ? 'rgba(122,74,42,' + S.opacity.toFixed(2) + ')' : 'rgba(150,104,66,' + (S.opacity * 0.85).toFixed(2) + ')',
        weight: isIndex ? (S.mode === 'overlay' ? 1.8 : 1.5) : (S.mode === 'overlay' ? 1.0 : 0.8),
        opacity: S.opacity, fill: false, interactive: false
      };
    }
    // 彩色分层设色
    return {
      color: S.colorize ? levelColor(lv, S.opacity) : 'rgba(64,84,72,' + S.opacity.toFixed(2) + ')',
      weight: S.mode === 'overlay' ? 1.6 : 1.3, opacity: S.opacity, fill: false, interactive: false
    };
  }

  /* ---------- 高程标注 ---------- */
  function buildLabels(data) {
    if (S.labelLayer && map.hasLayer(S.labelLayer)) map.removeLayer(S.labelLayer);
    S.labelLayer = L.layerGroup();
    var marks = [];
    var features = data.features || [];
    var stride = features.length > 200 ? Math.ceil(features.length / 120) : 1;
    for (var i = 0; i < features.length; i += stride) {
      var f = features[i];
      var lv = f.properties && f.properties.level;
      var lines = f.geometry && f.geometry.coordinates || [];
      // 找最长的一条线，取中点
      var best = null, bestLen = 0;
      for (var j = 0; j < lines.length; j++) {
        var line = lines[j];
        if (line.length < 2) continue;
        var len = 0;
        for (var k = 1; k < line.length; k++) len += Math.abs(line[k][0]-line[k-1][0]) + Math.abs(line[k][1]-line[k-1][1]);
        if (len > bestLen) { bestLen = len; best = line; }
      }
      if (best && lv != null) {
        var p = best[Math.floor(best.length/2)];
        if (p) marks.push({ lat: p[1], lng: p[0], level: lv });
      }
    }
    S.labelMarks = marks;
    if (S.showLabel && map.getZoom() >= 10) addLabelsToMap();
  }
  // 文字标注专用 pane：z=610，高于 WebGL 等高线画布(z=450)与高德瓦片，
  // 保证地名/山峰/省名/高程数字永不被密集等高线淹没。
  function labelPane() {
    var p = map.getPane('atlasLabels');
    if (!p) {
      p = map.createPane('atlasLabels');
      p.style.zIndex = '610';
      p.style.pointerEvents = 'none';
    }
    return p;
  }
  function addLabelsToMap() {
    if (!S.labelLayer || !S.labelMarks) return;
    S.labelLayer.clearLayers();
    var bounds = map.getBounds();
    S.labelMarks.forEach(function (m) {
      if (!bounds.contains([m.lat, m.lng])) return;
      var icon = L.divIcon({
        className: 'elev-label',
        html: '<span>' + m.level + 'm</span>',
        iconSize: [40, 14], iconAnchor: [20, 7]
      });
      L.marker([m.lat, m.lng], { icon: icon, interactive: false, pane: 'atlasLabels' }).addTo(S.labelLayer);
    });
    if (!map.hasLayer(S.labelLayer)) S.labelLayer.addTo(map);
  }
  /* ---------- v24：省级行政区 + 盆地/沙漠/湖泊/河流/山脉 分级标注 ---------- */
  /* ---------- v30 透明高程底色：一眼分辨高低，不改等高线几何 ----------
     在等高线图层下方叠一张 2D 画布，按屏幕网格采样本地 DEM，
     用同一套 levelRgb 色阶填极淡色块（默认 14% 不透明度）。
     只重画屏幕网格，不增加 Leaflet 矢量对象，缩放/平移开销可控。 */
  // v31：预生成栅格替代实时 DEM 采样，打开后一次读取 2.2MB 二进制，不再占用测高/导航 worker。
  function loadTintGrid() {
    if (S.tintGrid) return Promise.resolve(S.tintGrid);
    if (S.tintGridLoading) return S.tintGridLoading;
    if (!window.TINT_META) return Promise.resolve(null);
    // v32：file:// 下 fetch 二进制必失败，改走 script 注入的 base64 全局变量。
    var srcs, toArrays;
    if (IS_FILE) {
      srcs = Promise.all([
        loadScript('data/tint_grid.js'), loadScript('data/tint_rel.js')
      ]).then(function () {
        return [b64ToBytes(window.TINT_GRID_B64).buffer, b64ToBytes(window.TINT_REL_B64).buffer];
      });
    } else {
      srcs = Promise.all([
        fetch('data/tint_grid.bin').then(function (r) { if (!r.ok) throw new Error('http ' + r.status); return r.arrayBuffer(); }),
        fetch('data/tint_rel.bin').then(function (r) { if (!r.ok) throw new Error('http ' + r.status); return r.arrayBuffer(); })
      ]);
    }
    S.tintGridLoading = srcs.then(function (bins) {
      S.tintGrid = new Int16Array(bins[0]);
      S.tintRel = new Int16Array(bins[1]);
      return S.tintGrid;
    }).catch(function () { return null; }).then(function (v) {
      S.tintGridLoading = null;
      return v;
    });
    return S.tintGridLoading;
  }
  function tintElevAt(lng, lat) {
    var m = window.TINT_META, g = S.tintGrid;
    if (!m || !g) return null;
    var i = Math.round((lng - m.minLng) / m.step), j = Math.round((m.maxLat - lat) / m.step);
    if (i < 0 || j < 0 || i >= m.cols || j >= m.rows) return null;
    var v = g[j * m.cols + i];
    return (v === m.sentinel || !isFinite(v)) ? null : v;
  }
  function tintRelAt(lng, lat) {
    var m = window.TINT_META, r = S.tintRel;
    if (!m || !r) return 0;
    var i = Math.round((lng - m.minLng) / m.step), j = Math.round((m.maxLat - lat) / m.step);
    if (i < 0 || j < 0 || i >= m.cols || j >= m.rows) return 0;
    var v = r[j * m.cols + i];
    return (v === m.sentinel || !isFinite(v)) ? 0 : v;
  }
  function initTintLayer() {
    if (S.tintCanvas || !map) return;
    var c = document.createElement('canvas');
    c.className = 'elev-tint-canvas';
    c.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;' +
      'pointer-events:none;z-index:440;display:none;';
    map.getContainer().appendChild(c);
    S.tintCanvas = c;
    loadTintGrid().then(scheduleTint);
    scheduleTint();
  }
  function scheduleTint() {
    if (!S.tintCanvas || S.tintScheduled) return;
    S.tintScheduled = true;
    requestAnimationFrame(function () { S.tintScheduled = false; drawElevTint(); });
  }
  function displayToWgs(lat, lng) {
    if (!isGcj()) return [lat, lng];
    var w = gcj2wgs(lng, lat);
    return [w[1], w[0]];
  }
  function drawElevTint() {
    var c = S.tintCanvas;
    if (!c || !map) return;
    var host = map.getContainer(), w = host.clientWidth, h = host.clientHeight;
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    var ctx = c.getContext('2d');
    ctx.clearRect(0, 0, w, h);
    if (!S.showTint || S.mode === 'normal' || !S.colorize || S.contourStyle !== 'color') {
      c.style.display = 'none';
      return;
    }
    c.style.display = 'block';
    // 低分辨率离屏采样 + 平滑放大：避免 38px 方块感，仍是极淡底色。
    var step = 24, ow = Math.max(1, Math.ceil(w / step)), oh = Math.max(1, Math.ceil(h / step));
    if (!S.tintOff || S.tintOff.width !== ow || S.tintOff.height !== oh) {
      S.tintOff = document.createElement('canvas');
      S.tintOff.width = ow; S.tintOff.height = oh;
    }
    var octx = S.tintOff.getContext('2d');
    octx.clearRect(0, 0, ow, oh);
    var painted = 0;
    for (var iy = 0; iy < oh; iy++) {
      for (var ix = 0; ix < ow; ix++) {
        var ll = map.containerPointToLatLng([(ix + 0.5) * step, (iy + 0.5) * step]);
        var wgs = displayToWgs(ll.lat, ll.lng);
        var e = tintElevAt(wgs[1], wgs[0]);
        if (e == null) continue;
        var col = levelRgb(e).slice(), rel = tintRelAt(wgs[1], wgs[0]);
        var k = Math.min(1, Math.abs(rel) / 700);
        if (rel > 0) {
          // 平地里的高山：向亮黄混合，形成可辨的“凸起”
          var mix = Math.min(1, k * 0.62), hi = [255, 238, 170];
          col[0] += (hi[0] - col[0]) * mix; col[1] += (hi[1] - col[1]) * mix; col[2] += (hi[2] - col[2]) * mix;
        } else if (rel < 0) {
          // 高原里的洼地：向深蓝混合，形成可辨的“下凹”
          var mix = Math.min(1, k * 0.62), lo = [40, 72, 142];
          col[0] += (lo[0] - col[0]) * mix; col[1] += (lo[1] - col[1]) * mix; col[2] += (lo[2] - col[2]) * mix;
        }
        var alpha = Math.min(0.48, S.tintOpacity + k * 0.14);
        octx.fillStyle = 'rgba(' + Math.round(col[0]) + ',' + Math.round(col[1]) + ',' + Math.round(col[2]) + ',' + alpha.toFixed(3) + ')';
        octx.fillRect(ix, iy, 1, 1);
        painted++;
      }
    }
    ctx.imageSmoothingEnabled = true;
    if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(S.tintOff, 0, 0, ow, oh, 0, 0, w, h);
    window.__tintCells = painted;
  }
  // v30：地貌注记补充平均海拔——只给盆地/高原/沙漠加注记，不改等高线几何。
  // 采样用导航 DEM（4° 瓦片、z11 ~65m 格网），按类型取 3×3 代表点，
  // 得到平均海拔与相对起伏；瓦片按需异步加载，到位后自动重画。
  var GEO_ELEV_CACHE = {}, GEO_ELEV_PENDING = {};
  function geoElevType(k) { return k === 'basin' || k === 'plateau' || k === 'desert'; }
  function geoRadius(g) { return g.k === 'plateau' ? 0.8 : 0.6; }
  function geoDemReady(g) {
    var r = geoRadius(g), missing = [];
    for (var dy = -1; dy <= 1; dy++) for (var dx = -1; dx <= 1; dx++) {
      var key = navTileKey(g.lng + dx * r, g.lat + dy * r);
      if (!NAV_DEM[key]) missing.push(key);
    }
    if (!missing.length) return true;
    missing.forEach(function (key) {
      if (GEO_ELEV_PENDING[key]) return;
      GEO_ELEV_PENDING[key] = true;
      ensureDemTile(key).catch(function () {}).then(function () {
        delete GEO_ELEV_PENDING[key];
        updateGeoNames();
      });
    });
    return false;
  }
  function geoElevInfo(g) {
    if (GEO_ELEV_CACHE[g.n]) return GEO_ELEV_CACHE[g.n];
    var r = geoRadius(g), vals = [];
    for (var dy = -1; dy <= 1; dy++) for (var dx = -1; dx <= 1; dx++) {
      var e = elevAt(g.lng + dx * r, g.lat + dy * r);
      if (e != null && isFinite(e)) vals.push(e);
    }
    if (vals.length < 4) return null;
    var sum = 0, min = Infinity, max = -Infinity;
    for (var i = 0; i < vals.length; i++) {
      sum += vals[i];
      if (vals[i] < min) min = vals[i];
      if (vals[i] > max) max = vals[i];
    }
    var info = { avg: Math.round(sum / vals.length), relief: Math.round(max - min) };
    GEO_ELEV_CACHE[g.n] = info;
    return info;
  }
  function updateGeoNames() {
    if (!map) return;
    if (!S.geoLayer) { S.geoLayer = L.layerGroup(); }
    S.geoLayer.clearLayers();
    var minZ = window.GEO_NAME_MINZ || {};
    var z = map.getZoom();
    if (!S.showPlace || S.mode === 'normal' || z < 4) {
      if (map.hasLayer(S.geoLayer)) map.removeLayer(S.geoLayer);
      return;
    }
    var bounds = map.getBounds();
    var elevCount = 0;
    (window.GEO_NAMES || []).forEach(function (g) {
      if (z < (minZ[g.k] || 4)) return;
      var p = toDisplay(g.lat, g.lng);
      if (!bounds.contains(p)) return;
      var extra = '';
      if (geoElevType(g.k) && geoDemReady(g)) {
        var ei = geoElevInfo(g);
        if (ei) {
          var rel = ei.relief >= 1000 ? '起伏大' : (ei.relief >= 300 ? '起伏明显' : '地势平缓');
          extra = '<small>平均海拔 ' + ei.avg + 'm · ' + rel + '</small>';
          elevCount++;
        }
      }
      var icon = L.divIcon({
        className: 'geo-label geo-' + g.k,
        html: '<span>' + g.n + extra + '</span>',
        iconSize: [0, 0], iconAnchor: [0, 0]
      });
      L.marker(p, { icon: icon, interactive: false, pane: 'atlasLabels' }).addTo(S.geoLayer);
    });
    window.__geoElevLabels = elevCount;
    if (!map.hasLayer(S.geoLayer)) S.geoLayer.addTo(map);
  }
  function updateLabels() {
    if (!S.labelLayer) return;
    if (S.showLabel && map.getZoom() >= 10) addLabelsToMap();
    else if (map.hasLayer(S.labelLayer)) map.removeLayer(S.labelLayer);
  }

  /* ---------- 地名 / 山峰标注 ---------- */
  function buildPlaces() {
    if (S.placeLayer && map.hasLayer(S.placeLayer)) map.removeLayer(S.placeLayer);
    S.placeLayer = L.layerGroup();
    S.placeMarks = [];
    (window.PEAK_DATA || []).forEach(function (p) {
      S.placeMarks.push({ lat: p.lat, lng: p.lng, text: p.n, elev: p.e, type: 'peak' });
    });
    Object.keys(window.CITY_DATA || {}).forEach(function (n) {
      var c = window.CITY_DATA[n];
      S.placeMarks.push({ lat: c.lat, lng: c.lng, text: n, elev: null, type: 'city' });
    });
    labelPane();     // 确保高层标注 pane 已创建
    drawPlaces();
    updateGeoNames();
  }
  function drawPlaces() {
    if (!S.placeLayer || !S.placeMarks) return;
    S.placeLayer.clearLayers();
    var z = map.getZoom();
    if (!S.showPlace || S.mode === 'normal' || z < 6) {
      if (map.hasLayer(S.placeLayer)) map.removeLayer(S.placeLayer);
      return;
    }
    var bounds = map.getBounds();
    S.placeMarks.forEach(function (m) {
      if (!bounds.contains([m.lat, m.lng])) return;
      if (m.type === 'city' && z < 8) return;
      var txt = m.type === 'peak' ? (m.text + ' ' + m.elev + 'm') : m.text;
      var cls = m.type === 'peak' ? 'place-label peak-label' : 'place-label city-label';
      var icon = L.divIcon({ className: cls, html: '<span>' + txt + '</span>', iconSize: [0, 0], iconAnchor: [0, 0] });
      var disp = toDisplay(m.lat, m.lng);
      L.marker(disp, { icon: icon, interactive: false, pane: 'atlasLabels' }).addTo(S.placeLayer);
    });
    if (!map.hasLayer(S.placeLayer)) S.placeLayer.addTo(map);
  }
  function updateLegend() {
    var el = $('elevLegend');
    if (!el) return;
    var bar = el.querySelector('.el-bar'), scale = el.querySelector('.el-scale'), title = el.querySelector('.el-title');
    if (S.contourStyle === 'standard') {
      el.style.display = (S.mode === 'normal') ? 'none' : 'block';
      if (title) title.textContent = '等高线（标准地形图）';
      if (bar) bar.style.background = 'linear-gradient(90deg,#966842 0%,#966842 48%,#7a4a2a 48%,#7a4a2a 100%)';
      if (scale) scale.innerHTML = '<span>首曲线（细）</span><span>计曲线（粗）</span>';
    } else {
      el.style.display = (S.mode === 'normal' || !S.colorize) ? 'none' : 'block';
      if (title) title.textContent = '海拔高程';
      // v30：图例由 LEVEL_PALETTE 自动生成 10 档，保证第一段 0-200m 有色、段内同色，
      // 且色值与等高线/WebGL 完全一致。阈值与 levelRgb 一一对应。
      var thresholds = [0, 200, 500, 1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000];
      if (bar) {
        var stops = [];
        for (var li = 0; li < 10; li++) {
          var a = (thresholds[li] / 8000 * 100).toFixed(3), b = (thresholds[li + 1] / 8000 * 100).toFixed(3);
          stops.push(LEGEND_HEX[li] + ' ' + a + '%,' + LEGEND_HEX[li] + ' ' + b + '%');
        }
        bar.style.background = 'linear-gradient(90deg,' + stops.join(',') + ')';
      }
      if (scale) scale.innerHTML = '<span>0</span><span>200m</span><span>500m</span><span>1k</span><span>2k</span><span>3k</span><span>4k</span><span>5k</span><span>6k</span><span>7k</span><span>8k+</span>';
    }
  }

  function jumpToCity(name) {
    var c = window.CITY_DATA[name];
    if (!c) { toast('未找到城市：' + name, 'warn'); return; }
    S.city = name;
    map.flyTo([c.lat, c.lng], Math.max(map.getZoom(), 11), { duration: 0.9 });
    $('topCity').textContent = name;
    $('currentCity').textContent = name + '（手动选择）';
    $('cityHint').textContent = '中心点 ' + c.lat.toFixed(2) + '°N, ' + c.lng.toFixed(2) + '°E';
  }

  /* ---------- 实时定位 ---------- */
  function gpsIcon() {
    return L.divIcon({
      className: '',
      html: '<div style="position:relative;width:40px;height:40px">' +
        '<div style="position:absolute;left:9px;top:9px;width:22px;height:22px;border-radius:50%;background:#fff;border:3px solid #0e9f8a;box-shadow:0 2px 8px rgba(0,0,0,.3)"></div>' +
        '<svg id="gpsArrow" width="40" height="40" viewBox="0 0 40 40" style="position:absolute;inset:0">' +
        '<path d="M20 2 L25 19 L20 15 L15 19 Z" fill="#10243a" stroke="#fff" stroke-width="1.6" transform="rotate(0 20 20)"/></svg></div>',
      iconSize: [40, 40], iconAnchor: [20, 20]
    });
  }
  function updateGpsPosition(raw) {
    // raw = [lat, lon] WGS84；显示为当前坐标系
    var ll = toDisplay(raw[0], raw[1]);
    if (!S.gpsMarker) S.gpsMarker = L.marker(ll, { icon: gpsIcon(), zIndexOffset: 1000 }).addTo(map);
    else S.gpsMarker.setLatLng(ll);
    if (S.showAcc) {
      if (!S.accCircle) {
        S.accCircle = L.circle(ll, { radius: 30, color: '#0e9f8a', weight: 1, fillColor: '#0e9f8a', fillOpacity: 0.09, interactive: false }).addTo(map);
      } else S.accCircle.setLatLng(ll);
    }
    if (S.follow) map.panTo(ll, { animate: true, duration: 0.5 });
  }
  function onPosition(pos) {
    var c = pos.coords;
    S.lastPos = [c.latitude, c.longitude];
    $('locStatus').textContent = S.online ? '定位中 · 实时' : '定位中 · 离线GPS';
    $('locSubtitle').textContent = S.online ? '连续跟踪已开启' : '离线定位（设备 GPS）';
    // 显示的坐标按当前底图坐标系
    var disp = toDisplay(c.latitude, c.longitude);
    $('dLat').textContent = formatCoord(disp[0], true);
    $('dLng').textContent = formatCoord(disp[1], false);
    $('dAcc').textContent = c.accuracy ? '±' + c.accuracy.toFixed(0) + ' m' : '—';
    $('dSpd').textContent = c.speed != null ? (c.speed*3.6).toFixed(1) + ' km/h' : '—';
    $('dAlt').textContent = c.altitude != null ? c.altitude.toFixed(1) + ' m' : '—';
    $('dTime').textContent = new Date(pos.timestamp).toLocaleTimeString('zh-CN', { hour12: false });
    updateGpsPosition(S.lastPos);
    if (c.heading != null && !isNaN(c.heading)) {
      var arrow = $('gpsArrow');
      if (arrow) arrow.querySelector('path').setAttribute('transform', 'rotate(' + c.heading.toFixed(0) + ' 20 20)');
    }
    if (S.accCircle && c.accuracy) S.accCircle.setRadius(c.accuracy || 20);
    var near = nearestCity(c.latitude, c.longitude);
    if (near.name !== S.city) {
      S.city = near.name;
      $('topCity').textContent = near.name;
      $('currentCity').textContent = near.dist < 150 ? near.name : '近 ' + near.name + '（' + near.dist.toFixed(0) + ' km）';
      $('cityHint').textContent = '距城市中心约 ' + near.dist.toFixed(1) + ' km';
    }
  }
  function onPositionError(err) {
    var msg = err.code === 1 ? '定位权限被拒绝，请在系统设置中允许位置访问'
      : err.code === 2 ? '暂无法获取位置信息' : '定位超时，请重试';
    $('locStatus').textContent = '定位不可用';
    $('locSubtitle').textContent = msg;
    toast(msg, 'warn');
    stopLocate();
  }
  function startLocate() {
    if (!navigator.geolocation) { toast('当前环境不支持定位', 'warn'); return; }
    if (S.watchId != null) return;
    $('locStatus').textContent = '正在定位…';
    $('locSubtitle').textContent = '请允许访问设备位置';
    S.watchId = navigator.geolocation.watchPosition(onPosition, onPositionError, {
      enableHighAccuracy: true, maximumAge: 2000, timeout: 15000
    });
    $('btnLocate').textContent = '停止实时定位';
  }
  function stopLocate() {
    if (S.watchId != null) { navigator.geolocation.clearWatch(S.watchId); S.watchId = null; }
    $('btnLocate').textContent = '开启实时定位';
  }

  /* ---------- 网络状态 ---------- */
  function updateNet() {
    S.online = navigator.onLine !== false;
    $('netBadge').classList.toggle('offline', !S.online);
    $('netBadge').querySelector('span').textContent = S.online ? '在线' : '离线';
    $('stNet').textContent = S.online ? '在线 · 底图可加载' : '离线 · 本地数据可用';
    $('obTitle').textContent = S.online ? '在线 · 离线就绪' : '离线模式运行中';
    $('obSub').textContent = S.online ? '等高线与定位均可离线使用' : '等高线 / 定位本地运行，底图走缓存';
    if (!S.online && S.autoOffline && S.mode !== 'contour') {
      S.mode = 'contour'; applyMode();
      toast('已断网，自动切换到离线等高线模式', 'warn');
    }
  }

  function exportGeojson() {
    var varName = contourVar();
    var data = window.CONTOUR_DATA && window.CONTOUR_DATA[varName];
    if (!data) { toast('当前数据不可用', 'warn'); return; }
    var blob = new Blob([JSON.stringify(data)], { type: 'application/geo+json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = varName + '_contours.geojson';
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
    toast('已导出当前等高线 GeoJSON', 'ok');
  }

  async function updateCacheStats() {
    var count = 0, bytes = 0;
    if ('caches' in window) {
      try { var cache = await caches.open(BASE_CACHE); count = (await cache.keys()).length; } catch (e) { count = 0; }
    }
    if (navigator.storage && navigator.storage.estimate) {
      try { var est = await navigator.storage.estimate(); bytes = est.usage || 0; } catch (e) { bytes = 0; }
    }
    function human(b) {
      if (!b) return '0 B';
      if (b < 1048576) return (b/1024).toFixed(1) + ' KB';
      if (b < 1073741824) return (b/1048576).toFixed(1) + ' MB';
      return (b/1073741824).toFixed(2) + ' GB';
    }
    $('cacheSize').textContent = human(bytes);
    $('cacheMeta').textContent = '高德底图缓存 ' + count + ' 瓦片 · 等高线/河流数据已内置';
  }

  /* ---------- UI ---------- */
  function bindUI() {
    // 侧栏里的开关/单选获得焦点时，浏览器会自作主张把整个面板滚到该控件，
    // 用户表现为「一点设置就跳到底」。这里在 focus 后恢复原滚动位置。
    var panelScroller = document.querySelector('.panel-scroll');
    if (panelScroller) {
      panelScroller.addEventListener('focusin', function (e) {
        var t = e.target, type = (t && t.type) || '';
        if (type !== 'checkbox' && type !== 'radio' && type !== 'range') return;
        var top = panelScroller.scrollTop;
        setTimeout(function () {
          if (panelScroller.scrollTop !== top) panelScroller.scrollTop = top;
          if (type !== 'range' && t.blur) t.blur();
        }, 0);
      }, true);
    }
    document.querySelectorAll('.nav-tab').forEach(function (tab) {
      tab.addEventListener('click', function () {
        document.querySelectorAll('.nav-tab').forEach(function (t) { t.classList.remove('active'); });
        document.querySelectorAll('.panel').forEach(function (p) { p.classList.remove('active'); });
        tab.classList.add('active');
        $('panel-' + tab.dataset.tab).classList.add('active');
      });
    });
    $('menuBtn').addEventListener('click', function () { $('sidebar').classList.add('open'); });
    $('sidebarClose').addEventListener('click', function () { $('sidebar').classList.remove('open'); });

    document.querySelectorAll('input[name="mode"]').forEach(function (input) {
      input.addEventListener('change', function () { S.mode = this.value; applyMode(); });
    });
    document.querySelectorAll('input[name="basesrc"]').forEach(function (input) {
      input.addEventListener('change', function () {
        S.baseSrc = this.value;
        localStorage.setItem(SRC_STORE, S.baseSrc);
        // v24：选了在线底图类型（矢量/卫星）却仍处于纯等高线模式时，自动切到
        // “等高线 + 高德”叠加模式，否则底图根本不加载（用户看到选了卫星却没图）。
        if (S.mode === 'contour') {
          S.mode = 'overlay';
          var mo = document.querySelector('input[name="mode"][value="overlay"]');
          if (mo) mo.checked = true;
        }
        applyMode();
      });
    });
    document.querySelectorAll('.dl-card[data-data]').forEach(function (card) {
      card.addEventListener('click', function () { loadContourData(card.dataset.data, false, true); });
    });
    $('optContour').addEventListener('change', function () {
      if (!S.contourLayer) return;
      if (this.checked && S.mode !== 'normal' && !map.hasLayer(S.contourLayer)) S.contourLayer.addTo(map);
      else if (!this.checked && map.hasLayer(S.contourLayer)) map.removeLayer(S.contourLayer);
    });
    if ($('optTerrain')) $('optTerrain').addEventListener('change', function () {
      S.showTerrain = this.checked;
      if (!S.terrainLayer) return;
      if (this.checked) { if (!map.hasLayer(S.terrainLayer)) S.terrainLayer.addTo(map); }
      else if (map.hasLayer(S.terrainLayer)) map.removeLayer(S.terrainLayer);
      refreshCrossings();
    });
    // 全国范围地形要素：v22 起默认开启，仍允许手动关闭并记住选择。
    if ($('optTerrainNation')) {
      $('optTerrainNation').checked = S.showTerrainNation;
      $('optTerrainNation').addEventListener('change', function () {
        // 切换后浏览器会把获得焦点的开关滚入视野，导致侧栏突然跳到最底。
        // 记录并恢复滚动位置，保持用户当前浏览位置不变。
        var scroller = document.querySelector('.panel-scroll');
        var keepTop = scroller ? scroller.scrollTop : 0;
        S.showTerrainNation = this.checked;
        localStorage.setItem(NATION_STORE, this.checked ? '1' : '0');
        loadTerrainData(true);
        toast(this.checked ? '全国地形要素已开启，正在加载…' : '全国地形要素已关闭', 'ok');
        if (scroller) {
          scroller.scrollTop = keepTop;
          this.blur();
        }
      });
    }
    $('optLabel').addEventListener('change', function () {
      S.showLabel = this.checked;
      updateLabels();
    });
    if ($('optPlace')) $('optPlace').addEventListener('change', function () {
      S.showPlace = this.checked;
      drawPlaces();
    });
    if ($('optColor')) $('optColor').checked = S.colorize;
    $('optColor').addEventListener('change', function () {
      // 勾选=彩色分层设色（v22 默认）；取消=标准棕褐计曲线
      S.colorize = this.checked;
      S.contourStyle = this.checked ? 'color' : 'standard';
      try { localStorage.setItem(COLOR_STORE, this.checked ? '1' : '0'); } catch (e) {}
      updateLegend();
      scheduleTint();
      loadContourData(S.dataKey, true);
    });
    if ($('optTint')) {
      $('optTint').checked = S.showTint;
      $('optTint').addEventListener('change', function () {
        S.showTint = this.checked;
        scheduleTint();
      });
    }
    if ($('tintOpacityRange')) {
      $('tintOpacityRange').value = Math.round(S.tintOpacity * 100);
      if ($('tintOpacityVal')) $('tintOpacityVal').textContent = Math.round(S.tintOpacity * 100) + '%';
      $('tintOpacityRange').addEventListener('input', function () {
        S.tintOpacity = Math.max(0.08, Math.min(0.5, Number(this.value) / 100));
        if ($('tintOpacityVal')) $('tintOpacityVal').textContent = this.value + '%';
        scheduleTint();
      });
    }
    if ($('satOpacityRange')) {
      $('satOpacityRange').value = Math.round(S.satOpacity * 100);
      if ($('satOpacityVal')) $('satOpacityVal').textContent = Math.round(S.satOpacity * 100) + '%';
      $('satOpacityRange').addEventListener('input', function () {
        S.satOpacity = parseInt(this.value, 10) / 100;
        if ($('satOpacityVal')) $('satOpacityVal').textContent = this.value + '%';
        if (S.baseLayer && S.baseSrc === 'amap_sat') S.baseLayer.setOpacity(S.satOpacity);
      });
    }
    $('opacityRange').addEventListener('input', function () {
      S.opacity = parseInt(this.value, 10)/100;
      $('opacityVal').textContent = this.value + '%';
      setContourOpacity();
    });

    $('btnLocate').addEventListener('click', function () { if (S.watchId != null) stopLocate(); else startLocate(); });
    function flyToMe() {
      if (S.lastPos) { var ll = toDisplay(S.lastPos[0], S.lastPos[1]); map.flyTo(ll, Math.max(map.getZoom(), 13), { duration: 0.7 }); }
      else startLocate();
    }
    $('btnLocateMap').addEventListener('click', flyToMe);
    $('btnRecenter').addEventListener('click', flyToMe);
    $('btnFollow').addEventListener('click', function () {
      S.follow = !S.follow; this.classList.toggle('active', S.follow);
      toast(S.follow ? '地图跟随已开启' : '地图跟随已关闭');
    });
    $('btnFollow').classList.add('active');
    $('optFollow').addEventListener('change', function () { S.follow = this.checked; $('btnFollow').classList.toggle('active', S.follow); });
    $('optAccuracy').addEventListener('change', function () {
      S.showAcc = this.checked;
      if (S.accCircle) { if (S.showAcc) { if (!map.hasLayer(S.accCircle)) S.accCircle.addTo(map); } else if (map.hasLayer(S.accCircle)) map.removeLayer(S.accCircle); }
    });
    $('optAutoOffline').addEventListener('change', function () { S.autoOffline = this.checked; });
    if ($('optDMS')) $('optDMS').addEventListener('change', function () {
      S.dms = this.checked;
      $('coordFmtHint') && ($('coordFmtHint').textContent = this.checked ? '度分秒' : '十进制度');
    });

    $('btnZoomIn').addEventListener('click', function () { map.zoomIn(); });
    $('btnZoomOut').addEventListener('click', function () { map.zoomOut(); });
    $('btnQuickMode').addEventListener('click', function () {
      var order = ['contour', 'normal', 'overlay'];
      var next = order[(order.indexOf(S.mode)+1) % order.length];
      var input = document.querySelector('input[name="mode"][value="' + next + '"]');
      if (input) { input.checked = true; input.dispatchEvent(new Event('change')); }
    });
    $('btnExportGeojson').addEventListener('click', exportGeojson);

    $('btnClearCache').addEventListener('click', function () {
      if (!confirm('确定清空在线底图缓存？等高线本地数据不受影响。')) return;
      if ('caches' in window) caches.delete(BASE_CACHE).then(function () { toast('底图缓存已清空', 'ok'); updateCacheStats(); });
      else toast('当前环境不支持缓存操作', 'warn');
    });

    var list = $('cityList');
    Object.keys(window.CITY_DATA).sort().forEach(function (n) {
      var o = document.createElement('option'); o.value = n; list.appendChild(o);
    });
    function doSearch() {
      var v = $('citySearch').value.trim();
      if (v) { jumpToCity(v); $('citySearch').value = ''; }
    }
    $('btnSearchGo').addEventListener('click', doSearch);
    $('citySearch').addEventListener('keydown', function (e) { if (e.key === 'Enter') doSearch(); });

    window.addEventListener('online', function () { updateNet(); toast('网络已恢复'); });
    window.addEventListener('offline', function () { updateNet(); toast('已离线，等高线与定位仍可用', 'warn'); });

    // ---- 导航 ----
    document.querySelectorAll('input[name="pace"]').forEach(function (input) {
      input.addEventListener('change', function () {
        S.routePace = this.value;
        document.querySelectorAll('#paceList .base-item').forEach(function (it) {
          it.classList.toggle('selected', it.querySelector('input').value === S.routePace);
        });
      });
    });
    $('btnPickStart').addEventListener('click', function () {
      S.navPick = 'start'; this.classList.add('active'); $('btnPickEnd').classList.remove('active');
      toast('请在地图上点击选择起点');
    });
    $('btnPickEnd').addEventListener('click', function () {
      S.navPick = 'end'; this.classList.add('active'); $('btnPickStart').classList.remove('active');
      toast('请在地图上点击选择终点');
    });
    $('btnRoute').addEventListener('click', planRoute);
    $('btnRouteClear').addEventListener('click', clearRoute);
    // 城市输入框回车填起点/终点
    function nameToPoint(v) {
      var c = window.CITY_DATA[v.trim()];
      return c ? [c.lat, c.lng] : null;
    }
    $('navStartName').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { var p = nameToPoint(this.value); if (p) { setNavPoint('start', p, this.value); } else toast('未找到该城市', 'warn'); }
    });
    $('navEndName').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { var p = nameToPoint(this.value); if (p) { setNavPoint('end', p, this.value); } else toast('未找到该城市', 'warn'); }
    });
  }

  function setNavPoint(which, ll, name) {
    S[which === 'start' ? 'navStart' : 'navEnd'] = { lat: ll[0], lng: ll[1], name: name || '' };
    var label = which === 'start' ? 'navStartCoord' : 'navEndCoord';
    $(label).textContent = ll[0].toFixed(5) + '°N, ' + ll[1].toFixed(5) + '°E';
    var anchor = S.routeAnchors && S.routeAnchors[which];
    if (anchor && map.hasLayer(anchor)) map.removeLayer(anchor);
    var icon = L.divIcon({ className: 'nav-anchor ' + (which === 'start' ? 'na-start' : 'na-end'),
      html: '<span>' + (which === 'start' ? '起' : '终') + '</span>', iconSize: [24, 24], iconAnchor: [12, 12] });
    S.routeAnchors = S.routeAnchors || {};
    S.routeAnchors[which] = L.marker([ll[0], ll[1]], { icon: icon, zIndexOffset: 1100 }).addTo(map);
    S.navPick = null;
    $('btnPickStart').classList.remove('active'); $('btnPickEnd').classList.remove('active');
  }

  function clearRoute() {
    if (S.routeLayer && map.hasLayer(S.routeLayer)) map.removeLayer(S.routeLayer);
    // v32.1：清除路线时一并移除驾车对照路线（原先只在这里清，点×误清已改）
    if (S.driveRouteLayer && map.hasLayer(S.driveRouteLayer)) map.removeLayer(S.driveRouteLayer);
    S.driveRouteLayer = null;
    if (S.routeGateLayer && map.hasLayer(S.routeGateLayer)) map.removeLayer(S.routeGateLayer);
    S.routeGateLayer = null; S.routeGates = []; S.lastPath = null;
    var gb = $('routeGates'); if (gb) gb.innerHTML = '<div class="gate-empty">路线规划后自动分析…</div>';
    S.routeLayer = null; S.navStart = null; S.navEnd = null;
    if (S.routeAnchors) Object.keys(S.routeAnchors).forEach(function (k) {
      if (map.hasLayer(S.routeAnchors[k])) map.removeLayer(S.routeAnchors[k]);
    });
    S.routeAnchors = null;
    $('navStartCoord').textContent = '未选择'; $('navEndCoord').textContent = '未选择';
    $('routeResult').style.display = 'none';
    if ($('amapCompare')) $('amapCompare').style.display = 'none';
    amapCompare = null;
    toast('路线已清除');
  }

  function initSW() {
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('./sw.js').then(function () { updateCacheStats(); }).catch(function () {});
  }


  // 导航计算时按需解析路线覆盖的瓦片高程数据（同步等待已加载瓦片，异步触发未加载的）
  /* ---------- 徒步导航：A* 寻路 + Naismith 时间估算 ---------- */
  // 导航内部坐标一律 WGS84（与 GPS 一致），绘制时用 toDisplay 转显示坐标
  function navTileKey(lng, lat) { return Math.floor((lng + 180) / 4) + '_' + Math.floor((lat + 90) / 4); }

  /* 数据层：DEM 高程栅格 + 水面/通道掩膜，按 4° 瓦片加载、按格查表。
     v15 起 DEM 升级到 z11 step=1（约 65m），用于识别百米级鞍部；
     掩膜仍是 z9 网格，查询时按坐标换算到 z9 格点（水系/桥隧位置不受影响）。 */
  var NAVZ = 11, NAVN = 2048;
  var NAV_DEM = {};      // key -> {x0,y0,w,h,step,elev:Int16Array}
  // v34m：地貌注记平均海拔会按 3x3 邻域预加载 DEM，旧版 NAV_DEM 只增不减，
  // 每块 4° 瓦片 6144x6400 的 Int32 要 157MB，反复缩放数分钟即堆到数 GB。
  // 改为 Int16（±32767m 足够覆盖全球高程，单块 ~78MB）+ 有界 LRU。
  var NAV_DEM_MAX = LOW_MEM ? 2 : 4;
  function trimNavDem(protectKey) {
    var keys = Object.keys(NAV_DEM);
    if (keys.length <= NAV_DEM_MAX) return;
    for (var i = 0; i < keys.length && Object.keys(NAV_DEM).length > NAV_DEM_MAX; i++) {
      if (keys[i] === protectKey) continue;
      delete NAV_DEM[keys[i]];
    }
  }
  var NAV_MASK = {};     // key -> {x0,y0,w,h,step,water:Uint8Array,cross:Uint8Array}
  // v34m：掩膜解压后单块约 78MB（两份 6144x6400 Uint8Array），同样需要有界 LRU
  var NAV_MASK_MAX = LOW_MEM ? 2 : 4;
  function trimNavMask(protectKey) {
    var keys = Object.keys(NAV_MASK);
    if (keys.length <= NAV_MASK_MAX) return;
    for (var i = 0; i < keys.length && Object.keys(NAV_MASK).length > NAV_MASK_MAX; i++) {
      if (keys[i] === protectKey) continue;
      delete NAV_MASK[keys[i]];
    }
  }
  function navFetchTile(dir, key) {
    if (IS_FILE) {
      return loadScript('data/' + dir + '/' + key + '.js').then(function () {
        if (dir === 'dem') return window.DEM_TILES && window.DEM_TILES[key] || null;
        return window.NAVMASK && window.NAVMASK[key] || null;
      }).catch(function () { return null; });
    }
    var bust = (S && S._navBust) ? ('?t=' + S._navBust) : '';
    return fetch('data/' + dir + '/' + key + '.js' + bust).then(function (r) {
      if (!r.ok) throw new Error('http ' + r.status);
      return r.text();
    }).then(function (txt) {
      var m = txt.indexOf("['" + key + "']=");
      if (m < 0) return null;
      var body = txt.slice(m + key.length + 5).replace(/;\s*$/, '');
      try { return JSON.parse(body); } catch (e) { return null; }
    });
  }
  // base64 -> Uint8Array
  var B64_LUT2 = null;
  function navB64(s) {
    if (!B64_LUT2) {
      B64_LUT2 = new Uint8Array(128);
      var c = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
      for (var i = 0; i < c.length; i++) B64_LUT2[c.charCodeAt(i)] = i;
    }
    var len = s.length, pad = 0;
    if (len && s.charCodeAt(len - 1) === 61) pad++;
    if (len > 1 && s.charCodeAt(len - 2) === 61) pad++;
    var out = new Uint8Array((len * 3) / 4 - pad), o = 0, acc = 0, bits = 0;
    for (var k = 0; k < len; k++) {
      var ch = s.charCodeAt(k);
      if (ch === 61) break;
      var v = B64_LUT2[ch];
      if (v === undefined) continue;
      acc = (acc << 6) | v; bits += 6;
      if (bits >= 8) { bits -= 8; out[o++] = (acc >> bits) & 0xFF; }
    }
    return out.subarray(0, o);
  }
  // DEM：平面外推预测 + zigzag varint。
  // 编码端（gen_dem.py）：d[0,0]=a[0,0]（绝对值）；第 0 行/列是一阶差分；
  // 其余 d = a - (left + up - upleft)。还原必须严格按此定义，注意首行首列要累加。
  function navDecodeDem(o) {
    var buf = navB64(o.b64), w = o.w, h = o.h, n = w * h;
    var elev = new Int16Array(n), i = 0, p = 0; // v34m: 高程在 ±32767m 内，Int16 比 Int32 省一半内存
    function rd() {
      var v = 0, sh = 0, b;
      do { b = buf[i++]; v |= (b & 0x7F) << sh; sh += 7; } while (b & 0x80);
      return v;
    }
    var x = 0, y = 0, cur = 0;
    for (p = 0; p < n; p++) {
      var z = rd(), d = (z >>> 1) ^ -(z & 1);
      if (p === 0) cur = d;                              // 绝对值
      else if (y === 0) cur = elev[p - 1] + d;           // 首行：行差分
      else if (x === 0) cur = elev[p - w] + d;           // 首列：列差分
      else cur = d + elev[p - 1] + elev[p - w] - elev[p - w - 1];
      elev[p] = cur;
      if (++x === w) { x = 0; y++; }
    }
    return elev;
  }
  // 掩膜：位打包 + RLE
  function navDecodeMask(b64, n) {
    var buf = navB64(b64), bits = new Uint8Array(n), i = 0, p = 0;
    while (i < buf.length && p < n) {
      var v = buf[i++], cnt = 0, sh = 0, b;
      do { b = buf[i++]; cnt |= (b & 0x7F) << sh; sh += 7; } while (b & 0x80);
      for (var k = 0; k < cnt && p < n; k++) {
        if (v) for (var bit = 7; bit >= 0 && p < n; bit--) bits[p++] = (v >> bit) & 1;
        else { p += 8; if (p > n) p = n; }
      }
    }
    return bits;
  }
  /* ---------- v24：DEM 解码 Worker（根治“点测量点卡死”） ----------
     54MB 瓦片的 fetch + text + JSON.parse + 400 万格点 varint 解码原先全在
     主线程同步执行：点一个测高点就冻结界面数百毫秒，连点几处直接卡死。
     现在整段搬进 dem-worker.js 后台线程，主线程只接收解码后的 TypedArray。 */
  var DEM_WORKER = null, DEM_JOBS = {}, DEM_SEQ = 0, DEM_TILE_JOBS = {};
  function demWorker() {
    if (DEM_WORKER) return DEM_WORKER;
    try {
      DEM_WORKER = new Worker('dem-worker.js');
      DEM_WORKER.onmessage = function (e) {
        var m = e.data || {}, cb = DEM_JOBS[m.id];
        if (!cb) return;
        delete DEM_JOBS[m.id];
        try { cb(m); } catch (err) {}
      };
      DEM_WORKER.onerror = function () {
        // Worker 不可用时把所有在途任务判失败，由调用方走旧的同步兜底
        Object.keys(DEM_JOBS).forEach(function (k) { try { DEM_JOBS[k]({ ok: false }); } catch (e) {} });
        DEM_JOBS = {}; DEM_WORKER = null;
      };
    } catch (e) { DEM_WORKER = false; }
    return DEM_WORKER;
  }
  function workerTile(dir, key) {
    // v32：file:// 下 Worker 的 fetch 同样被 CORS 拦截。数据文件是 window.XXX[key]={} 的 JS，
    // 用 <script src> 注入到主线程后，用现成的 navDecodeDem/navDecodeMask 解码。
    // 测高/导航不是每帧操作，主线程解码 200ms 可接受（比完全加载不了强）。
    if (IS_FILE) {
      if (NAV_DEM[key] && dir === 'dem') return Promise.resolve(true);
      if (NAV_MASK[key] && dir === 'navmask') return Promise.resolve(true);
      return loadScript('data/' + dir + '/' + key + '.js').then(function () {
        if (dir === 'dem') {
          var o = window.DEM_TILES && window.DEM_TILES[key];
          if (!o) return false;
          NAV_DEM[key] = { w: o.w, h: o.h, x0: o.x0, y0: o.y0, step: o.step, elev: navDecodeDem(o) };
          trimNavDem(key);
        } else {
          var o2 = window.NAVMASK && window.NAVMASK[key];
          if (!o2) return false;
          var n = o2.w * o2.h;
          NAV_MASK[key] = { w: o2.w, h: o2.h, x0: o2.x0, y0: o2.y0, step: o2.step,
            water: navDecodeMask(o2.water, n), cross: navDecodeMask(o2.cross, n) };
          trimNavMask(key);
        }
        return true;
      }).catch(function () { return false; });
    }
    var w = demWorker();
    if (!w) return Promise.resolve(false); // 不支持 Worker 时调用方兜底
    return new Promise(function (resolve) {
      var id = ++DEM_SEQ, done = false;
      // Android WebView 兜底：Worker 脚本加载卡住或执行异常但未触发 onerror 时，
      // 10s 后主动判失败走同步路径，避免测高/导航无限转圈（桌面正常路径不受影响）。
      var guard = setTimeout(function () {
        if (done) return; done = true;
        delete DEM_JOBS[id]; resolve(false);
      }, 10000);
      DEM_JOBS[id] = function (m) {
        if (done) return; done = true; clearTimeout(guard);
        if (!m.ok) { resolve(false); return; }
        var meta = m.meta || {};
        if (m.dir === 'dem') {
          NAV_DEM[key] = { w: meta.w, h: meta.h, x0: meta.x0, y0: meta.y0,
            step: meta.step, elev: new Int16Array(m.buf) };
          trimNavDem(key);
        } else {
          NAV_MASK[key] = { w: meta.w, h: meta.h, x0: meta.x0, y0: meta.y0, step: meta.step,
            water: new Uint8Array(m.water), cross: new Uint8Array(m.cross) };
          trimNavMask(key);
        }
        resolve(true);
      };
      try { w.postMessage({ id: id, dir: dir, key: key, bust: (S && S._navBust) || 0 }); }
      catch (e) { done = true; clearTimeout(guard); delete DEM_JOBS[id]; resolve(false); }
    });
  }
  // 主线程同步兜底（仅 Worker 不可用时走）：保留原逻辑
  function ensureDemTileSync(key) {
    if (NAV_DEM[key]) return Promise.resolve(true);
    return navFetchTile('dem', key).then(function (o) {
      if (!o) return false;
      try { o.elev = navDecodeDem(o); NAV_DEM[key] = o; trimNavDem(key); return true; } catch (e) { return false; }
    }).catch(function () { return false; });
  }
  function loadNavTile(key) {
    var jobs = [];
    if (!NAV_DEM[key]) {
      jobs.push(workerTile('dem', key).then(function (ok) {
        return ok ? true : ensureDemTileSync(key);
      }));
    }
    if (!NAV_MASK[key]) {
      jobs.push(workerTile('navmask', key).then(function (ok) {
        if (ok) return true;
        return navFetchTile('navmask', key).then(function (o) {
          if (!o) return false;
          try {
            var n = o.w * o.h;
            o.water = navDecodeMask(o.water, n);
            o.cross = navDecodeMask(o.cross, n);
            NAV_MASK[key] = o;
            trimNavMask(key);
          } catch (e) { return false; }
          return true;
        }).catch(function () { return false; });
      }));
    }
    return Promise.all(jobs);
  }
  // 海拔测量只需要 DEM，不必顺带拉水面掩膜（省一半请求）。
  function ensureDemTile(key) {
    if (NAV_DEM[key]) return Promise.resolve(true);
    if (DEM_TILE_JOBS[key]) return DEM_TILE_JOBS[key];
    var job = workerTile('dem', key).then(function (ok) {
      return ok ? true : ensureDemTileSync(key);
    });
    DEM_TILE_JOBS[key] = job;
    return job.then(function (ok) { delete DEM_TILE_JOBS[key]; return ok; },
                   function (e) { delete DEM_TILE_JOBS[key]; throw e; });
  }
  // 导航计算时才加载路线走廊覆盖的瓦片，全部就绪后再规划。
  // 必须枚举范围内每一个 4° 块：早前按 2° 步长取样会漏掉瓦片
  // （实测成都 104.2E 起点减余量后落在 103.9E，取样只得到 70_30，
  //  而成都实际在 71_30 内，于是 elevAt 全部返回 null -> 爬升算成 0）。
  // 余量要 >= computeRoute 里的绕行余量，否则寻路网格边缘仍会缺数据。
  function ensureRouteTiles(a, b) {
    var keys = {};
    var dist = haversine(a.lat, a.lng, b.lat, b.lng);
    // 长距离路线需要绕到几十公里外的低地/垭口，余量必须按距离放大；
    // 早前写死 0.25°（约 25km）会把低地走廊直接排除在寻路网格之外。
    var margin = Math.max(0.35, Math.min(1.3, dist * 0.4 / 111) + 0.05);
    var minLng = Math.min(a.lng, b.lng) - margin, maxLng = Math.max(a.lng, b.lng) + margin;
    var minLat = Math.min(a.lat, b.lat) - margin, maxLat = Math.max(a.lat, b.lat) + margin;
    var ka = Math.floor((minLng + 180) / 4), kb = Math.floor((maxLng + 180) / 4);
    var kc = Math.floor((minLat + 90) / 4), kd = Math.floor((maxLat + 90) / 4);
    for (var i = ka; i <= kb; i++)
      for (var j = kc; j <= kd; j++) keys[i + '_' + j] = 1;
    S._navTileKeys = Object.keys(keys);
    return Promise.all(S._navTileKeys.map(loadNavTile));
  }
  // 经纬度 -> 全局栅格像元坐标（浮点）；默认用 v15 的 z11 DEM 网格
  function navPxZ(lng, lat, n) {
    var gx = (lng + 180) / 360 * n * 256;
    var gy = (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * n * 256;
    return [gx, gy];
  }
  function navPx(lng, lat) { return navPxZ(lng, lat, NAVN); }
  // DEM 网格自适应：全国精细包是 z11(瓦片宽约5888px)，完整版老数据是 z9(瓦片宽约1536px)。
  // 按瓦片宽度判定其原生网格；未识别时按 z11，保持既有行为不变。
  function demGridN(t) { return (t && t.w >= 3000) ? 2048 : 512; }
  // 查某点的 DEM 栅格像元（双线性插值）。无数据返回 null
  function elevAt(lng, lat) {
    var key = navTileKey(lng, lat), t = NAV_DEM[key];
    if (!t || !t.elev) return null;
    // 用瓦片自身网格算全局像素（x0/y0 是该网格下以 256 为单位的瓦片列/行号）
    var p = navPxZ(lng, lat, demGridN(t)), gx = p[0], gy = p[1];
    var fx = gx - t.x0 * 256, fy = gy - t.y0 * 256;
    var x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
    if (x0 < 0 || y0 < 0 || x0 >= t.w - 1 || y0 >= t.h - 1) {
      var cx = Math.min(t.w - 1, Math.max(0, Math.round(fx)));
      var cy = Math.min(t.h - 1, Math.max(0, Math.round(fy)));
      if (fx < -256 || fy < -256 || fx > t.w + 256 || fy > t.h + 256) return null;
      return t.elev[cy * t.w + cx];
    }
    var i = y0 * t.w + x0, e = t.elev;
    return (e[i] * (1 - tx) + e[i + 1] * tx) * (1 - ty) +
           (e[i + t.w] * (1 - tx) + e[i + t.w + 1] * tx) * ty;
  }
  /* ---------- v22 海拔测量：点击地图取点，本地 DEM 读高并标注 ---------- */
  function measureIcon(n, elev, coarse) {
    var label = n + ' · ' + (elev == null ? '无数据' : Math.round(elev) + 'm' + (coarse ? '≈' : ''));
    return L.divIcon({
      className: 'measure-pin', html: '<span>' + label + '</span>',
      iconSize: [0, 0], iconAnchor: [0, 0]
    });
  }
  // v34：测高兜底。精简版只有南京 DEM 瓦片，其他地区 elevAt 返回 null。
  // 用全国 0.05° 高程底色栅格（tint_grid，约 5km 精度）兜底，标注「粗网格」。
  function measureElevWithSource(lng, lat, demOk) {
    var e = demOk ? elevAt(lng, lat) : null;
    if (e != null && isFinite(e)) return { v: Math.round(e), coarse: false };
    var t = window.TINT_META ? tintElevAt(lng, lat) : null;
    if (t != null && isFinite(t)) return { v: Math.round(t), coarse: true };
    return { v: null, coarse: false };
  }
  function renderMeasure() {
    var list = $('measureList'), sum = $('measureSummary');
    if (!list || !sum) return;
    var pts = S.measurePoints, i, p, d = 0, up = 0, down = 0, prev = null;
    var rows = [];
    for (i = 0; i < pts.length; i++) {
      p = pts[i];
      if (prev) {
        d += haversine(prev.lat, prev.lng, p.lat, p.lng);
        if (prev.elev != null && p.elev != null) {
          var diff = p.elev - prev.elev;
          if (diff > 0) up += diff; else down -= diff;
        }
      }
      prev = p;
      rows.push('<div class="mb-item" data-mi="' + i + '">' +
        '<span class="mb-num">' + (i + 1) + '</span><span class="mb-main">' +
        '<b>' + (p.elev == null ? '读取中…' : p.elev + ' m' + (p.elevCoarse ? ' ≈粗' : '')) + '</b>' +
        '<small>' + p.lat.toFixed(5) + '°N ' + p.lng.toFixed(5) + '°E</small></span></div>');
    }
    list.innerHTML = rows.length ? rows.join('') :
      '<div class="mb-empty">点击地图添加测高点，自动读取高程并在地图上标注。</div>';
    if (!pts.length) sum.textContent = '尚未选点 · 本地 DEM 约 65m 网格';
    else if (pts.length === 1) sum.textContent = '1 个测点 · ' +
      (pts[0].elev == null ? '正在读取高程…' : '海拔 ' + pts[0].elev + ' m');
    else sum.textContent = pts.length + ' 个测点 · 直线 ' + d.toFixed(2) + ' km · ' +
      '累计升 ' + Math.round(up) + ' m / 降 ' + Math.round(down) + ' m';
    if (S.measureLine && map.hasLayer(S.measureLine)) map.removeLayer(S.measureLine);
    if (pts.length > 1) {
      S.measureLine = L.polyline(pts.map(function (q) { return [q.dLat, q.dLng]; }),
        { className: 'measure-line', interactive: false });
      if (S.measureLine.bringToBack) S.measureLine.bringToBack();
      S.measureLine.addTo(map);
    }
  }
  function addMeasurePoint(latlng) {
    var dLat = latlng.lat, dLng = latlng.lng, lat = dLat, lng = dLng;
    if (isGcj()) { var w = gcj2wgs(dLng, dLat); lng = w[0]; lat = w[1]; }
    if (!S.measureLayer) S.measureLayer = L.layerGroup().addTo(map);
    var p = { dLat: dLat, dLng: dLng, lat: lat, lng: lng, elev: null,
      index: S.measurePoints.length + 1, marker: null };
    p.marker = L.marker([dLat, dLng], {
      icon: measureIcon(p.index, null), zIndexOffset: 1200, keyboard: false
    }).addTo(S.measureLayer);
    p.marker.bindTooltip('正在读取高程…', { sticky: true, className: 'terrain-tip' });
    S.measurePoints.push(p);
    renderMeasure();
    toast('正在读取本地高程数据…');
    // 先确保 tint 栅格已加载（测高兜底用），与 DEM 加载并行
    var tintReady = loadTintGrid();
    ensureDemTile(navTileKey(lng, lat)).then(function (ok) {
      return tintReady.then(function () { return measureElevWithSource(lng, lat, ok); });
    }).then(function (res) {
      p.elev = res.v;
      p.elevCoarse = res.coarse;
      p.marker.setIcon(measureIcon(p.index, p.elev, p.elevCoarse));
      p.marker.setTooltipContent(p.elev == null
        ? '该位置无高程数据（海域或数据缺口）'
        : '测点 ' + p.index + ' · 海拔 ' + p.elev + ' m' + (p.elevCoarse ? '（全国粗网格，约 5km 精度）' : ''));
      renderMeasure();
      return p.elev;
    });
    return p;
  }
  function clearMeasure() {
    if (S.measureLayer) { map.removeLayer(S.measureLayer); S.measureLayer = null; }
    if (S.measureLine && map.hasLayer(S.measureLine)) map.removeLayer(S.measureLine);
    S.measureLine = null; S.measurePoints = [];
    renderMeasure();
  }
  function toggleMeasure(force) {
    var on = (typeof force === 'boolean') ? force : !S.measureActive;
    S.measureActive = on;
    var btn = $('btnMeasure'); if (btn) btn.classList.toggle('active', on);
    var mapEl = $('map'); if (mapEl) mapEl.classList.toggle('measure-active', on);
    var box = $('measureBox'); if (box) box.style.display = on ? 'flex' : 'none';
    if (on) {
      // 测量点选优先，清掉尚未完成的导航点选，避免两个模式互相抢点击。
      S.navPick = null;
      ['btnPickStart', 'btnPickEnd'].forEach(function (id) {
        var b = $(id); if (b) b.classList.remove('active');
      });
    }
    toast(on ? '测量已开启：点击地图选点，自动标注海拔' : '测量已关闭，标记仍会保留');
  }
  function measureText() {
    return S.measurePoints.map(function (p, i) {
      return (i + 1) + '. 海拔 ' + (p.elev == null ? '无数据' : p.elev + ' m' + (p.elevCoarse ? '（全国粗网格≈5km）' : '')) +
        ' · ' + p.lat.toFixed(6) + '°N, ' + p.lng.toFixed(6) + '°E';
    }).join('\n');
  }
  function bindMeasureUI() {
    var b = $('btnMeasure'); if (b) b.addEventListener('click', function () { toggleMeasure(); });
    var x = $('measureClose'); if (x) x.addEventListener('click', function () { toggleMeasure(false); });
    var c = $('measureClear'); if (c) c.addEventListener('click', function () {
      clearMeasure(); toast('测点已清除', 'ok');
    });
    var cp = $('measureExport'); if (cp) cp.addEventListener('click', function () {
      if (!S.measurePoints.length) { toast('请先选点', 'warn'); return; }
      var ta = document.createElement('textarea');
      ta.value = '海拔测量结果（WGS84 · 本地 DEM）\n' + measureText();
      ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); toast('测量结果已复制', 'ok'); }
      catch (e) { toast('复制失败', 'warn'); }
      document.body.removeChild(ta);
    });
    var list = $('measureList'); if (list) list.addEventListener('click', function (e) {
      var item = e.target.closest ? e.target.closest('.mb-item') : null;
      if (!item || item.dataset.mi == null) return;
      var p = S.measurePoints[+item.dataset.mi];
      if (!p) return;
      map.setView([p.dLat, p.dLng], Math.max(map.getZoom(), 13), { animate: false });
      try { p.marker.openTooltip(); } catch (err) {}
    });
  }

  // 查某点的掩膜位：0 陆地 / 1 水面 / 2 通道（桥隧渡，优先于水面）
  function navMaskAt(lng, lat) {
    // 掩膜数据仍是 z9 网格，按 z9 坐标查表（与 z11 DEM 各自独立）
    var p = navPxZ(lng, lat, 512), gx = p[0], gy = p[1];
    var key = navTileKey(lng, lat), t = NAV_MASK[key];
    if (!t || !t.water) return 0;
    var x = Math.round(gx - t.x0 * 256), y = Math.round(gy - t.y0 * 256);
    if (x < 0 || y < 0 || x >= t.w || y >= t.h) return 0;
    var i = y * t.w + x;
    if (t.cross[i]) return 2;
    return t.water[i] ? 1 : 0;
  }
  // 找出离某点最近的具名通道（用于结果显示"经 XX 桥"）。返回名称字符串或 ''
  function navGateName(lng, lat) {
    var best = null, bd = Infinity;
    var keys = S._navTileKeys || [];
    for (var ki = 0; ki < keys.length; ki++) {
      var t = NAV_MASK[keys[ki]];
      if (!t || !t.gates) continue;
      for (var gi = 0; gi < t.gates.length; gi++) {
        var g = t.gates[gi];
        var dx = (g[0] - lng) * Math.cos(lat * Math.PI / 180), dy = g[1] - lat;
        var d = dx * dx + dy * dy;
        if (d < bd) { bd = d; best = g; }
      }
    }
    // gates 元素为 [lng, lat, 名称, 类型]；约 2km 内才算同一条通道
    return best && bd < 0.0004 ? (best[2] || '') : '';
  }

  // 徒步坡度可行性：返回该段是否可通行 + 相对代价系数
  // 经验阈值：>45°(slope>1.0) 视为不可通行；30-45° 陡坡强惩罚；缓坡轻微惩罚
  // 上行比下行代价高（爬升更费力），但陡下行同样危险需惩罚
  var MAX_WALK_SLOPE = 0.6; // 约 31°：超过此坡度徒步基本不可行，强制绕行
  function slopeFeasibility(dh, segKm) {
    if (!segKm || segKm < 1e-6) return { ok: true, cost: 1, grade: 0 };
    var grade = dh / (segKm * 1000); // 有符号坡度
    var ag = Math.abs(grade);
    if (ag > MAX_WALK_SLOPE) return { ok: false, cost: Infinity, grade: grade };
    var cost;
    if (grade >= 0) {
      cost = 1 + grade * 6 + grade * grade * 26; // 上坡：陡坡惩罚加倍，优先绕低地
    } else {
      cost = 1 + ag * 2 + ag * ag * 9; // 下坡：陡降同样规避
    }
    return { ok: true, cost: cost, grade: grade };
  }

  /* 长路线（>100 km）会因 MAXN 把寻路网格粗化到 0.5~1 km/格。
     若只用格点两端高差判断坡度，山脊会被平均成缓坡：DEM 里 4000 m 的山
     在粗网格上只剩 1500 m，A* 就会直穿高山而不是绕低地。
     下面沿每一段按 ~0.25 km 采样真实 DEM：用最大局部坡度判定可通行性、
     用累计起伏算加权距离，使粗网格仍保留真实徒步难度。 */
  var NAV_SAMPLE_KM = 0.25;
  // 复用的段采样缓冲：A* 每段都调用，避免为每米坡度创建新对象/数组造成 GC 抖动。
  var _segD = new Float64Array(64), _segDh = new Float64Array(64), _segE = new Float64Array(64);
  function segSamples(n0, n1, segKm) {
    var steps = Math.max(1, Math.ceil(segKm / NAV_SAMPLE_KM));
    if (steps > _segD.length) { _segD = new Float64Array(steps); _segDh = new Float64Array(steps); _segE = new Float64Array(steps); }
    var prevE = n0.elev, d = segKm / steps;
    for (var i = 1; i <= steps; i++) {
      var t = i / steps;
      var lat = n0.lat + (n1.lat - n0.lat) * t;
      var lng = n0.lng + (n1.lng - n0.lng) * t;
      var e = (i === steps) ? n1.elev : elevAt(lng, lat);
      if (e == null) e = prevE + (n1.elev - n0.elev) / steps;
      _segD[i - 1] = d; _segDh[i - 1] = e - prevE; _segE[i - 1] = e;
      prevE = e;
    }
    return steps;
  }
  // Naismith：600 m 爬升约等价于 5 km 平路，上坡系数 ≈ 1+8.3×坡度
  function walkFactor(grade) {
    var ag = Math.abs(grade);
    // 上坡惩罚加强：宁可多绕几公里平缓路，也不翻陡坡（用户明确要求）。
    return grade >= 0 ? (1 + grade * 12 + grade * grade * 30)
                      : (1 + ag * 2 + ag * ag * 8);
  }
  // 徒步者的高海拔代价不只是"多爬了多少米"：缺氧、积雪、无路、
  // 无补给都会让 3000 m 以上山脊实际不可行。1500 m 起逐步加成，2500 m 以上陡增。
  function altFactor(e) {
    if (e < 1500) return 1;
    if (e < 2500) return 1 + (e - 1500) / 1000 * 0.6;
    return 1.6 + (e - 2500) / 1000 * 1.2;
  }
  var _segResult = { ok: true, cost: 0, grade: 0 };
  function segmentCost(n0, n1, segKm) {
    var steps = segSamples(n0, n1, segKm), cost = 0, maxG = 0;
    for (var i = 0; i < steps; i++) {
      var grade = _segD[i] > 0 ? _segDh[i] / (_segD[i] * 1000) : 0;
      var ag = Math.abs(grade);
      if (ag > MAX_WALK_SLOPE) { _segResult.ok = false; _segResult.cost = Infinity; _segResult.grade = grade; return _segResult; }
      cost += _segD[i] * walkFactor(grade) * altFactor(_segE[i]);
      if (ag > maxG) maxG = ag;
    }
    _segResult.ok = true; _segResult.cost = cost; _segResult.grade = maxG; return _segResult;
  }

  /* ---------- 水域与过河通道：直接查同网格掩膜 ----------
     旧实现用 Natural Earth 水系面（南京段与真实河道偏差 8.4km）+ 手工桥位坐标，
     实测 46 个通道里 30 个落不到水面上，被 `if (!n.water) continue` 跳过，桥隧从未生效。
     现在水面与桥隧渡线形都来自 OpenFreeMap(OSM) 矢量瓦片，同源同网格，
     且通道是连续线形而非孤点，桥上可以一路走过去。 */
  function waterAt(x, y) { return navMaskAt(x, y) === 1; }

  /* ---------- 二叉堆（open 集）----------
     v23：寻路网格改为 TypedArray 紧凑存储，堆里存节点索引而非对象。
     百万级节点若用 JS 对象会撑爆堆内存（这正是过去长距离强制降精度的原因），
     改用 typed array 后可全程保持 0.3km 最高精度。比较依据为模块级 G_F。 */
  var G_F = null;
  function MinHeap() { this.a = []; }
  MinHeap.prototype.push = function (n) {
    var a = this.a, fn = G_F[n]; a.push(n); var i = a.length - 1;
    while (i > 0) {
      var p = (i - 1) >> 1;
      if (G_F[a[p]] <= fn) break;
      var t = a[p]; a[p] = a[i]; a[i] = t; i = p;
    }
  };
  MinHeap.prototype.pop = function () {
    var a = this.a; if (!a.length) return -1;
    var top = a[0], last = a.pop();
    if (a.length) {
      a[0] = last; var i = 0, fl = G_F[last];
      for (;;) {
        var l = i * 2 + 1, r = l + 1, m = i;
        if (l < a.length && G_F[a[l]] < G_F[a[m]]) m = l;
        if (r < a.length && G_F[a[r]] < G_F[a[m]]) m = r;
        if (m === i) break;
        var t = a[m]; a[m] = a[i]; a[i] = t; i = m;
      }
    }
    return top;
  };

  function planRoute() {
    if (!S.navStart || !S.navEnd) { toast('请先选择起点和终点', 'warn'); return; }
    var a = S.navStart, b = S.navEnd;
    var dist = haversine(a.lat, a.lng, b.lat, b.lng);
    if (dist < 0.05) { toast('起点与终点太近', 'warn'); return; }
    // 徒步规划不设距离上限。v23 起全程使用最高精度 0.3km 网格，长距离
    // 只需加载更多 DEM 瓦片，提示用户可能要等一会儿（不再降低精度）。
    if (dist > 120) toast('长距离路线（' + Math.round(dist) + ' km）：将加载多块地形栅格，全程使用最高精度寻路，请稍候…', 'warn');
    else toast('正在加载地形与水系栅格…');
    ensureRouteTiles(a, b).then(function () {
      var ok = (S._navTileKeys || []).some(function (k) { return NAV_DEM[k]; });
      if (!ok) { toast('地形栅格数据加载失败，无法规划', 'warn'); return; }
      computeRoute(a, b);
    });
  }

  function computeRoute(a, b) {
    var dist = haversine(a.lat, a.lng, b.lat, b.lng);

    /* 网格范围：起终点包围盒 + 绕行余量（否则无法绕到桥/垭口） */
    var margin = Math.max(0.04, Math.min(1.2, dist * 0.4 / 111));
    var minLng = Math.min(a.lng, b.lng) - margin, maxLng = Math.max(a.lng, b.lng) + margin;
    var minLat = Math.min(a.lat, b.lat) - margin, maxLat = Math.max(a.lat, b.lat) + margin;
    var midLat = (minLat + maxLat) / 2;
    var kmLng = 111.32 * Math.cos(midLat * Math.PI / 180), kmLat = 111.32;
    // v23：全程使用最高精度 0.3km/格，长距离也不再降精度。
    // 过去为控制内存把网格粗化到 0.5~1km；现在节点改用 TypedArray
    //（每节点 ~27 字节而非 JS 对象的上百字节），千万级网格也能装下。
    var GRID_KM = 0.3;
    var W = Math.max(8, Math.round((maxLng - minLng) * kmLng / GRID_KM));
    var H = Math.max(8, Math.round((maxLat - minLat) * kmLat / GRID_KM));
    var N = W * H;
    var lngStep = (maxLng - minLng) / (W - 1), latStep = (maxLat - minLat) / (H - 1);
    S.lastGrid = { gridKm: GRID_KM, W: W, H: H, N: N, distKm: +dist.toFixed(1) };

    var gElev = new Float32Array(N);   // 高程
    var gWater = new Uint8Array(N);    // 水面=1
    var gGate = new Uint8Array(N);     // 桥隧渡通道=1
    var gG = new Float64Array(N);      // A* 已知代价
    G_F = new Float64Array(N);         // A* f 值（堆比较用，模块级）
    var gPrev = new Int32Array(N);     // 前驱索引，-1 表示无
    var gClosed = new Uint8Array(N);   // 已闭包
    var missingElev = 0;
    for (var y = 0; y < H; y++) for (var x = 0; x < W; x++) {
      var i = y * W + x;
      var lng = minLng + lngStep * x, lat = minLat + latStep * y;
      var e = elevAt(lng, lat);
      if (e == null) { e = 0; missingElev++; }
      var mk = navMaskAt(lng, lat);
      // mk: 0 陆地 / 1 水面 / 2 通道（桥隧渡，可通行）
      gElev[i] = e; gWater[i] = mk === 1 ? 1 : 0; gGate[i] = mk === 2 ? 1 : 0;
      gG[i] = Infinity; G_F[i] = Infinity; gPrev[i] = -1;
    }
    // 段采样/代价计算用的可复用节点对象（避免每段 new 造成 GC 抖动）
    var _na = { elev: 0, lat: 0, lng: 0 }, _nb = { elev: 0, lat: 0, lng: 0 };
    function fillNode(o, i) {
      o.elev = gElev[i]; o.lat = minLat + latStep * Math.floor(i / W); o.lng = minLng + lngStep * (i % W);
    }
    function passable(i) { return !gWater[i]; }

    function nearestNode(pt) {
      var gx = Math.round((pt.lng - minLng) / lngStep), gy = Math.round((pt.lat - minLat) / latStep);
      gx = Math.min(W - 1, Math.max(0, gx)); gy = Math.min(H - 1, Math.max(0, gy));
      var i0 = gy * W + gx;
      if (passable(i0)) return i0;
      for (var r = 1; r < 120; r++) { // 螺旋外扩，找最近的可通行节点（精度提高后搜索半径相应放大）
        var cand = -1, cd = Infinity;
        for (var yy = gy - r; yy <= gy + r; yy++) for (var xx = gx - r; xx <= gx + r; xx++) {
          if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
          if (Math.max(Math.abs(xx - gx), Math.abs(yy - gy)) !== r) continue;
          var ii = yy * W + xx;
          if (!passable(ii)) continue;
          var d = (xx - gx) * (xx - gx) + (yy - gy) * (yy - gy);
          if (d < cd) { cd = d; cand = ii; }
        }
        if (cand >= 0) return cand;
      }
      return -1;
    }

    var start = nearestNode(a), goal = nearestNode(b);
    if (start < 0 || goal < 0) { toast('起点或终点位于水域且附近没有可达陆地', 'warn'); return; }

    var goalLat = minLat + latStep * Math.floor(goal / W), goalLng = minLng + lngStep * (goal % W);
    gG[start] = 0; G_F[start] = haversine(minLat + latStep * Math.floor(start / W),
      minLng + lngStep * (start % W), goalLat, goalLng);
    var open = new MinHeap(); open.push(start);
    // 8 邻域的方向与段长（预计算斜向距离系数，避免在循环里反复算 sqrt）
    var dirs = [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]];
    var found = false, expanded = 0;
    while (open.a.length) {
      var cur = open.pop();
      if (cur === goal) { found = true; break; }
      if (gClosed[cur]) continue;
      gClosed[cur] = 1; expanded++;
      var cx = cur % W, cy = Math.floor(cur / W);
      var curLat = minLat + latStep * cy, curLng = minLng + lngStep * cx;
      fillNode(_na, cur);
      for (var d = 0; d < dirs.length; d++) {
        var nx = cx + dirs[d][0], ny = cy + dirs[d][1];
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        var nb = ny * W + nx;
        if (gClosed[nb] || !passable(nb)) continue;
        var nbLat = minLat + latStep * ny, nbLng = minLng + lngStep * nx;
        var seg = haversine(curLat, curLng, nbLat, nbLng);
        // 桥/隧道上是人工结构，不按地形坡度约束（桥面平缓、隧道穿山）
        var onStruct = gGate[cur] && gGate[nb];
        fillNode(_nb, nb);
        var sc = onStruct ? { ok: true, cost: seg, grade: 0 } : segmentCost(_na, _nb, seg);
        if (!sc.ok) continue; // 段内出现 >31° 陡坡即不可通行，强制绕行
        var cost = sc.cost;   // 已是按真实起伏加权的等效距离（km）
        // 上桥/进隧道的一次性代价（鼓励走真桥而不是从桥两端硬蹭）
        if (gGate[nb] && !gGate[cur]) cost += 0.05;
        var ng = gG[cur] + cost;
        if (ng < gG[nb]) {
          gG[nb] = ng; gPrev[nb] = cur;
          G_F[nb] = ng + haversine(nbLat, nbLng, goalLat, goalLng);
          open.push(nb);
        }
      }
    }
    if (!found) {
      toast('无法规划：起终点之间缺少可通行的过河通道（桥 / 隧道 / 渡口），或地形过陡', 'warn');
      return;
    }

    // 回溯路径：把索引还原成带 lat/lng/elev 的对象，供后续统计/绘制/路书复用
    var path = [], node = goal, guard = 0;
    while (node >= 0 && guard++ <= N + 5) {
      var pi = node;
      path.push({ lat: minLat + latStep * Math.floor(pi / W), lng: minLng + lngStep * (pi % W),
                  elev: gElev[pi], gate: !!gGate[pi] });
      node = gPrev[pi];
    }
    path.reverse();
    if (path.length < 2) { toast('路线规划失败，请调整起终点', 'warn'); return; }

    // 统计
    var totalDist = 0, up = 0, down = 0, maxE = -Infinity;
    var flatKm = 0, climbKm = 0, riverKm = 0;
    var maxGrade = 0, steepKm = 0, timeMin = 0;
    var pace = { slow: 3, normal: 4.5, fast: 6 }[S.routePace] || 3;
    var gatesUsed = [], lastGate = '';
    for (var t = 1; t < path.length; t++) {
      var p0 = path[t - 1], p1 = path[t];
      var sd = haversine(p0.lat, p0.lng, p1.lat, p1.lng);
      totalDist += sd;
      var dElev = p1.elev - p0.elev;
      if (dElev > 0) up += dElev; else down += -dElev;
      maxE = Math.max(maxE, p1.elev);
      var grade = dElev / (sd * 1000);
      var ag = Math.abs(grade);
      if (ag > maxGrade) maxGrade = ag;
      if (ag > 0.3) steepKm += sd; // 陡坡段（>~17°）
      // Aitken 坡度修正：按坡度分档给时间系数（上坡更慢，下坡陡也慢）
      var factor = 1;
      if (grade >= 0) {
        if (ag < 0.05) factor = 1;
        else if (ag < 0.10) factor = 1.5;
        else if (ag < 0.15) factor = 2.0;
        else if (ag < 0.20) factor = 2.8;
        else if (ag < 0.30) factor = 3.5;
        else factor = 4.5;
      } else {
        if (ag < 0.10) factor = 1;
        else if (ag < 0.20) factor = 1.15;
        else if (ag < 0.30) factor = 1.5;
        else factor = 2.2;
      }
      timeMin += (sd / pace) * 60 * factor;
      if (p1.gate) {
        riverKm += sd;
        if (p1.gateName === undefined) p1.gateName = navGateName(p1.lng, p1.lat);
        var gname = p1.gateName;
        if (gname && gname !== lastGate) { gatesUsed.push(gname); lastGate = gname; }
      } else {
        lastGate = '';
        if (ag > 0.12) climbKm += sd; else flatKm += sd;
      }
    }
    var mins = Math.round(timeMin);
    // 保留 WGS84 路径点，供桥隧点位匹配、路书生成与诊断复用
    S.lastPath = path.map(function (p) {
      return { lat: p.lat, lng: p.lng, elev: p.elev, gate: !!p.gate,
               gateName: p.gateName || '' };
    });
    // 沿线必经桥隧/渡口：地图点位标注 + 面板清单
    S.routeGates = collectRouteGates(path);
    renderRouteGates(S.routeGates);

    // 绘制路线：按地形分段着色（过桥/隧道段蓝色并加粗）
    if (S.routeLayer && map.hasLayer(S.routeLayer)) map.removeLayer(S.routeLayer);
    S.routeLayer = L.layerGroup();
    for (var t2 = 1; t2 < path.length; t2++) {
      var q0 = path[t2 - 1], q1 = path[t2];
      var sd2 = haversine(q0.lat, q0.lng, q1.lat, q1.lng);
      var dh2 = q1.elev - q0.elev;
      var sl2 = Math.abs(dh2) / (sd2 * 1000);
      var col = q1.gate ? '#1e88e5' : (sl2 > 0.12 ? '#d67038' : '#2a8f5a');
      var ll0 = toDisplay(q0.lat, q0.lng), ll1 = toDisplay(q1.lat, q1.lng);
      L.polyline([ll0, ll1], { color: col, weight: q1.gate ? 6 : 4, opacity: 0.9 }).addTo(S.routeLayer);
    }
    S.routeLayer.addTo(map);
    try {
      var allLat = path.map(function (n) { return n.lat; });
      var allLng = path.map(function (n) { return n.lng; });
      var bounds = L.latLngBounds([Math.min.apply(null, allLat), Math.min.apply(null, allLng)],
                                  [Math.max.apply(null, allLat), Math.max.apply(null, allLng)]);
      map.fitBounds(bounds, { padding: [60, 60], maxZoom: 14 });
    } catch (e) {}

    // 结果
    $('routeResult').style.display = 'block';
    $('rtDist').textContent = totalDist.toFixed(2) + ' km';
    $('rtTime').textContent = mins >= 60 ? Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm' : mins + 'm';
    $('rtUp').textContent = Math.round(up) + ' m';
    $('rtDown').textContent = Math.round(down) + ' m';
    $('rtMax').textContent = Math.round(maxE) + ' m';
    $('rtGrade').textContent = (maxGrade * 100).toFixed(0) + '% / 陡 ' + steepKm.toFixed(1) + 'km';
    $('rtTerrain').textContent = '平 ' + flatKm.toFixed(1) + ' / 山 ' + climbKm.toFixed(1) + ' / 河 ' + riverKm.toFixed(1) + ' km';
    var rc = $('rtCross');
    if (rc) {
      if (gatesUsed.length) {
        rc.textContent = '过河通道：' + gatesUsed.join(' → ');
      } else if (riverKm > 0) {
        // z9 矢量瓦片的 transportation_name 只含主干道名称，铁路桥（如南京长江大桥）
        // 在该级别没有 name，这里如实说明而不是假装匹配到了
        rc.textContent = '过河通道：经桥/隧道 ' + riverKm.toFixed(2) + ' km（该段通道在数据中无名称）';
      } else {
        rc.textContent = '过河通道：本路线无需渡河';
      }
    }
    // 高德导航对比：填入本系统指标，保存高德导航 URI（GCJ-02 坐标，免 Key）
    fillAmapCompare(totalDist, mins, up, steepKm);
    toast('路线规划完成：' + totalDist.toFixed(1) + ' km'
      + (gatesUsed.length ? '，经 ' + gatesUsed.join('、')
         : (riverKm > 0 ? '，经桥/隧道过河' : ''))
      + (maxGrade > 0.3 ? '（含陡坡）' : ''), 'ok');
  }

  /* ---------- 与高德导航对比（高德免 Key URI API） ---------- */
  var amapCompare = null; // {walk, drive, text}
  function fillAmapCompare(distKm, mins, up, steepKm) {
    var el = $('amapCompare');
    if (!el || !S.navStart || !S.navEnd) return;
    var fmtT = mins >= 60 ? Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm' : mins + 'm';
    $('cmpLocalDist').textContent = distKm.toFixed(2) + ' km';
    $('cmpLocalTime').textContent = fmtT;
    $('cmpLocalUp').textContent = Math.round(up) + ' m';
    $('cmpLocalSteep').textContent = steepKm.toFixed(1) + ' km';
    // 高德 URI 需 GCJ-02 坐标（本系统导航数据为 WGS84）
    var a = wgs2gcj(S.navStart.lng, S.navStart.lat);
    var b = wgs2gcj(S.navEnd.lng, S.navEnd.lat);
    var nameA = encodeURIComponent(S.navStart.name || '起点');
    var nameB = encodeURIComponent(S.navEnd.name || '终点');
    var base = 'https://uri.amap.com/navigation?from=' + a[0].toFixed(6) + ',' + a[1].toFixed(6) + ',' + nameA
             + '&to=' + b[0].toFixed(6) + ',' + b[1].toFixed(6) + ',' + nameB
             + '&src=contouratlas&coordinate=gaode&callnative=0';
    amapCompare = {
      walk: base + '&mode=walk',
      drive: base + '&mode=car',
      text: [
        '徒步路线对比 · ' + (S.navStart.name || '起点') + ' → ' + (S.navEnd.name || '终点'),
        '本系统（等高线徒步规划）：',
        '  距离 ' + distKm.toFixed(2) + ' km，耗时 ' + fmtT,
        '  累计爬升 ' + Math.round(up) + ' m，陡坡段 ' + steepKm.toFixed(1) + ' km',
        '  策略：优先可行徒步路线，避开陡坡，从桥隧渡口过河',
        '高德驾车导航（长距离高德不支持步行）：请在右侧同屏导航查看其距离与耗时，与本系统对照。',
        '起终点（GCJ-02）：' + a[0].toFixed(5) + ',' + a[1].toFixed(5) + ' → ' + b[0].toFixed(5) + ',' + b[1].toFixed(5)
      ].join('\n')
    };
    el.style.display = 'block';
  }
  var amapModalKind = 'drive'; // v23：长距离高德不支持步行导航，默认驾车
  function amapUrlFor(kind) {
    return !amapCompare ? '' : (kind === 'drive' ? amapCompare.drive : amapCompare.walk);
  }
  /* ---------- v24：驾车导航直接画在高德底图上（替代不可用的 webview 内嵌高德页） ----------
     高德 uri.amap.com 导航页在 webview/iframe 里被反爬拦截，只显示半截工具栏，
     用户看到“导航不可用”。改为：用开放路网 OSRM 求驾车路线，画在软件自己的
     高德底图上，与徒步路线同屏对比；高德网页导航保留为右上角兜底入口。 */
  var OSRM_SERVERS = [
    'https://router.project-osrm.org',
    'https://routing.openstreetmap.de/routed-car'
  ];
  function fetchDriveRoute(a, b) {
    // a/b 为 WGS84 [lat,lng]；OSRM 用 WGS84
    var coord = b[1].toFixed(6) + ',' + b[0].toFixed(6) + ';' + a[1].toFixed(6) + ',' + a[0].toFixed(6);
    // v28：alternatives=true 一次取主路线 + 2 条备选（问题4：列出主路线和备选）。
    var path = '/route/v1/driving/' + coord + '?overview=full&geometries=geojson&steps=false&alternatives=3';
    var i = 0;
    function attempt() {
      if (i >= OSRM_SERVERS.length) return Promise.reject(new Error('所有路线服务均不可用'));
      var url = OSRM_SERVERS[i++] + path;
      var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var timer = ctl ? setTimeout(function () { ctl.abort(); }, 20000) : null;
      return fetch(url, ctl ? { signal: ctl.signal } : {}).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      }).then(function (j) {
        if (timer) clearTimeout(timer);
        if (!j || j.code !== 'Ok' || !j.routes || !j.routes.length) throw new Error('无可用路线');
        var routes = j.routes.slice(0, 3).map(function (rt) {
          return { coords: rt.geometry.coordinates, distance: rt.distance, duration: rt.duration };
        });
        return { routes: routes, main: routes[0] };
      }).catch(function (e) {
        if (timer) clearTimeout(timer);
        return attempt();
      });
    }
    return attempt();
  }
  function fmtDuration(sec) {
    var mins = Math.round(sec / 60);
    return mins >= 60 ? Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm' : mins + 'm';
  }
  function showAmapNav(kind) {
    if (!S.navStart || !S.navEnd) { toast('请先选择起点和终点', 'warn'); return; }
    var modal = $('amapModal'), load = $('amapRouteLoading'), card = $('amapRouteCard');
    if (!modal) {
      if (window.__desktopOpenExternal) window.__desktopOpenExternal(amapUrlFor('drive'));
      else window.open(amapUrlFor('drive'), '_blank', 'noopener');
      return;
    }
    // 确保有高德底图：纯等高线模式没有底图，驾车路线画上去也看不见底图
    if (S.mode === 'contour') {
      S.mode = 'overlay';
      var mo = document.querySelector('input[name="mode"][value="overlay"]');
      if (mo) mo.checked = true;
      applyMode();
    }
    var ext = $('amapExternal');
    if (ext) ext.href = amapUrlFor('drive');
    modal.style.display = 'flex';
    if (load) { load.style.display = 'block'; load.textContent = '正在获取驾车路线…'; }
    if (card) card.style.display = 'none';

    var a = [S.navStart.lat, S.navStart.lng], b = [S.navEnd.lat, S.navEnd.lng];
    fetchDriveRoute(a, b).then(function (result) {
      if (load) load.style.display = 'none';
      if (card) card.style.display = 'block';
      var routes = result.routes || [result.main];
      var main = result.main || routes[0];
      // 画驾车路线（主路线蓝色粗线 + 备选灰蓝细线）到独立图层，不覆盖徒步路线
      if (S.driveRouteLayer && map.hasLayer(S.driveRouteLayer)) map.removeLayer(S.driveRouteLayer);
      S.driveRouteLayer = L.layerGroup();
      var mainDisp = null;
      routes.forEach(function (rt, ri) {
        var disp = rt.coords.map(function (c) { return toDisplay(c[1], c[0]); });
        if (ri === 0) mainDisp = disp;
        L.polyline(disp, ri === 0
          ? { color: '#1565c0', weight: 6, opacity: 0.92, interactive: false, smoothFactor: 3 }
          : { color: '#90a4ae', weight: 3, opacity: 0.7, interactive: false, dashArray: '6 6', smoothFactor: 3 }
        ).addTo(S.driveRouteLayer);
      });
      // 起终点标牌
      [[a, '起', '#2a8f5a'], [b, '终', '#d67038']].forEach(function (mk) {
        var ic = L.divIcon({ className: 'drive-endpoint',
          html: '<span style="background:' + mk[2] + '">' + mk[1] + '</span>',
          iconSize: [22, 22], iconAnchor: [11, 11] });
        var p = toDisplay(mk[0][1], mk[0][0]);
        L.marker(p, { icon: ic, interactive: false, pane: 'atlasLabels' }).addTo(S.driveRouteLayer);
      });
      S.driveRouteLayer.addTo(map);
      try { map.fitBounds(L.latLngBounds(mainDisp), { padding: [50, 50], maxZoom: 14 }); } catch (e) {}
      if ($('arDist')) $('arDist').textContent = (main.distance / 1000).toFixed(1) + ' km';
      if ($('arTime')) $('arTime').textContent = fmtDuration(main.duration);
      if ($('arLocal')) $('arLocal').textContent = $('rtDist') ? $('rtDist').textContent : '—';
      // 列出 1 主 + 2 备选路线（问题4）
      var list = $('arRoutes');
      if (list) {
        var labels = ['推荐', '备选 1', '备选 2'];
        list.innerHTML = routes.map(function (rt, ri) {
          return '<div class="ar-route-row' + (ri === 0 ? ' ar-route-main' : '') + '">'
            + '<span class="ar-route-tag">' + labels[ri] + '</span>'
            + '<b>' + (rt.distance / 1000).toFixed(1) + ' km</b>'
            + '<span>' + fmtDuration(rt.duration) + '</span></div>';
        }).join('') + (routes.length < 2
          ? '<div class="ar-route-none">当前起终点只返回 1 条可行驾车路线；不是每条路线都有备选，可再用高德网页导航核对。</div>'
          : '');
        list.style.display = 'block';
      }
      toast('驾车路线：' + (routes.length > 1 ? ('1 主 + ' + (routes.length - 1) + ' 备选') : '仅 1 条可行路线') + '（' + (main.distance / 1000).toFixed(1) + ' km）', 'ok');
    }).catch(function (e) {
      if (load) { load.style.display = 'block'; load.textContent = '驾车路线获取失败：' + (e.message || e) + '，请点右上角用高德网页导航'; }
      toast('驾车路线获取失败，请用高德网页导航', 'warn');
    });
  }
  // 兼容旧调用名：现在默认在软件内部显示，外部浏览器作为弹窗内兜底入口。
  function openAmapNav(kind) { showAmapNav(kind); }
  function bindAmapModal() {
    var modal = $('amapModal'); if (!modal) return;
    var close = function () {
      modal.style.display = 'none';
      // v32.1：关闭面板只收起统计卡，驾车路线保留在地图上供对照。
      // 路线清理统一由「清除路线」按钮(clearRoute)负责，避免点×就把路线也抹掉。
    };
    var x = $('amapClose'); if (x) x.addEventListener('click', close);
    modal.addEventListener('click', function (e) { if (e.target === modal) close(); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && modal.style.display !== 'none') close();
    });
  }

  /* ---------- 沿线必经桥隧/渡口：点位标注 + 路书导出 ---------- */
  function escHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function gateLabel(kind) {
    return kind === 'tunnel' ? '隧' : (kind === 'ferry' ? '渡' : '桥');
  }
  function gateRestricted(name) {
    return /高速|快速|铁路|高铁|地铁|复线/.test(name || '');
  }
  // 从导航瓦片的 gates 里筛出整条路线走廊内的全部具名通道。
  // 旧版只收 2.5km 内且按距离排序，既漏掉沿线通道，又把"经过"和"附近"混在一起。
  // 现在：路线直接经过的通道（path.gate）+ 沿线 10km 内全部通道，按行进顺序排列。
  var GATE_CORRIDOR_KM = 10;
  function collectRouteGates(path) {
    var found = [], seen = {}, keys = S._navTileKeys || [];
    if (!path || path.length < 2) return found;
    var cum = [0];
    for (var ci = 1; ci < path.length; ci++)
      cum[ci] = cum[ci - 1] + haversine(path[ci - 1].lat, path[ci - 1].lng, path[ci].lat, path[ci].lng);
    for (var ki = 0; ki < keys.length; ki++) {
      var t = NAV_MASK[keys[ki]];
      if (!t || !t.gates) continue;
      for (var gi = 0; gi < t.gates.length; gi++) {
        var g = t.gates[gi];
        if (!g || g.length < 2) continue;
        var name = g[2] || '未命名通道', kind = g[3] || 'bridge';
        var key = name + '|' + kind + '|' + Math.round(g[0] * 1000) + '|' + Math.round(g[1] * 1000);
        if (seen[key]) continue;
        var best2 = Infinity, nearIdx = -1, used = false;
        var cosLat = Math.cos(g[1] * Math.PI / 180);
        for (var pi = 0; pi < path.length; pi++) {
          var p = path[pi];
          var dx = (p.lng - g[0]) * cosLat, dy = p.lat - g[1];
          var d2 = dx * dx + dy * dy;
          if (d2 < best2) { best2 = d2; nearIdx = pi; }
          if (p.gate && p.gateName === name && d2 < 6.25) used = true; // 2.5km 内且路径点标记经过
        }
        var dist = Math.sqrt(best2) * 111.32;
        if (dist > GATE_CORRIDOR_KM && !used) continue;
        seen[key] = 1;
        var near = path[nearIdx];
        var prev = path[Math.max(0, nearIdx - 1)], next = path[Math.min(path.length - 1, nearIdx + 1)];
        found.push({ lng: g[0], lat: g[1], name: name, kind: kind,
                     dist: +dist.toFixed(2), elev: near ? Math.round(near.elev) : null,
                     used: used, along: +(nearIdx >= 0 ? cum[nearIdx] : 0).toFixed(1),
                     dir: bearingText(prev, next) });
      }
    }
    found.sort(function (a, b) { return a.along - b.along || a.dist - b.dist; });
    return found;
  }

  function renderRouteGates(gates) {
    if (S.routeGateLayer && map.hasLayer(S.routeGateLayer)) map.removeLayer(S.routeGateLayer);
    S.routeGateLayer = null;
    var box = $('routeGates');
    if (!box) return;
    box.innerHTML = '';
    if (!gates.length) {
      box.innerHTML = '<div class="gate-empty">沿线 10 km 内未发现具名桥隧/渡口（数据时点有限，不代表实际没有）</div>';
      return;
    }
    var usedCount = gates.filter(function (g) { return g.used; }).length;
    var head = document.createElement('div');
    head.className = 'gate-summary';
    head.textContent = '共 ' + gates.length + ' 处（路线直接经过 ' + usedCount + ' 处，沿线 10 km 内全部显示）';
    box.appendChild(head);
    S.routeGateLayer = L.layerGroup().addTo(map);
    gates.forEach(function (g) {
      var label = gateLabel(g.kind);
      var icon = L.divIcon({ className: 'nav-gate ng-' + g.kind,
        html: '<span>' + label + '</span>', iconSize: [20, 20], iconAnchor: [10, 10] });
      var marker = L.marker([g.lat, g.lng], { icon: icon, zIndexOffset: 1050 }).addTo(S.routeGateLayer);
      var warn = gateRestricted(g.name)
        ? '<div style="color:#c8452f;margin-top:5px">⚠ 高速/铁路通道，徒步不可通行，请另寻安全过河点</div>' : '';
      var kindCn = g.kind === 'tunnel' ? '隧道' : (g.kind === 'ferry' ? '渡口' : '桥梁');
      marker.bindPopup('<b>' + escHtml(placeName(g)) + '：经' + escHtml(g.name) + kindCn + '</b>' +
        '<br>类型：' + label + '（' + escHtml(g.kind) + '）' +
        '<br>位置：' + g.lat.toFixed(5) + '°N, ' + g.lng.toFixed(5) + '°E' +
        '<br>累计里程：' + (g.along != null ? g.along.toFixed(1) + ' km' : '—') +
        '　距路线：' + g.dist + ' km' +
        '<br>通行方向：向' + escHtml(g.dir || '—') + (g.used ? '　<b style="color:#1e7a5a">路线直接经过</b>' : '　附近通道') + warn);
      g._marker = marker;

      var item = document.createElement('div');
      item.className = 'gate-item';
      var kindCn = g.kind === 'tunnel' ? '隧道' : (g.kind === 'ferry' ? '渡口' : '桥梁');
      var warning = gateRestricted(g.name)
        ? '<small class="gate-warn">⚠ 高速/铁路机动车通道，徒步禁行，须绕行</small>' : '';
      item.innerHTML = '<span class="gate-badge ' + escHtml(g.kind) + '">' + label + '</span>' +
        '<span class="gate-main"><b>' + escHtml(placeName(g)) + '：经' + escHtml(g.name) + kindCn +
        (g.used ? ' <em class="gate-used">经过</em>' : '') + '</b>' +
        '<small>' + (g.along != null ? '里程 ' + g.along.toFixed(0) + ' km · ' : '') +
        g.lat.toFixed(4) + '°N, ' + g.lng.toFixed(4) + '°E · 距路线 ' + g.dist + ' km' +
        (g.elev == null ? '' : ' · 海拔 ' + g.elev + ' m') + '</small>' + warning + '</span>';
      item.addEventListener('click', function () {
        if (!g._marker) return;
        map.setView([g.lat, g.lng], Math.max(map.getZoom(), 12));
        g._marker.openPopup();
      });
      box.appendChild(item);
    });
  }

  function downloadFile(name, content, mime) {
    try {
      var blob = (content instanceof Blob) ? content : new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click();
      setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 1500);
      toast('已导出：' + name, 'ok');
    } catch (e) { toast('导出失败：' + e.message, 'warn'); }
  }

  // 绘制高清路线示意图（含海拔剖面）：不依赖在线底图，离线可导出
  function drawRoadbookMap(path, gates) {
    // v34：高程剖面图区加高（原 105px→210px），路书里地形起伏一眼看清。
    var W = 1400, H = 950, dpr = 2, padL = 78, padR = 56, padT = 104, padB = 285;
    var cv = document.createElement('canvas');
    cv.width = W * dpr; cv.height = H * dpr;
    var g = cv.getContext('2d'); g.scale(dpr, dpr);
    g.fillStyle = '#fbfaf6'; g.fillRect(0, 0, W, H);
    var nameA = S.navStart && S.navStart.name ? S.navStart.name : '起点';
    var nameB = S.navEnd && S.navEnd.name ? S.navEnd.name : '终点';

    var minLng = Infinity, maxLng = -Infinity, minLat = Infinity, maxLat = -Infinity;
    path.forEach(function (p) {
      minLng = Math.min(minLng, p.lng); maxLng = Math.max(maxLng, p.lng);
      minLat = Math.min(minLat, p.lat); maxLat = Math.max(maxLat, p.lat);
    });
    var midLat = (minLat + maxLat) / 2, kmx = 111.32 * Math.cos(midLat * Math.PI / 180);
    var spanX = Math.max(1, (maxLng - minLng) * kmx), spanY = Math.max(1, (maxLat - minLat) * 111.32);
    var plotW = W - padL - padR, plotH = H - padT - padB;
    var scale = Math.min(plotW / spanX, plotH / spanY);
    var ox = padL + (plotW - spanX * scale) / 2, oy = padT + (plotH - spanY * scale) / 2;
    function PX(p) { return ox + (p.lng - minLng) * kmx * scale; }
    function PY(p) { return oy + (maxLat - p.lat) * 111.32 * scale; }

    // 经纬网
    g.strokeStyle = '#e8e5dc'; g.lineWidth = 1; g.fillStyle = '#9a958a'; g.font = '11px sans-serif';
    for (var gl = Math.ceil(minLng); gl <= Math.floor(maxLng); gl++) {
      var xx = ox + (gl - minLng) * kmx * scale;
      g.beginPath(); g.moveTo(xx, padT); g.lineTo(xx, padT + plotH); g.stroke();
      g.fillText(gl + 'E', xx + 3, padT + plotH + 15);
    }
    for (var ga = Math.ceil(minLat); ga <= Math.floor(maxLat); ga++) {
      var yy = oy + (maxLat - ga) * 111.32 * scale;
      g.beginPath(); g.moveTo(padL, yy); g.lineTo(padL + plotW, yy); g.stroke();
      g.fillText(ga + 'N', 12, yy + 4);
    }

    // 标题与总览
    g.fillStyle = '#1f2d3a'; g.font = 'bold 27px "Microsoft YaHei",sans-serif';
    g.fillText('徒步路书 · ' + nameA + ' → ' + nameB, padL, 46);
    var d = $('rtDist') ? $('rtDist').textContent : '';
    var tm = $('rtTime') ? $('rtTime').textContent : '';
    var up = $('rtUp') ? $('rtUp').textContent : '';
    var mx = $('rtMax') ? $('rtMax').textContent : '';
    g.fillStyle = '#6b7280'; g.font = '13px "Microsoft YaHei",sans-serif';
    g.fillText('总距离 ' + d + '   预计耗时 ' + tm + '   累计爬升 ' + up + '   最高点 ' + mx, padL, 72);
    g.strokeStyle = '#d7d2c5'; g.beginPath(); g.moveTo(padL, 84); g.lineTo(W - padR, 84); g.stroke();

    // 路线：按分段坡度着色，蓝色为桥隧通道
    g.lineWidth = 3.2; g.lineCap = 'round'; g.lineJoin = 'round';
    for (var i = 1; i < path.length; i++) {
      var a = path[i - 1], b = path[i];
      var sd = haversine(a.lat, a.lng, b.lat, b.lng);
      var grade = sd > 0 ? (b.elev - a.elev) / (sd * 1000) : 0;
      g.strokeStyle = b.gate ? '#2f7fc4' : (Math.abs(grade) > 0.12 ? '#c46a2f' : '#1f8a6d');
      g.beginPath(); g.moveTo(PX(a), PY(a)); g.lineTo(PX(b), PY(b)); g.stroke();
    }
    // 指北针（固定朝上）
    var nx = W - padR - 22, ny = padT + 28;
    g.fillStyle = '#1f2d3a'; g.beginPath();
    g.moveTo(nx, ny - 22); g.lineTo(nx + 7, ny + 6); g.lineTo(nx, ny + 1); g.lineTo(nx - 7, ny + 6); g.closePath(); g.fill();
    g.font = 'bold 12px sans-serif'; g.fillText('N', nx - 4, ny - 27);

    function dot(p, color, text) {
      g.fillStyle = color; g.beginPath(); g.arc(PX(p), PY(p), 7, 0, Math.PI * 2); g.fill();
      g.strokeStyle = '#fff'; g.lineWidth = 2; g.stroke();
      g.fillStyle = color; g.font = 'bold 13px "Microsoft YaHei",sans-serif';
      g.fillText(text, PX(p) + 10, PY(p) - 9);
    }
    dot(path[0], '#1c7a6a', nameA);
    dot(path[path.length - 1], '#c8452f', nameB);

    // 每约 60 km 标一次行进方位（人话版）
    var cumD = 0, nextMark = 60;
    g.font = '11px "Microsoft YaHei",sans-serif';
    for (var di = 1; di < path.length; di++) {
      cumD += haversine(path[di - 1].lat, path[di - 1].lng, path[di].lat, path[di].lng);
      if (cumD >= nextMark && di + 8 < path.length) {
        var ahead = path[Math.min(path.length - 1, di + 8)];
        var mid = path[di];
        g.fillStyle = '#3b4d63';
        g.fillText('向' + bearingText(mid, ahead), PX(mid) + 7, PY(mid) + 16);
        nextMark += 60;
      }
    }

    // 最高点
    var hi = path[0];
    path.forEach(function (p) { if (p.elev > hi.elev) hi = p; });
    g.fillStyle = '#8b5cf6';
    g.beginPath(); g.moveTo(PX(hi), PY(hi) - 10); g.lineTo(PX(hi) + 8, PY(hi) + 6); g.lineTo(PX(hi) - 8, PY(hi) + 6); g.closePath(); g.fill();
    g.font = '11px "Microsoft YaHei",sans-serif';
    g.fillText('最高 ' + Math.round(hi.elev) + ' m', PX(hi) + 10, PY(hi) + 4);

    // 桥隧渡口点位：全部标注（不再截取前 10 个），文字按行错开减少重叠
    var gateRows = [];
    gates.forEach(function (gt, k) {
      var gx = ox + (gt.lng - minLng) * kmx * scale, gy = oy + (maxLat - gt.lat) * 111.32 * scale;
      g.fillStyle = gateRestricted(gt.name) ? '#c8452f' : (gt.used ? '#1e7a5a' : '#3b4d63');
      g.fillRect(gx - 3, gy - 3, 6, 6);
      g.strokeStyle = '#fff'; g.lineWidth = 1; g.strokeRect(gx - 3, gy - 3, 6, 6);
      var kindText = gt.kind === 'tunnel' ? '隧道' : (gt.kind === 'ferry' ? '渡口' : '桥');
      var label = (k + 1) + '.' + gt.name + kindText;
      var ty = gy - 7 - (k % 4) * 11;
      // 同高度文字避让：最多下移 6 行，保证全部点位都有编号标签
      for (var guard = 0; guard < 6 && gateRows.some(function (r) {
        return Math.abs(r.y - ty) < 9 && Math.abs(r.x - gx) < 90;
      }); guard++) ty += 11;
      gateRows.push({ x: gx, y: ty });
      g.font = '10px "Microsoft YaHei",sans-serif';
      g.fillText(label, gx + 6, ty);
    });

    // 比例尺
    var barKm = spanX > 600 ? 100 : (spanX > 200 ? 50 : 10);
    var barPx = barKm / kmx * scale;
    g.strokeStyle = '#333'; g.lineWidth = 2;
    g.beginPath(); g.moveTo(padL, H - 280); g.lineTo(padL + barPx, H - 280);
    g.moveTo(padL, H - 284); g.lineTo(padL, H - 276);
    g.moveTo(padL + barPx, H - 284); g.lineTo(padL + barPx, H - 276); g.stroke();
    g.fillStyle = '#333'; g.font = '11px sans-serif'; g.fillText(barKm + ' km', padL + barPx + 6, H - 276);

    // 海拔剖面（v34 加高到 200px，地形起伏更清晰）
    var profY = H - 250, profH = 200;
    g.fillStyle = '#f2efe7'; g.fillRect(padL, profY, plotW, profH);
    var cum = 0, dists = [0], minE = Infinity, maxE = -Infinity;
    for (var j = 1; j < path.length; j++) {
      cum += haversine(path[j - 1].lat, path[j - 1].lng, path[j].lat, path[j].lng);
      dists.push(cum);
      minE = Math.min(minE, path[j].elev); maxE = Math.max(maxE, path[j].elev);
    }
    var eSpan = Math.max(100, maxE - minE);
    function PX2(idx) { return padL + (dists[idx] / Math.max(1, cum)) * plotW; }
    function PY2(e) { return profY + profH - ((e - minE) / eSpan) * (profH - 18) - 9; }
    g.beginPath(); g.moveTo(PX2(0), profY + profH);
    for (var q = 0; q < path.length; q++) g.lineTo(PX2(q), PY2(path[q].elev));
    g.lineTo(PX2(path.length - 1), profY + profH); g.closePath();
    g.fillStyle = 'rgba(31,138,109,.18)'; g.fill();
    g.beginPath();
    for (var r = 0; r < path.length; r++) {
      if (r === 0) g.moveTo(PX2(r), PY2(path[r].elev)); else g.lineTo(PX2(r), PY2(path[r].elev));
    }
    g.strokeStyle = '#1f8a6d'; g.lineWidth = 1.8; g.stroke();
    g.fillStyle = '#5b6470'; g.font = '11px "Microsoft YaHei",sans-serif';
    g.fillText('海拔剖面   最低 ' + Math.round(minE) + ' m   最高 ' + Math.round(maxE) + ' m', padL, profY - 8);
    g.fillText('0 km', padL, profY + profH - 5);
    g.fillText(Math.round(cum) + ' km', padL + plotW - 42, profY + profH - 5);

    // 图例与免责
    g.fillStyle = '#6b7280'; g.font = '11px "Microsoft YaHei",sans-serif';
    g.fillText('图例：绿=平缓路段  橙=较陡路段  蓝=桥/隧/渡通道  紫三角=最高点  红方块=徒步禁行通道', padL, H - 30);
    g.fillText('基于离线 DEM 与 OpenFreeMap 通道数据估算，非官方测绘成果；仅供徒步参考，不构成户外安全依据。', padL, H - 12);
    return cv.toDataURL('image/png');
  }

  // 方位：把两点间方向翻成"东 / 东南偏东"这类人话
  function bearingText(a, b) {
    var dLat = (b.lat - a.lat) * Math.PI / 180, dLng = (b.lng - a.lng) * Math.PI / 180;
    var y = Math.sin(dLng) * Math.cos(b.lat * Math.PI / 180);
    var x = Math.cos(a.lat * Math.PI / 180) * Math.sin(b.lat * Math.PI / 180) -
            Math.sin(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) * Math.cos(dLng);
    var deg = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
    var names = ['北', '东北', '东', '东南', '南', '西南', '西', '西北'];
    var idx = Math.round(deg / 45) % 8;
    var off = ((deg + 22.5) % 45) - 22.5; // -22.5..22.5，相对主方位的偏角
    var main = names[idx];
    if (Math.abs(off) > 12) {
      var next = names[(idx + (off > 0 ? 1 : 7)) % 8];
      var side = next.indexOf('北') >= 0 ? '北' : (next.indexOf('南') >= 0 ? '南' :
                 (next.indexOf('东') >= 0 ? '东' : '西'));
      return main + '偏' + side;
    }
    return main;
  }
  // 途经地标：优先城市，其次山峰；找不到就写区域方位
  function placeName(p) {
    var c = nearestCity(p.lat, p.lng);
    if (c.dist < 45) return c.name + (c.dist > 12 ? '附近' : '');
    var best = null, bd = Infinity;
    (window.PEAK_DATA || []).forEach(function (pk) {
      var d = haversine(p.lat, p.lng, pk.lat, pk.lng);
      if (d < bd) { bd = d; best = pk; }
    });
    if (best && bd < 30) return best.n + (bd > 8 ? '一带' : '');
    return c.name + '方向';
  }

  function roadbookText(path, gates) {
    var L = [];
    var nameA = S.navStart && S.navStart.name ? S.navStart.name : '起点';
    var nameB = S.navEnd && S.navEnd.name ? S.navEnd.name : '终点';
    L.push('徒步路书：' + nameA + ' → ' + nameB);
    L.push('生成时间：' + new Date().toLocaleString('zh-CN'));
    L.push('');
    L.push('【总览】');
    L.push('总距离：' + ($('rtDist') ? $('rtDist').textContent : '—') +
           '   预计耗时：' + ($('rtTime') ? $('rtTime').textContent : '—'));
    L.push('累计爬升：' + ($('rtUp') ? $('rtUp').textContent : '—') +
           '   累计下降：' + ($('rtDown') ? $('rtDown').textContent : '—') +
           '   最高点：' + ($('rtMax') ? $('rtMax').textContent : '—'));
    L.push('最大坡度：' + ($('rtGrade') ? $('rtGrade').textContent : '—'));
    L.push('地形构成：' + ($('rtTerrain') ? $('rtTerrain').textContent : '—'));
    L.push('');
    L.push('【分段说明（每约 60 km 一段）】');
    var cum = 0, segStart = 0, segNo = 1, segKm = 60;
    for (var i = 1; i < path.length; i++) {
      cum += haversine(path[i - 1].lat, path[i - 1].lng, path[i].lat, path[i].lng);
      if (cum >= segKm * segNo || i === path.length - 1) {
        var seg = path.slice(segStart, i + 1);
        var se = 0, su = 0, sd = 0, hiE = -Infinity, loE = Infinity;
        for (var k = 1; k < seg.length; k++) {
          var dd = haversine(seg[k - 1].lat, seg[k - 1].lng, seg[k].lat, seg[k].lng);
          se += dd;
          var dh = seg[k].elev - seg[k - 1].elev;
          if (dh > 0) su += dh; else sd -= dh;
          hiE = Math.max(hiE, seg[k].elev); loE = Math.min(loE, seg[k].elev);
        }
        var s0 = seg[0], s1 = seg[seg.length - 1];
        var dir = bearingText(s0, s1);
        var terrain = su > 1500 ? '起伏较大、以山地爬升为主'
                    : (su > 600 ? '缓坡与丘陵相间' : '以平缓路段为主');
        L.push('第' + segNo + '段：从' + placeName(s0) + '向' + dir + '行走约 ' + se.toFixed(0) +
               ' km，到达' + placeName(s1));
        L.push('  海拔 ' + Math.round(loE) + '–' + Math.round(hiE) + ' m，爬升 ' + Math.round(su) +
               ' m / 下降 ' + Math.round(sd) + ' m；' + terrain + '。');
        segStart = i; segNo++;
      }
    }
    L.push('');
    L.push('【沿线必经桥隧 / 渡口（含通行方向）】');
    var usedCnt = gates.filter(function (g) { return g.used; }).length;
    L.push('  沿线 10 km 内共 ' + gates.length + ' 处，路线直接经过 ' + usedCnt + ' 处；以下按行进顺序全部列出。');
    if (!gates.length) L.push('  沿线未发现具名桥隧/渡口（数据时点有限，不代表实际没有）。');
    gates.forEach(function (g, idx) {
      var kindCn = g.kind === 'tunnel' ? '隧道' : (g.kind === 'ferry' ? '渡口' : '桥梁');
      var where = placeName(g);
      var restricted = gateRestricted(g.name);
      var advice = restricted ? '属高速/铁路机动车通道，徒步不可通行，必须另找安全绕行路线'
                              : '请现场核实是否允许徒步通行';
      L.push('  ' + (idx + 1) + '. ' + where + '：经「' + g.name + '」' + kindCn +
             '通过（累计里程约 ' + (g.along != null ? g.along.toFixed(0) + ' km' : '—') +
             '，向' + (g.dir || '—') + '通行；位置 ' + g.lat.toFixed(4) + '°N,' + g.lng.toFixed(4) +
             '°E，距规划路线 ' + g.dist + ' km' + (g.used ? '，路线直接经过' : '，附近备选') + '）；' + advice + '。');
    });
    L.push('');
    L.push('【风险提示】');
    L.push('  · 高速/铁路桥隧为机动车通道，徒步不可通行，须另寻安全过河点或绕行。');
    L.push('  · 累计爬升为粗网格 DEM 分段统计，长路线可能明显偏高，请结合实地路况修正。');
    L.push('  · 路线为几何最优化结果，并非既有道路或古道，徒步前须核对实地通行条件。');
    L.push('  · 本路书非官方测绘成果，仅供研究参考，不构成导航或户外安全依据。');
    return L.join('\n');
  }

  function roadbookHtml(png, text, title) {
    return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
      '<title>' + escHtml(title) + '</title><style>' +
      'body{font-family:"Microsoft YaHei",sans-serif;color:#1f2d3a;margin:0;background:#fff}' +
      '.wrap{max-width:1100px;margin:auto;padding:24px}h1{font-size:22px;margin:0 0 12px}' +
      'img{width:100%;border:1px solid #ddd;border-radius:6px}pre{white-space:pre-wrap;word-break:break-word;' +
      'font:13px/1.8 "Microsoft YaHei",sans-serif;background:#f8f9fa;padding:16px;border-radius:6px}' +
      '@media print{.wrap{padding:0}img{max-height:60vh}}</style></head><body><div class="wrap">' +
      '<h1>' + escHtml(title) + '</h1><img src="' + png + '" alt="路线图"><pre>' +
      escHtml(text) + '</pre></div></body></html>';
  }

  var RB = { png: '', text: '', title: '' };
  function openRoadbook() {
    if (!S.lastPath || S.lastPath.length < 2) { toast('请先规划路线', 'warn'); return; }
    RB.png = drawRoadbookMap(S.lastPath, S.routeGates || []);
    RB.text = roadbookText(S.lastPath, S.routeGates || []);
    RB.title = '徒步路书 · ' + ((S.navStart && S.navStart.name) || '起点') + ' → ' +
               ((S.navEnd && S.navEnd.name) || '终点');
    $('rbTitle').textContent = RB.title;
    $('rbImage').src = RB.png;
    $('rbText').textContent = RB.text;
    $('rbModal').style.display = 'flex';
  }
  function bindRoadbookUI() {
    var b = $('btnRoadbook'); if (b) b.addEventListener('click', openRoadbook);
    var aw = $('btnAmapWalk'); if (aw) aw.addEventListener('click', function () { openAmapNav('walk'); });
    var ad = $('btnAmapDrive'); if (ad) ad.addEventListener('click', function () { openAmapNav('drive'); });
    var ac = $('btnCopyCompare'); if (ac) ac.addEventListener('click', function () {
      if (!amapCompare) { toast('请先规划路线', 'warn'); return; }
      var ta = document.createElement('textarea');
      ta.value = amapCompare.text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); toast('对比文本已复制', 'ok'); }
      catch (e) { toast('复制失败，请手动选择文本', 'warn'); }
      document.body.removeChild(ta);
    });
    var c = $('rbClose'); if (c) c.addEventListener('click', function () { $('rbModal').style.display = 'none'; });
    var modal = $('rbModal');
    if (modal) modal.addEventListener('click', function (e) { if (e.target === modal) modal.style.display = 'none'; });
    var safeName = function () { return RB.title.replace(/[^\w\u4e00-\u9fa5-]+/g, '_'); };
    var sp = $('rbSavePng'); if (sp) sp.addEventListener('click', function () {
      downloadFile(safeName() + '_路线图.png', RB.png, 'image/png');
    });
    var sh = $('rbSaveHtml'); if (sh) sh.addEventListener('click', function () {
      downloadFile(safeName() + '_路书.html', roadbookHtml(RB.png, RB.text, RB.title), 'text/html;charset=utf-8');
    });
    var pr = $('rbPrint'); if (pr) pr.addEventListener('click', function () {
      var w = window.open('', '_blank');
      if (w) {
        w.document.write(roadbookHtml(RB.png, RB.text, RB.title)); w.document.close();
        setTimeout(function () { try { w.print(); } catch (e) {} }, 400);
      } else window.print();
    });
  }

  /* ---------- 性能 HUD：CPU / 内存 / GPU 占用 + WebGL 实际绘制证据 ---------- */
  var perfState = { fps: 0, frames: 0, lastSecond: 0, busyMs: 0, lastBusyMs: 0, lastBusyTs: 0 };
  function fmtPct(v) { return (v == null || !isFinite(v)) ? '—' : (+v).toFixed(1) + '%'; }
  function updatePerfHud() {
    var sys = window.__sysMetrics || null;
    var st = (glRenderer && glRenderer.ok) ? glRenderer.stats() : null;
    var now = performance.now();
    var dt = perfState.lastBusyTs ? now - perfState.lastBusyTs : 0;
    var busyPct = dt > 0 ? Math.min(100, (perfState.busyMs - perfState.lastBusyMs) / dt * 100) : 0;
    perfState.lastBusyMs = perfState.busyMs; perfState.lastBusyTs = now;

    var cpuEl = $('phCpu'), cpuApp = $('phCpuApp');
    if (sys) {
      cpuEl.textContent = fmtPct(sys.sysCpu);
      cpuApp.textContent = '应用 ' + fmtPct(sys.appCpu);
    } else {
      cpuEl.textContent = fmtPct(busyPct) + '*';
      cpuApp.textContent = '页面忙时估算';
    }
    var memEl = $('phMem'), memApp = $('phMemApp');
    if (sys) {
      memEl.textContent = fmtPct(sys.memUsedPct);
      memApp.textContent = '应用 ' + sys.appMemMB.toFixed(0) + ' MB';
    } else if (performance.memory) {
      var mm = performance.memory;
      memEl.textContent = (mm.usedJSHeapSize / 1048576).toFixed(0) + ' MB*';
      memApp.textContent = 'JS 堆 ' + fmtPct(mm.usedJSHeapSize / mm.jsHeapSizeLimit * 100);
    }
    var gpuEl = $('phGpu'), gpuNote = $('phGpuNote'), gpuName = $('phGpuName');
    if (sys && sys.gpu != null) gpuEl.textContent = fmtPct(sys.gpu);
    else gpuEl.textContent = st ? 'WebGL' : '未用';
    gpuNote.textContent = sys && sys.gpuNote ? sys.gpuNote
      : (st ? '浏览器不开放占用率，见下方绘制统计' : 'Canvas 降级，未使用 GPU');
    gpuName.textContent = st && st.renderer ? '显卡：' + st.renderer : '显卡：未启用 WebGL';
    var verts = st ? st.vertices : 0;
    $('phDraw').textContent = '绘制 ' + (st ? st.drawCalls : 0) + ' 次 · ' +
      (verts >= 1000 ? (verts / 1000).toFixed(0) + 'k' : verts) + ' 顶点' +
      (st && st.skippedSegments ? ' · 抽段 ' + st.skippedSegments : '');
    $('phFps').textContent = '帧率 ' + (perfState.fps || '—') + ' fps · 提交 ' +
      (st ? st.avgFrameMs.toFixed(1) : '—') + ' ms · 上传 ' +
      (st ? st.uploadMs.toFixed(0) : '—') + ' ms';
    if ($('stGpu')) $('stGpu').textContent = (sys && sys.gpu != null)
      ? fmtPct(sys.gpu) : (st ? 'WebGL' : 'Canvas');
  }
  function initPerfHud() {
    if (window.__desktopMetrics) {
      try {
        window.__desktopMetrics.onSample(function (m) { window.__sysMetrics = m; });
        window.__desktopMetrics.get().then(function (m) { if (m) window.__sysMetrics = m; }).catch(function () {});
      } catch (e) {}
    }
    if (window.PerformanceObserver) {
      try {
        var po = new PerformanceObserver(function (list) {
          list.getEntries().forEach(function (e) { perfState.busyMs += e.duration || 0; });
        });
        po.observe({ entryTypes: ['longtask'] });
      } catch (e) {}
    }
    perfState.lastSecond = performance.now();
    function frame(t) {
      perfState.frames++;
      if (t - perfState.lastSecond >= 1000) {
        perfState.fps = Math.round(perfState.frames * 1000 / (t - perfState.lastSecond));
        perfState.frames = 0; perfState.lastSecond = t;
      }
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
    setInterval(updatePerfHud, 500);
    var btn = $('perfToggle');
    if (btn) btn.addEventListener('click', function () {
      var hud = $('perfHud');
      hud.classList.toggle('collapsed');
      btn.textContent = hud.classList.contains('collapsed') ? '+' : '−';
    });
    updatePerfHud();
  }

  // 调试/验证接口（tools/verify_nav.mjs 用）
  window.__nav = {
    ensureRouteTiles: ensureRouteTiles, computeRoute: computeRoute,
    elevAt: elevAt, navMaskAt: navMaskAt, navGateName: navGateName,
    NAV_DEM: NAV_DEM, NAV_MASK: NAV_MASK, NAVZ: NAVZ, NAVN: NAVN,
    slopeFeasibility: slopeFeasibility,
    computeRoute: computeRoute, S: S,
    collectRouteGates: collectRouteGates, drawRoadbookMap: drawRoadbookMap,
    roadbookText: roadbookText, openRoadbook: openRoadbook, RB: RB,
    updateFineTiles: updateFineTiles, renderFineTile: renderFineTile,
    decimateLine: decimateLine, renderTol: renderTol,
    tileLines: tileLines, fineIntervalForZoom: fineIntervalForZoom,
    overviewIntervalForZoom: overviewIntervalForZoom, renderOverview: renderOverview,
    ensureDemTile: ensureDemTile, addMeasurePoint: addMeasurePoint,
    toggleMeasure: toggleMeasure, clearMeasure: clearMeasure,
    updateGeoNames: updateGeoNames, fetchDriveRoute: fetchDriveRoute, demWorker: demWorker,
    measureElevWithSource: measureElevWithSource, // v34 测试钩子：验证测高兜底
    showAmapNav: showAmapNav, amapUrlFor: amapUrlFor, fillAmapCompare: fillAmapCompare,
    amapState: function () { return { url: amapUrlFor(amapModalKind), kind: amapModalKind,
      open: !!($('amapModal') && $('amapModal').style.display !== 'none') }; },
    USE_WEBGL: function () { return !!(glRenderer && glRenderer.ok); },
    glStats: function () { return glRenderer ? glRenderer.stats() : { ok: false }; },
    glPerf: function () { return Object.assign({}, window.__glPerf, {
      pendingVerts: estimatePendingVerts() }); },
    sysMetrics: function () { return window.__sysMetrics || null; }
  };

  function boot() {
    if ($('stBuild')) $('stBuild').textContent = BUILD;
    if ($('aboutBuild')) $('aboutBuild').textContent = BUILD;
    if ($('aboutBuildNote')) $('aboutBuildNote').textContent = '（2026-12-26 · v35 内存根治：DEM 改 Int16 + 有界 LRU、Worker 切片解码；v34 概览按视野裁剪、低内存减采样、路书剖面图加大、测高全国粗网格兜底）';
    bindUI();
    bindRoadbookUI();
    bindAmapModal();
    bindMeasureUI();
    initMap();
    initTintLayer();
    buildPlaces();
    updateLegend();
    initSW();
    updateNet();
    updateCacheStats();
    initPerfHud();
    // 全国包后台预载：用原生 script 标签，避免 loadScript 缓存状态异常
    (function preloadChina() {
      loadFineIndex(function (idx) {
        $('packageInfo').textContent = idx
          ? '全国精细包已就绪：' + idx.tiles.length + ' 个矢量瓦片 · 20m 等高距 · 放大自动解析细节'
          : '全国精细包数据异常';
      });
    })();
    toast(/[?&]safe=1(?:&|$)/.test(location.search)
      ? '显卡异常，已用安全渲染模式启动 · 全国 20m 视图可用'
      : '已载入全国 20m 视图 · 离线可用');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
