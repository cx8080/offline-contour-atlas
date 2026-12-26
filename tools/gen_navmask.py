# -*- coding: utf-8 -*-
"""生成全国导航用水面掩膜 + 过河通道掩膜（与 DEM 同网格）。

背景（实测确认的根因）：
  原导航用 Natural Earth 10m 水系面 + 46 个手工地标桥位。实测两者错位达数公里：
  Natural Earth 把南京段长江画在 32.188N，而真实南京长江大桥在 32.1129N —— 偏差 8.4km。
  于是 `if (!n.water) continue` 把 46 个通道里的 30 个直接跳过，桥隧完全没被激活，
  路线只能硬穿江面。

修法：改用 OpenFreeMap（OSM 矢量瓦片）的 water 与 transportation 图层。
  两者同源，桥位与水面天然对齐；且不再依赖"点是否落在水面上"这种脆弱判断，
  而是把桥/隧/渡的**线形**栅格化成可通行走廊，直接覆盖水面掩膜。

输出与 gen_dem.py 完全相同的网格（同一 x0/y0/step/w/h），前端按格查表即可，
从结构上保证三者对齐。编码：位打包 -> RLE -> base64（水面极稀疏，压缩率很高）。

用法: python tools/gen_navmask.py [--bbox W S E N] [--jobs N]
"""
import base64
import io
import json
import math
import os
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from multiprocessing import Pool

import numpy as np
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
OUT = os.path.join(ROOT, 'data', 'navmask')
CACHE = os.path.join(HERE, 'vtile_cache')

Z = 9
CELL = 4
N = 2 ** Z
EXTENT = 4096          # MVT 瓦片内坐标范围
TILE_PX = 256          # 每个 z9 瓦片对应的栅格像元数（step=1）
SCALE = EXTENT // TILE_PX

TILEJSON = 'https://tiles.openfreemap.org/planet'
UA = {'User-Agent': 'contour-atlas-research/1.0'}

# 通道线形栅格化宽度（像元）。>=2 才能保证 A* 的 8 邻域连通。
CROSS_WIDTH = 3


def _arg(name, n, default):
    if name in sys.argv:
        i = sys.argv.index(name)
        vals = sys.argv[i + 1:i + 1 + n]
        if len(vals) == n:
            return vals
    return default


def lonlat_to_tile(lon, lat):
    x = int((lon + 180.0) / 360.0 * N)
    y = int((1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * N)
    return x, y


def tile_template():
    """从 TileJSON 取当前瓦片 URL 模板（版本号会变，不能硬编码）。"""
    req = urllib.request.Request(TILEJSON, headers=UA)
    with urllib.request.urlopen(req, timeout=60) as r:
        d = json.loads(r.read())
    return d['tiles'][0]


def fetch_tile(tpl, tx, ty, tries=4):
    """下载并缓存一个矢量瓦片，返回 bytes 或 None。"""
    p = os.path.join(CACHE, '%d_%d_%d.pbf' % (Z, tx, ty))
    if os.path.exists(p) and os.path.getsize(p) > 0:
        with open(p, 'rb') as f:
            return f.read()
    url = tpl.replace('{z}', str(Z)).replace('{x}', str(tx)).replace('{y}', str(ty))
    last = None
    for k in range(tries):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=90) as r:
                data = r.read()
            if data:
                with open(p, 'wb') as f:
                    f.write(data)
                return data
        except Exception as e:
            last = repr(e)[:80]
            time.sleep(1.5 * (k + 1))
    print('    瓦片下载失败 %d_%d_%d: %s' % (Z, tx, ty, last), flush=True)
    return None


def encode_mask(grid):
    """bool 栅格 -> 位打包 -> RLE -> base64。

    RLE 单元 = (字节值, varint 重复次数)。水面掩膜绝大多数是 0x00，
    游程极长，实测压缩后每瓦片只有几十 KB。
    """
    packed = np.packbits(grid.astype(np.uint8).reshape(-1), bitorder='big')
    out = bytearray()
    if packed.size:
        vals = packed.tolist()
        cur = vals[0]
        cnt = 1
        for v in vals[1:]:
            if v == cur:
                cnt += 1
            else:
                out.append(cur)
                _varint(out, cnt)
                cur = v
                cnt = 1
        out.append(cur)
        _varint(out, cnt)
    return base64.b64encode(bytes(out)).decode('ascii')


def _varint(buf, v):
    while True:
        b = v & 0x7F
        v >>= 7
        if v:
            buf.append(b | 0x80)
        else:
            buf.append(b)
            return


def _walk(coords, out):
    if not coords:
        return
    if isinstance(coords[0], (int, float)):
        out.append(coords)
    else:
        for c in coords:
            _walk(c, out)


