#!/usr/bin/env python3
"""零依赖：从 AWS Terrain Tiles (terrarium) 下载高程瓦片并生成等高线 GeoJSON。

数据源无需注册、无需 API Key：
  https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png
高程编码：elevation = R*256 + G + B/256 - 32768  (米)

仅使用 Python 标准库：urllib / zlib / struct / json / math。
"""
import urllib.request, zlib, struct, json, math, sys, os, time

TILE_URL = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"
CACHE_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tile_cache")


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
            with urllib.request.urlopen(req, timeout=30) as r:
                data = r.read()
            if len(data) > 1000:
                open(path, "wb").write(data)
                return data
            last = f"too small: {len(data)}"
        except Exception as e:
            last = str(e)
            time.sleep(0.5)
    raise RuntimeError(f"download failed {url}: {last}")


def png_decode(data):
    """解码 8-bit RGB/RGBA PNG -> (width, height, pixels[row][col]=(r,g,b))"""
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("not a PNG")
    pos = 8
    width = height = ctype = None
    idat = bytearray()
    while pos < len(data):
        ln = struct.unpack(">I", data[pos:pos+4])[0]
        typ = data[pos+4:pos+8]
        chunk = data[pos+8:pos+8+ln]
        pos += 12 + ln
        if typ == b"IHDR":
            width, height, depth, ctype, _, _, interlace = struct.unpack(">IIBBBBB", chunk)
            if depth != 8 or interlace != 0 or ctype not in (2, 6):
                raise ValueError(f"unsupported PNG: depth={depth} ctype={ctype} interlace={interlace}")
        elif typ == b"IDAT":
            idat.extend(chunk)
        elif typ == b"IEND":
            break
    raw = zlib.decompress(bytes(idat))
    bpp = 3 if ctype == 2 else 4
    stride = width * bpp
    rows = []
    prev = bytearray(stride)
    off = 0
    for _ in range(height):
        ft = raw[off]; off += 1
        line = bytearray(raw[off:off+stride]); off += stride
        if ft == 1:
            for i in range(bpp, stride):
                line[i] = (line[i] + line[i-bpp]) & 255
        elif ft == 2:
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 255
        elif ft == 3:
            for i in range(stride):
                a = line[i-bpp] if i >= bpp else 0
                line[i] = (line[i] + ((a + prev[i]) >> 1)) & 255
        elif ft == 4:
            for i in range(stride):
                a = line[i-bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i-bpp] if i >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p-a), abs(p-b), abs(p-c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[i] = (line[i] + pr) & 255
        elif ft != 0:
            raise ValueError(f"unknown filter {ft}")
        rows.append(line)
        prev = line
    pixels = []
    for row in rows:
        pixels.append([(row[c*bpp], row[c*bpp+1], row[c*bpp+2]) for c in range(width)])
    return width, height, pixels


def build_grid(z, x0, y0, nx, ny, step=4):
    """拼接 nx x ny 个瓦片，按 step 降采样，返回高程矩阵与地理范围。"""
    W = H = 256
    gw, gh = nx * W // step, ny * H // step
    grid = [[0.0] * gw for _ in range(gh)]
    for ty in range(ny):
        for tx in range(nx):
            png = fetch_tile(z, x0+tx, y0+ty)
            w, h, px = png_decode(png)
            for ry in range(0, H, step):
                gy = ty * (H//step) + ry//step
                for rx in range(0, W, step):
                    gx = tx * (W//step) + rx//step
                    r, g, b = px[ry][rx]
                    grid[gy][gx] = r*256 + g + b/256.0 - 32768.0
            print(f"  tile {x0+tx}/{y0+ty} ok  sample={grid[ty*(H//step)+8][tx*(W//step)+8]:.1f}m", file=sys.stderr)
    return grid, gw, gh


def pixel_to_lonlat(z, gx, gy, x0, y0, step=4):
    """网格坐标 -> 经纬度 (WGS84)。gx/gy 为拼接网格内的局部坐标，需加瓦片偏移。"""
    n = 2.0 ** z
    wx = (x0 * 256.0 + gx * step) / (256.0 * n)
    wy = (y0 * 256.0 + gy * step) / (256.0 * n)
    lon = wx * 360.0 - 180.0
    lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2*wy))))
    return lon, lat


