#!/usr/bin/env python3
"""Convert paper SVG figures to vector PDFs using headless Edge print-to-pdf.

Edge prints inline SVG as vector paths/text (resolution-independent, equivalent
to >=300 dpi for Wiley submission). Temporary HTML wrappers and the browser
profile are written on the E: drive only.
"""
import glob
import os
import re
import subprocess
import sys

EDGE = r'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
FIG = 'E:/Program Files/workbuddy  file/2026-12-07-16-27-37/paper-tgis/figures'
PROF = 'E:/apkfix/prof/svg2pdf'
os.makedirs(PROF, exist_ok=True)

for svg in sorted(glob.glob(os.path.join(FIG, '*.svg'))):
    name = os.path.splitext(os.path.basename(svg))[0]
    s = open(svg, encoding='utf-8').read()
    m = re.search(r'width="(\d+)" height="(\d+)"', s)
    w, h = int(m.group(1)), int(m.group(2))
    html = os.path.join(FIG, '_tmp_' + name + '.html')
    pdf = os.path.join(FIG, name + '.pdf')
    with open(html, 'w', encoding='utf-8') as f:
        f.write('<!doctype html><html><head><meta charset="utf-8"><style>'
                '@page{size:%dpx %dpx;margin:0}html,body{margin:0;padding:0;background:#fff}'
                'svg{display:block}</style></head><body>%s</body></html>' % (w, h, s))
    if os.path.exists(pdf):
        os.remove(pdf)
    r = subprocess.run([EDGE, '--headless=new', '--disable-gpu', '--no-first-run',
                        '--no-pdf-header-footer', '--user-data-dir=' + PROF,
                        '--print-to-pdf=' + pdf, 'file:///' + html.replace('\\', '/')],
                       capture_output=True, text=True, timeout=120)
    ok = os.path.exists(pdf) and os.path.getsize(pdf) > 1000
    print(('OK  ' if ok else 'FAIL'), name, w, 'x', h, os.path.getsize(pdf) if ok else 0, flush=True)
    os.remove(html)
    if not ok:
        print(r.stderr[-500:], file=sys.stderr)
        sys.exit(1)
print('ALL_PDF_OK')
