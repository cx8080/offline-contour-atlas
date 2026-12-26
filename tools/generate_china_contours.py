#!/usr/bin/env python3
"""全国等高线数据包生成器（免密钥）

数据源：AWS Terrain Tiles / terrarium，公开 S3 桶，无需注册。
输出：GCJ-02 坐标的等高线 GeoJSON + JS 数据文件 + 可下载 zip 包。

用法：
  python generate_china_contours.py --z 8 --step 4 --interval 200
  python generate_china_contours.py --bbox 118.4 31.7 119.1 32.3 --z 8 --out test
"""
import argparse
import io
import json
import math
import os
import sys
import time
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor, as_completed

import numpy as np
from PIL import Image

TILE_URL = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"
ROOT = os.path.dirname(os.path.abspath(__file__))
CACHE_DIR = os.path.join(ROOT, "tile_cache")
DATA_DIR = os.path.abspath(os.path.join(ROOT, "..", "data"))

_A = 6378245.0
_EE = 0.00669342162296594323
_PI = math.pi


def wgs84_to_gcj02(lon, lat):
    """支持标量或 numpy 数组，返回同类型 (lon, lat)。"""
    array = isinstance(lon, np.ndarray)
    x = np.asarray(lon, dtype=np.float64) - 105.0
    y = np.asarray(lat, dtype=np.float64) - 35.0
    if array:
        dlat = (-100.0 + 2.0*x + 3.0*y + 0.2*y*y + 0.1*x*y + 0.2*np.sqrt(np.abs(x))
                + (20*np.sin(6*x*_PI) + 20*np.sin(2*x*_PI))*2/3
                + (20*np.sin(y*_PI) + 40*np.sin(y/3*_PI))*2/3
                + (160*np.sin(y/12*_PI) + 320*np.sin(y*_PI/30))*2/3)
        dlon = (300.0 + x + 2.0*y + 0.1*x*x + 0.1*x*y + 0.1*np.sqrt(np.abs(x))
                + (20*np.sin(6*x*_PI) + 20*np.sin(2*x*_PI))*2/3
                + (20*np.sin(x*_PI) + 40*np.sin(x/3*_PI))*2/3
                + (150*np.sin(x/12*_PI) + 300*np.sin(x/30*_PI))*2/3)
        radlat = np.asarray(lat, dtype=np.float64) / 180.0 * _PI
        magic = 1 - _EE*np.sin(radlat)**2
        sq = np.sqrt(magic)
        dlat = (dlat*180) / ((_A*(1-_EE))/(magic*sq)*_PI)
        dlon = (dlon*180) / (_A/sq*np.cos(radlat)*_PI)
    else:
        def tl(a, b):
            r = -100.0 + 2*a + 3*b + 0.2*b*b + 0.1*a*b + 0.2*math.sqrt(abs(a))
            r += (20*math.sin(6*a*_PI)+20*math.sin(2*a*_PI))*2/3
            r += (20*math.sin(b*_PI)+40*math.sin(b/3*_PI))*2/3
            r += (160*math.sin(b/12*_PI)+320*math.sin(b*_PI/30))*2/3
            return r
        def tlng(a, b):
            r = 300.0 + a + 2*b + 0.1*a*a + 0.1*a*b + 0.1*math.sqrt(abs(a))
            r += (20*math.sin(6*a*_PI)+20*math.sin(2*a*_PI))*2/3
            r += (20*math.sin(a*_PI)+40*math.sin(a/3*_PI))*2/3
            r += (150*math.sin(a/12*_PI)+300*math.sin(a/30*_PI))*2/3
            return r
        dlat, dlon = tl(float(x), float(y)), tlng(float(x), float(y))
        radlat = lat / 180.0 * _PI
        magic = 1 - _EE*math.sin(radlat)**2
        sq = math.sqrt(magic)
        dlat = (dlat*180) / ((_A*(1-_EE))/(magic*sq)*_PI)
        dlon = (dlon*180) / (_A/sq*math.cos(radlat)*_PI)
    return lon + dlon, lat + dlat


