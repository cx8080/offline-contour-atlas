# -*- coding: utf-8 -*-
"""从 100m 精细瓦片生成「全国概览」轻量瓦片（同源 100m 数据，抽稀点）。

目的：低缩放全国视图不再依赖另一套 500m 粗包数据，也不必一次拉 18MB/片
的全精度瓦片；改成加载同源 100m 的小瓦片，按缩放抽选计曲线显示。
输出 data/fine_tiles/<key>.lo.js，前端按需加载，格式与 v2 瓦片一致。

用法: python tools/build_lo_tiles.py [--probe 3] [--k 6] [--minpts 8]
"""
import base64
import glob
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
FINE = os.path.join(ROOT, 'data', 'fine_tiles')
if '--fine' in sys.argv:
    FINE = os.path.abspath(sys.argv[sys.argv.index('--fine') + 1])


def read_varint(buf, i):
    v = 0
    sh = 0
    while True:
        b = buf[i]
        i += 1
        v |= (b & 0x7F) << sh
        if not (b & 0x80):
            return v, i
        sh += 7


def unzig(v):
    return (v >> 1) ^ -(v & 1)


def zig(v):
    return (v << 1) ^ (v >> 63)


def put_varint(out, v):
    while v >= 0x80:
        out.append((v & 0x7F) | 0x80)
        v >>= 7
    out.append(v)


def decode_level(b64):
    buf = base64.b64decode(b64)
    i, n = 0, len(buf)
    lines = []
    while i < n:
        cnt, i = read_varint(buf, i)
        x, i = read_varint(buf, i)
        x = unzig(x)
        y, i = read_varint(buf, i)
        y = unzig(y)
        pts = [(x, y)]
        for _ in range(cnt - 1):
            dx, i = read_varint(buf, i)
            dy, i = read_varint(buf, i)
            x += unzig(dx)
            y += unzig(dy)
            pts.append((x, y))
        lines.append(pts)
    return lines


def encode_level(lines):
    out = bytearray()
    for ln in lines:
        if len(ln) < 2:
            continue
        put_varint(out, len(ln))
        px, py = ln[0]
        put_varint(out, zig(px))
        put_varint(out, zig(py))
        for x, y in ln[1:]:
            put_varint(out, zig(x - px))
            put_varint(out, zig(y - py))
            px, py = x, y
    return base64.b64encode(bytes(out)).decode('ascii')


def thin(lines, k, minpts):
    res = []
    for ln in lines:
        if len(ln) < minpts:
            continue
        t = ln[::k]
        if len(t) < 2:
            continue
        if t[-1] != ln[-1]:
            t.append(ln[-1])  # 保留终点，避免抽稀把线截短
        res.append(t)
    return res


def load_tile(path):
    s = open(path, encoding='utf-8').read()
    j = s.find('={"v":2')
    if j < 0:
        raise ValueError('不是 v2 瓦片: ' + path)
    return json.loads(s[j + 1:].rstrip().rstrip(';'))


def main():
    args = sys.argv[1:]
    probe = 0
    k = 6
    minpts = 8
    for i, a in enumerate(args):
        if a == '--probe':
            probe = int(args[i + 1])
        elif a == '--k':
            k = int(args[i + 1])
        elif a == '--minpts':
            minpts = int(args[i + 1])
    files = sorted(glob.glob(os.path.join(FINE, '[0-9]*_[0-9]*.js')))
    files = [f for f in files if not f.endswith('.lo.js')]
    if probe:
        files = files[:probe]
    print('瓦片 %d 个  k=%d  minpts=%d' % (len(files), k, minpts))
    t0 = time.time()
    total_in = total_out = 0
    for n, path in enumerate(files, 1):
        key = os.path.basename(path)[:-3]
        obj = load_tile(path)
        data = []
        for lv, b64 in obj.get('data', []):
            lines = decode_level(b64)
            slim = thin(lines, k, minpts)
            if slim:
                data.append([lv, encode_level(slim)])
        out = ('window.FINE_LO=window.FINE_LO||{};'
               'window.FINE_LO["%s"]={"v":2,"data":%s};\n'
               % (key, json.dumps(data, separators=(',', ':'))))
        dst = os.path.join(FINE, key + '.lo.js')
        with open(dst, 'w', encoding='utf-8') as f:
            f.write(out)
        si, so = os.path.getsize(path), os.path.getsize(dst)
        total_in += si
        total_out += so
        if probe or n % 20 == 0 or n == len(files):
            print('  %3d/%3d %-8s %6.1f MB -> %5.2f MB  (%.1fs)'
                  % (n, len(files), key, si / 1048576, so / 1048576, time.time() - t0))
    print('合计 %.1f MB -> %.1f MB  压缩 %.1f 倍  用时 %.1fs'
          % (total_in / 1048576, total_out / 1048576,
             total_in / max(total_out, 1), time.time() - t0))


if __name__ == '__main__':
    main()
