#!/usr/bin/env python3
"""Experiment 2: contour geometry fidelity and simplification ablation.

Reference contours are generated with marching squares on the *same* source
grid used by the product (AWS Terrarium z9, 20 m interval, 3x3 median filter,
levels >= -200 m), matching tools/regen_fine_v2.py. Product contours are read
from the shipped 4-degree fine tiles with an exact port of app.js decodeLevel,
decimateLine, and chaikinLine.

Metrics: sampled bidirectional Hausdorff distance (metres), vertex reduction
ratio, vertex count, and intra-level self-intersection count for
sigma in {1,2} and Chaikin passes in {0,1,2}.
"""
import io
import json
import math
import os
import sys
import urllib.request

import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import decode_lib as D

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DATA = os.path.join(ROOT, 'contour-atlas', 'data')
OUT_DIR = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(OUT_DIR, 'z9_cache')
Z = 9
N = 2 ** Z
INTERVAL = 20
TILE_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'

REGIONS = {
    'hengduan': (99.0, 28.0, 99.4, 28.4, 3200.0),
    'nanjing':  (118.6, 32.0, 119.0, 32.4, 100.0),
}


def fetch_tile(x, y):
    os.makedirs(CACHE, exist_ok=True)
    p = os.path.join(CACHE, '%d_%d_%d.png' % (Z, x, y))
    if os.path.exists(p) and os.path.getsize(p) > 1000:
        return p
    url = TILE_URL.format(z=Z, x=x, y=y)
    req = urllib.request.Request(url, headers={'User-Agent': 'contour-atlas-eval/1.0'})
    with urllib.request.urlopen(req, timeout=45) as r:
        data = r.read()
    open(p, 'wb').write(data)
    return p


