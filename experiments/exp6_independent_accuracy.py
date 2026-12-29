#!/usr/bin/env python3
"""Experiment 6: independent vertical accuracy against ASTER GDEM 30 m.

Same 500 points as exp1 (seed 20261226), but reference is OpenTopoData
'aster30m' (ASTER GDEM optical stereo), independent of the SRTM-derived
AWS Terrarium source used to build the product DEM.
"""
import json, os, random, re, sys, time, urllib.parse, urllib.request
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import decode_lib as D

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DATA = os.path.join(ROOT, 'contour-atlas', 'data')
HERE = os.path.dirname(os.path.abspath(__file__))
TERRAIN_CLASSES = {
    'plain': (115.0, 118.5, 34.0, 37.5),
    'hill': (112.0, 116.0, 25.0, 28.5),
    'plateau': (88.0, 93.0, 30.0, 33.0),
    'high_mountain': (98.0, 100.5, 27.0, 30.0),
    'basin': (104.0, 107.0, 29.5, 32.0),
}
SEED = 20261226


def query(points, dataset='aster30m', retries=4):
    locs = '|'.join('%.5f,%.5f' % (lat, lng) for lng, lat in points)
    url = 'https://api.opentopodata.org/v1/%s?%s' % (
        dataset, urllib.parse.urlencode({'locations': locs}))
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': 'contour-atlas-eval/1.0'})
            with urllib.request.urlopen(req, timeout=90) as r:
                d = json.load(r)
            if d.get('status') != 'OK':
                raise RuntimeError(d.get('status'))
            return [res.get('elevation') for res in d['results']]
        except Exception as e:
            print('  retry %d/%d: %s' % (attempt + 1, retries, e), flush=True)
            time.sleep(3 + attempt * 3)
    raise RuntimeError('query failed')


def stats(errs):
    a = np.asarray(errs, dtype=np.float64)
    return {'n': int(a.size), 'MAE': round(float(np.mean(np.abs(a))), 2),
            'RMSE': round(float(np.sqrt(np.mean(a ** 2))), 2),
            'P95_abs': round(float(np.percentile(np.abs(a), 95)), 2),
            'bias': round(float(np.mean(a)), 2),
            'max_abs': round(float(np.max(np.abs(a))), 2)}


def ci(errs, reps=10000, seed=SEED):
    a = np.abs(np.asarray(errs, dtype=np.float64))
    rng = np.random.default_rng(seed)
    idx = rng.integers(0, a.size, size=(reps, a.size))
    m = np.mean(a[idx], axis=1)
    return [round(float(np.percentile(m, 2.5)), 2), round(float(np.percentile(m, 97.5)), 2)]


def main():
    rng = random.Random(SEED)
    samples = []
    for cls, (w, e, s, n) in TERRAIN_CLASSES.items():
        for _ in range(100):
            samples.append({'class': cls, 'lng': rng.uniform(w, e), 'lat': rng.uniform(s, n)})
    srtm = json.load(open(os.path.join(HERE, 'srtm_ref_cache.json'), encoding='utf-8'))
    srtm_vals = [srtm['%.5f,%.5f' % (p['lng'], p['lat'])] for p in samples]
    print('querying ASTER GDEM 30 m for %d points...' % len(samples), flush=True)
    cache_path = os.path.join(HERE, 'aster_ref_cache.json')
    acache = json.load(open(cache_path, encoding='utf-8')) if os.path.exists(cache_path) else {}
    todo = [i for i, p in enumerate(samples) if '%.5f,%.5f' % (p['lng'], p['lat']) not in acache]
    print('  cached %d, todo %d' % (len(samples) - len(todo), len(todo)), flush=True)
    for cls in TERRAIN_CLASSES:
        idx = [i for i in todo if samples[i]['class'] == cls]
        for start in range(0, len(idx), 100):
            chunk = idx[start:start + 100]
            pts = [(samples[i]['lng'], samples[i]['lat']) for i in chunk]
            vals = query(pts)
            for i, v in zip(chunk, vals):
                if v is not None:
                    acache['%.5f,%.5f' % (samples[i]['lng'], samples[i]['lat'])] = float(v)
            print('  %s %d/%d valid' % (cls, sum(1 for v in vals if v is not None), len(vals)), flush=True)
            time.sleep(1.0)
    json.dump(acache, open(cache_path, 'w', encoding='utf-8'))
    aster = [acache.get('%.5f,%.5f' % (p['lng'], p['lat'])) for p in samples]

    meta_txt = open(os.path.join(DATA, 'tint_meta.js'), encoding='utf-8').read()
    tint_meta = {k: float(v) for k, v in
                 re.findall(r'(\w+)\s*:\s*(-?\d+(?:\.\d+)?)', meta_txt.split('=', 1)[1])}
    tint = D.TintGrid(DATA, tint_meta)
    dem = D.DemStore(os.path.join(DATA, 'dem'))
    fine, coarse = [], []
    for p in samples:
        fine.append(dem.elev_at(p['lng'], p['lat']))
        coarse.append(tint.elev_at(p['lng'], p['lat']))

    valid = [i for i in range(len(samples)) if aster[i] is not None and srtm_vals[i] is not None]
    def errs(prod, ref):
        return [prod[i] - ref[i] for i in valid]
    ef, ec, ers = errs(fine, aster), errs(coarse, aster), errs(srtm_vals, aster)
    sf, sc = errs(fine, srtm_vals), errs(coarse, srtm_vals)
    out = {
        'reference': 'OpenTopoData aster30m (ASTER GDEM 30 m)',
        'n_valid': len(valid), 'n_total': len(samples), 'seed': SEED,
        'fine_vs_aster': {**stats(ef), 'CI95_MAE': ci(ef)},
        'coarse_vs_aster': {**stats(ec), 'CI95_MAE': ci(ec)},
        'srtm_vs_aster_reference_disagreement': stats(ers),
        'fine_vs_srtm': stats(sf), 'coarse_vs_srtm': stats(sc),
        'by_class': {},
    }
    for cls in TERRAIN_CLASSES:
        idx = [i for i in valid if samples[i]['class'] == cls]
        out['by_class'][cls] = {
            'n': len(idx),
            'fine_vs_aster': stats([fine[i] - aster[i] for i in idx]),
            'coarse_vs_aster': stats([coarse[i] - aster[i] for i in idx]),
            'srtm_vs_aster': stats([srtm_vals[i] - aster[i] for i in idx]),
        }
    p = os.path.join(HERE, 'results_exp6_independent_accuracy.json')
    json.dump(out, open(p, 'w', encoding='utf-8'), indent=2)
    print('=== SUMMARY ===')
    print(json.dumps({k: v for k, v in out.items() if k != 'by_class'}, indent=2))
    for cls, v in out['by_class'].items():
        print(' ', cls, 'fine MAE', v['fine_vs_aster']['MAE'], 'coarse MAE', v['coarse_vs_aster']['MAE'],
              'srtm-aster MAE', v['srtm_vs_aster']['MAE'])


if __name__ == '__main__':
    main()
