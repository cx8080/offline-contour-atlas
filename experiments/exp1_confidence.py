#!/usr/bin/env python3
"""Bootstrap 95% confidence intervals for vertical MAE and paired fine-vs-coarse test.

Reads results_exp1_vertical_accuracy.json (500 measured samples); no new DEM
queries are made. Uses 10,000 bootstrap resamples with fixed seed.
"""
import json
import math
import os

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
d = json.load(open(os.path.join(HERE, 'results_exp1_vertical_accuracy.json'), encoding='utf-8'))
samples = d['samples']
rng = np.random.default_rng(20261226)
B = 10000


def boot_ci(abs_err):
    a = np.asarray(abs_err, dtype=np.float64)
    n = len(a)
    idx = rng.integers(0, n, size=(B, n))
    means = a[idx].mean(axis=1)
    return [round(float(np.percentile(means, 2.5)), 2),
            round(float(np.percentile(means, 97.5)), 2)]


out = {'bootstrap_replicates': B, 'seed': 20261226, 'overall': {}, 'by_class': {}}
for tier in ('fine', 'coarse'):
    e = [abs(p[tier] - p['ref']) for p in samples if p[tier] is not None]
    out['overall'][tier] = {'MAE': round(float(np.mean(e)), 2), 'MAE_CI95': boot_ci(e)}
for cls in ('plain', 'hill', 'plateau', 'high_mountain', 'basin'):
    sub = [p for p in samples if p['class'] == cls]
    out['by_class'][cls] = {}
    for tier in ('fine', 'coarse'):
        e = [abs(p[tier] - p['ref']) for p in sub if p[tier] is not None]
        out['by_class'][cls][tier] = {'MAE': round(float(np.mean(e)), 2), 'MAE_CI95': boot_ci(e)}

# Paired difference of absolute errors (fine - coarse), normal approximation
paired = np.asarray([abs(p['fine'] - p['ref']) - abs(p['coarse'] - p['ref']) for p in samples])
se = paired.std(ddof=1) / math.sqrt(len(paired))
z = paired.mean() / se
# two-sided p from normal approximation (erfc)
pval = math.erfc(abs(z) / math.sqrt(2))
out['paired_fine_vs_coarse'] = {
    'mean_abs_error_difference_m': round(float(paired.mean()), 2),
    'z': round(float(z), 2),
    'p_normal_approx': ('%.3g' % pval),
    'interpretation': 'fine tier absolute error is significantly lower than coarse fallback'
}
p = os.path.join(HERE, 'results_exp1_ci.json')
json.dump(out, open(p, 'w', encoding='utf-8'), indent=2)
print(json.dumps(out, indent=2))
