#!/usr/bin/env python3
"""Exact Python replica of the contour-atlas (v34) compact codecs.

Replicates:
  - dem-worker.js decodeDem(): planar-predicted zigzag varint DEM grid
  - app.js elevAt(): bilinear interpolation over the local DEM grid
  - app.js tintElevAt(): 0.05-degree national coarse elevation fallback
  - app.js decodeLevel(): viewport-clipped single-pass contour polyline decoding

Used by the controlled evaluation scripts so that measured values come from the
same codec as the shipped application, not a reimplementation with different
numerical behaviour. Requires numpy.
"""
import base64
import json
import math
import os

import numpy as np


# ---------------------------------------------------------------------------
# varint + zigzag (vectorised)
# ---------------------------------------------------------------------------
def decode_varints(b64):
    buf = np.frombuffer(base64.b64decode(b64), dtype=np.uint8)
    ends = np.flatnonzero(buf < 128)
    n = len(ends)
    starts = np.empty(n, dtype=np.int64)
    starts[0] = 0
    starts[1:] = ends[:-1] + 1
    lens = ends - starts + 1
    max_len = int(lens.max()) if n else 0
    v = np.zeros(n, dtype=np.int64)
    for k in range(max_len):
        m = lens > k
        v[m] |= (buf[starts[m] + k].astype(np.int64) & 0x7F) << (7 * k)
    z = (v >> 1) ^ -(v & 1)
    return z


def decode_dem_obj(obj):
    w, h = int(obj['w']), int(obj['h'])
    d = decode_varints(obj['b64']).reshape(h, w).astype(np.int64)
    cur = np.empty((h, w), dtype=np.int16)  # matches v34m Int16Array in app.js / dem-worker.js
    prev_row = None
    for y in range(h):
        # hdiff[x] = cur[y,x] - cur[y-1,x] = d[y,x] + hdiff[x-1]
        hdiff = np.cumsum(d[y], dtype=np.int64)
        cur[y] = (prev_row + hdiff) if prev_row is not None else hdiff
        prev_row = cur[y]
    return cur


def load_dem_tile(dem_dir, key):
    path = os.path.join(dem_dir, key + '.js')
    with open(path, 'r', encoding='utf-8') as f:
        txt = f.read()
    marker = "['" + key + "']="
    m = txt.find(marker)
    if m < 0:
        raise ValueError('key not found in ' + path)
    obj = json.loads(txt[m + len(marker):].rstrip().rstrip(';'))
    obj['elev'] = decode_dem_obj(obj)
    return obj


class DemStore:
    """Lazy per-4-degree-tile DEM cache mirroring NAV_DEM in app.js."""

    def __init__(self, dem_dir):
        self.dem_dir = dem_dir
        self.tiles = {}

    @staticmethod
    def key(lng, lat):
        return str(math.floor((lng + 180.0) / 4)) + '_' + str(math.floor((lat + 90.0) / 4))

    def get(self, lng, lat):
        k = self.key(lng, lat)
        if k not in self.tiles:
            path = os.path.join(self.dem_dir, k + '.js')
            self.tiles[k] = load_dem_tile(self.dem_dir, k) if os.path.exists(path) else None
        return self.tiles[k]

    def dem_grid_n(self, t):
        return 2048 if (t and t['w'] >= 3000) else 512

    def elev_at(self, lng, lat):
        """Exact port of app.js elevAt() including boundary clamping."""
        t = self.get(lng, lat)
        if not t or t.get('elev') is None:
            return None
        n = self.dem_grid_n(t)
        gx = (lng + 180.0) / 360.0 * n * 256.0
        gy = (1.0 - math.asinh(math.tan(lat * math.pi / 180.0)) / math.pi) / 2.0 * n * 256.0
        fx = gx - t['x0'] * 256.0
        fy = gy - t['y0'] * 256.0
        x0, y0 = math.floor(fx), math.floor(fy)
        tx, ty = fx - x0, fy - y0
        e, w, h = t['elev'], int(t['w']), int(t['h'])
        if x0 < 0 or y0 < 0 or x0 >= w - 1 or y0 >= h - 1:
            cx = min(w - 1, max(0, round(fx)))
            cy = min(h - 1, max(0, round(fy)))
            if fx < -256 or fy < -256 or fx > w + 256 or fy > h + 256:
                return None
            return float(e[cy, cx])
        i = y0 * w + x0
        return float((e.flat[i] * (1 - tx) + e.flat[i + 1] * tx) * (1 - ty) +
                     (e.flat[i + w] * (1 - tx) + e.flat[i + w + 1] * tx) * ty)


class TintGrid:
    """Exact port of app.js tintElevAt() (0.05-degree coarse fallback)."""

    def __init__(self, data_dir, meta):
        self.min_lng = meta['minLng']
        self.max_lat = meta['maxLat']
        self.step = meta['step']
        self.cols = int(meta['cols'])
        self.rows = int(meta['rows'])
        self.sentinel = int(meta['sentinel'])
        self.grid = np.fromfile(os.path.join(data_dir, 'tint_grid.bin'), dtype='<i2')

    def elev_at(self, lng, lat):
        i = round((lng - self.min_lng) / self.step)
        j = round((self.max_lat - lat) / self.step)
        if i < 0 or j < 0 or i >= self.cols or j >= self.rows:
            return None
        v = int(self.grid[j * self.cols + i])
        return None if (v == self.sentinel or not math.isfinite(v)) else float(v)


def decode_level(b64, clip=None, step=1):
    """Exact port of app.js decodeLevel(b64, clip, step). Returns list of [[lng,lat],...]."""
    buf = base64.b64decode(b64)
    n = len(buf)
    i = 0
    lines = []
    cw, cs, ce, cn = clip if clip else (-1e9, -1e9, 1e9, 1e9)

    def rd():
        nonlocal i
        v = sh = 0
        while True:
            b = buf[i]
            i += 1
            v |= (b & 0x7F) << sh
            sh += 7
            if not (b & 0x80):
                return v

    def unzig(v):
        return (v >> 1) ^ -(v & 1)

    while i < n:
        cnt = rd()
        x = unzig(rd())
        y = unzig(rd())
        gx, gy = x / 10000.0, y / 10000.0
        if clip is None:
            tmp = [[gx, gy]]
            for p in range(1, cnt):
                x += unzig(rd())
                y += unzig(rd())
                if p % step == 0:
                    tmp.append([x / 10000.0, y / 10000.0])
            if len(tmp) >= 2:
                lines.append(tmp)
            continue
        seg = [[gx, gy]] if (cw <= gx <= ce and cs <= gy <= cn) else None
        for p in range(1, cnt):
            x += unzig(rd())
            y += unzig(rd())
            gx, gy = x / 10000.0, y / 10000.0
            if p % step != 0:
                continue
            if cw <= gx <= ce and cs <= gy <= cn:
                if seg is None:
                    seg = []
                seg.append([gx, gy])
            elif seg is not None:
                if len(seg) >= 2:
                    lines.append(seg)
                seg = None
        if seg is not None and len(seg) >= 2:
            lines.append(seg)
    return lines


def load_fine_tile(fine_dir, key):
    path = os.path.join(fine_dir, key + '.js')
    with open(path, 'r', encoding='utf-8') as f:
        txt = f.read()
    marker = "['" + key + "']="
    m = txt.find(marker)
    if m < 0:
        raise ValueError('key not found in ' + path)
    return json.loads(txt[m + len(marker):].rstrip().rstrip(';'))
