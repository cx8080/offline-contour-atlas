#!/usr/bin/env python3
"""Experiment 1: vertical accuracy of fine DEM and coarse fallback vs SRTM 30 m.

Reference: OpenTopoData public API, dataset 'srtm30m'
           (https://api.opentopodata.org/datasets/srtm30m/).
Product:   local 4-degree DEM tiles (derived from AWS Terrarium z9) via exact
           port of app.js elevAt(), and the 0.05-degree coarse tint grid via
           exact port of app.js tintElevAt().

Note: both datasets ultimately derive from public elevation compilations; the
comparison quantifies product-vs-reference consistency and resampling error,
not absolute ground truth. Run with PYTHONPATH=.../site-packages (numpy).
"""
import json
import math
import os
import random
import sys
import time
import urllib.parse
import urllib.request

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import decode_lib as D

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DATA = os.path.join(ROOT, 'contour-atlas', 'data')
OUT_DIR = os.path.dirname(os.path.abspath(__file__))

TERRAIN_CLASSES = {
    'plain':          (115.0, 118.5, 34.0, 37.5),
    'hill':           (112.0, 116.0, 25.0, 28.5),
    'plateau':        (88.0,  93.0,  30.0, 33.0),
    'high_mountain':  (98.0,  100.5, 27.0, 30.0),
    'basin':          (104.0, 107.0, 29.5, 32.0),
}
N_PER_CLASS = 100
SEED = 20261226


def query_opentopodata(points, retries=4):
    """points: list of (lng, lat); returns list of elevation or None."""
    locs = '|'.join('%.5f,%.5f' % (lat, lng) for lng, lat in points)
    url = 'https://api.opentopodata.org/v1/srtm30m?' + urllib.parse.urlencode({'locations': locs})
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': 'contour-atlas-eval/1.0'})
            with urllib.request.urlopen(req, timeout=60) as r:
                d = json.load(r)
            if d.get('status') != 'OK':
                raise RuntimeError(d.get('status'))
            return [res.get('elevation') for res in d['results']]
        except Exception as e:
            print('  retry %d/%d: %s' % (attempt + 1, retries, e), flush=True)
            time.sleep(3 + attempt * 3)
    raise RuntimeError('OpenTopoData query failed after retries')


def stats(errors):
    if not errors:
        return None
    a = np.asarray(errors, dtype=np.float64)
    return {
        'n': int(a.size),
        'MAE': round(float(np.mean(np.abs(a))), 2),
        'RMSE': round(float(np.sqrt(np.mean(a ** 2))), 2),
        'P95_abs': round(float(np.percentile(np.abs(a), 95)), 2),
        'bias': round(float(np.mean(a)), 2),
        'max_abs': round(float(np.max(np.abs(a))), 2),
    }


def main():
    rng = random.Random(SEED)
    import re
    meta_txt = open(os.path.join(DATA, 'tint_meta.js'), encoding='utf-8').read()
    tint_meta = {k: float(v) for k, v in
                 re.findall(r'(\w+)\s*:\s*(-?\d+(?:\.\d+)?)', meta_txt.split('=', 1)[1])}
    tint = D.TintGrid(DATA, tint_meta)
    dem = D.DemStore(os.path.join(DATA, 'dem'))

    samples = []
    for cls, (w, e, s, n) in TERRAIN_CLASSES.items():
        for _ in range(N_PER_CLASS):
            samples.append({'class': cls, 'lng': rng.uniform(w, e), 'lat': rng.uniform(s, n)})
    print('sampled %d points, querying SRTM 30 m reference...' % len(samples), flush=True)

    cache_path = os.path.join(OUT_DIR, 'srtm_ref_cache.json')
    cache = json.load(open(cache_path, encoding='utf-8')) if os.path.exists(cache_path) else {}
    todo = [i for i, p in enumerate(samples)
            if ('%.5f,%.5f' % (p['lng'], p['lat'])) not in cache]
    # Batch by terrain class (100 points/request, within public API limit).
    for cls in TERRAIN_CLASSES:
        idx = [i for i in todo if samples[i]['class'] == cls]
        if not idx:
            continue
        pts = [(samples[i]['lng'], samples[i]['lat']) for i in idx]
        refs = query_opentopodata(pts)
        for i, ref in zip(idx, refs):
            cache['%.5f,%.5f' % (samples[i]['lng'], samples[i]['lat'])] = ref
        print('  %s: %d/%d valid' % (cls, sum(1 for r in refs if r is not None), len(refs)), flush=True)
        time.sleep(2.0)
    with open(cache_path, 'w', encoding='utf-8') as f:
        json.dump(cache, f)
    for p in samples:
        ref = cache.get('%.5f,%.5f' % (p['lng'], p['lat']))
        p['ref'] = float(ref) if ref is not None else None

    valid = [p for p in samples if p['ref'] is not None]
    for p in valid:
        p['fine'] = dem.elev_at(p['lng'], p['lat'])
        p['coarse'] = tint.elev_at(p['lng'], p['lat'])

    fine_err = [p['fine'] - p['ref'] for p in valid if p['fine'] is not None]
    coarse_err = [p['coarse'] - p['ref'] for p in valid if p['coarse'] is not None]
    result = {
        'reference': 'OpenTopoData SRTM 30 m (public API)',
        'product': 'contour-atlas v34 local DEM (AWS Terrarium z9 origin, bilinear elevAt) and 0.05 deg tint grid (tintElevAt)',
        'seed': SEED,
        'target_n': len(samples),
        'valid_n': len(valid),
        'fine_coverage': round(len(fine_err) / len(valid), 4),
        'coarse_coverage': round(len(coarse_err) / len(valid), 4),
        'fine': stats(fine_err),
        'coarse': stats(coarse_err),
        'by_class': {},
    }
    for cls in TERRAIN_CLASSES:
        sub = [p for p in valid if p['class'] == cls]
        result['by_class'][cls] = {
            'valid_n': len(sub),
            'fine': stats([p['fine'] - p['ref'] for p in sub if p['fine'] is not None]),
            'coarse': stats([p['coarse'] - p['ref'] for p in sub if p['coarse'] is not None]),
        }
    out = os.path.join(OUT_DIR, 'results_exp1_vertical_accuracy.json')
    with open(out, 'w', encoding='utf-8') as f:
        json.dump({'summary': result, 'samples': valid}, f, ensure_ascii=False, indent=1)
    print('\n=== SUMMARY ===')
    print(json.dumps(result, indent=2))
    print('saved:', out)


if __name__ == '__main__':
    main()
