# -*- coding: utf-8 -*-
"""精细等高线优化：坐标降精度 + 线抽稀 + 过滤极短线，控制体积与渲染负载。
目标：保持 100m 等高距与地形形态，把 159MB / 102万线 压到可用规模。"""
import json, sys

SRC = 'data/china_fine_contours.js'
DST = 'data/china_fine_contours_opt.js'
PREC = 2          # 坐标保留小数位（0.001° ≈ 100m，match 等高距）
MIN_PTS = 3       # 少于该点数的线丢弃
STRIDE = 6        # 每条线点数抽稀步长（原始已 simplify=3，再抽稀）

def r(v): return round(v, PREC)

s = open(SRC, encoding='utf-8').read()
marker = "['china_fine'] ="
i = s.index(marker) + len(marker)
j = s.rindex(';')
d = json.loads(s[i:j].strip())

features = []
total_lines = 0
for f in d['features']:
    lv = f['properties']['level']
    lines = []
    for line in f['geometry']['coordinates']:
        n = len(line)
        if n < MIN_PTS: continue
        # 抽稀：保证首尾，中间按 stride 取点
        if n > STRIDE * 3:
            keep = list(range(0, n - 1, STRIDE))
            if keep[-1] != n - 1: keep.append(n - 1)
            pts = [[r(line[k][0]), r(line[k][1])] for k in keep]
        else:
            pts = [[r(p[0]), r(p[1])] for p in line]
        # 去连续重复点（降精度后可能重合）
        ded = [pts[0]]
        for p in pts[1:]:
            if p != ded[-1]: ded.append(p)
        if len(ded) >= 2: lines.append(ded)
    # 每层线数上限：均匀抽样保留（按长度排序后分桶取样，避免只留单一区域）
    MAX_PER_LEVEL = 2600
    if len(lines) > MAX_PER_LEVEL:
        lines.sort(key=lambda L: len(L), reverse=True)
        step = len(lines) / MAX_PER_LEVEL
        lines = [lines[int(k * step)] for k in range(MAX_PER_LEVEL)]
    if lines:
        total_lines += len(lines)
        features.append({'type':'Feature','properties':f['properties'],
                         'geometry':{'type':'MultiLineString','coordinates':lines}})

out = {'type':'FeatureCollection','metadata':d['metadata'],'features':features}
js = 'window.CONTOUR_DATA = window.CONTOUR_DATA || {};\nwindow.CONTOUR_DATA[\'china_fine\'] = ' + json.dumps(out, ensure_ascii=False, separators=(',',':')) + ';\n'
open(DST, 'w', encoding='utf-8').write(js)
print('levels', len(features), 'lines', total_lines, 'size %.1f MB' % (len(js)/1048576))
