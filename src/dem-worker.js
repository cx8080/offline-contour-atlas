/* DEM 瓦片解析 Worker —— v24
   把 54MB 瓦片的 fetch + text + JSON.parse + 400 万格点 varint 解码
   全部放到后台线程，主线程只接收解码好的 Int16Array（结构化克隆/转移），
   彻底根治“地图上点测量点卡死”。

   请求：{id, dir:'dem'|'navmask', key, bust}
   响应：{id, ok:true, key, dir, meta:{w,h,x0,y0,step}, buf:ArrayBuffer}
         {id, ok:false, key, dir, error}
*/
(function () {
  var B64_LUT = null;
  function b64(s) {
    if (!B64_LUT) {
      B64_LUT = new Uint8Array(128);
      var c = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
      for (var i = 0; i < c.length; i++) B64_LUT[c.charCodeAt(i)] = i;
    }
    var len = s.length, pad = 0, out, o = 0, acc = 0, bits = 0, k, ch, v;
    if (len && s.charCodeAt(len - 1) === 61) pad++;
    if (len > 1 && s.charCodeAt(len - 2) === 61) pad++;
    out = new Uint8Array((len * 3) / 4 - pad);
    for (k = 0; k < len; k++) {
      ch = s.charCodeAt(k);
      if (ch === 61) break;
      v = B64_LUT[ch];
      if (v === undefined) continue;
      acc = (acc << 6) | v; bits += 6;
      if (bits >= 8) { bits -= 8; out[o++] = (acc >> bits) & 0xFF; }
    }
    return out.subarray(0, o);
  }
  // DEM：平面外推预测 + zigzag varint（与 app.js navDecodeDem 等价）
  function decodeDem(o) {
    var buf = b64(o.b64), w = o.w, h = o.h, n = w * h;
    var elev = new Int16Array(n), i = 0, p = 0; // v34m: 高程在 ±32767m 内，Int16 省一半内存
    function rd() {
      var v = 0, sh = 0, b;
      do { b = buf[i++]; v |= (b & 0x7F) << sh; sh += 7; } while (b & 0x80);
      return v;
    }
    var x = 0, y = 0, cur = 0, z, d;
    for (p = 0; p < n; p++) {
      z = rd(); d = (z >>> 1) ^ -(z & 1);
      if (p === 0) cur = d;
      else if (y === 0) cur = elev[p - 1] + d;
      else if (x === 0) cur = elev[p - w] + d;
      else cur = d + elev[p - 1] + elev[p - w] - elev[p - w - 1];
      elev[p] = cur;
      if (++x === w) { x = 0; y++; }
    }
    return elev;
  }
  // 掩膜：位打包 + RLE
  function decodeMask(b64s, n) {
    var buf = b64(b64s), bits = new Uint8Array(n), i = 0, p = 0, k, v, cnt, sh, b, bit;
    while (i < buf.length && p < n) {
      v = buf[i++]; cnt = 0; sh = 0;
      do { b = buf[i++]; cnt |= (b & 0x7F) << sh; sh += 7; } while (b & 0x80);
      for (k = 0; k < cnt && p < n; k++) {
        if (v) for (bit = 7; bit >= 0 && p < n; bit--) bits[p++] = (v >> bit) & 1;
        else { p += 8; if (p > n) p = n; }
      }
    }
    return bits;
  }

  self.onmessage = function (e) {
    var msg = e.data || {}, id = msg.id, key = msg.key, dir = msg.dir || 'dem';
    var url = 'data/' + dir + '/' + key + '.js' + (msg.bust ? ('?t=' + msg.bust) : '');
    fetch(url).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.text();
    }).then(function (txt) {
      var m = txt.indexOf("['" + key + "']={");
      if (m < 0) throw new Error('key not found');
      // v34m: 单块 DEM 文件可达 126MB，几乎全是 base64。只解析元数据小片段 +
      // 直接切片 b64 字符串，避免 JSON.parse 构造整块巨型字符串副本（降低解码峰值堆）。
      var objStart = m + key.length + 5; // 指向 '{'
      var meta, out;
      if (dir === 'dem') {
        var bmark = '"b64":"';
        var bi = txt.indexOf(bmark, objStart);
        if (bi < 0) throw new Error('b64 field not found');
        var metaObj = JSON.parse(txt.slice(objStart, bi).replace(/,\s*$/, '') + '}');
        meta = { w: metaObj.w, h: metaObj.h, x0: metaObj.x0, y0: metaObj.y0, step: metaObj.step };
        var bmarkEnd = txt.indexOf('"', bi + bmark.length);
        out = decodeDem({ b64: txt.slice(bi + bmark.length, bmarkEnd), w: meta.w, h: meta.h }); // Int16Array
      } else {
        var body = txt.slice(objStart).replace(/;\s*$/, '');
        var o = JSON.parse(body);
        meta = { w: o.w, h: o.h, x0: o.x0, y0: o.y0, step: o.step };
        var n = o.w * o.h;
        meta.water = decodeMask(o.water, n);
        meta.cross = decodeMask(o.cross, n);
        // 掩膜两份小数组，分别转移
        self.postMessage({ id: id, ok: true, key: key, dir: dir, meta: meta,
          water: meta.water.buffer, cross: meta.cross.buffer },
          [meta.water.buffer, meta.cross.buffer]);
        return;
      }
      self.postMessage({ id: id, ok: true, key: key, dir: dir, meta: meta, buf: out.buffer }, [out.buffer]);
    }).catch(function (err) {
      self.postMessage({ id: id, ok: false, key: key, dir: dir, error: String(err && err.message || err) });
    });
  };
})();