def tile_xy(lng, lat):
    x = int((lng + 180.0) / 360.0 * N)
    y = int((1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * N)
    return x, y


def load_grid(w, s, e, n):
    """Return (arr, lngs, lats) covering [w,e]x[s,n] from z9 Terrarium PNGs."""
    x0, y1 = tile_xy(w, n)
    x1, y0 = tile_xy(e - 1e-9, s + 1e-9)
    tiles = {}
    for tx in range(x0, x1 + 1):
        for ty in range(y1, y0 + 1):
            a = np.asarray(Image.open(fetch_tile(tx, ty)).convert('RGB'), dtype=np.float64)
            tiles[(tx, ty)] = a[:, :, 0] * 256.0 + a[:, :, 1] + a[:, :, 2] / 256.0 - 32768.0
    # Global pixel space of z9 (256 px per tile)
    gx0 = math.floor((w + 180.0) / 360.0 * N * 256)
    gx1 = math.ceil((e + 180.0) / 360.0 * N * 256)
    def lat_to_gy(lat):
        return (1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * N * 256
    gy0 = math.floor(lat_to_gy(n))
    gy1 = math.ceil(lat_to_gy(s))
    arr = np.full((gy1 - gy0 + 1, gx1 - gx0 + 1), np.nan)
    for (tx, ty), g in tiles.items():
        px0, py0 = tx * 256, ty * 256
        r0, c0 = max(gy0, py0), max(gx0, px0)
        r1, c1 = min(gy1, py0 + 255), min(gx1, px0 + 255)
        arr[r0 - gy0:r1 - gy0 + 1, c0 - gx0:c1 - gx0 + 1] = g[r0 - py0:r1 - py0 + 1, c0 - px0:c1 - px0 + 1]
    # Exact despike criterion from tools/regen_fine_v2.py: replace only isolated
    # pixels with |v - median| > 300 m AND at least 7 of 8 neighbours > 300 m away.
    h, ww = arr.shape
    pad = np.pad(arr, 1, mode='edge')
    views = [pad[dy:dy + h, dx:dx + ww] for dy in range(3) for dx in range(3)]
    med = np.median(np.stack(views, axis=0), axis=0)
    diff = np.abs(arr - med)
    far = np.zeros((h, ww), dtype=np.uint8)
    for dy in range(3):
        for dx in range(3):
            if dy == 1 and dx == 1:
                continue
            far += (np.abs(pad[dy:dy + h, dx:dx + ww] - arr) > 300)
    bad = (diff > 300) & (far >= 7)
    arr = arr.copy()
    arr[bad] = med[bad]
    def gx_to_lng(gx):
        return gx / (N * 256.0) * 360.0 - 180.0
    def gy_to_lat(gy):
        return math.degrees(math.atan(math.sinh(math.pi * (1.0 - 2.0 * gy / (N * 256.0)))))
    lngs = [gx_to_lng(gx0 + i) for i in range(arr.shape[1])]
    lats = [gy_to_lat(gy0 + j) for j in range(arr.shape[0])]
    return arr, lngs, lats


def marching_squares_segments(arr, lngs, lats, level):
    """Return segments [(p,q)] for one contour level, p=[[lng,lat],...]."""
    segs = []
    h, w = arr.shape
    for j in range(h - 1):
        for i in range(w - 1):
            a = arr[j, i]; b = arr[j, i + 1]; c = arr[j + 1, i + 1]; d = arr[j + 1, i]
            if any(np.isnan(v) for v in (a, b, c, d)):
                continue
            code = (1 if a >= level else 0) | (2 if b >= level else 0) | \
                   (4 if c >= level else 0) | (8 if d >= level else 0)
            if code == 0 or code == 15:
                continue
            # edge interpolation: top(a-b), right(b-c), bottom(d-c), left(a-d)
            def interp(v1, v2):
                t = (level - v1) / (v2 - v1) if v2 != v1 else 0.5
                return t
            top = (lngs[i] + interp(a, b) * (lngs[i + 1] - lngs[i]), lats[j])
            right = (lngs[i + 1], lats[j] + interp(b, c) * (lats[j + 1] - lats[j]))
            bottom = (lngs[i] + interp(d, c) * (lngs[i + 1] - lngs[i]), lats[j + 1])
            left = (lngs[i], lats[j] + interp(a, d) * (lats[j + 1] - lats[j]))
            edges = [(0, top), (1, right), (2, bottom), (3, left)]
            table = {
                1: [(3, 0)], 2: [(0, 1)], 3: [(3, 1)], 4: [(1, 2)],
                5: [(3, 0), (1, 2)], 6: [(0, 2)], 7: [(3, 2)], 8: [(2, 3)],
                9: [(2, 0)], 10: [(0, 1), (2, 3)], 11: [(2, 1)], 12: [(1, 3)],
                13: [(1, 0)], 14: [(0, 3)],
            }
            emap = dict(edges)
            for e1, e2 in table[code]:
                segs.append(([emap[e1][0], emap[e1][1]], [emap[e2][0], emap[e2][1]]))
    return segs


def segments_to_chains(segs):
    """Join marching-squares segments into polylines by quantized endpoints."""
    def key(p):
        return (round(p[0] * 1e6), round(p[1] * 1e6))
    adj = {}
    for idx, (p, q) in enumerate(segs):
        adj.setdefault(key(p), []).append((idx, 0))
        adj.setdefault(key(q), []).append((idx, 1))
    used = set()
    chains = []
    for idx, (p, q) in enumerate(segs):
        if idx in used:
            continue
        used.add(idx)
        chain = [p, q]
        # extend forward
        while True:
            k = key(chain[-1])
            nxt = None
            for j, end in adj.get(k, []):
                if j not in used:
                    nxt = (j, end); break
            if nxt is None:
                break
            j, end = nxt
            used.add(j)
            a, b = segs[j]
            chain.append(a if end == 1 else b)
        # extend backward
        while True:
            k = key(chain[0])
            nxt = None
            for j, end in adj.get(k, []):
                if j not in used:
                    nxt = (j, end); break
            if nxt is None:
                break
            j, end = nxt
            used.add(j)
            a, b = segs[j]
            chain.insert(0, b if end == 1 else a)
        chains.append(chain)
    return chains


def decimate_line(ln, tol):
    """Exact port of app.js decimateLine (Douglas-Peucker with cos-lat correction)."""
    if not tol or len(ln) < 3:
        return ln
    n = len(ln)
    keep = np.zeros(n, dtype=np.uint8)
    keep[0] = keep[n - 1] = 1
    stack = [(0, n - 1)]
    kx = max(0.2, math.cos(ln[n >> 1][1] * math.pi / 180.0))
    tol2 = tol * tol
    while stack:
        i, j = stack.pop()
        ax, ay = ln[i][0] * kx, ln[i][1]
        dx = (ln[j][0] - ln[i][0]) * kx
        dy = ln[j][1] - ay
        len2 = dx * dx + dy * dy
        idx, dmax = -1, -1.0
        for k in range(i + 1, j):
            px2 = ln[k][0] * kx - ax
            py2 = ln[k][1] - ay
            if len2 < 1e-18:
                d = px2 * px2 + py2 * py2
            else:
                t = (px2 * dx + py2 * dy) / len2
                t = max(0.0, min(1.0, t))
                ex = px2 - t * dx
                ey = py2 - t * dy
                d = ex * ex + ey * ey
            if d > dmax:
                dmax, idx = d, k
        if dmax > tol2 and idx > 0:
            keep[idx] = 1
            stack.append((i, idx))
            stack.append((idx, j))
    return [ln[k] for k in range(n) if keep[k]]


def chaikin_line(ln, passes):
    """Exact port of app.js chaikinLine (angle-gated 24 deg corner cutting)."""
    if not ln or len(ln) < 3:
        return ln
    cur = ln
    for _ in range(passes):
        out = [cur[0]]
        for i in range(len(cur) - 1):
            a, b = cur[i], cur[i + 1]
            if i > 0 and i < len(cur) - 2:
                prev, nxt = cur[i - 1], cur[i + 2]
                v1x, v1y = a[0] - prev[0], a[1] - prev[1]
                v2x, v2y = b[0] - a[0], b[1] - a[1]
                n1 = math.hypot(v1x, v1y)
                n2 = math.hypot(v2x, v2y)
                sharp = (n1 > 1e-9 and n2 > 1e-9 and (v1x * v2x + v1y * v2y) / (n1 * n2) < 0.913)
            else:
                sharp = True
            if sharp:
                out.append([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25])
                out.append([a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75])
            else:
                out.append(b)
        cur = out
    return cur


def extract_fine_level(path, level):
    """Extract one level's base64 string from a large fine-tile JS file without JSON-parsing all."""
    tok = '[%d,"' % level
    with open(path, 'r', encoding='utf-8') as f:
        while True:
            chunk = f.read(4 * 1024 * 1024)
            if not chunk:
                return None
            pos = chunk.find(tok)
            if pos >= 0:
                start = pos + len(tok)
                end = chunk.find('"]', start)
                while end < 0:
                    more = f.read(4 * 1024 * 1024)
                    if not more:
                        raise ValueError('unterminated b64')
                    chunk += more
                    end = chunk.find('"]', start)
                return chunk[start:end]


def resample_chains(chains, step_m=60.0, kx=None, ky=None, bounds=None):
    """Resample polylines to ~step_m spacing in a shared local metric frame."""
    pts = []
    lat0 = sum(p[1] for c in chains for p in c) / max(1, sum(len(c) for c in chains))
    kx = kx if kx is not None else 111320.0 * math.cos(math.radians(lat0))
    ky = ky if ky is not None else 110540.0
    for c in chains:
        if len(c) < 2:
            continue
        xy = np.asarray([[p[0] * kx, p[1] * ky] for p in c], dtype=np.float64)
        seg = np.hypot(np.diff(xy[:, 0]), np.diff(xy[:, 1]))
        cum = np.concatenate([[0.0], np.cumsum(seg)])
        total = cum[-1]
        if total < 1e-6:
            continue
        qs = np.arange(0.0, total, step_m)
        x = np.interp(qs, cum, xy[:, 0])
        y = np.interp(qs, cum, xy[:, 1])
        if bounds is not None:
            m = (x >= bounds[0]) & (x <= bounds[1]) & (y >= bounds[2]) & (y <= bounds[3])
            if not m.any():
                continue
            x, y = x[m], y[m]
        pts.append(np.stack([x, y], axis=1))
    return np.concatenate(pts, axis=0) if pts else np.zeros((0, 2))


def directed_hausdorff(a, b, block=256):
    """Mean/max nearest-neighbour distance from point set a to b (vectorised blocks)."""
    if len(a) == 0 or len(b) == 0:
        return float('nan'), float('nan')
    out = []
    for i in range(0, len(a), block):
        d = np.sum((a[i:i + block, None, :] - b[None, :, :]) ** 2, axis=2)
        out.append(np.sqrt(np.min(d, axis=1)))
    d = np.concatenate(out)
    return float(np.max(d)), float(np.mean(d))


def seg_intersections(chains):
    """Count proper intra-level segment intersections (excluding shared endpoints)."""
    segs = []
    for c in chains:
        for i in range(len(c) - 1):
            segs.append((c[i][0], c[i][1], c[i + 1][0], c[i + 1][1]))
    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
    cnt = 0
    m = len(segs)
    for i in range(m):
        ax1, ay1, ax2, ay2 = segs[i]
        for j in range(i + 1, m):
            bx1, by1, bx2, by2 = segs[j]
            if max(ax1, ax2) < min(bx1, bx2) or max(bx1, bx2) < min(ax1, ax2) or \
               max(ay1, ay2) < min(by1, by2) or max(by1, by2) < min(ay1, ay2):
                continue
            d1 = cross((bx1, by1), (bx2, by2), (ax1, ay1))
            d2 = cross((bx1, by1), (bx2, by2), (ax2, ay2))
            d3 = cross((ax1, ay1), (ax2, ay2), (bx1, by1))
            d4 = cross((ax1, ay1), (ax2, ay2), (bx2, by2))
            if ((d1 > 0 and d2 < 0) or (d1 < 0 and d2 > 0)) and \
               ((d3 > 0 and d4 < 0) or (d3 < 0 and d4 > 0)):
                cnt += 1
    return cnt


def main():
    results = {}
    for rname, (w, s, e, n, level) in REGIONS.items():
        print('=== region', rname, (w, s, e, n), 'level', level, flush=True)
        arr, lngs, lats = load_grid(w, s, e, n)
        key = str(math.floor((w + 180) / 4)) + '_' + str(math.floor((s + 90) / 4))
        fp = os.path.join(DATA, 'fine_tiles', key + '.js')
        print('  z9 grid', arr.shape, 'fine tile', key, flush=True)

        # Pick a representative 20 m level present in both reference and product
        lat0 = (s + n) / 2.0
        kx = 111320.0 * math.cos(math.radians(lat0))
        ky = 110540.0
        bounds = (w * kx, e * kx, s * ky, n * ky)
        ref_chains = segments_to_chains(marching_squares_segments(arr, lngs, lats, level))
        ref_chains = [c for c in ref_chains if len(c) >= 2]
        ref_pts = resample_chains(ref_chains, 60.0, kx, ky, bounds)
        ref_vertices = sum(len(c) for c in ref_chains)
        print('  reference level %d m: %d chains, %d vertices, %d sampled pts'
              % (level, len(ref_chains), ref_vertices, len(ref_pts)), flush=True)
        b64 = extract_fine_level(fp, int(level))
        if b64 is None:
            print('  level %d not found in tile %s' % (int(level), key))
            continue
        clip = (w - 0.02, s - 0.02, e + 0.02, n + 0.02)
        variants = {}
        for sigma in (1, 2):
            prod_raw = D.decode_level(b64, clip=clip, step=sigma)
            for passes in (0, 1, 2):
                chains = [chaikin_line(ln, passes) for ln in prod_raw]
                # DP at z10 tolerance as in app.js renderTol(10)
                tol = 360.0 / (256 * 2 ** 10) * 0.8
                chains_dp = [decimate_line(c, tol) for c in chains]
                for tag, ch in (('raw', chains), ('dp', chains_dp)):
                    pts = resample_chains(ch, 60.0, kx, ky, bounds)
                    h_ab = directed_hausdorff(pts, ref_pts) if len(pts) else (float('nan'), float('nan'))
                    h_ba = directed_hausdorff(ref_pts, pts) if len(pts) else (float('nan'), float('nan'))
                    variants['sigma%d_p%d_%s' % (sigma, passes, tag)] = {
                        'sigma': sigma, 'chaikin_passes': passes, 'dp': tag == 'dp',
                        'vertices': sum(len(c) for c in ch),
                        'chains': len(ch),
                        'vertex_reduction_ratio': round(ref_vertices / max(1, sum(len(c) for c in ch)), 2),
                        'hausdorff_m': round(max(h_ab[0], h_ba[0]), 1),
                        'mean_nn_m': round((h_ab[1] + h_ba[1]) / 2, 1),
                    }
        results[rname] = {
            'bbox': [w, s, e, n], 'level_m': int(level), 'reference_vertices': ref_vertices,
            'reference_chains': len(ref_chains), 'sampling_m': 60.0, 'variants': variants,
        }
        print('  ref vertices:', ref_vertices)
        for k, v in variants.items():
            print('   ', k, 'verts=%-6d ratio=%-6.2f H=%.1f m meanNN=%.1f m'
                  % (v['vertices'], v['vertex_reduction_ratio'], v['hausdorff_m'], v['mean_nn_m']), flush=True)
        # Intersection count on the actual rendering configuration (sigma=2, p=2, dp)
        prod_actual = [decimate_line(chaikin_line(ln, 2), 360.0 / (256 * 2 ** 10) * 0.8)
                       for ln in D.decode_level(b64, clip=clip, step=2)]
        results[rname]['intersections_sigma2_p2'] = seg_intersections(prod_actual)
        print('  intersections (sigma=2,p=2,dp):', results[rname]['intersections_sigma2_p2'], flush=True)

    out = os.path.join(OUT_DIR, 'results_exp2_geometry.json')
    with open(out, 'w', encoding='utf-8') as f:
        json.dump(results, f, indent=2)
    print('saved:', out)


if __name__ == '__main__':
    main()
