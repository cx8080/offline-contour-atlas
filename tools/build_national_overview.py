# -*- coding: utf-8 -*-
"""把「全国概览轻量瓦片」(fine_tiles/*.lo.js) 合并成单一 100m 概览文件。

输出     data/china_20m_overview.js（或 --out 指定），格式与 v2 瓦片一致：
    window.NATIONAL_OVERVIEW={"v":2,"data":[[level, base64], ...]};
每个 level 单独编码，前端按缩放只解码需要的层级（z<6 仅 1/5 数据）。

依赖 tools/build_lo_tiles.py 先生成 *.lo.js；合并后可删除那些中间文件。
用法: python tools/build_national_overview.py [--k 4]
"""
import glob
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
FINE = os.path.join(ROOT, 'data', 'fine_tiles')
OUT = os.path.join(ROOT, 'data', 'china_100m_overview.js')
if '--fine' in sys.argv:
    FINE = os.path.abspath(sys.argv[sys.argv.index('--fine') + 1])
if '--out' in sys.argv:
    OUT = os.path.abspath(sys.argv[sys.argv.index('--out') + 1])
sys.path.insert(0, HERE)
from build_lo_tiles import decode_level, encode_level, thin  # noqa: E402


def load_lo(path):
    s = open(path, encoding='utf-8').read()
    j = s.find('={"v":2')
    if j < 0:
        raise ValueError('不是概览瓦片: ' + path)
    return json.loads(s[j + 1:].rstrip().rstrip(';'))


def main():
    k = 4
    if '--k' in sys.argv:
        k = int(sys.argv[sys.argv.index('--k') + 1])
    files = sorted(glob.glob(os.path.join(FINE, '*.lo.js')))
    if not files:
        print('未找到 *.lo.js，请先运行 build_lo_tiles.py')
        return 1
    # 前端 renderOverview 只渲染 lv%minIv==0 的层级，minIv 取值 500/200/100；
    # 20m 全精度由精细瓦片(z>=11)负责，概览里 20/40/60/80 层级永远不显示。
    # 只保留 100 倍数层级：既符合 LOD，又把 20m 概览的数据量降到 ~1/5，避免爆内存。
    print('合并 %d 个概览瓦片，二次抽稀 k=%d（仅保留 100m 倍数层级）' % (len(files), k))
    t0 = time.time()
    merged = {}
    for n, path in enumerate(files, 1):
        for lv, b64 in load_lo(path).get('data', []):
            if lv % 100:
                continue
            merged.setdefault(lv, []).extend(decode_level(b64))
        if n % 40 == 0:
            print('  %d/%d (%.1fs)' % (n, len(files), time.time() - t0))
    data = []
    total_lines = 0
    for lv in sorted(merged):
        lines = thin(merged[lv], k, 3)
        if lines:
            data.append([lv, encode_level(lines)])
            total_lines += len(lines)
        del merged[lv]
    with open(OUT, 'w', encoding='utf-8') as f:
        f.write('window.NATIONAL_OVERVIEW={"v":2,"data":%s};\n'
                % json.dumps(data, separators=(',', ':')))
    print('层级 %d，折线 %d 条，输出 %.1f MB，用时 %.1fs'
          % (len(data), total_lines, os.path.getsize(OUT) / 1048576, time.time() - t0))
    print('输出:', OUT)
    return 0


if __name__ == '__main__':
    sys.exit(main())
