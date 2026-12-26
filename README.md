# Offline Contour Atlas — Multi-Resolution Contour Rendering and Elevation Query

[![Build](https://img.shields.io/badge/build-v35-blue)](https://github.com/cx8080/offline-contour-atlas)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)

An offline-first, multi-resolution topographic contour atlas whose primary study area is China (20-m contour interval, WGS84), with an auxiliary global spherical view including ocean bathymetric contours. Designed for interactive pan/zoom on memory-constrained mobile WebViews as well as desktop browsers.

This repository accompanies the manuscript *"Offline Multi-Resolution Contour Rendering and Elevation Query for Mobile and Desktop GIS: A Viewport-Clipped Progressive Decoding Framework"* prepared for submission to *Transactions in GIS*.

## Key features

- **Viewport-clipped single-pass decoding** (`decodeLevel` in `src/app.js`): bounding-box clipping is performed while consuming zigzag varint deltas, so off-screen contour runs never enter the JavaScript heap.
- **Progressive level-budgeted decoding**: at most 8 contour levels per frame on desktop, 24 under the low-memory profile (`?lowmem=1`).
- **Scale-dependent LOD**: 500/800 m national overview at z < 9; 50 m at z = 9 and 20 m at z ≥ 10 from 4°×4° fine tiles.
- **Adaptive corner-cutting smoothing** (`chaikinLine`): Chaikin subdivision applied only at turning angles > 24°, with 2 passes on WebGL and 1 pass on Canvas.
- **Bounded LRU caches**: 8 decoded overview levels, 2 simplification tolerance keys, 2 resident fine tiles, and 4/2 decoded Int16 DEM and navigation-mask tiles (desktop/low-memory); post-decoding base64 release on low-memory devices.
- **Two-tier elevation query**: bilinear interpolation over local DEM tiles with a 0.05° national coarse-grid fallback that is explicitly labelled `≈ coarse`.
- **Routing and elevation profiling**: OSRM multi-alternative routing, route elevation profiles, GCJ-02 conversion in the WebGL vertex shader for online Gaode basemap overlays.
- **Cross-platform delivery**: browser/PWA (Service Worker), Electron desktop (portable `userData`), and Capacitor Android APK; `file://` execution supported via script/base64 fallback.

## Repository layout

```
src/                  Application source (v34)
  app.js              Core map, decoding, LOD, rendering, measurement, routing
  dem-worker.js       Web Worker for planar-predicted DEM decoding
  webgl-contour.js / leaflet.js / leaflet.css   Vendored local libraries (no CDN)
  index.html, styles.css, sw.js, manifest.json
  cities.js, geo_names.js, peaks.js, sea_data.js, terrain_features.js
tools/                Data preprocessing and codec generation scripts
experiments/          Controlled evaluation scripts + measured result JSONs
  decode_lib.py       Exact Python port of the contour and DEM codecs
  exp1_vertical_accuracy.py / exp1_confidence.py   SRTM 30 m accuracy + bootstrap CIs
  exp2_geometry_fidelity.py   Marching-squares contour fidelity + ablation
  exp3_desktop_benchmark.mjs  20-round (340-step) repeated-zoom benchmark
  exp4_ablation.mjs    Six-variant single-mechanism ablation
  make_figures.py     Generates figures/ from the measured JSONs
figures/              Seven figures as SVG + vector PDF (four method diagrams, three data plots), plus fig8_hengduan_z8.png
manuscript.md         English manuscript for Transactions in GIS
投稿检查表与待补实验.md  Submission checklist and experimental protocol
LICENSE               MIT License
```

## Data availability

Elevation data derive from the publicly accessible AWS Terrain Tiles (Terrarium) archive (`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`, no registration or API key required). The 20-m contours and ~65-m DEM grids are generated from this common source using the preprocessing scripts in `tools/`, so the two layers are mutually consistent.

The precomputed tile archives are **not** included in this repository because of their size (~5.2 GB fine contour tiles, ~8.4 GB DEM tiles, 65 MB national overview). They can be regenerated with the scripts in `tools/` or obtained from the author upon reasonable request for academic reproduction. The encoder/decoder formats are fully documented in the manuscript (Sections 4.1–4.2) and implemented in `src/app.js` and `src/dem-worker.js`, allowing the framework to be applied to any DEM-derived contour dataset.

To run the application locally, place the precomputed `data/` directory alongside `src/` (or serve `src/` with a local HTTP server and supply compatible tiles), then open `index.html`. Query parameters for reproduction: `?renderer=canvas` forces the Canvas backend; `?lowmem=1` forces the low-memory profile.

## Reproducing the reported measurements

The developmental telemetry reported in the manuscript (v33→v34) was collected with the in-application instrumentation hooks:

- `window.__dpStat`: counts and cumulative time of Douglas–Peucker passes (`ov`, `ovMs`, `fine`, `fineMs`).
- `window.__LOW_MEM`, `window.__BUILD`: active memory profile and build identifier.
- Performance navigation timing plus `performance.memory.usedJSHeapSize` sampled across a repeated zoom schedule (z4→z12→z4).

`window.__nav` exposes `measureElevWithSource` and related helpers for elevation-query verification.

The controlled experiments reported in Sections 5.5–5.7 are fully reproducible from `experiments/` provided the precomputed `data/` directory is present:

```bash
# Python 3.13 with numpy and Pillow (fine DEM + coarse grid accuracy vs OpenTopoData SRTM 30 m)
PYTHONPATH=<site-packages> python experiments/exp1_vertical_accuracy.py
PYTHONPATH=<site-packages> python experiments/exp1_confidence.py
PYTHONPATH=<site-packages> python experiments/exp2_geometry_fidelity.py
# Headless Edge (Windows) controlled memory benchmark and ablation
node experiments/exp3_desktop_benchmark.mjs
node experiments/exp4_ablation.mjs
python experiments/make_figures.py
```

All measured values are stored in `experiments/results_exp*.json`; figure SVG files are generated exclusively from these JSONs without synthetic values.

## Citation

If you use this software or method in academic work, please cite the accompanying manuscript once published.

## Licence

MIT — see [LICENSE](LICENSE).
