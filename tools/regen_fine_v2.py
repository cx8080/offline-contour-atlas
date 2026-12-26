# -*- coding: utf-8 -*-
"""全国精细等高线重生成 v2：step=1 原生精度 + 尖峰剔除 + 海深过滤 + 紧凑编码。

相对 v1 (regen_fine_parallel.py) 的改进：
1. step=1（z9 原生 305m），不再降采样，窄山体（老山/紫金山）轮廓完整。
2. 3x3 中值滤波剔除 DEM 单点尖峰/负坑（实测南京块内有 3895m 单像元，实际约 100m）。
3. 丢弃 < -200m 的层级：中国陆地最低约 -154m（吐鲁番），更深的全是海洋测深，
   对徒步无意义且白占体积（实测占旧包 5.7% 的点）。
4. 紧凑编码：坐标量化到 1e-4 度后做增量 varint + base64，
   替代 [[lng,lat],...] 浮点 JSON，体积约降到 1/3。

流程：8°x8° 分块 -> 多进程 -> 每块算完直接按 4° 瓦片切分并落盘 -> 最后逐瓦片合并。
全程流式，不在内存里累积全国线数据。

用法: python tools/regen_fine_v2.py [--step N] [--jobs N] [--interval M] [--out DIR] [--bbox W S E N]
"""
import base64
import io
import json
import math
import os
import sys
import time
import importlib.util
from multiprocessing import Pool

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)

Z = 9
INTERVAL = 100
CELL = 4          # 瓦片边长（度）
CHUNK = 4.0       # 分块边长（度）；取 4° 使单块网格约 2304x1664，去尖峰堆叠 9 邻域约 140MB
MIN_LEVEL = -200  # 低于此值的层级视为海洋测深，丢弃

_g = None


def _mod():
    global _g
    if _g is None:
        spec = importlib.util.spec_from_file_location(
            'g', os.path.join(HERE, 'generate_china_contours.py'))
        m = importlib.util.module_from_spec(spec)
        old = sys.argv
        sys.argv = ['x', '--no-zip']
        spec.loader.exec_module(m)
        sys.argv = old
        _g = m
    return _g


def _arg(name, n, default):
    if name in sys.argv:
        i = sys.argv.index(name)
        vals = sys.argv[i + 1:i + 1 + n]
        if len(vals) == n:
            return vals
    return default


def despike(grid):
    """3x3 中值滤波：只替换与邻域中值差异过大的孤立像元，保留真实地形。

    判据：|v - median| > 300m 且邻域 8 邻点中至少 7 个与 v 差距 > 300m，
    才认定为尖峰/负坑。真实山脊线不会满足（山脊两侧总有一侧接近）。

    内存：8° 块在 step=1 下网格可达 4608x3328，一次堆叠 9 个邻域会占数 GB，
    这里改为逐邻点累加，峰值内存只有两三个网格大小。
    """
    h, w = grid.shape
    pad = np.pad(grid, 1, mode='edge')
    # 中值：逐邻点收集到 list 再 np.median，list 里是 9 个视图，不复制数据
    views = [pad[dy:dy + h, dx:dx + w] for dy in range(3) for dx in range(3)]
    med = np.median(np.stack(views, axis=0), axis=0)
    diff = np.abs(grid - med)
    # 邻域一致性：逐个邻点累加"与中心差 > 300m"的计数，避免大数组
    far = np.zeros((h, w), dtype=np.uint8)
    for dy in range(3):
        for dx in range(3):
            if dy == 1 and dx == 1:
                continue
            far += (np.abs(pad[dy:dy + h, dx:dx + w] - grid) > 300)
    bad = (diff > 300) & (far >= 7)
    n = int(bad.sum())
    if n:
        grid = grid.copy()
        grid[bad] = med[bad]
    return grid, n


def tile_key(lng, lat):
    return '%d_%d' % (int(math.floor((lng + 180.0) / CELL)),
                      int(math.floor((lat + 90.0) / CELL)))