def work(args):
    """处理一个 4° 瓦片：下载覆盖它的 z9 矢量瓦片 -> 栅格化水面与通道。"""
    import mapbox_vector_tile as mvt
    key, x0, y0, x1, y1, step, tpl = args
    t0 = time.time()
    s = TILE_PX // step
    gw, gh = (x1 - x0 + 1) * s, (y1 - y0 + 1) * s
    water = Image.new('L', (gw, gh), 0)
    cross = Image.new('L', (gw, gh), 0)
    dw = ImageDraw.Draw(water)
    dc = ImageDraw.Draw(cross)
    nw = nc = 0
    miss = 0
    gate_meta = []

    for ty in range(y0, y1 + 1):
        for tx in range(x0, x1 + 1):
            data = fetch_tile(tpl, tx, ty)
            if not data:
                miss += 1
                continue
            try:
                d = mvt.decode(data, default_options={'y_coord_down': True})
            except Exception:
                miss += 1
                continue
            ox, oy = (tx - x0) * s, (ty - y0) * s

            # 水面：多边形填充
            for f in (d.get('water') or {}).get('features', []):
                g = f.get('geometry') or {}
                if g.get('type') not in ('Polygon', 'MultiPolygon'):
                    continue
                polys = [g['coordinates']] if g['type'] == 'Polygon' else g['coordinates']
                for poly in polys:
                    if not poly:
                        continue
                    for ring in poly[:1]:        # 只取外环（内环是岛，忽略更安全）
                        pts = [(ox + p[0] / SCALE / step, oy + p[1] / SCALE / step)
                               for p in ring]
                        if len(pts) >= 3:
                            dw.polygon(pts, fill=1)
                            nw += 1

            # 通道：桥 / 隧道 / 渡轮航线的线形
            for f in (d.get('transportation') or {}).get('features', []):
                pr = f.get('properties') or {}
                br = pr.get('brunnel')
                cls = pr.get('class')
                if not (br in ('bridge', 'tunnel') or cls == 'ferry'):
                    continue
                g = f.get('geometry') or {}
                if g.get('type') not in ('LineString', 'MultiLineString'):
                    continue
                lines = [g['coordinates']] if g['type'] == 'LineString' else g['coordinates']
                for ln in lines:
                    pts = [(ox + p[0] / SCALE / step, oy + p[1] / SCALE / step)
                           for p in ln]
                    if len(pts) >= 2:
                        dc.line(pts, fill=1, width=CROSS_WIDTH)
                        nc += 1
                        # 记下候选通道，等全部水面画完再判定是否真跨水
                        # （立交桥 / 下穿隧道不跨水，不该显示成"过河通道"）
                        mid = ln[len(ln) // 2]
                        gate_meta.append([x0 * 256 + ox + mid[0] / SCALE / step,
                                          y0 * 256 + oy + mid[1] / SCALE / step,
                                          'ferry' if cls == 'ferry' else br,
                                          str(pr.get('name') or pr.get('ref') or '')])

            # 桥隧名称在 transportation_name 图层（transportation 本身不带 name）。
            # 按几何中点就近匹配同瓦片内的名称线形。
            name_pts = []
            for f in (d.get('transportation_name') or {}).get('features', []):
                pr = f.get('properties') or {}
                nm = pr.get('name')
                if not nm:
                    continue
                g = f.get('geometry') or {}
                if g.get('type') not in ('LineString', 'MultiLineString'):
                    continue
                lines = [g['coordinates']] if g['type'] == 'LineString' else g['coordinates']
                for ln in lines:
                    if len(ln) < 2:
                        continue
                    mid = ln[len(ln) // 2]
                    name_pts.append((ox + mid[0] / SCALE / step,
                                     oy + mid[1] / SCALE / step,
                                     str(nm), pr.get('class') or ''))
            if name_pts:
                for gi in range(len(gate_meta)):
                    gx, gy, kind, nm = gate_meta[gi]
                    if nm:
                        continue
                    lx, ly = gx - x0 * 256, gy - y0 * 256
                    bd, bn = None, None
                    for nx, ny, nname, ncls in name_pts:
                        dd = (nx - lx) ** 2 + (ny - ly) ** 2
                        if bd is None or dd < bd:
                            bd, bn = dd, nname
                    # 约 600m 内才算同一条通道
                    if bd is not None and bd < (600.0 / 305.0) ** 2:
                        gate_meta[gi][3] = bn

    wa = np.asarray(water, dtype=bool)
    ca = np.asarray(cross, dtype=bool)
    # 具名通道：供前端显示"经 XX 桥"。只保留中点确实跨水且有名字的
    # （立交 / 下穿隧道不跨水，不该显示成"过河通道"）。
    gates = []
    seen = set()
    for gx, gy, kind, name in gate_meta:
        if not name:
            continue
        mx, my = int(round(gx - x0 * 256)), int(round(gy - y0 * 256))
        if not (0 <= mx < gw and 0 <= my < gh):
            continue
        # 线宽会盖住中点本身，所以看邻域是否有水面
        ya, yb = max(0, my - 5), min(gh, my + 6)
        xa, xb = max(0, mx - 5), min(gw, mx + 6)
        if not wa[ya:yb, xa:xb].any():
            continue
        lon, lat = navLl(gx, gy)
        dk = (round(lon, 3), round(lat, 3), name)
        if dk in seen:
            continue
        seen.add(dk)
        gates.append([round(lon, 5), round(lat, 5), name, kind])
    return (key, {'x0': x0, 'y0': y0, 'w': gw, 'h': gh, 'step': step,
                  'missing': miss, 'gates': gates,
                  'water': encode_mask(wa), 'cross': encode_mask(ca)},
            nw, nc, miss, float(wa.mean()), float(ca.mean()), time.time() - t0)


def navPx(lng, lat):
    """经纬度 -> 全局 z9 栅格像元坐标（与 gen_dem.py 一致）。"""
    gx = (lng + 180.0) / 360.0 * N * 256
    gy = (1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * N * 256
    return gx, gy


def navLl(gx, gy):
    """全局 z9 栅格像元坐标 -> 经纬度。"""
    lon = (gx / 256.0) / N * 360.0 - 180.0
    lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (gy / 256.0) / N))))
    return lon, lat


