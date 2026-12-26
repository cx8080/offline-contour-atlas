# -*- coding: utf-8 -*-
"""生成全国导航用高程栅格（DEM），替代等高线顶点 IDW 插值。

背景：原导航用等高线顶点做反距离加权插值。实测问题：
  - 网格填充率仅 20.3%（平原区 100m 等高距一条线都没有）
  - IDW 会取到几十公里外的点，南京实测插出 -44.7m（不可能），并出现大片 0/100 平台值
  - 坡度因此失真，A* 的坡度约束与缓路偏好全部失效
改用真实 DEM 栅格：直接存高程值，前端双线性插值，坡度可信。

数据源：tools/tile_cache 里已缓存的 AWS terrarium z9 瓦片（5940 张，覆盖全国）。
按 4° 瓦片输出，与等高线瓦片同 key；每瓦片一个 base64(int16 小端) 字符串。
step=1（z9 原生 305m），单瓦片 4° ≈ 2048x2048 采样 -> 8MB 原始，
用 delta+zigzag varint 压缩后约 1~2MB。

用法: python tools/gen_dem.py [--z Z] [--step N] [--jobs N] [--cache DIR] [--out DIR]
"""
import base64
import io
import json
import math
import os
import sys
import time
from multiprocessing import Pool

import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
CACHE = os.path.join(HERE, 'tile_cache')
OUT = os.path.join(ROOT, 'data', 'dem')

Z = 9
CELL = 4
N = 2 ** Z


def _arg(name, n, default):
    if name in sys.argv:
        i = sys.argv.index(name)
        vals = sys.argv[i + 1:i + 1 + n]
        if len(vals) == n:
            return vals
    return default


def decode_elevation(path):
    img = Image.open(path).convert('RGB')
    a = np.asarray(img, dtype=np.float32)
    return a[:, :, 0] * 256.0 + a[:, :, 1] + a[:, :, 2] / 256.0 - 32768.0