def encode_lines(lines):
    """把 [[lng,lat],...] 量化到 1e-4 度并增量 varint 编码。

    输出: [nLines, buf]  buf 为 base64 字符串。
    每条线: varint(点数) + varint(首个 x 绝对值) + varint(首个 y 绝对值) + 后续增量(x,y 交替)。
    坐标单位 1e-4 度；增量用 zigzag 映射到无符号。
    """
    out = bytearray()
    for ln in lines:
        n = len(ln)
        if n < 2:
            continue
        qx = [int(round(p[0] * 10000)) for p in ln]
        qy = [int(round(p[1] * 10000)) for p in ln]
        # 去掉量化后重复的点
        keep = [0]
        for i in range(1, n):
            if qx[i] != qx[keep[-1]] or qy[i] != qy[keep[-1]]:
                keep.append(i)
        if len(keep) < 2:
            continue
        _varint(out, len(keep))
        px = qx[keep[0]]
        py = qy[keep[0]]
        _varint(out, _zig(px))
        _varint(out, _zig(py))
        for i in keep[1:]:
            _varint(out, _zig(qx[i] - px))
            _varint(out, _zig(qy[i] - py))
            px, py = qx[i], qy[i]
    return base64.b64encode(bytes(out)).decode('ascii')


def _zig(v):
    return (v << 1) ^ (v >> 63) if v < 0 else (v << 1)


def _varint(buf, v):
    v = int(v)
    while True:
        b = v & 0x7F
        v >>= 7
        if v:
            buf.append(b | 0x80)
        else:
            buf.append(b)
            return


def work(args):
    """处理单个 8° 分块：算等高线 -> 按 4° 瓦片分桶 -> 紧凑编码 -> 落盘。

    返回 (idx, {tileKey: {level: b64}}, msg, nlines)
    """
    idx, w, s, e, n, step, interval = args
    g = _mod()
    t0 = time.time()
    try:
        x0, y0, x1, y1 = g.tile_range([w, s, e, n], Z)
        grid, gw, gh = g.build_grid(Z, x0, y0, x1, y1, step, 4)
    except Exception as ex:
        return idx, {}, '块#%d 跳过: %s' % (idx, ex), 0
    grid, nfixed = despike(grid)
    lo = max(MIN_LEVEL, int(math.ceil(grid.min() / interval)) * interval)
    hi = int(grid.max())
    buckets = {}
    nlines = 0
    for level in range(lo, hi + 1, interval):
        segs = g.marching_segments(grid, float(level))
        if segs is None:
            continue
        c1, r1, c2, r2 = segs
        # 注意：generate_china_contours.grid_to_lonlat 内部会转 GCJ，
        # 这里需要 WGS84，所以自己换算。
        lon1, lat1 = _wgs(Z, x0, y0, c1, r1, step)
        lon2, lat2 = _wgs(Z, x0, y0, c2, r2, step)
        pairs = list(zip(zip(lon1, lat1), zip(lon2, lat2)))
        lines = g.stitch_segments(pairs)
        if not lines:
            continue
        nlines += len(lines)
        # 按线包围盒归入相关瓦片（跨瓦片长线复制到各瓦片）
        for ln in lines:
            lons = [p[0] for p in ln]
            lats = [p[1] for p in ln]
            tx0, ty0 = tile_key(min(lons), min(lats)).split('_')
            tx1, ty1 = tile_key(max(lons), max(lats)).split('_')
            tx0, ty0, tx1, ty1 = int(tx0), int(ty0), int(tx1), int(ty1)
            if (tx1 - tx0 + 1) * (ty1 - ty0 + 1) > 12:
                cx, cy = tile_key(sum(lons) / len(lons), sum(lats) / len(lats)).split('_')
                tx0 = tx1 = int(cx)
                ty0 = ty1 = int(cy)
            for tx in range(tx0, tx1 + 1):
                for ty in range(ty0, ty1 + 1):
                    k = '%d_%d' % (tx, ty)
                    buckets.setdefault(k, {}).setdefault(level, []).append(ln)
    del grid
    # 编码
    enc = {}
    for k, lvmap in buckets.items():
        enc[k] = {str(lv): encode_lines(lns) for lv, lns in lvmap.items()}
    msg = ('块#%d [%.0f,%.0f]~[%.0f,%.0f] elev %d~%d 线 %d 去尖峰 %d %.0fs'
           % (idx, w, s, e, n, lo, hi, nlines, nfixed, time.time() - t0))
    return idx, enc, msg, nlines


def _wgs(z, x0, y0, cols, rows, step):
    """网格行列 -> WGS84 经纬度（不做 GCJ 转换）。"""
    n = 2.0 ** z
    wx = (x0 * 256.0 + np.asarray(cols, dtype=np.float64) * step) / (256.0 * n)
    wy = (y0 * 256.0 + np.asarray(rows, dtype=np.float64) * step) / (256.0 * n)
    lon = wx * 360.0 - 180.0
    lat = np.degrees(np.arctan(np.sinh(np.pi * (1 - 2 * wy))))
    return lon, lat


