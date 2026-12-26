/* WebGL 等高线渲染器（原生 WebGL1，零依赖）
 * 设计要点（对标高德低卡顿）：
 *  1. 顶点存 Web Mercator 归一化坐标 [0,1]，一次性上传显存常驻；
 *  2. 平移/缩放只改 uniform（中心点 + 世界像素比例），不重传顶点、不重建图层；
 *  3. 所有折线拆成 LINES 顶点对，少量 draw call 批量绘制；
 *  4. 屏幕外线段由 GPU 裁剪，CPU 无逐线开销。
 * 降级：WebGL 不可用时返回 null，调用方回退 Leaflet Canvas。
 */
(function (global) {
  'use strict';

  // 顶点直接吃经纬度（度），Web Mercator 投影在 GPU 逐顶点并行完成——
  // CPU 侧只做数组展平，不再逐点 Math.log/sin，精细瓦片 900 万点的转换开销从 ~500ms 降到接近 0。
  var VS = [
    'attribute vec2 a_lnglat;',
    'attribute float a_level;',    // 该顶点所属等高线高程（米），用于分层设色
    'uniform vec2 u_center;',      // 视野中心的 mercator [0,1]
    'uniform float u_scale;',      // 256 * 2^z
    'uniform vec2 u_view;',
    'uniform float u_gcj;',        // 1=把 WGS84 顶点转 GCJ-02 后投影
    'uniform float u_colorize;',   // 1=按海拔分层设色，0=标准棕褐计曲线
    'uniform vec3 u_pal0; uniform vec3 u_pal1; uniform vec3 u_pal2;',
    'uniform vec3 u_pal3; uniform vec3 u_pal4; uniform vec3 u_pal5; uniform vec3 u_pal6;',
    'uniform vec3 u_pal7; uniform vec3 u_pal8; uniform vec3 u_pal9;',
    'varying vec3 v_color;',
    'const float PI = 3.141592653589793;',
    'float tLat(float x, float y){',
    '  float r = -100.0 + 2.0*x + 3.0*y + 0.2*y*y + 0.1*x*y + 0.2*sqrt(abs(x));',
    '  r += (20.0*sin(6.0*x*PI) + 20.0*sin(2.0*x*PI)) * 2.0/3.0;',
    '  r += (20.0*sin(y*PI) + 40.0*sin(y/3.0*PI)) * 2.0/3.0;',
    '  r += (160.0*sin(y/12.0*PI) + 320.0*sin(y*PI/30.0)) * 2.0/3.0;',
    '  return r;',
    '}',
    'float tLng(float x, float y){',
    '  float r = 300.0 + x + 2.0*y + 0.1*x*x + 0.1*x*y + 0.1*sqrt(abs(x));',
    '  r += (20.0*sin(6.0*x*PI) + 20.0*sin(2.0*x*PI)) * 2.0/3.0;',
    '  r += (20.0*sin(x*PI) + 40.0*sin(x/3.0*PI)) * 2.0/3.0;',
    '  r += (150.0*sin(x/12.0*PI) + 300.0*sin(x/30.0*PI)) * 2.0/3.0;',
    '  return r;',
    '}',
    'vec2 toGcj(vec2 ll){',
    '  if (ll.x < 73.66 || ll.x > 135.05 || ll.y < 3.86 || ll.y > 53.55) return ll;',
    '  float a = 6378245.0, ee = 0.00669342162296594323;',
    '  float x = ll.x - 105.0, y = ll.y - 35.0;',
    '  float dLat = tLat(x, y), dLng = tLng(x, y);',
    '  float radLat = ll.y / 180.0 * PI;',
    '  float magic = 1.0 - ee * sin(radLat) * sin(radLat);',
    '  float sqrtMagic = sqrt(magic);',
    '  dLat = (dLat * 180.0) / ((a*(1.0-ee))/(magic*sqrtMagic) * PI);',
    '  dLng = (dLng * 180.0) / (a/sqrtMagic*cos(radLat) * PI);',
    '  return vec2(ll.x + dLng, ll.y + dLat);',
    '}',
    'vec2 merc(vec2 ll){',
    '  float x = (ll.x + 180.0) / 360.0;',
    '  float s = clamp(ll.y, -85.0, 85.0) * PI / 180.0;',
    '  float y = 0.5 - log((1.0 + sin(s)) / (1.0 - sin(s))) / (4.0 * PI);',
    '  return vec2(x, y);',
    '}',
    'vec3 levelColor(float lv){',
    '  if (lv < 200.0) return u_pal0;',
    '  if (lv < 500.0) return u_pal1;',
    '  if (lv < 1000.0) return u_pal2;',
    '  if (lv < 2000.0) return u_pal3;',
    '  if (lv < 3000.0) return u_pal4;',
    '  if (lv < 4000.0) return u_pal5;',
    '  if (lv < 5000.0) return u_pal6;',
    '  if (lv < 6000.0) return u_pal7;',
    '  if (lv < 7000.0) return u_pal8;',
    '  return u_pal9;',
    '}',
    'void main(){',
    '  vec2 ll = u_gcj > 0.5 ? toGcj(a_lnglat) : a_lnglat;',
    '  vec2 world = merc(ll) * u_scale;',
    '  vec2 ctr = u_center * u_scale;',
    '  vec2 screen = world - ctr + u_view * 0.5;',
    '  vec2 ndc = screen / (u_view * 0.5) - 1.0;',
    '  gl_Position = vec4(ndc.x, -ndc.y, 0.0, 1.0);',
    '  v_color = levelColor(a_level);',
    '}'
  ].join('\n');

  var FS = [
    'precision mediump float;',
    'uniform vec3 u_minor;',
    'uniform vec3 u_index;',
    'uniform float u_opacity;',
    'uniform float u_isIndex;',
    'uniform float u_colorize;',
    'varying vec3 v_color;',
    'void main(){',
    '  vec3 c = mix(u_minor, u_index, u_isIndex);',
    '  c = mix(c, v_color, u_colorize);',
    '  gl_FragColor = vec4(c, u_opacity);',
    '}'
  ].join('\n');

  function compile(gl, type, src) {
    var s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      global.console && console.warn('WebGL shader:', gl.getShaderInfoLog(s));
      gl.deleteShader(s); return null;
    }
    return s;
  }

  function ContourGL(canvas) {
    this.canvas = canvas;
    this.gl = null;
    this.ok = false;
    this.version = 0;
    try {
      // 关闭 MSAA：百万级 LINES 的 MSAA 会显著拉高 GPU 填充开销，
      // 1px 等高线肉眼差异很小，帧稳定性优先。
      var gl = canvas.getContext('webgl', { alpha: true, antialias: false, premultipliedAlpha: false, powerPreference: 'high-performance' })
            || canvas.getContext('experimental-webgl', { alpha: true, antialias: false, powerPreference: 'high-performance' });
      if (!gl) return;
      var vs = compile(gl, gl.VERTEX_SHADER, VS), fs = compile(gl, gl.FRAGMENT_SHADER, FS);
      if (!vs || !fs) return;
      var p = gl.createProgram();
      gl.attachShader(p, vs); gl.attachShader(p, fs); gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
        global.console && console.warn('WebGL link:', gl.getProgramInfoLog(p)); return;
      }
      gl.useProgram(p);
      this.gl = gl; this.prog = p;
      this.aPos = gl.getAttribLocation(p, 'a_lnglat');
      this.aLevel = gl.getAttribLocation(p, 'a_level');
      this.uCenter = gl.getUniformLocation(p, 'u_center');
      this.uScale = gl.getUniformLocation(p, 'u_scale');
      this.uView = gl.getUniformLocation(p, 'u_view');
      this.uMinor = gl.getUniformLocation(p, 'u_minor');
      this.uIndex = gl.getUniformLocation(p, 'u_index');
      this.uOpacity = gl.getUniformLocation(p, 'u_opacity');
      this.uIsIndex = gl.getUniformLocation(p, 'u_isIndex');
      this.uGcj = gl.getUniformLocation(p, 'u_gcj');
      this.uColorize = gl.getUniformLocation(p, 'u_colorize');
      this.uPalette = [
        gl.getUniformLocation(p, 'u_pal0'), gl.getUniformLocation(p, 'u_pal1'),
        gl.getUniformLocation(p, 'u_pal2'), gl.getUniformLocation(p, 'u_pal3'),
        gl.getUniformLocation(p, 'u_pal4'), gl.getUniformLocation(p, 'u_pal5'),
        gl.getUniformLocation(p, 'u_pal6'), gl.getUniformLocation(p, 'u_pal7'),
        gl.getUniformLocation(p, 'u_pal8'), gl.getUniformLocation(p, 'u_pal9')
      ];
      this.bufMinor = gl.createBuffer();
      this.bufIndex = gl.createBuffer();
      this.countMinor = 0; this.countIndex = 0;
      this.center = [0.5, 0.5]; this.scale = 256; this.view = [1, 1];
      this.colorMinor = [0.59, 0.41, 0.26];
      this.colorIndex = [0.48, 0.29, 0.17];
      this.opacity = 1;
      this.colorize = 0;
      // 与 app.js levelRgb 完全一致：10 档，上限 8000，高海拔每 1000m 一档
      this.palette = [
        [46,158,110], [96,176,92], [186,190,70], [230,178,60],
        [224,132,52], [206,92,60], [178,64,78], [150,52,116],
        [122,48,132], [96,40,116]
      ].map(function (c) { return [c[0]/255, c[1]/255, c[2]/255]; });
      // 显卡型号：WEBGL_debug_renderer_info 在 Chrome/Edge 通常可用；
      // 不可用时退回 gl.RENDERER。HUD 用它回答"到底有没有用 GPU"。
      try {
        var dbg = gl.getExtension('WEBGL_debug_renderer_info');
        this.renderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)
                            : gl.getParameter(gl.RENDERER);
        this.vendor = dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL)
                          : gl.getParameter(gl.VENDOR);
      } catch (e) {
        this.renderer = String(gl.getParameter(gl.RENDERER) || 'WebGL');
        this.vendor = '';
      }
      this.drawCalls = 0;
      this.frameCount = 0;
      this.lastFrameMs = 0;
      this.avgFrameMs = 0;
      this.uploadMs = 0;
      this.skippedSegments = 0;
      this.ok = true;
    } catch (e) {
      global.console && console.warn('WebGL init:', e && e.message);
    }
  }

  // entries: [{ idx:0|1, lines:[[ [lng,lat], ...], ...] }]（投影在 shader 内完成）
  // 关键防卡死：先在 CPU 只数线段（不建巨型 JS 数组），再按顶点预算抽段，
  // 直接写 Float32Array 上传。旧版 dst.push 两支数组在 z11 会产生数千万次 push，
  // 主线程被拖死且内存瞬时翻倍——这正是"放大缩小卡死"的根因。
  ContourGL.prototype.setData = function (entries, maxVerts) {
    if (!this.ok) return;
    var t0 = (global.performance && performance.now) ? performance.now() : Date.now();
    var gl = this.gl;
    maxVerts = maxVerts || 1200000;
    var e, k, q, ln, lines;
    // 每个 entry 是一个高程层级的整批折线。先只数段，不建巨型 JS 数组。
    var segs = new Array(entries.length), minorVerts = 0, indexVerts = 0;
    for (e = 0; e < entries.length; e++) {
      var s = 0; lines = entries[e].lines;
      for (k = 0; k < lines.length; k++) {
        ln = lines[k];
        if (ln && ln.length > 1) s += ln.length - 1;
      }
      segs[e] = s;
      if (entries[e].idx) indexVerts += 2 * s; else minorVerts += 2 * s;
    }
    // 过载时按「整层」抽稀：计曲线（idx）比首曲线保留更密，但两者都受预算约束。
    // 旧版只抽首曲线、计曲线全留，z9 复杂山区计曲线就 500 万顶点，预算形同虚设。
    // 绝不丢单段、也不把抽稀倍率写回视图状态——那会把等高线切成碎段/交叉三角。
    var layerStep = 1, estVerts = indexVerts + minorVerts;
    if (estVerts > maxVerts) {
      for (var st = 2; st <= 32; st++) {
        var mv = 0, iv = 0, mn = 0, inn = 0, mStep = Math.max(1, Math.ceil(st / 2));
        for (e = 0; e < entries.length; e++) {
          var s2 = segs[e];
          if (entries[e].idx) { inn++; if (inn === 1 || inn % mStep === 0) iv += 2 * s2; }
          else { mn++; if (mn === 1 || mn % st === 0) mv += 2 * s2; }
        }
        if (mv + iv <= maxVerts) { layerStep = st; break; }
      }
      if (layerStep === 1) layerStep = 32;
    }
    var minorNo = 0, indexNo = 0, keepMinorSegs = 0, keepIndexSegs = 0, skipped = 0;
    var keep = new Array(entries.length);
    var indexKeepStep = Math.max(1, Math.ceil(layerStep / 2));
    for (e = 0; e < entries.length; e++) {
      var idx = entries[e].idx ? 1 : 0;
      var kp;
      if (idx) { indexNo++; kp = layerStep === 1 || indexNo === 1 || indexNo % indexKeepStep === 0; }
      else { minorNo++; kp = layerStep === 1 || minorNo === 1 || minorNo % layerStep === 0; }
      keep[e] = kp;
      if (kp) { if (idx) keepIndexSegs += segs[e]; else keepMinorSegs += segs[e]; }
      else skipped += segs[e];
    }
    // 每顶点 3 floats：lng, lat, level（分层设色用）。段 = 2 顶点 = 6 floats。
    var minor = new Float32Array(keepMinorSegs * 6);
    var index = new Float32Array(keepIndexSegs * 6);
    var mi = 0, ii = 0;
    for (e = 0; e < entries.length; e++) {
      if (!keep[e]) continue;
      var idx2 = entries[e].idx ? 1 : 0;
      lines = entries[e].lines;
      var dst = idx2 ? index : minor, pos = idx2 ? ii : mi;
      for (k = 0; k < lines.length; k++) {
        ln = lines[k];
        if (!ln || ln.length < 2) continue;
        var lv = entries[e].level || 0;
        for (q = 1; q < ln.length; q++) {
          dst[pos++] = ln[q - 1][0]; dst[pos++] = ln[q - 1][1]; dst[pos++] = lv;
          dst[pos++] = ln[q][0];     dst[pos++] = ln[q][1];     dst[pos++] = lv;
        }
      }
      if (idx2) ii = pos; else mi = pos;
    }
    this.countMinor = mi / 3;
    this.countIndex = ii / 3;
    this.skippedSegments = skipped;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bufMinor);
    gl.bufferData(gl.ARRAY_BUFFER, minor, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bufIndex);
    gl.bufferData(gl.ARRAY_BUFFER, index, gl.STATIC_DRAW);
    var t1 = (global.performance && performance.now) ? performance.now() : Date.now();
    this.uploadMs = t1 - t0;
  };

  ContourGL.prototype.setView = function (center, scale, view) {
    if (!this.ok) return;
    this.center = center; this.scale = scale; this.view = view;
  };

  ContourGL.prototype.setStyle = function (minor, indexColor, opacity, gcj, colorize, palette) {
    if (!this.ok) return;
    if (minor) this.colorMinor = minor;
    if (indexColor) this.colorIndex = indexColor;
    if (typeof opacity === 'number') this.opacity = opacity;
    if (typeof gcj === 'number') this.gcj = gcj;
    if (typeof colorize === 'number') this.colorize = colorize;
    if (palette && palette.length === 10) this.palette = palette;
  };

  ContourGL.prototype.clear = function () {
    if (!this.ok) return;
    this.countMinor = 0; this.countIndex = 0;
  };

  ContourGL.prototype.render = function () {
    if (!this.ok) return;
    var t0 = (global.performance && performance.now) ? performance.now() : Date.now();
    var gl = this.gl, w = this.view[0], h = this.view[1];
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w; this.canvas.height = h;
    }
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    this.drawCalls = 0;
    if (!this.countMinor && !this.countIndex) {
      this.frameCount++;
      this.lastFrameMs = ((global.performance && performance.now) ? performance.now() : Date.now()) - t0;
      this.avgFrameMs = this.avgFrameMs * 0.9 + this.lastFrameMs * 0.1;
      return;
    }
    gl.useProgram(this.prog);
    gl.uniform2f(this.uCenter, this.center[0], this.center[1]);
    gl.uniform1f(this.uScale, this.scale);
    gl.uniform2f(this.uView, w, h);
    gl.uniform3fv(this.uMinor, this.colorMinor);
    gl.uniform3fv(this.uIndex, this.colorIndex);
    gl.uniform1f(this.uOpacity, this.opacity);
    gl.uniform1f(this.uGcj, this.gcj || 0);
    gl.uniform1f(this.uColorize, this.colorize);
    for (var pi = 0; pi < 10; pi++) gl.uniform3fv(this.uPalette[pi], this.palette[pi]);
    gl.enableVertexAttribArray(this.aPos);
    gl.enableVertexAttribArray(this.aLevel);
    // 首曲线（细/浅）
    gl.uniform1f(this.uIsIndex, 0);
    if (this.countMinor) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.bufMinor);
      gl.vertexAttribPointer(this.aPos, 2, gl.FLOAT, false, 12, 0);
      gl.vertexAttribPointer(this.aLevel, 1, gl.FLOAT, false, 12, 8);
      gl.drawArrays(gl.LINES, 0, this.countMinor);
      this.drawCalls++;
    }
    // 计曲线（粗/深）：能加粗的平台用 lineWidth(2)，其余靠颜色区分
    gl.uniform1f(this.uIsIndex, 1);
    if (this.countIndex) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.bufIndex);
      gl.vertexAttribPointer(this.aPos, 2, gl.FLOAT, false, 12, 0);
      gl.vertexAttribPointer(this.aLevel, 1, gl.FLOAT, false, 12, 8);
      try { gl.lineWidth(2); } catch (e) {}
      gl.drawArrays(gl.LINES, 0, this.countIndex);
      this.drawCalls++;
      try { gl.lineWidth(1); } catch (e) {}
    }
    var t1 = (global.performance && performance.now) ? performance.now() : Date.now();
    this.frameCount++;
    this.lastFrameMs = t1 - t0;
    this.avgFrameMs = this.frameCount === 1 ? this.lastFrameMs
      : this.avgFrameMs * 0.9 + this.lastFrameMs * 0.1;
  };

  ContourGL.prototype.stats = function () {
    return { ok: this.ok, minor: this.countMinor, index: this.countIndex,
      vertices: this.countMinor + this.countIndex,
      renderer: this.renderer || '', vendor: this.vendor || '',
      drawCalls: this.drawCalls || 0, frames: this.frameCount || 0,
      frameMs: this.lastFrameMs || 0, avgFrameMs: this.avgFrameMs || 0,
      uploadMs: this.uploadMs || 0, skippedSegments: this.skippedSegments || 0,
      colorize: this.colorize || 0 };
  };

  global.ContourGL = ContourGL;
})(window);