def marching_squares(grid, gw, gh, level):
    """返回等高线段列表，每段是两个 (col,row) 网格坐标点。"""
    segs = []
    def interp(v1, v2, c1, c2):
        # v1、v2 必须跨越等高线；若相等则取中点，避免除零
        if abs(v2 - v1) < 1e-9:
            return ((c1[0]+c2[0])/2.0, (c1[1]+c2[1])/2.0)
        t = (level - v1) / (v2 - v1)
        if not (-0.001 <= t <= 1.001):
            t = 0.5
        return (c1[0] + t*(c2[0]-c1[0]), c1[1] + t*(c2[1]-c1[1]))
    for r in range(gh-1):
        row = grid[r]; nxt = grid[r+1]
        for c in range(gw-1):
            tl, tr, br, bl = row[c], row[c+1], nxt[c+1], nxt[c]
            idx = (1 if tl >= level else 0) | (2 if tr >= level else 0) | (4 if br >= level else 0) | (8 if bl >= level else 0)
            if idx == 0 or idx == 15:
                continue
            T = (c, r); R = (c+1, r); B = (c+1, r+1); L = (c, r+1)
            e_top = lambda: interp(tl, tr, T, R)
            e_right = lambda: interp(tr, br, R, B)
            e_bottom = lambda: interp(bl, br, L, B)
            e_left = lambda: interp(tl, bl, T, L)
            # idx bits: TL=1, TR=2, BR=4, BL=8
            # 每条边只在其两个端点跨越 level 时才有交点
            cases = {
                1:  [(e_top, e_left)],                 # TL
                2:  [(e_top, e_right)],                # TR
                3:  [(e_left, e_right)],               # TL,TR
                4:  [(e_right, e_bottom)],             # BR
                5:  [(e_top, e_right), (e_left, e_bottom)],  # TL,BR (saddle)
                6:  [(e_top, e_bottom)],               # TR,BR
                7:  [(e_left, e_bottom)],              # TL,TR,BR
                8:  [(e_left, e_bottom)],              # BL
                9:  [(e_top, e_bottom)],               # TL,BL
                10: [(e_top, e_left), (e_right, e_bottom)],  # TR,BL (saddle)
                11: [(e_right, e_bottom)],             # TL,TR,BL
                12: [(e_left, e_right)],               # BR,BL
                13: [(e_top, e_right)],                # TL,BR,BL
                14: [(e_top, e_left)],                 # TR,BR,BL
            }
            for a, b in cases.get(idx, []):
                segs.append((a(), b()))
    return segs


def main():
    z = int(sys.argv[1]) if len(sys.argv) > 1 else 11
    x0 = int(sys.argv[2]) if len(sys.argv) > 2 else 1699
    y0 = int(sys.argv[3]) if len(sys.argv) > 3 else 831
    nx = int(sys.argv[4]) if len(sys.argv) > 4 else 3
    ny = int(sys.argv[5]) if len(sys.argv) > 5 else 3
    interval = int(sys.argv[6]) if len(sys.argv) > 6 else 20

    print(f"DEM download: z={z} tiles {x0}..{x0+nx-1} / {y0}..{y0+ny-1}", file=sys.stderr)
    grid, gw, gh = build_grid(z, x0, y0, nx, ny, step=4)
    elevs = [v for row in grid for v in row]
    lo, hi = min(elevs), max(elevs)
    print(f"grid {gw}x{gh}, elevation {lo:.1f} ~ {hi:.1f} m", file=sys.stderr)

    features = []
    first = int(math.ceil(lo / interval)) * interval
    for level in range(first, int(hi)+1, interval):
        segs = marching_squares(grid, gw, gh, level)
        coords = []
        for (a, b) in segs:
            lon1, lat1 = pixel_to_lonlat(z, a[0], a[1], x0, y0)
            lon2, lat2 = pixel_to_lonlat(z, b[0], b[1], x0, y0)
            coords.append([[round(lon1,6), round(lat1,6)], [round(lon2,6), round(lat2,6)]])
        if coords:
            features.append({
                "type": "Feature",
                "properties": {"level": level, "interval": interval, "source": "AWS Terrain Tiles / terrarium"},
                "geometry": {"type": "MultiLineString", "coordinates": coords}
            })
        print(f"  contour {level}m: {len(coords)} segments", file=sys.stderr)

    out = {
        "type": "FeatureCollection",
        "metadata": {
            "source": "AWS Terrain Tiles (terrarium, no API key)",
            "url": TILE_URL,
            "z": z, "tile_range": [x0, y0, nx, ny],
            "elevation_range": [round(lo,2), round(hi,2)],
            "interval_m": interval,
            "datum": "WGS84 (elevation-tiles-prod)",
            "note": "Research/个人研究使用。等高线由 DEM 插值生成，非官方测绘成果。"
        },
        "features": features
    }
    outpath = os.path.join(os.path.dirname(os.path.abspath(__file__)), "nanjing_contours.geojson")
    with open(outpath, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
    size = os.path.getsize(outpath)
    print(f"OK -> {outpath}  ({size/1024/1024:.2f} MB, {len(features)} levels)", file=sys.stderr)


if __name__ == "__main__":
    main()