def main():
    bbox = [float(v) for v in _arg('--bbox', 4, ['73', '18', '135', '54'])]
    jobs = int(_arg('--jobs', 1, ['6'])[0])
    os.makedirs(OUT, exist_ok=True)
    os.makedirs(CACHE, exist_ok=True)
    tpl = tile_template()
    print('瓦片模板: %s' % tpl, flush=True)

    tasks = []
    seen = set()
    lng = bbox[0]
    while lng < bbox[2]:
        lat = bbox[1]
        while lat < bbox[3]:
            key = '%d_%d' % (int(math.floor((lng + 180) / CELL)),
                             int(math.floor((lat + 90) / CELL)))
            if key not in seen:
                seen.add(key)
                # 必须由 key 反推经纬度边界，不能用 lng/lat 循环变量：
                # 原先 lng 从 73.0 起（(73+180)/4=63.25，floor 得 63），
                # key 与实际覆盖范围错位 1°，西侧边界外的点查不到数据。
                ka, kb = (int(v) for v in key.split('_'))
                w, s = ka * CELL - 180.0, kb * CELL - 90.0
                x0, y1 = lonlat_to_tile(w, s + CELL)
                x1, y0 = lonlat_to_tile(w + CELL, s)
                # Web Mercator 的 y 号是北小南大，lat+CELL 算出的 y 反而更小，
                # 不归一化会得到 y0 > y1 -> 网格高度为负。
                x0, x1 = min(x0, x1), max(x0, x1)
                y0, y1 = min(y0, y1), max(y0, y1)
                tasks.append((key, x0, y0, x1, y1, 1, tpl))
            lat += CELL
        lng += CELL
    uniq = {t[0]: t for t in tasks}
    tasks = list(uniq.values())
    print('瓦片 %d, jobs=%d' % (len(tasks), jobs), flush=True)

    # 先并行预热瓦片缓存（网络 IO 用线程池），再多进程栅格化
    need = [(tpl, tx, ty) for t in tasks for ty in range(t[2], t[3] + 1)
            for tx in range(t[1], t[4] + 1)]
    need = sorted(set(need))
    print('需矢量瓦片 %d 张，预热缓存...' % len(need), flush=True)
    t0 = time.time()
    done = 0
    with ThreadPoolExecutor(max_workers=16) as ex:
        for _ in ex.map(lambda a: fetch_tile(*a), need):
            done += 1
            if done % 500 == 0:
                print('  缓存 %d/%d  %.0fs' % (done, len(need), time.time() - t0),
                      flush=True)
    print('缓存完成 %.0fs' % (time.time() - t0), flush=True)

    t0 = time.time()
    done = 0
    tot = 0
    with Pool(jobs) as pool:
        for key, obj, nw, nc, miss, wfrac, cfrac, dt in pool.imap_unordered(work, tasks):
            done += 1
            with io.open(os.path.join(OUT, key + '.js'), 'w', encoding='utf-8') as f:
                f.write("window.NAVMASK=window.NAVMASK||{};window.NAVMASK['%s']="
                        % key + json.dumps(obj, separators=(',', ':')) + ';\n')
            sz = len(obj['water']) + len(obj['cross'])
            tot += sz
            print('  [%d/%d] %s %dx%d 水面%.1f%% 通道%.2f%% 要素(水%d/通%d) 缺%d %.0fKB %.0fs'
                  % (done, len(tasks), key, obj['w'], obj['h'], wfrac * 100,
                     cfrac * 100, nw, nc, miss, sz / 1024, dt), flush=True)
    keys = sorted(uniq.keys())
    with io.open(os.path.join(OUT, 'index.json'), 'w', encoding='utf-8') as f:
        json.dump({'cell': CELL, 'z': Z, 'step': 1, 'tiles': keys}, f)
    print('完成: %d 瓦片, 总 %.1f MB, 用时 %.0fs'
          % (len(keys), tot / 1048576, time.time() - t0), flush=True)


if __name__ == '__main__':
    main()
