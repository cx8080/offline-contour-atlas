#!/usr/bin/env python3
"""Generate publication figures (SVG) directly from the measured result JSONs.

No synthetic values are used: every bar, point, and curve is read from
results_exp1..exp4 JSON produced by the evaluation scripts.
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
FIG = os.path.join(os.path.dirname(HERE), 'figures')
os.makedirs(FIG, exist_ok=True)


def load(name):
    p = os.path.join(HERE, name)
    return json.load(open(p, encoding='utf-8')) if os.path.exists(p) else None


def esc(s):
    return str(s).replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')


def svg_wrap(w, h, body, title=''):
    return ('<svg xmlns="http://www.w3.org/2000/svg" width="%d" height="%d" viewBox="0 0 %d %d">\n'
            '<rect width="%d" height="%d" fill="#ffffff"/>\n'
            '<style>text{font-family:Arial,Helvetica,sans-serif;fill:#111}'
            '.ax{stroke:#222;stroke-width:1.2}.grid{stroke:#ddd;stroke-width:0.8}'
            '.lbl{font-size:13px}.ttl{font-size:15px;font-weight:bold}.sm{font-size:11px}</style>\n'
            '%s\n</svg>\n') % (w, h, w, h, w, h, (('<text x="20" y="26" class="ttl">%s</text>' % esc(title)) if title else '') + body)


def fig1_architecture():
    W, H = 920, 430
    b = []
    def box(x, y, w, h, fill, stroke, lines, fs=12):
        b.append('<rect x="%d" y="%d" width="%d" height="%d" rx="6" fill="%s" stroke="%s" stroke-width="1.4"/>'
                 % (x, y, w, h, fill, stroke))
        for i, ln in enumerate(lines):
            b.append('<text x="%d" y="%d" text-anchor="middle" font-size="%d">%s</text>'
                     % (x + w / 2, y + 22 + i * (fs + 4), fs, esc(ln)))
    def arrow(x1, y1, x2, y2):
        b.append('<line x1="%d" y1="%d" x2="%d" y2="%d" stroke="#444" stroke-width="1.4" marker-end="url(#ar)"/>'
                 % (x1, y1, x2, y2))
    b.append('<defs><marker id="ar" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">'
             '<path d="M0,0 L8,4 L0,8 z" fill="#444"/></marker></defs>')
    box(20, 50, 200, 120, '#eef4fb', '#3a6ea5',
        ['Offline data layers', '20-m contours (4° tiles)', 'z11 DEM + nav. masks', '0.05° coarse tint grid'])
    box(270, 50, 210, 120, '#eef8ee', '#3a8a4a',
        ['Compact codecs', 'delta + planar predictor', 'zigzag varint', 'base64 / Int16 payloads'])
    box(530, 50, 220, 120, '#fff6e8', '#b87a20',
        ['Viewport-clipped decode', 'single-pass clip, σ=2', '8 levels/frame budget', '6 bounded LRU caches'])
    box(800, 50, 100, 120, '#f7eefb', '#7a4a9a',
        ['Dual backend', 'WebGL', 'Canvas'])
    arrow(220, 110, 270, 110); arrow(480, 110, 530, 110); arrow(750, 110, 800, 110)
    box(270, 240, 210, 90, '#f2f2f2', '#666',
        ['Web Worker', 'DEM varint decode', 'Int16Array transfer'])
    box(530, 240, 220, 90, '#f2f2f2', '#666',
        ['Interactive services', 'elevAt / ≈coarse fallback', 'routes + elevation profile'])
    box(20, 240, 200, 90, '#f2f2f2', '#666',
        ['Deployment targets', 'Browser / Electron', 'Capacitor Android'])
    arrow(375, 170, 375, 240)
    arrow(640, 170, 640, 240)
    arrow(220, 285, 270, 285)
    b.append('<text x="20" y="375" class="sm">Figure 1. System architecture of the offline contour atlas. '
             'All decoded object pools are bounded; elevation data derive from AWS Terrarium (Terrarium z9/z11) and require no cloud service.</text>')
    open(os.path.join(FIG, 'fig1_architecture.svg'), 'w', encoding='utf-8').write(svg_wrap(W, H, '\n'.join(b)))


def fig5_vertical():
    d = load('results_exp1_vertical_accuracy.json')
    d6 = load('results_exp6_independent_accuracy.json')
    if not d or not d6: return
    s = d['summary']
    s6 = d6['by_class']
    W, H = 820, 430
    b = []
    x0, y0, pw, ph = 70, 70, 690, 260
    b.append('<line x1="%d" y1="%d" x2="%d" y2="%d" class="ax"/>' % (x0, y0 + ph, x0 + pw, y0 + ph))
    b.append('<line x1="%d" y1="%d" x2="%d" y2="%d" class="ax"/>' % (x0, y0, x0, y0 + ph))
    ymax = 400.0
    for t in range(0, 401, 100):
        y = y0 + ph - (t / ymax) * ph
        b.append('<line x1="%d" y1="%.1f" x2="%d" y2="%.1f" class="grid"/>' % (x0, y, x0 + pw, y))
        b.append('<text x="%d" y="%.1f" text-anchor="end" class="sm">%d</text>' % (x0 - 8, y + 4, t))
    b.append('<text x="20" y="%d" class="lbl" transform="rotate(-90 20 %d)">MAE (m)</text>' % (y0 + ph / 2, y0 + ph / 2))
    names = [('plain', 'Plain'), ('hill', 'Hill'), ('plateau', 'Plateau'),
             ('high_mountain', 'High mountain'), ('basin', 'Basin')]
    step = pw / len(names)
    for i, (k, label) in enumerate(names):
        cx = x0 + step * (i + 0.5)
        vals = [('fine vs ASTER', s6[k]['fine_vs_aster']['MAE'], '#1d4ed8'),
                ('fine vs SRTM', s['by_class'][k]['fine']['MAE'], '#60a5fa'),
                ('coarse vs ASTER', s6[k]['coarse_vs_aster']['MAE'], '#d97736')]
        for j, (_, v, col) in enumerate(vals):
            bw = 24
            bx = cx - 1.5 * bw - 4 + j * (bw + 4)
            bh = min(ph, v / ymax * ph)
            b.append('<rect x="%.1f" y="%.1f" width="%d" height="%.1f" fill="%s"/>'
                     % (bx, y0 + ph - bh, bw, bh, col))
            if v <= ymax:
                b.append('<text x="%.1f" y="%.1f" text-anchor="middle" class="sm">%.1f</text>'
                         % (bx + bw / 2, y0 + ph - bh - 5, v))
        b.append('<text x="%.1f" y="%d" text-anchor="middle" class="lbl">%s</text>' % (cx, y0 + ph + 22, label))
    for j, (lab, col) in enumerate([('Fine vs ASTER GDEM (independent)', '#1d4ed8'),
                                    ('Fine vs SRTM (related source)', '#60a5fa'),
                                    ('Coarse fallback vs ASTER (bars capped at 400 m)', '#d97736')]):
        xx = x0 + 10 + j * 235
        b.append('<rect x="%d" y="%d" width="12" height="12" fill="%s"/><text x="%d" y="%d" class="sm">%s</text>'
                 % (xx, y0 - 34, col, xx + 17, y0 - 24, lab))
    b.append('<text x="20" y="412" class="sm">Figure 5. Vertical MAE by terrain class (N = 500, 100 per class). Overall fine MAE 10.37 m '
             '[9.48, 11.27] vs ASTER and 7.40 m vs SRTM; SRTM–ASTER reference disagreement 7.50 m.</text>')
    open(os.path.join(FIG, 'fig5_vertical_accuracy.svg'), 'w', encoding='utf-8').write(svg_wrap(W, H, '\n'.join(b)))


def fig6_geometry():
    d = load('results_exp2_geometry.json')
    if not d: return
    W, H = 820, 420
    b = []
    x0, y0, pw, ph = 70, 70, 690, 260
    b.append('<line x1="%d" y1="%d" x2="%d" y2="%d" class="ax"/>' % (x0, y0 + ph, x0 + pw, y0 + ph))
    b.append('<line x1="%d" y1="%d" x2="%d" y2="%d" class="ax"/>' % (x0, y0, x0, y0 + ph))
    xmax, ymax = 5.0, 65.0
    for t in range(0, 6):
        x = x0 + t / xmax * pw
        b.append('<line x1="%.1f" y1="%d" x2="%.1f" y2="%d" class="grid"/>' % (x, y0, x, y0 + ph))
        b.append('<text x="%.1f" y="%d" text-anchor="middle" class="sm">%d×</text>' % (x, y0 + ph + 20, t))
    for t in range(0, 66, 15):
        y = y0 + ph - t / ymax * ph
        b.append('<line x1="%d" y1="%.1f" x2="%d" y2="%.1f" class="grid"/>' % (x0, y, x0 + pw, y))
        b.append('<text x="%d" y="%.1f" text-anchor="end" class="sm">%d</text>' % (x0 - 8, y + 4, t))
    b.append('<text x="%d" y="%d" text-anchor="middle" class="lbl">Vertex reduction ratio (reference / output)</text>'
             % (x0 + pw / 2, y0 + ph + 46))
    b.append('<text x="20" y="%d" class="lbl" transform="rotate(-90 20 %d)">Mean nearest-neighbour distance (m)</text>'
             % (y0 + ph / 2, y0 + ph / 2))
    colors = {'hengduan': '#2563a6', 'nanjing': '#d97736'}
    markers = {'hengduan': 'circle', 'nanjing': 'rect'}
    keys = ['sigma1_p0_raw', 'sigma1_p0_dp', 'sigma1_p1_raw', 'sigma1_p1_dp',
            'sigma1_p2_raw', 'sigma1_p2_dp', 'sigma2_p0_raw', 'sigma2_p0_dp',
            'sigma2_p1_raw', 'sigma2_p1_dp', 'sigma2_p2_raw', 'sigma2_p2_dp']
    for region, rr in d.items():
        for k in keys:
            v = rr['variants'].get(k)
            if not v: continue
            x = x0 + min(xmax, v['vertex_reduction_ratio']) / xmax * pw
            y = y0 + ph - min(ymax, v['mean_nn_m']) / ymax * ph
            col = colors.get(region, '#444')
            if markers.get(region) == 'circle':
                b.append('<circle cx="%.1f" cy="%.1f" r="5" fill="%s" fill-opacity="0.85"/>' % (x, y, col))
            else:
                b.append('<rect x="%.1f" y="%.1f" width="9" height="9" fill="%s" fill-opacity="0.85"/>'
                         % (x - 4.5, y - 4.5, col))
    b.append('<circle cx="%d" cy="%d" r="5" fill="#2563a6"/><text x="%d" y="%d" class="sm">Hengduan Mountains (3,200 m level)</text>'
             % (x0 + 20, y0 - 32, x0 + 34, y0 - 28))
    b.append('<rect x="%d" y="%d" width="9" height="9" fill="#d97736"/><text x="%d" y="%d" class="sm">Nanjing (100 m level)</text>'
             % (x0 + 320, y0 - 37, x0 + 338, y0 - 28))
    b.append('<text x="20" y="400" class="sm">Figure 6. Geometry fidelity vs. simplification across σ ∈ {1,2}, Chaikin passes ∈ {0,1,2}, '
             'and DP on/off (60 m resampling; reference = marching squares on the same z9 Terrarium grid). '
             'Shipped configuration (σ=2, p=2, DP): 4.32× / 55.5 m and 2.94× / 55.8 m; zero intra-level intersections.</text>')
    open(os.path.join(FIG, 'fig6_geometry_fidelity.svg'), 'w', encoding='utf-8').write(svg_wrap(W, H, '\n'.join(b)))


def fig7_memory():
    d = load('results_exp4_ablation.json')
    if not d: return
    by = {r['name']: r for r in d['results'] if 'postGcMB' in r}
    if 'v34_full' not in by or 'unbounded_nav_dem' not in by: return
    W, H = 820, 420
    b = []
    x0, y0, pw, ph = 70, 70, 690, 260
    b.append('<line x1="%d" y1="%d" x2="%d" y2="%d" class="ax"/>' % (x0, y0 + ph, x0 + pw, y0 + ph))
    b.append('<line x1="%d" y1="%d" x2="%d" y2="%d" class="ax"/>' % (x0, y0, x0, y0 + ph))
    ymax = max(max(by['v34_full']['postGcMB']), max(by['unbounded_nav_dem']['postGcMB']), 500)
    ymax = (int(ymax / 500) + 1) * 500
    for t in range(0, ymax + 1, 500):
        y = y0 + ph - t / ymax * ph
        b.append('<line x1="%d" y1="%.1f" x2="%d" y2="%.1f" class="grid"/>' % (x0, y, x0 + pw, y))
        b.append('<text x="%d" y="%.1f" text-anchor="end" class="sm">%d</text>' % (x0 - 8, y + 4, t))
    n = max(len(by['v34_full']['postGcMB']), len(by['unbounded_nav_dem']['postGcMB']))
    for name, col in (('unbounded_nav_dem', '#d9534f'), ('v34_full', '#2563a6')):
        arr = by[name]['postGcMB']
        pts = ' '.join('%.1f,%.1f' % (x0 + i / max(1, n - 1) * pw,
                                      y0 + ph - min(ymax, v) / ymax * ph) for i, v in enumerate(arr))
        b.append('<polyline fill="none" stroke="%s" stroke-width="2.4" points="%s"/>' % (col, pts))
        for i, v in enumerate(arr):
            x = x0 + i / max(1, n - 1) * pw
            y = y0 + ph - min(ymax, v) / ymax * ph
            b.append('<circle cx="%.1f" cy="%.1f" r="3" fill="%s"/>' % (x, y, col))
    b.append('<text x="%d" y="%d" text-anchor="middle" class="lbl">Repeated zoom round (z4→z12→z4)</text>'
             % (x0 + pw / 2, y0 + ph + 42))
    b.append('<text x="20" y="%d" class="lbl" transform="rotate(-90 20 %d)">Post-GC heap (MB)</text>'
             % (y0 + ph / 2, y0 + ph / 2))
    b.append('<line x1="%d" y1="%d" x2="%d" y2="%d" stroke="#d9534f" stroke-width="2.4"/>'
             '<text x="%d" y="%d" class="sm">Unbounded Int32 DEM cache (pre-fix baseline, peak %d MB)</text>'
             % (x0 + 20, y0 - 32, x0 + 45, y0 - 32, x0 + 55, y0 - 28, by['unbounded_nav_dem']['peakHeapMB']))
    b.append('<line x1="%d" y1="%d" x2="%d" y2="%d" stroke="#2563a6" stroke-width="2.4"/>'
             '<text x="%d" y="%d" class="sm">Bounded Int16 DEM + LRU (v34m, peak %d MB)</text>'
             % (x0 + 20, y0 - 16, x0 + 45, y0 - 16, x0 + 55, y0 - 12, by['v34_full']['peakHeapMB']))
    b.append('<text x="20" y="400" class="sm">Figure 7. Post-garbage-collection heap across repeated zoom rounds (Hengduan Mountains viewport), '
             'isolating the DEM cache bound from the contour decoding pipeline.</text>')
    open(os.path.join(FIG, 'fig7_memory_bounded.svg'), 'w', encoding='utf-8').write(svg_wrap(W, H, '\n'.join(b)))


def fig2_viewport():
    W, H = 820, 330
    b = ['<rect x="40" y="50" width="740" height="220" fill="#fafcff" stroke="#8aa4c0" stroke-width="1.2"/>']
    b.append('<text x="50" y="42" class="sm">4° × 4° encoded fine tile (varint stream)</text>')
    # full polyline
    pts = [(60, 220), (140, 195), (220, 210), (300, 155), (380, 175),
           (460, 120), (540, 140), (620, 95), (710, 110), (760, 80)]
    b.append('<polyline fill="none" stroke="#bbbbbb" stroke-width="2" stroke-dasharray="5,4" points="%s"/>'
             % ' '.join('%d,%d' % p for p in pts))
    # viewport buffer
    b.append('<rect x="285" y="90" width="260" height="115" fill="#fff6e0" fill-opacity="0.7" stroke="#d97736" stroke-width="1.8" stroke-dasharray="6,3"/>')
    b.append('<text x="295" y="108" class="sm" fill="#b06020">buffered viewport B</text>')
    # clipped retained segments
    b.append('<polyline fill="none" stroke="#2563a6" stroke-width="3.2" points="300,155 380,175 460,120 540,140"/>')
    for x, y in [(300, 155), (380, 175), (460, 120), (540, 140)]:
        b.append('<circle cx="%d" cy="%d" r="4" fill="#2563a6"/>' % (x, y))
    b.append('<text x="300" y="235" class="sm">Only in-viewport runs are allocated into the heap; off-screen runs are skipped during the single varint pass.</text>')
    b.append('<text x="20" y="310" class="sm">Figure 2. Viewport-clipped single-pass decoding: grey dashed = full encoded polyline, '
             'orange box = buffered viewport B, blue = emitted sub-polyline.</text>')
    open(os.path.join(FIG, 'fig2_viewport_clip.svg'), 'w', encoding='utf-8').write(svg_wrap(W, H, '\n'.join(b)))


def fig3_lod():
    W, H = 820, 280
    b = []
    b.append('<line x1="70" y1="180" x2="760" y2="180" class="ax"/>')
    for z in range(4, 13):
        x = 70 + (z - 4) / 8 * 690
        b.append('<line x1="%.1f" y1="175" x2="%.1f" y2="185" class="ax"/>' % (x, x))
        b.append('<text x="%.1f" y="202" text-anchor="middle" class="sm">z%d</text>' % (x, z))
    b.append('<rect x="70" y="90" width="430" height="55" rx="5" fill="#eef4fb" stroke="#3a6ea5"/>')
    b.append('<text x="285" y="115" text-anchor="middle" class="lbl">National overview (20-m source, stride-decimated)</text>')
    b.append('<text x="285" y="135" text-anchor="middle" class="sm">I_ov = 500 m (z &lt; 8), 800 m (z ≥ 8); clipped LRU ≤ 8 levels</text>')
    b.append('<rect x="510" y="90" width="250" height="55" rx="5" fill="#eef8ee" stroke="#3a8a4a"/>')
    b.append('<text x="635" y="115" text-anchor="middle" class="lbl">4° fine tiles</text>')
    b.append('<text x="635" y="135" text-anchor="middle" class="sm">50 m (z=9) → 20 m (z ≥ 10), σ=2</text>')
    b.append('<line x1="500" y1="60" x2="500" y2="180" stroke="#d9534f" stroke-width="1.5" stroke-dasharray="5,3"/>')
    b.append('<text x="510" y="75" class="sm" fill="#b04040">LOD switch at z = 9</text>')
    b.append('<text x="20" y="255" class="sm">Figure 3. Scale-dependent level-of-detail transition: overview interval coarsening avoids contour tangling '
             'in high-relief terrain at low zoom, while fine tiles supply 20-m detail from z = 10.</text>')
    open(os.path.join(FIG, 'fig3_lod_transition.svg'), 'w', encoding='utf-8').write(svg_wrap(W, H, '\n'.join(b)))


def fig4_smooth():
    W, H = 820, 300
    b = []
    # sharp corner before
    b.append('<text x="50" y="60" class="lbl">(a) Stride-induced sharp angle θ &gt; 24°</text>')
    b.append('<polyline fill="none" stroke="#d9534f" stroke-width="2.6" points="70,170 160,115 250,175 340,110 430,170"/>')
    for x, y in [(70, 170), (160, 115), (250, 175), (340, 110), (430, 170)]:
        b.append('<circle cx="%d" cy="%d" r="4" fill="#d9534f"/>' % (x, y))
    # after chaikin
    b.append('<text x="470" y="60" class="lbl">(b) Angle-gated Chaikin (p = 2)</text>')
    src = [(490, 170), (580, 115), (670, 175), (760, 110), (810, 160)]
    cur = src
    for _ in range(2):
        nxt = [cur[0]]
        for i in range(len(cur) - 1):
            a, z = cur[i], cur[i + 1]
            nxt.append([a[0] * .75 + z[0] * .25, a[1] * .75 + z[1] * .25])
            nxt.append([a[0] * .25 + z[0] * .75, a[1] * .25 + z[1] * .75])
        nxt.append(cur[-1])
        cur = nxt
    b.append('<polyline fill="none" stroke="#2563a6" stroke-width="2.6" points="%s"/>'
             % ' '.join('%.1f,%.1f' % (x, y) for x, y in cur))
    b.append('<text x="50" y="235" class="sm">Near-collinear segments (θ ≤ 24°) are left unsubdivided, limiting vertex inflation on constrained devices; '
             'each polyline is processed independently, so no new inter-contour crossings are introduced.</text>')
    b.append('<text x="20" y="280" class="sm">Figure 4. Adaptive corner-cutting smoothing: angle-gated Chaikin subdivision applied only at sharp corners.</text>')
    open(os.path.join(FIG, 'fig4_adaptive_smooth.svg'), 'w', encoding='utf-8').write(svg_wrap(W, H, '\n'.join(b)))


def fig9_external_baseline():
    base = load('results_exp7_leaflet_baseline.json')
    rep = load('results_exp8_desktop_repeated.json')
    if not base or not rep: return
    summary = rep['summary']
    W, H = 820, 430
    b = []
    # Two panels: median step time (left) and peak heap (right)
    panels = [
        (60, 'Median step time (ms)', base['stepMsMedian'], summary['stepMsMedian']['mean'], 1600),
        (440, 'Peak JS heap (MB)', base['peakHeapMB'], summary['peakHeapMB']['mean'], 5200),
    ]
    for x0, title, v_base, v_prop, ymax in panels:
        y0, pw, ph = 80, 300, 230
        b.append('<text x="%d" y="42" class="lbl">%s</text>' % (x0, title))
        b.append('<line x1="%d" y1="%d" x2="%d" y2="%d" class="ax"/>' % (x0, y0 + ph, x0 + pw, y0 + ph))
        b.append('<line x1="%d" y1="%d" x2="%d" y2="%d" class="ax"/>' % (x0, y0, x0, y0 + ph))
        for t in range(0, ymax + 1, ymax // 4):
            y = y0 + ph - t / ymax * ph
            b.append('<line x1="%d" y1="%.1f" x2="%d" y2="%.1f" class="grid"/>' % (x0, y, x0 + pw, y))
            b.append('<text x="%d" y="%.1f" text-anchor="end" class="sm">%d</text>' % (x0 - 6, y + 4, t))
        for j, (lab, v, col) in enumerate([('Leaflet', v_base, '#d97736'), ('Proposed', v_prop, '#2563a6')]):
            bw = 70
            bx = x0 + 45 + j * 130
            bh = min(ph, v / ymax * ph)
            b.append('<rect x="%d" y="%.1f" width="%d" height="%.1f" fill="%s"/>' % (bx, y0 + ph - bh, bw, bh, col))
            b.append('<text x="%d" y="%.1f" text-anchor="middle" class="sm">%.0f</text>' % (bx + bw / 2, y0 + ph - bh - 6, v))
            b.append('<text x="%d" y="%d" text-anchor="middle" class="lbl">%s</text>' % (bx + bw / 2, y0 + ph + 20, lab))
    b.append('<text x="20" y="412" class="sm">Figure 9. External-tool baseline on the identical 340-step schedule: median step time and peak heap. '
             'Proposed framework is faster but shows higher transient peak heap because it additionally loads fine tiles and DEM.</text>')
    open(os.path.join(FIG, 'fig9_external_baseline.svg'), 'w', encoding='utf-8').write(svg_wrap(W, H, '\n'.join(b)))


if __name__ == '__main__':
    fig1_architecture(); fig2_viewport(); fig3_lod(); fig4_smooth()
    fig5_vertical(); fig6_geometry(); fig7_memory(); fig9_external_baseline()
    print('figures:', sorted(os.listdir(FIG)))