def fetch_tile(z, x, y, retries=3):
    os.makedirs(CACHE_DIR, exist_ok=True)
    path = os.path.join(CACHE_DIR, f"{z}_{x}_{y}.png")
    if os.path.exists(path) and os.path.getsize(path) > 1000:
        return open(path, "rb").read()
    url = TILE_URL.format(z=z, x=x, y=y)
    last = None
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "contour-atlas-research/1.0"})
            with urllib.request.urlopen(req, timeout=40) as r:
                data = r.read()
            if len(data) > 1000:
                with open(path, "wb") as f:
                    f.write(data)
                return data
            last = f"too small {len(data)}"
        except Exception as e:
            last = str(e)
            time.sleep(0.6 * (i + 1))
    raise RuntimeError(f"download failed {url}: {last}")


def decode_elevation(data):
    img = Image.open(io.BytesIO(data)).convert("RGB")
    arr = np.asarray(img, dtype=np.float32)
    return arr[:, :, 0]*256.0 + arr[:, :, 1] + arr[:, :, 2]/256.0 - 32768.0


def tile_range(bbox, z):
    n = 2 ** z
    def ll2t(lon, lat):
        x = int((lon + 180.0) / 360.0 * n)
        y = int((1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * n)
        return x, y
    x1, y1 = ll2t(bbox[0], bbox[3])
    x2, y2 = ll2t(bbox[2], bbox[1])
    return x1, y1, x2, y2


def build_grid(z, x0, y0, x1, y1, step, workers=8):
    nx, ny = x1 - x0 + 1, y1 - y0 + 1
    s = 256 // step
    gw, gh = nx * s, ny * s
    grid = np.zeros((gh, gw), dtype=np.float32)
    coords = [(tx, ty) for ty in range(y0, y1+1) for tx in range(x0, x1+1)]
    done = 0
    t0 = time.time()
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {pool.submit(fetch_tile, z, tx, ty): (tx, ty) for tx, ty in coords}
        for fut in as_completed(futures):
            tx, ty = futures[fut]
            elev = decode_elevation(fut.result())
            sub = elev[::step, ::step]
            ry = (ty - y0) * s
            rx = (tx - x0) * s
            grid[ry:ry+s, rx:rx+s] = sub
            done += 1
            if done % 100 == 0 or done == len(coords):
                print(f"  DEM {done}/{len(coords)} tiles  {time.time()-t0:.0f}s", file=sys.stderr, flush=True)
    return grid, gw, gh


def grid_to_lonlat(z, x0, y0, cols, rows, step):
    n = 2.0 ** z
    wx = (x0 * 256.0 + np.asarray(cols, dtype=np.float64)*step) / (256.0 * n)
    wy = (y0 * 256.0 + np.asarray(rows, dtype=np.float64)*step) / (256.0 * n)
    lon = wx * 360.0 - 180.0
    lat = np.degrees(np.arctan(np.sinh(np.pi * (1 - 2*wy))))
    return wgs84_to_gcj02(lon, lat)


def marching_segments(grid, level):
    """向量化 marching squares，返回 (c1,r1,c2,r2) 四组 numpy 数组。"""
    tl = grid[:-1, :-1] >= level
    tr = grid[:-1, 1:] >= level
    br = grid[1:, 1:] >= level
    bl = grid[1:, :-1] >= level
    idx = tl.astype(np.uint8) | (tr.astype(np.uint8) << 1) | (br.astype(np.uint8) << 2) | (bl.astype(np.uint8) << 3)
    rs, cs = np.nonzero((idx != 0) & (idx != 15))
    if len(rs) == 0:
        return None
    v_tl = grid[rs, cs]
    v_tr = grid[rs, cs+1]
    v_br = grid[rs+1, cs+1]
    v_bl = grid[rs+1, cs]

    def interp(va, vb, ca, cb):
        den = vb - va
        t = np.divide(level - va, den, out=np.full_like(den, 0.5), where=np.abs(den) > 1e-9)
        return ca + np.clip(t, 0.0, 1.0) * (cb - ca)

    z0 = np.zeros_like(cs, dtype=np.float64)
    z1 = np.ones_like(cs, dtype=np.float64)
    zr = np.zeros_like(rs, dtype=np.float64)
    zo = np.ones_like(rs, dtype=np.float64)
    top_c = cs + interp(v_tl, v_tr, z0, z1)
    top_r = rs.astype(np.float64)
    right_c = (cs + 1).astype(np.float64)
    right_r = rs + interp(v_tr, v_br, zr, zo)
    bot_c = cs + interp(v_bl, v_br, z0, z1)
    bot_r = (rs + 1).astype(np.float64)
    left_c = cs.astype(np.float64)
    left_r = rs + interp(v_tl, v_bl, zr, zo)

    cases = {
        1: [(top_c, top_r, left_c, left_r)],
        2: [(top_c, top_r, right_c, right_r)],
        3: [(left_c, left_r, right_c, right_r)],
        4: [(right_c, right_r, bot_c, bot_r)],
        5: [(top_c, top_r, right_c, right_r), (left_c, left_r, bot_c, bot_r)],
        6: [(top_c, top_r, bot_c, bot_r)],
        7: [(left_c, left_r, bot_c, bot_r)],
        8: [(left_c, left_r, bot_c, bot_r)],
        9: [(top_c, top_r, bot_c, bot_r)],
        10: [(top_c, top_r, left_c, left_r), (right_c, right_r, bot_c, bot_r)],
        11: [(right_c, right_r, bot_c, bot_r)],
        12: [(left_c, left_r, right_c, right_r)],
        13: [(top_c, top_r, right_c, right_r)],
        14: [(top_c, top_r, left_c, left_r)],
    }
    parts = []
    vals = idx[rs, cs]
    for code, pairs in cases.items():
        m = vals == code
        if not m.any():
            continue
        for a_c, a_r, b_c, b_r in pairs:
            parts.append((a_c[m], a_r[m], b_c[m], b_r[m]))
    if not parts:
        return None
    return (np.concatenate([p[0] for p in parts]), np.concatenate([p[1] for p in parts]),
            np.concatenate([p[2] for p in parts]), np.concatenate([p[3] for p in parts]))


def stitch_segments(segs, tol=5):
    """将零散线段拼接成连续折线，减少 TMap 几何体数量。

    tol 为坐标量化位数：marching squares 的相邻线段共享同一格点坐标，
    但经插值与经纬度换算后存在浮点误差，用过高的量化位数会导致端点匹配不上、
    等高线被切成大量碎片（山体轮廓不成形）。3 位小数约 100m 量级，足够稳定拼接。
    """
    if not segs:
        return []
    adj = {}
    for i, (a, b) in enumerate(segs):
        ka = (round(a[0], tol), round(a[1], tol))
        kb = (round(b[0], tol), round(b[1], tol))
        adj.setdefault(ka, []).append((i, 0))
        adj.setdefault(kb, []).append((i, 1))
    used = [False] * len(segs)
    lines = []
    for i, (a, b) in enumerate(segs):
        if used[i]:
            continue
        used[i] = True
        pts = [a, b]
        for end in (1, 0):
            while True:
                anchor = pts[-1] if end else pts[0]
                cur = (round(anchor[0], tol), round(anchor[1], tol))
                nxt = None
                for j, side in adj.get(cur, []):
                    if not used[j]:
                        nxt = (j, side)
                        break
                if nxt is None:
                    break
                j, side = nxt
                used[j] = True
                sa, sb = segs[j]
                other = sb if side == 0 else sa
                if end:
                    pts.append(other)
                else:
                    pts.insert(0, other)
        if len(pts) >= 2:
            lines.append([[round(p[0], 4), round(p[1], 4)] for p in pts])
    return lines


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--z", type=int, default=8)
    ap.add_argument("--step", type=int, default=4)
    ap.add_argument("--interval", type=int, default=200, help="等高距（米）")
    ap.add_argument("--bbox", type=float, nargs=4, default=[73, 18, 135, 54], metavar=("W", "S", "E", "N"))
    ap.add_argument("--out", default="china", help="输出文件名前缀")
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--no-zip", action="store_true")
    args = ap.parse_args()

    bbox = args.bbox
    x0, y0, x1, y1 = tile_range(bbox, args.z)
    print(f"DEM z={args.z} tiles x={x0}..{x1} y={y0}..{y1} ({(x1-x0+1)*(y1-y0+1)} tiles)", file=sys.stderr, flush=True)
    t0 = time.time()
    grid, gw, gh = build_grid(args.z, x0, y0, x1, y1, args.step, args.workers)
    print(f"grid {gw}x{gh} elevation {grid.min():.0f}~{grid.max():.0f}m  ({time.time()-t0:.0f}s)", file=sys.stderr, flush=True)

    os.makedirs(DATA_DIR, exist_ok=True)
    features = []
    total_lines = 0
    lo = int(math.ceil(grid.min() / args.interval)) * args.interval
    hi = int(grid.max())
    for level in range(lo, hi + 1, args.interval):
        segs = marching_segments(grid, float(level))
        if segs is None:
            continue
        c1, r1, c2, r2 = segs
        lon1, lat1 = grid_to_lonlat(args.z, x0, y0, c1, r1, args.step)
        lon2, lat2 = grid_to_lonlat(args.z, x0, y0, c2, r2, args.step)
        pairs = list(zip(zip(lon1, lat1), zip(lon2, lat2)))
        lines = stitch_segments(pairs)
        total_lines += len(lines)
        if lines:
            features.append({
                "type": "Feature",
                "properties": {"level": level, "interval": args.interval, "style": "index"},
                "geometry": {"type": "MultiLineString", "coordinates": lines}
            })
        print(f"  {level}m: {len(segs[0])} segments -> {len(lines)} lines", file=sys.stderr, flush=True)

    out = {
        "type": "FeatureCollection",
        "metadata": {
            "source": "AWS Terrain Tiles (terrarium), no API key",
            "datum": "GCJ-02 (converted from WGS84)",
            "z": args.z, "step": args.step, "interval_m": args.interval,
            "bbox": bbox, "tile_range": [x0, y0, x1, y1],
            "elevation_range": [round(float(grid.min()), 1), round(float(grid.max()), 1)],
            "note": "个人研究使用。等高线由公开 DEM 插值生成，非官方测绘成果，不能作为测绘依据。"
        },
        "features": features
    }
    geo_path = os.path.join(DATA_DIR, f"{args.out}_contours.geojson")
    with open(geo_path, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
    js_path = os.path.join(DATA_DIR, f"{args.out}_contours.js")
    with open(js_path, "w", encoding="utf-8") as f:
        f.write("window.CONTOUR_DATA = window.CONTOUR_DATA || {};\n")
        f.write("window.CONTOUR_DATA['" + args.out + "'] = ")
        json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
        f.write(";\n")

    files = [geo_path, js_path]
    if not args.no_zip:
        zip_path = os.path.join(ROOT, "..", f"{args.out}_contour_package.zip")
        with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
            zf.write(geo_path, os.path.basename(geo_path))
            zf.write(js_path, os.path.basename(js_path))
            zf.writestr("README.txt",
                        "等高线数据包（个人研究使用）\n"
                        "数据源：AWS Terrain Tiles terrarium，公开免密钥\n"
                        "坐标系：GCJ-02（可直接叠加国内合规底图）\n"
                        "注意：非官方测绘成果，不可作为测绘/导航依据。\n")
        files.append(os.path.abspath(zip_path))

    print(f"OK levels={len(features)} lines={total_lines}  elapsed {time.time()-t0:.0f}s", file=sys.stderr, flush=True)
    for p in files:
        print(f"  {p}  {os.path.getsize(p)/1024/1024:.2f} MB", file=sys.stderr, flush=True)


if __name__ == "__main__":
    main()