def main():
    step = int(_arg('--step', 1, ['1'])[0])
    jobs = int(_arg('--jobs', 1, ['6'])[0])
    interval = int(_arg('--interval', 1, [str(INTERVAL)])[0])
    bbox = [float(v) for v in _arg('--bbox', 4, ['73', '18', '135', '54'])]
    outdir_arg = _arg('--out', 1, [''])[0]
    tmpdir = os.path.join(ROOT, 'data', '_regen2_tmp_%dm' % interval)
    os.makedirs(tmpdir, exist_ok=True)

    def done_tmp(i):
        p = os.path.join(tmpdir, 'c%03d.json' % i)
        if not os.path.exists(p) or os.path.getsize(p) < 2:
            return False
        try:
            with io.open(p, encoding='utf-8') as f:
                json.load(f)
            return True
        except Exception:
            return False

    tasks = []
    skipped = 0
    idx = 0
    lng = bbox[0]
    while lng < bbox[2]:
        lat = bbox[1]
        while lat < bbox[3]:
            idx += 1
            if done_tmp(idx):
                skipped += 1
            else:
                tasks.append((idx, lng, lat, min(lng + CHUNK, bbox[2]),
                              min(lat + CHUNK, bbox[3]), step, interval))
            lat += CHUNK
        lng += CHUNK
    print('分块 %d（跳过已完成 %d）, step=%d, interval=%d, jobs=%d'
          % (len(tasks), skipped, step, interval, jobs), file=sys.stderr, flush=True)

    t0 = time.time()
    total = 0
    done = 0
    with Pool(jobs) as pool:
        for i, enc, msg, nl in pool.imap_unordered(work, tasks):
            done += 1
            total += nl
            if enc:
                with io.open(os.path.join(tmpdir, 'c%03d.json' % i), 'w', encoding='utf-8') as f:
                    json.dump(enc, f, ensure_ascii=False, separators=(',', ':'))
            print('  [%d/%d] %s  累计线 %d  %.0fs'
                  % (done, len(tasks), msg, total, time.time() - t0),
                  file=sys.stderr, flush=True)

    # 逐瓦片合并：先扫一遍收集每个瓦片涉及哪些分块文件
    tile_files = {}
    for fn in sorted(os.listdir(tmpdir)):
        if not fn.endswith('.json'):
            continue
        with io.open(os.path.join(tmpdir, fn), encoding='utf-8') as f:
            d = json.load(f)
        for k in d:
            tile_files.setdefault(k, []).append(fn)
        del d

    outdir = outdir_arg or os.path.join(ROOT, 'data', 'fine_tiles_v2')
    os.makedirs(outdir, exist_ok=True)
    total_size = 0
    keys = sorted(tile_files)
    for k in keys:
        lvmap = {}
        for fn in tile_files[k]:
            with io.open(os.path.join(tmpdir, fn), encoding='utf-8') as f:
                d = json.load(f)
            for lv, b64 in d.get(k, {}).items():
                lvmap.setdefault(int(lv), []).append(b64)
            del d
        # 每层把多个分块的字节流顺序拼接后整体编码一次。
        # 注意：不能直接 ''.join(base64 片段)——各片段自带 '=' 填充，
        # 拼接后不是合法 base64，解码端会在第一个 '=' 处截断、丢掉后续数据。
        data = []
        for lv, parts in sorted(lvmap.items()):
            raw = b''.join(base64.b64decode(p) for p in parts)
            data.append([lv, base64.b64encode(raw).decode('ascii')])
        out = {'v': 2, 'cell': CELL, 'key': k, 'data': data}
        js = ("window.FINE_TILES=window.FINE_TILES||{};window.FINE_TILES['%s']="
              % k) + json.dumps(out, ensure_ascii=False, separators=(',', ':')) + ';\n'
        with io.open(os.path.join(outdir, k + '.js'), 'w', encoding='utf-8') as f:
            f.write(js)
        total_size += len(js)
        print('  瓦片 %s  %d 层  %.1fMB' % (k, len(data), len(js) / 1048576),
              file=sys.stderr, flush=True)

    with io.open(os.path.join(outdir, 'index.json'), 'w', encoding='utf-8') as f:
        json.dump({'cell': CELL, 'v': 2, 'datum': 'wgs84', 'tiles': keys}, f)

    for fn in os.listdir(tmpdir):
        if fn.endswith('.json'):
            os.remove(os.path.join(tmpdir, fn))
    print('完成: 瓦片 %d  线 %d  总体积 %.2fGB  用时 %.0fs'
          % (len(keys), total, total_size / 1073741824, time.time() - t0),
          file=sys.stderr, flush=True)


if __name__ == '__main__':
    main()