def lonlat_to_tile(lon, lat, z=None):
    n = 2 ** (Z if z is None else z)
    x = int((lon + 180.0) / 360.0 * n)
    y = int((1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * n)
    return x, y


def encode_dem(arr):
    """int16 栅格 -> 二维预测 + zigzag varint -> base64。

    预测器用平面外推 d = v - (left + up - upleft)，比单纯行差分更贴合地形，
    平原/海面残差接近 0。varint 用 numpy 向量化生成，避免纯 Python 逐值循环
    （4M 值/瓦片 × 166 瓦片，纯 Python 要几小时）。
    """
    a = np.clip(np.round(arr), -32768, 32767).astype(np.int32)
    h, w = a.shape
    d = np.empty_like(a)
    d[0, 0] = a[0, 0]
    if w > 1:
        d[0, 1:] = a[0, 1:] - a[0, :-1]
    if h > 1:
        d[1:, 0] = a[1:, 0] - a[:-1, 0]
    if h > 1 and w > 1:
        d[1:, 1:] = a[1:, 1:] - (a[1:, :-1] + a[:-1, 1:] - a[:-1, :-1])
    z = ((d << 1) ^ (d >> 31)).astype(np.uint32).reshape(-1)
    # 每个值需要的字节数（int16 的 zigzag 最大 131070 < 2^21，最多 3 字节）
    L = np.ones(z.size, dtype=np.int32)
    for k in (1, 2):
        L[(z >> (7 * k)) > 0] = k + 1
    off = np.zeros(z.size, dtype=np.int64)
    off[1:] = np.cumsum(L)[:-1]
    out = np.zeros(int(L.sum()), dtype=np.uint8)
    for k in range(3):
        m = L > k
        if not m.any():
            break
        b = ((z[m] >> (7 * k)) & 0x7F).astype(np.uint8)
        cont = L[m] > k + 1
        b[cont] |= 0x80
        out[off[m] + k] = b
    return base64.b64encode(out.tobytes()).decode('ascii')


def work(args):
    """处理一个 4° 瓦片：拼源瓦片 -> 降采样到 step -> 编码。"""
    key, x0, y0, x1, y1, step, z, cache = args
    t0 = time.time()
    s = 256 // step
    gw, gh = (x1 - x0 + 1) * s, (y1 - y0 + 1) * s
    grid = np.zeros((gh, gw), dtype=np.float32)
    missing = 0
    for ty in range(y0, y1 + 1):
        for tx in range(x0, x1 + 1):
            p = os.path.join(cache, '%d_%d_%d.png' % (z, tx, ty))
            if not os.path.exists(p):
                missing += 1
                continue
            try:
                e = decode_elevation(p)
            except Exception:
                missing += 1
                continue
            sub = e[::step, ::step]
            ry, rx = (ty - y0) * s, (tx - x0) * s
            grid[ry:ry + s, rx:rx + s] = sub
    b64 = encode_dem(grid)
    # x0/y0/step 是前端把经纬度换算成栅格像元所必需的（全局 z9 像元坐标 = x0*256+px*step）
    return key, {'x0': x0, 'y0': y0, 'w': gw, 'h': gh, 'step': step,
                 'missing': missing, 'b64': b64}, missing, time.time() - t0


def main():
    step = int(_arg('--step', 1, ['1'])[0])
    jobs = int(_arg('--jobs', 1, ['6'])[0])
    z = int(_arg('--z', 1, [str(Z)])[0])
    cache = _arg('--cache', 1, [CACHE])[0]
    out = _arg('--out', 1, [OUT])[0]
    os.makedirs(out, exist_ok=True)

    # 4° 瓦片 -> z9 瓦片范围
    # 注意：必须由 key 反推经纬度边界，不能用 lng/lat 循环变量。
    # 原先 lng 从 73.0 起（(73+180)/4=63.25，floor 得 63），key 与实际覆盖范围错位 1°，
    # 导致成都、西安等位于瓦片西侧边界外的点查不到高程（实测爬升 0 m）。
    tasks = []
    seen = set()
    lng = 73.0
    while lng < 135.0:
        lat = 18.0
        while lat < 54.0:
            key = '%d_%d' % (int(math.floor((lng + 180) / CELL)),
                             int(math.floor((lat + 90) / CELL)))
            if key not in seen:
                seen.add(key)
                ka, kb = (int(v) for v in key.split('_'))
                w, s = ka * CELL - 180.0, kb * CELL - 90.0
                x0, y1 = lonlat_to_tile(w, s + CELL, z)
                x1, y0 = lonlat_to_tile(w + CELL, s, z)
                # Web Mercator 的 y 号是北小南大，lat+CELL 算出的 y 反而更小，
                # 不归一化会得到 y0 > y1 -> 网格高度为负。
                x0, x1 = min(x0, x1), max(x0, x1)
                y0, y1 = min(y0, y1), max(y0, y1)
                dst = os.path.join(out, key + '.js')
                if not (os.path.exists(dst) and os.path.getsize(dst) > 1000):
                    tasks.append((key, x0, y0, x1, y1, step, z, cache))
            lat += CELL
        lng += CELL
    uniq = {t[0]: t for t in tasks}
    tasks = list(uniq.values())
    print('瓦片 %d, z=%d, step=%d, jobs=%d' % (len(tasks), z, step, jobs), flush=True)

    t0 = time.time()
    done = 0
    total = 0
    bad = []
    with Pool(jobs) as pool:
        for key, obj, missing, dt in pool.imap_unordered(work, tasks):
            done += 1
            if missing:
                bad.append((key, missing))
            with io.open(os.path.join(out, key + '.js'), 'w', encoding='utf-8') as f:
                f.write("window.DEM_TILES=window.DEM_TILES||{};window.DEM_TILES['%s']="
                        % key + json.dumps(obj, separators=(',', ':')) + ';\n')
            total += len(obj['b64'])
            print('  [%d/%d] %s %dx%d 缺%d %.1fMB %.0fs'
                  % (done, len(tasks), key, obj['w'], obj['h'], missing,
                     len(obj['b64']) / 1048576, dt), flush=True)
    keys = sorted(uniq.keys())
    with io.open(os.path.join(out, 'index.json'), 'w', encoding='utf-8') as f:
        json.dump({'cell': CELL, 'z': z, 'step': step, 'tiles': keys}, f)
    if bad:
        print('警告：%d 个瓦片有缺失源瓦片（该区域填 0）：%s'
              % (len(bad), bad[:10]), flush=True)
    print('完成: %d 瓦片, 总 %.2f GB, 用时 %.0fs'
          % (len(keys), total / 1073741824, time.time() - t0), flush=True)


if __name__ == '__main__':
    main()
