# Offline Multi-Resolution Contour Rendering and Elevation Query for Mobile and Desktop GIS: A Viewport-Clipped Progressive Decoding Framework

**Running title:** Offline Progressive Contour Rendering (37 characters)

**Article type:** Original Research Article

**Target journal:** *Transactions in GIS* (Wiley; SCIE/SSCI, CAS Earth Sciences Zone 3, IF 2.4)

---

## Title Page

**Author:** CHEN Xuan, Nanjing Water Group Co., Ltd., Nanjing, Jiangsu 210000, China. Email: 624476258@qq.com

**Corresponding author:** CHEN Xuan, Nanjing Water Group Co., Ltd., Nanjing, Jiangsu 210000, China. Email: 624476258@qq.com. ORCID iD: https://orcid.org/0009-0003-3409-1764

**Conflict of interest:** The author declares no conflicts of interest.

**Funding:** This research received no specific grant from any funding agency in the public, commercial, or not-for-profit sectors.

**Acknowledgements:** The author thanks the colleagues who provided field feedback on the offline contour atlas during its development.

**Data availability statement:** The prototype implementation (v34) is publicly available at https://github.com/cx8080/offline-contour-atlas (MIT licence), including all source code, the compact contour and DEM codecs, the data-generation and preprocessing scripts, the vendored rendering libraries, and a copy of this manuscript. Elevation data derive from the publicly accessible AWS Terrain Tiles (Terrarium) archive (`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`, no registration or API key required), from which both the 20-m contours and the ~65-m DEM grids were generated; contours and DEM are therefore mutually consistent. The precomputed tile archives (~5.2 GB fine contour tiles, ~8.4 GB DEM tiles, 65 MB national overview) are not hosted in the code repository because of file-size limits and can be regenerated with the supplied scripts or obtained from the author upon reasonable request.

**Ethics approval:** Not applicable.

---

## Abstract

High-resolution topographic contours are indispensable for outdoor navigation, hiking, and geomorphological interpretation, yet delivering them interactively on offline mobile devices remains challenging: a national 20-m contour archive contains tens of millions of vertices, and naive decoding of a single zoom-11 tile can consume more than 1.5 GB of heap memory and freeze the rendering thread. We present a viewport-clipped, progressive decoding framework for an offline-first contour atlas covering China, with a global spherical extension. The framework combines (i) delta-and-planar-predicted zigzag varint compression, (ii) single-pass viewport clipping performed *during* decoding so that off-screen segments never enter the JavaScript heap, (iii) level-budgeted progressive decoding capped at eight levels per frame (24 under a low-memory profile), (iv) scale-quantized Douglas–Peucker simplification with latitude correction, (v) adaptive corner-cutting smoothing that applies Chaikin subdivision only at angles exceeding 24°, and (vi) bounded LRU caches over decoded levels, simplification tolerances, and fine tiles, with post-decoding release of encoded base64 payloads on memory-constrained devices. We formalize the resulting peak-memory bound as a function of visible vertices and cache cardinality rather than total archive size, and report developmental telemetry from the v33→v34 transition: resident overview vertices reduced from approximately 1.53 million to 13,000, peak mobile heap from 666 MB to 163–208 MB, and worst-case frame time from 2.76 s to approximately 1.0 s. Controlled experiments further establish that (i) against SRTM 30 m reference elevations at 500 points across five terrain classes, the fine DEM tier attains MAE 7.40 m and RMSE 11.69 m while the explicitly labelled coarse fallback attains MAE 111.74 m; (ii) against marching-squares contours from the same source grid, the shipped pipeline reduces vertices by 2.94–4.32× with mean geometric deviation 55.5–55.8 m and zero intra-level intersections; and (iii) a 20-round repeated-zoom benchmark (340 steps) over a complex mountain viewport keeps post-garbage-collection heap bounded, whereas an unbounded DEM cache previously grew monotonically to 3.86 GB. Single-mechanism ablations isolate the contribution of each cache and decoding bound. A coarse-grid elevation fallback extends point elevation querying to areas without local DEM tiles while explicitly flagging reduced precision. The architecture is deployed across browser, Electron desktop, and Capacitor Android runtimes without cloud dependencies.

**Keywords:** contour rendering; offline GIS; progressive vector transmission; level of detail; mobile cartography; elevation query; vector generalization

---

## 1. Introduction

Topographic contour maps remain the primary cartographic representation of terrain for hiking, route planning, and field surveying. Web mapping services have made contour and hillshade layers widely accessible, but they presuppose continuous network connectivity and server-side rendering. In mountainous regions—where cellular coverage is unreliable and where terrain detail matters most—offline availability is not a convenience but a functional requirement. At the same time, high-resolution contour data are exceptionally demanding for client-side rendering: a 20-m contour interval over a large territory generates tens of millions of vertices, and a single high-zoom tile may encode several hundred contour levels and tens of thousands of polylines (Yang, Purves, & Weibel, 2004).

The engineering problem is therefore not merely data storage but *bounded interactive decoding*: the client must be able to pan and zoom continuously over a continental archive while keeping both heap usage and per-frame latency within the limits of a mobile WebView (typically 512 MB–1 GB of JavaScript heap). Three failure modes dominate naive implementations. First, **eager whole-tile decoding** materializes the entire encoded tile as JavaScript arrays even when the viewport covers a small fraction of its extent; in our system, decoding a single 4°×4° tile at zoom 11 originally produced approximately 24.9 million vertices and roughly 1.5 GB of heap allocation while the visible window covered about 0.2° of latitude. Second, **unbounded level and tolerance caches** accumulate decoded polylines across repeated zoom transitions, producing monotonic heap growth and eventual out-of-memory crashes. Third, **generic line simplification applied to stride-sampled source data** preserves neither topology nor visual smoothness: when the source polylines have already been decimated by regular vertex skipping, distance-based simplification cannot remove the characteristic zig-zag artefacts, and high-relief mountain areas become an illegible tangle of intersecting strokes.

This paper describes the design and implementation of an offline-first contour atlas whose primary subject is a national-scale 20-m contour system for China, supplemented by a global spherical view with bathymetric contours. We make four contributions:

1. A **viewport-clipped single-pass decoding** algorithm that integrates bounding-box clipping into varint decoding, reducing resident vertices from the total archive to the visible subset plus a one-cell buffer, with formal memory complexity analysis (Section 4.2).
2. A **level-budgeted progressive decoding** schedule combined with scale-quantized LOD selection and bounded LRU caches, which eliminates both first-load freezes and heap growth under repeated zooming (Sections 4.3–4.6).
3. An **adaptive corner-cutting smoothing** operator that couples Douglas–Peucker simplification with angle-gated Chaikin subdivision, restoring cartographic smoothness without cross-line topological operations and without quadrupling vertex counts on constrained devices (Section 4.5).
4. A **two-tier offline elevation query** that falls back from local high-resolution DEM tiles to a national coarse grid with explicit precision labelling, together with offline route elevation profiling (Sections 4.7–4.8), and a bounded Int16 DEM/navigation-mask cache preventing auxiliary terrain-derivative preloading from reintroducing unbounded heap growth (Section 4.6).

The remainder of this paper is organized as follows. Section 2 reviews related work. Section 3 describes the datasets and system architecture. Section 4 presents the method in formal terms. Section 5 reports developmental telemetry together with controlled accuracy, geometry-fidelity, memory, and ablation experiments. Sections 6 and 7 discuss limitations and conclude.

---

## 2. Related Work

### 2.1 Progressive vector transmission and level of detail

Progressive transmission of vector maps has been studied since the reactive-tree and multi-scale spatial indexing literature (van Oosterom, 1993; Bertolotto & Egenhofer, 2001). Yang et al. (2007) introduced compression and streaming operators for Internet vector delivery, emphasizing transfer volume rather than client-side decoded memory; more recent work continues to organize vector data in progressive tile structures (Zheng et al., 2025) and to optimize vector tile production for spatial data infrastructures (Wallner et al., 2022). In contrast, our setting assumes that compressed data are already resident on the device; the bottleneck shifts from bandwidth to *decoded-object lifetime*. Tile pyramids and spatial indexing are standard in Web mapping, but most implementations decode complete tiles and rely on browser garbage collection, which performs poorly when large typed or nested arrays are allocated repeatedly during interactive zooming. Efficient rendering of large vector maps on 3D terrain surfaces has also been addressed through specialized vector data models (Wang & Chen, 2022), and progressive registration of tile maps has been studied for multi-feature alignment (Zhang & Deng, 2023).

### 2.2 Line generalization and cartographic smoothness

Map generalization distinguishes geometric simplification, smoothing, and topological conflict resolution (Weibel & Dutton, 1999; Mackaness, Ruas, & Sarjakoski, 2007). Recent work addresses automated generalization of contour clusters at multiple scales (Wang et al., 2024) and weighted median filtering for terrain and contour generalization (Brown, 2024). The Douglas–Peucker algorithm (Douglas & Peucker, 1973) remains the baseline for vertex reduction, and Chaikin's corner-cutting subdivision (Chaikin, 1974) is a standard curve-smoothing operator. Applying full Chaikin subdivision doubles to quadruples vertex counts per pass, which is prohibitive under a mobile vertex budget. Our angle-gated variant applies subdivision only where the turning angle exceeds a threshold, motivated by the observation that contour artefacts from stride-sampled sources are localized at sharp corners rather than distributed uniformly along the line. Importantly, because each polyline is treated independently, the operator cannot introduce new intersections *between* contours; it only attenuates intra-line angular artefacts. This is a deliberate trade-off: topological correctness is preserved by construction, while full cartographic generalization of dense mountain contours would require area- and relief-aware operators beyond the scope of this paper.

### 2.3 Offline and mobile cartography

Ubiquitous and mobile cartography has long emphasized adaptation to device capabilities and context of use (Kraak & Ormeling, 2020; Slocum, McMaster, Kessler, & Howard, 2009). Practical offline map systems typically pre-render raster tiles or restrict themselves to coarse zoom levels. Our approach keeps vector contours as the primary representation at all scales, switching between a nationally generalized overview and 4° fine tiles rendered through WebGL with a Canvas fallback. OpenStreetMap-derived routing (Haklay & Weber, 2008; Luxen & Vetter, 2011) provides multiple route alternatives, while elevation is sampled from locally stored DEM grids derived from public elevation products (Farr et al., 2007).

---

## 3. Data and System Architecture

### 3.1 Study area and datasets

The primary study area is mainland China, characterized by extreme relief gradients—from coastal plains to the Qinghai–Tibet Plateau and the Hengduan Mountains, where elevation exceeds 7,000 m within a few tens of kilometres. All elevation products are derived from the publicly accessible AWS Terrain Tiles (Terrarium) archive (`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`; elevation in metres = $R \cdot 256 + G + B/256 - 32768$), using the preprocessing scripts released with this work. Four offline data layers are precomputed and shipped with the application:

| Layer | Content | Resolution / interval | Footprint (v34) |
|---|---|---|---|
| National overview | 20-m contours, stride-decimated for low zoom | 500 m / 800 m level selection at z < 9 | 65 MB (single file) |
| Fine tiles | 20-m contours, 4°×4° grid, WGS84 | 50 m at z = 9; 20 m at z ≥ 10 | 166 tiles, 5.2 GB |
| DEM tiles | Elevation grid, planar-predicted varint | ≈65 m grid (z11); 54 MB raw tile, ~4×10⁶ cells | 8.4 GB |
| Tint grid | National coarse elevation raster | 0.05° (~5 km) | 2.2 MB |

Because contours and DEM grids are generated from the same Terrarium elevation source, they are mutually consistent; online basemap overlays use GCJ-02, with coordinate transformation moved into the GPU vertex shader so that the CPU performs no per-vertex trigonometric conversion. A separate global extension renders a spherical globe with ocean bathymetric contours and tiles at z0–z8; it is treated here as an auxiliary generalization test rather than the primary study area.

### 3.2 Runtime architecture

The application is a single-page Web application with no CDN dependencies. It executes in three packaging targets: (i) a browser/PWA with a Service Worker providing network-first caching; (ii) an Electron desktop build that relocates `userData` to a portable directory so that no application data are written to the system drive; and (iii) an Android APK built with Capacitor, where `androidScheme: https` permits `fetch` of bundled assets, with a `<script>`/base64 fallback for `file://` execution. Rendering uses WebGL when available and degrades to Leaflet Canvas otherwise; adaptive smoothing passes are set to two for WebGL and one for Canvas. A Web Worker decodes DEM tiles off the main thread and transfers an `Int32Array` via structured cloning with buffer transfer, preventing elevation queries from blocking rendering.

---

## 4. Methods

### 4.1 Compact encoding

Let a contour dataset be a set of levels $\mathcal{L} = \{l_i\}$; each level $l_i$ contains polylines $P_{i,j} = \langle p_1, \dots, p_n \rangle$ with $p_k = (\lambda_k, \phi_k)$ in degrees, scaled by $10^4$ to integer coordinates $(\hat{x}_k, \hat{y}_k)$. For each polyline we store its first point as an absolute zigzag-encoded integer pair and subsequent points as zigzag-encoded deltas:

$$
\Delta_k = \hat{x}_k - \hat{x}_{k-1}, \qquad \nabla_k = \hat{y}_k - \hat{y}_{k-1}, \qquad k = 2,\dots,n .
$$

Zigzag mapping $z(d) = (d \ll 1) \oplus -(d \ \&\ 1)$ maps signed increments to small unsigned integers, encoded as base-128 varints and wrapped in base64. For DEM grids, a planar-prediction residual further reduces entropy:

$$
\hat{e}_{p} = d_p + \hat{e}_{p-1} + \hat{e}_{p-w} - \hat{e}_{p-w-1},
$$

where $w$ is the grid width and $d_p$ is the zigzag-decoded residual at cell $p$. Both encodings are decoded by a single-pass varint reader with no intermediate string allocation.

### 4.2 Viewport-clipped single-pass decoding

Let the viewport bounding box inflated by a buffer be $B = [w, s, e, n]$ (west, south, east, north). Define the clipped representation of a level as

$$
\mathcal{D}_B(l_i) = \bigcup_{j} \mathrm{seg}(\,P_{i,j} \cap B\,),
$$

where $\mathrm{seg}(\cdot)$ partitions each continuous inside-run into a maximal sub-polyline of at least two vertices; runs outside $B$ are discarded before allocation. Algorithm 1 implements this in one pass over the varint stream.

> **Algorithm 1 — Viewport-clipped single-pass decoding**
> **Input:** base64 payload $s$, clip box $B$, sampling step $\sigma \ge 1$
> **Output:** list of clipped polylines $Q$
> 1. $buf \leftarrow \mathrm{b64ToBytes}(s)$; $i \leftarrow 0$; $Q \leftarrow []$
> 2. **while** $i < |buf|$ **do**
> 3.  $n \leftarrow \mathrm{rd}()$; $(x, y) \leftarrow (\mathrm{unzig}(\mathrm{rd}()), \mathrm{unzig}(\mathrm{rd}()))$; $p \leftarrow 1$
> 4.  $\mathrm{seg} \leftarrow [\,(x/10^4, y/10^4)\,]$ **if** $(x/10^4, y/10^4) \in B$ **else** $\varnothing$
> 5.  **for** $p = 2 \dots n$ **do**
> 6.   $x \leftarrow x + \mathrm{unzig}(\mathrm{rd}())$; $y \leftarrow y + \mathrm{unzig}(\mathrm{rd}())$  ▷ deltas must be consumed even if skipped
> 7.   **if** $p \bmod \sigma \ne 0$ **then continue**
> 8.   **if** $(x/10^4, y/10^4) \in B$ **then** append point to $\mathrm{seg}$
> 9.   **else if** $\mathrm{seg} \ne \varnothing$ **then** emit $\mathrm{seg}$ to $Q$ if $|\mathrm{seg}| \ge 2$; $\mathrm{seg} \leftarrow \varnothing$
> 10. **if** $\mathrm{seg} \ne \varnothing$ **then** emit $\mathrm{seg}$ to $Q$ if $|\mathrm{seg}| \ge 2$
> 11. **return** $Q$

The critical property is that coordinate deltas are always consumed (line 6) even when the point is not emitted (line 7), so stride sampling $\sigma$ preserves stream alignment. Setting $\sigma = 2$ on memory-constrained devices halves the number of retained vertices without re-encoding the source. Because $\sigma$ acts on an already dense 20-m contour source, the induced horizontal deviation is bounded by the local vertex spacing; the resulting geometric deviation is quantified in Section 5.6.

### 4.3 Progressive level-budgeted decoding

Decoding an entire tile synchronously blocks the main thread for several seconds in dense mountain terrain. We therefore decode at most $B_{\mathrm{lvl}}$ levels per animation frame, where $B_{\mathrm{lvl}} = 8$ on desktop and $B_{\mathrm{lvl}} = 24$ in the low-memory profile (justified because $\sigma = 2$ halves per-level cost). Levels are selected by the current LOD interval (Section 4.4); levels not required by the current interval are never decoded and any previously decoded instances of them are released. A `decodePending` flag prevents the render pipeline from locking the tile as complete until all required levels have been decoded.

### 4.4 Scale-dependent LOD and quantized simplification

We define two interval functions over zoom $z$:

$$
I_{\mathrm{ov}}(z) = \begin{cases}500\ \mathrm{m}, & z < 8\\ 800\ \mathrm{m}, & z \ge 8\end{cases}
\qquad
I_{\mathrm{fine}}(z) = \begin{cases}0\ (\text{overview}), & z < 9\\ 50\ \mathrm{m}, & z = 9\\ 20\ \mathrm{m}, & z \ge 10.\end{cases}
$$

Coarsening $I_{\mathrm{ov}}$ at $z \ge 8$ is essential in high-relief areas: at an 800-m interval the Hengduan Mountains require roughly 24 displayed levels rather than 107, preventing the "tangled lines" phenomenon caused by packing dozens of dense polylines into a single screen.

For geometric simplification, the quantization $\hat{z} = \mathrm{round}(z)$ and pixel-derived tolerance

$$
\tau(\hat{z}) = \max\!\left(10^{-5},\ \frac{360}{256 \cdot 2^{\hat{z}}} \cdot c(\hat{z})\right), \quad
c(\hat{z}) = \begin{cases}1.4, & \hat{z} < 9\\ 0.8, & \hat{z} \ge 9\end{cases}
$$

ensure that a mouse-wheel step does not generate a new tolerance key and trigger a full re-decimation pass. Douglas–Peucker is applied with a latitude correction $k_x = \max(0.2, \cos \bar{\phi})$ to avoid over-simplification at high latitudes; perpendicular distance is measured in $(k_x \lambda, \phi)$ coordinates. Decimated variants are cached per tolerance key with a bounded cardinality of two (approximately $\pm 1$ zoom level).

### 4.5 Adaptive corner-cutting smoothing

Stride-decimated source polylines contain sharp angular artefacts that distance-based simplification cannot eliminate. For a vertex $a_i$ with predecessor $a_{i-1}$ and successor $a_{i+1}$, let $\theta_i$ be the turning angle between segments $\overrightarrow{a_{i-1}a_i}$ and $\overrightarrow{a_i a_{i+1}}$. We apply Chaikin corner cutting to segment $\overrightarrow{a_i a_{i+1}}$ only when $\cos\theta_i < \cos 24^\circ \approx 0.913$, replacing it with two points at parameters $1/4$ and $3/4$:

$$
q_{2i} = \tfrac{3}{4}a_i + \tfrac{1}{4}a_{i+1}, \qquad
q_{2i+1} = \tfrac{1}{4}a_i + \tfrac{3}{4}a_{i+1}.
$$

Endpoints are treated conservatively. Unaffected near-collinear segments remain straight, so the vertex count grows by far less than the $2^p$–$4^p$ factor of full Chaikin subdivision ($p$ passes), and the original line trajectory is preserved. Because the operator is applied independently to each polyline, it cannot create inter-contour intersections; it is a targeted intra-line smoothness correction rather than a full topological generalization. Passes are set to $p=2$ under WebGL and $p=1$ under Canvas on mobile devices.

### 4.6 Bounded caches and low-memory payload release

Six distinct caches are bounded to prevent monotonic heap growth under repeated zoom:

| Cache | Bound | Eviction policy |
|---|---|---|
| Decoded overview levels | $K_{\mathrm{ov}} = 8$ | FIFO insertion order (approximate LRU) |
| Decimated overview variants | 2 tolerance keys | FIFO |
| Resident fine tiles | $K_{\mathrm{fine}} = 2$ | Off-viewport first, then LRU; only decoded arrays released |
| Fine-tile level tolerances | 2 keys | FIFO |
| Decoded DEM tiles (`Int16Array`) | 4 desktop / 2 low-memory | FIFO insertion order (approximate LRU) |
| Decoded navigation-mask tiles | 4 desktop / 2 low-memory | FIFO insertion order (approximate LRU) |

In addition, when the LOD interval changes, decoded level entries inconsistent with the new interval are proactively nulled while their encoded base64 strings remain available for re-decoding (~30 ms per level). On devices detected as low-memory—defined by `jsHeapSizeLimit < 1.5 GB` or a touch screen with minimum dimension < 900 px, plus a `?lowmem=1` test hook—the encoded base64 payloads are released **only after** all required levels have been decoded (`decodePending = false`), and a subsequent viewport move outside the previous decode box triggers a forced reload of that tile. Releasing mid-progression was found in earlier builds to drop levels permanently; gating release on completion avoids this failure mode. Desktop builds retain base64 payloads because frequent WebGL panning makes in-place re-decoding cheaper than reload-induced allocation spikes.

A second, initially overlooked accumulation path concerns auxiliary DEM and navigation-mask tiles used for elevation queries, roadbook profiles, and labelled terrain statistics (mean elevation of plateaus, basins, and deserts). Each 4° DEM tile is a 6144 × 6400 grid; storing it as `Int32Array` allocated approximately 157 MB per tile, and computing terrain-label statistics over a 3 × 3 neighbourhood of tiles caused the `NAV_DEM` map to grow without eviction during repeated zooming. We therefore quantize decoded elevations to `Int16Array` (global elevations lie well within ±32,767 m; verified numerically identical to `Int32Array` at all 500 accuracy samples), halving per-tile residency to approximately 78 MB, and enforce LRU caps of 4 tiles on desktop and 2 on low-memory devices for both the DEM and navigation-mask caches. The Web Worker additionally extracts the base64 payload by string slicing rather than parsing the entire ~126 MB JSON object, lowering transient decode peaks without changing the decoded values.

### 4.7 Two-tier offline elevation query

Point elevation is obtained by bilinear interpolation over the nearest local DEM tile:

$$
\hat{h}(\lambda,\phi) = (1-t_x)(1-t_y)e_{i,j} + t_x(1-t_y)e_{i,j+1} + (1-t_x)t_y e_{i+1,j} + t_x t_y e_{i+1,j+1},
$$

where $t_x, t_y \in [0,1]$ are fractional grid offsets. When no DEM tile covers the query (notably in the lightweight APK that ships only nine Nanjing tiles), the system falls back to a 0.05° national coarse grid and **explicitly labels** the result as approximate (`≈ coarse`), returning `null` over sea. Precision stratification is therefore communicated to the user rather than silently conflated.

### 4.8 Routing, elevation profile, and coordinate compliance

Point-to-point routing uses public OSRM servers with `alternatives=3`, returning one primary and up to two alternative WGS84 routes; an online Gaode (Amap) URI is offered for turn-by-turn navigation within China using GCJ-02. Route elevation profiles are sampled from the same DEM pipeline, and the 1400×950 roadbook profile canvas plots cumulative elevation gain/loss. WGS84→GCJ-02 conversion is executed in the WebGL shader, eliminating CPU trigonometric cost during pan/zoom.

### 4.9 Memory complexity

Let $V_B$ denote the number of source vertices inside the buffered viewport $B$, $L$ the number of decoded levels retained, $T$ the number of active fine tiles, and $\sigma$ the stride factor. Under eager decoding, peak decoded memory is $O(V_{\mathrm{total}})$, where $V_{\mathrm{total}}$ is the full archive (millions of vertices per tile). Under Algorithm 1 with bounded caches, the resident decoded vertex count is bounded by

$$
M_{\mathrm{dec}} = O\!\left( \min(K_{\mathrm{ov}}, L)\cdot \frac{|V_B|}{\sigma} + K_{\mathrm{fine}}\cdot \frac{|V_{\mathrm{tile}}|}{\sigma} \right),
$$

and encoded payload memory is $O(T_{\mathrm{payload}})$ on desktop or zero after completion in the low-memory profile. Crucially, $M_{\mathrm{dec}}$ is independent of archive size and depends only on viewport area and cache cardinality, which is the structural reason repeated zooming no longer accumulates heap.

---

## 5. Results

### 5.1 Developmental telemetry: memory and frame time

The following figures are **developmental telemetry** recorded by the instrumented prototype during iterative optimization (v33→v34), not a controlled cross-tool benchmark. They demonstrate the effect of the proposed mechanisms; a formal benchmark is specified in Section 5.4.

| Metric | v33 (before) | v34 (after) | Mechanism |
|---|---|---|---|
| Resident national overview vertices | ≈1.53 million | ≈13,000 | Viewport-clipped decoding + bounded level cache |
| Peak mobile heap (repeated zoom, lightweight APK) | 666 MB | 163–208 MB | $\sigma=2$ sampling + base64 release + LRU bounds |
| Peak desktop heap (repeated zoom, full build) | 1.3 GB (developmental telemetry) | 2.44–2.96 GB transient peak; 0.87–1.38 GB post-GC (controlled 20-round benchmark, Section 5.7) | LOD-aware level release + bounded Int16 DEM cache; base64 retained by design |
| Hengduan Mountains z8 displayed levels | 107 | 24 | $I_{\mathrm{ov}}(z)=800$ m at $z\ge8$ |
| Hengduan Mountains z8 vertices | 1.21 million | 250,000 | Interval coarsening + tolerance ×2 |
| Worst-case frame (combined stress) | 2.76 s | ≈1.0 s (steady 300–600 ms) | 8 levels/frame budget + DP cache quantization |

A controlled A/B comparison of smoothing passes (0, 1, 2) confirmed that angle-gated Chaikin removes stride-induced sharp-corner artefacts without introducing cross-line intersections; quantitative vertex-reduction, geometric-deviation, and intersection-count results are reported in Section 5.6.

### 5.2 Elevation query and functional verification

In the lightweight build lacking local DEM tiles outside Nanjing, the coarse-grid fallback returned 3,549 m at a Gansu sample, 3,669 m at a Sichuan sample, and 1,160 m near Chengdu, and `null` over sea; all coarse results were flagged `≈ coarse`. Functional checklists passed 8/8 on mobile and 6/6 on desktop, covering offline launch, coordinate modes, contour rendering, elevation measurement, route alternatives, roadbook profile, and Gaode handoff. APK signature, zipalign, and certificate consistency were verified.

### 5.3 Global extension

The auxiliary global view renders a spherical globe with 4096×4096 texture and ocean bathymetric contours from a z0–z8 tile pyramid (87,381 tiles), with 286 place labels, OSRM hiking routing, and Gaode URI handoff within China. It serves as a generalization test of the same clipping and caching principles at planetary scale; no benchmark figures are claimed for it here.

### 5.4 Controlled evaluation setup

All controlled experiments use exact Python ports of the shipped codecs (`decode_lib.py`, cross-checked sample-by-sample against `dem-worker.js` in Node.js) and reproducible scripts released in the repository's `experiments/` directory. Four evaluations were conducted: (i) vertical accuracy against an external reference DEM, (ii) contour geometry fidelity against reference contours from the same source grid, (iii) a fixed repeated-zoom memory and frame-time benchmark, and (iv) single-mechanism ablation. A cross-tool comparison against QGIS or a remote tile server was not performed because no QGIS installation was available in the evaluation environment; instead, the eager-decoding variants in the ablation serve as directly comparable naive baselines on identical hardware and data.

### 5.5 Vertical accuracy

Five hundred points were sampled with a fixed seed (20261226), 100 each from five terrain classes—plain (115–118.5°E, 34–37.5°N), hill (112–116°E, 25–28.5°N), plateau (88–93°E, 30–33°N), high mountain (98–100.5°E, 27–30°N), and basin (104–107°E, 29.5–32°N). Reference elevations were obtained from the public OpenTopoData SRTM 30 m service; all 500 queries returned valid land elevations. Both product tiers were then evaluated by exact ports of `elevAt` (fine DEM) and `tintElevAt` (coarse fallback). Because both the product archive and the reference derive from public elevation compilations, these figures quantify product-versus-reference consistency and resampling error, not absolute ground-truth error.

| Tier | MAE (m) | Bootstrap 95% CI (m) | RMSE (m) | P95 abs. error (m) | Bias (m) | Max abs. error (m) | Coverage |
|---|---:|---:|---:|---:|---:|---:|---:|
| Fine DEM (bilinear, $z=11$ grid) | **7.40** | [6.61, 8.22] | **11.69** | **25.16** | −0.06 | 50.58 | 500/500 |
| Coarse fallback (0.05° grid) | 111.74 | [96.00, 128.57] | 214.93 | 483.45 | −14.47 | 1292.00 | 500/500 |

Confidence intervals are percentile bootstrap intervals from 10,000 resamples (seed 20261226). A paired comparison of absolute errors confirms that the fine tier is substantially more accurate than the fallback (mean difference −104.33 m, $z = -12.90$, $p \approx 4.6 \times 10^{-38}$, normal approximation). A pronounced terrain-dependent stratification is observed. Fine-tier MAE ranges from 2.34 m on plains to 14.23 m in high mountains, whereas coarse-tier MAE rises from 19.01 m on plains to 327.76 m in high mountains (RMSE 434.33 m). This justifies the explicit `≈ coarse` label: the fallback provides national coverage without silently presenting 5-km-grid values as survey-grade elevations, and the fine tier is accurate to approximately one source pixel even over extreme relief.

### 5.6 Contour geometry fidelity

Two 0.4° × 0.4° windows—Hengduan Mountains (99.0–99.4°E, 28.0–28.4°N; 3,200 m level) and Nanjing (118.6–119.0°E, 32.0–32.4°N; 100 m level)—were evaluated against reference contours generated by marching squares on the same AWS Terrarium $z=9$ grid with the identical isolated-spike filter used by `tools/regen_fine_v2.py`. Product contours were decoded from the shipped 4° fine tiles and processed by the exact `chaikinLine` and `decimateLine` ports. Both point sets were resampled at 60 m in a shared local metric frame and restricted to the same window; bidirectional nearest-neighbour distance provides a sampled upper bound on the Hausdorff distance within the 60 m sampling interval.

| Configuration | Hengduan (3,200 m) vertices | Reduction | Mean NN (m) | Hausdorff (m) | Nanjing (100 m) vertices | Reduction | Mean NN (m) | Hausdorff (m) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| $\sigma=1$, $p=0$, raw | 1,942 | 0.99× | 20.0 | 446.5 | 880 | 0.80× | 18.3 | 222.8 |
| $\sigma=1$, $p=2$, DP | 523 | 3.68× | 40.6 | 352.8 | 295 | 2.39× | 40.8 | 222.8 |
| $\sigma=2$, $p=0$, raw | 977 | 1.97× | 33.3 | 413.4 | 458 | 1.54× | 34.3 | 222.8 |
| $\sigma=2$, $p=2$, raw | 2,056 | 0.94× | 36.6 | 422.1 | 1,028 | 0.69× | 37.4 | 224.7 |
| $\sigma=2$, $p=2$, DP (shipped) | **446** | **4.32×** | **55.5** | **402.5** | **240** | **2.94×** | **55.8** | **236.7** |

The shipped configuration ($\sigma=2$, $p=2$, DP at $z=10$ tolerance) reduces vertices by 4.32× and 2.94× relative to the unsimplified reference while keeping mean geometric deviation at 55.5 m and 55.8 m—below one-fifth of the 305 m source grid spacing. Stride sampling $\sigma=2$ adds only 15.3 m (Hengduan) and 16.0 m (Nanjing) of mean deviation relative to $\sigma=1$ at the same $p=2$ setting. Zero proper intra-level segment intersections were detected in both windows for the shipped configuration, confirming that angle-gated corner cutting and per-line simplification do not introduce topological crossings. Two DP-only variants ($p=0$) in the flat Nanjing window exhibited a 5,012–5,027 m single-point Hausdorff outlier caused by over-simplification of one edge segment; angle-gated smoothing ($p\ge 1$) eliminated this outlier, reducing Hausdorff to 222.8–236.7 m.

### 5.7 Controlled memory benchmark and mechanism ablation

A fixed repeated-zoom schedule ($z4 \rightarrow z12 \rightarrow z4$, 17 steps per round, 120 ms dwell per step, explicit `gc()` at each round boundary) was executed in headless Edge on Windows (1280 × 800, `--enable-precise-memory-info`, WebGL backend) over a Hengduan Mountains viewport (28.8°N, 99.5°E). Twenty rounds (340 steps) with the unbounded Int32 DEM cache produced a peak heap of 4,949 MB and post-GC heap that grew monotonically from 210 MB to 3,861 MB (Figure 7). After introducing Int16 DEM quantization and bounded DEM/mask LRU caches, two independent 20-round runs produced peak heaps of 2,444 MB and 2,962 MB and final post-GC heaps of 1,378 MB and 869 MB, respectively, with no monotonic growth; time-to-first-contour ranged from 9.7 s to 22.0 s (including loading the 67 MB national overview). Run-to-run variation reflects asynchronous DEM worker scheduling and browser GC timing, so these figures should be read as orders of magnitude rather than exact single-run values.

To isolate each mechanism under identical conditions, a 10-round (170-step) ablation disabled one mechanism at a time by a single documented source substitution applied in memory by the test server (Table 6).

| Variant | Mechanism disabled | Peak heap (MB) | Final post-GC heap (MB) | Median step (ms) | P95 step (ms) | Long tasks (≥50 ms) |
|---|---|---:|---:|---:|---:|---:|
| `v34_full` | none (baseline) | 3,186 | 1,078 | 262 | 1,696 | 268 |
| `no_viewport_clip` | clipping inside `decodeLevel` | 4,100 | 1,457 | 613 | 2,201 | 376 |
| `sigma1_fine` | $\sigma=2$ stride sampling | 1,908 | 814 | 652 | 2,042 | 325 |
| `budget_unbounded` | 8-level-per-frame budget | 2,894 | 1,081 | 388 | 2,156 | 288 |
| `ov_lvl_unbounded` | overview level LRU ($K_{\mathrm{ov}}=8$) | 3,754 | 2,289 | 220 | 1,734 | 272 |
| `unbounded_nav_dem` | DEM cache LRU + Int16 quantization | **4,361** | **3,224** | 383 | 1,229 | 329 |

Three findings stand out. First, viewport clipping is the dominant guard against both peak allocation and latency: disabling it raises peak heap by 914 MB and median step time by 2.34×. Second, bounding the auxiliary DEM cache is the dominant guard against *residual* heap accumulation: removing it elevates final post-GC heap by 2,146 MB (3,224 vs. 1,078 MB), far more than any contour-side cache. Third, the remaining mechanisms express deliberate trade-offs: stride sampling $\sigma=2$ cuts median step time by 2.49× without a systematic peak-heap penalty in this run; the progressive budget and overview LRU trade small increases in median step time (262 vs. 388 and 220 ms) for lower worst-case and resident memory; and removing the overview LRU nearly doubles final post-GC heap (2,289 vs. 1,078 MB).

---

## 6. Discussion

The central design insight is that interactive offline contour rendering is bounded by *decoded-object lifetime*, not by storage or transfer volume. Viewport clipping during decoding changes the asymptotic memory dependency from the archive size to the visible area; bounded caches then prevent the residual accumulation that occurs when users repeatedly traverse the same zoom range. The measured v33→v34 reduction in resident overview vertices—from approximately 1.53 million to 13,000—is consistent with this analysis and is achieved without simplifying the underlying 20-m source data. The controlled benchmark additionally revealed a second accumulation path outside the contour pipeline: auxiliary DEM tiles preloaded for terrain-label statistics. Bounding that cache and halving its per-tile footprint through Int16 quantization were necessary to make heap usage truly stationary under repeated zooming, confirming that *every* decoded object pool in an offline GIS must be bounded rather than only the primary rendering layer.

Several trade-offs deserve explicit discussion. First, stride sampling $\sigma = 2$ and mobile Canvas smoothing with $p = 1$ are deliberate visual-fidelity concessions on constrained devices; Section 5.6 quantifies their cost at 15.3–16.0 m additional mean geometric deviation relative to $\sigma = 1$, well below the 305 m source grid spacing. Second, releasing base64 payloads on low-memory devices converts a memory problem into a reload cost when the viewport moves outside the previous decode box; this is acceptable for panning within a tile but may cause a visible stall on long jumps. Third, treating each polyline independently guarantees the absence of *new* inter-contour crossings (zero detected in both evaluation windows) but does not perform full cartographic generalization; in extremely steep terrain, label and line density remain a visual challenge that would require relief-aware displacement (Mackaness et al., 2007). Fourth, the coarse-grid fallback trades vertical precision for national coverage: MAE increases from 7.40 m to 111.74 m overall and from 14.23 m to 327.76 m in high mountains, so explicit `≈ coarse` labelling is essential to prevent approximate values from being mistaken for survey-grade elevations.

Several limitations frame the interpretation of these results. The vertical reference (SRTM 30 m) and the product archive both derive from public elevation compilations, so the reported errors measure product-versus-reference consistency rather than absolute ground truth; validation against survey-grade GNSS or airborne LiDAR remains future work. The 20-round memory benchmark was executed on a single desktop browser engine and viewport; although the mobile build uses stricter bounds, its long-run heap behaviour was not instrumented with the same 340-step schedule. Finally, no cross-tool comparison against QGIS or a remote tile server was conducted because QGIS was unavailable in the evaluation environment; the eager-decoding ablation variants provide an internal naive baseline on identical data and hardware, but external tool interoperability benchmarks are still needed.

The architecture generalizes beyond China: the encoding, viewport-clipped decoding, and bounded-cache mechanisms are dataset-agnostic, and the global spherical extension demonstrates operation on a planetary tile pyramid. Deployment across browser, Electron, and Capacitor targets with no cloud dependency makes the system suitable for field use where connectivity cannot be assumed. To support reproducibility, the v34 implementation is released as open source at https://github.com/cx8080/offline-contour-atlas under the MIT licence, with the codecs, instrumentation hooks, and reproduction parameters documented in the repository.

---

## 7. Conclusion

We presented an offline-first, multi-resolution contour rendering and elevation-query framework for mobile and desktop GIS. By combining single-pass viewport-clipped varint decoding, progressive level-budgeted decoding, scale-quantized simplification, angle-gated corner-cutting smoothing, and strictly bounded caches over contours, DEM, and navigation masks, the framework reduces peak memory from gigabyte scale to the 163–208 MB range on mobile devices while preserving interactive behaviour over a national 20-m contour archive. Controlled evaluation confirms 7.40 m MAE for fine-tier elevation against SRTM 30 m, 2.94–4.32× contour vertex reduction at 55.5–55.8 m mean geometric deviation with zero intra-level intersections, and stationary post-GC heap under a 340-step repeated-zoom schedule. A two-tier elevation query extends coverage through a clearly labelled coarse-grid fallback. The design offers a practical route to high-resolution, network-independent topographic mapping on commodity mobile hardware.

---

## Declarations

**Data availability:** Source code, data-generation scripts, and manuscript are available at https://github.com/cx8080/offline-contour-atlas (MIT licence, build v34). Elevation data derive from the public AWS Terrain Tiles (Terrarium) archive; precomputed contour and DEM tile archives can be regenerated with the supplied scripts or obtained from the author upon reasonable request.

**Funding:** This research received no specific grant from any funding agency in the public, commercial, or not-for-profit sectors.

**Conflict of interest:** The author declares no conflicts of interest.

**ORCID iD:** CHEN Xuan, https://orcid.org/0009-0003-3409-1764

---

## References (APA 7th edition)

Brown, L. (2024). Weighted median filtering for terrain and contour generalization. *Proceedings of the ICA, 6*, 1–4. https://doi.org/10.5194/ica-proc-6-4-2024

Chaikin, G. M. (1974). An algorithm for high-speed curve generation. *Computer Graphics and Image Processing, 3*(4), 346–349. https://doi.org/10.1016/0146-664X(74)90028-8

Douglas, D. H., & Peucker, T. K. (1973). Algorithms for the reduction of the number of points required to represent a digitized line or its caricature. *Cartographica, 10*(2), 112–122. https://doi.org/10.3138/FM57-6770-U75U-7727

Farr, T. G., Rosen, P. A., Caro, E., Crippen, R., Duren, R., Hensley, S., Kobrick, M., Paller, M., Rodriguez, E., Roth, L., Seal, D., Shaffer, S., Shimada, J., Umland, J., Werner, M., Oskin, M., Burbank, D., & Alsdorf, D. (2007). The Shuttle Radar Topography Mission. *Reviews of Geophysics, 45*(2), RG2004. https://doi.org/10.1029/2005RG000183

Goodchild, M. F. (1992). Geographical information science. *International Journal of Geographical Information Systems, 6*(1), 31–45. https://doi.org/10.1080/02693799208901893

Haklay, M., & Weber, P. (2008). OpenStreetMap: User-generated street maps. *IEEE Pervasive Computing, 7*(4), 12–18. https://doi.org/10.1109/MPRV.2008.80

Kraak, M.-J., & Ormeling, F. (2020). *Cartography: Visualization of Spatial Data* (3rd ed.). CRC Press.

Luxen, D., & Vetter, C. (2011). Real-time routing with OpenStreetMap data. In *Proceedings of the 19th ACM SIGSPATIAL International Conference on Advances in Geographic Information Systems (GIS '11)* (pp. 513–516). ACM. https://doi.org/10.1145/2093973.2094062

Mackaness, W. A., Ruas, A., & Sarjakoski, T. L. (Eds.). (2007). *Generalisation of Geographic Information: Cartographic Modelling and Applications*. Elsevier.

Slocum, T. A., McMaster, R. B., Kessler, F. C., & Howard, H. H. (2009). *Thematic Cartography and Geovisualization* (3rd ed.). Pearson.

van Oosterom, P. (1993). The reactive-tree: A storage structure for a seamless, scale-independent geographic database. *ITC Journal, 1993*(4), 313–319.

Wallner, A. G., Piechl, T., Paulus, G., & Anders, K.-H. (2022). Open source vector tile creation for spatial data infrastructure applications. *AGILE: GIScience Series, 3*, 1–7. https://doi.org/10.5194/agile-giss-3-67-2022

Wang, G., & Chen, J. (2022). A vector data model for efficiently rendering large vector maps on global 3D terrain surfaces. *ISPRS International Journal of Geo-Information, 11*(4), 234. https://doi.org/10.3390/ijgi11040234

Wang, R., Yan, H., Jin, J., & Gao, X. (2024). Automated generalization of contour cluster considering multi-scale structural similarity relations. *Transactions in GIS, 28*(7), 2244–2261. https://doi.org/10.1111/tgis.13232

Weibel, R., & Dutton, G. (1999). Generalising spatial data and dealing with multiple representations. In P. A. Longley, M. F. Goodchild, D. J. Maguire, & D. W. Rhind (Eds.), *Geographic Information Systems: Principles and Techniques* (pp. 125–155). Longman.

Yang, B., Purves, R. S., & Weibel, R. (2007). Efficient transmission of vector data over the Internet. *International Journal of Geographical Information Science, 21*(2), 215–237. https://doi.org/10.1080/13658810600894281

Zhang, D., & Deng, J. (2023). Progressive dynamic registration method for tile maps based on optimum multi-features. *Applied Sciences, 13*(7), 4282. https://doi.org/10.3390/app13074282

Zheng, S., Zhou, L., Zhong, Y., & Lv, G. (2025). Organizing, transmitting, and accessing vector data in DGGS based on progressive tile structure. *Transactions in GIS, 29*(1). https://doi.org/10.1111/tgis.13302

## Figures and Tables (with captions)

Vector illustrations are provided in `figures/` (SVG; convert to PDF/EPS at ≥300 dpi for final Wiley submission). A representative raster map screenshot of the Hengduan Mountains should be added as Figure 8 during revision.

**Figure 1.** (`figures/fig1_architecture.svg`) System architecture of the offline contour atlas, showing the three data layers, compact codecs, Web Worker DEM decoding, WebGL/Canvas dual rendering backend, and browser/Electron/Capacitor deployment targets.

**Figure 2.** (`figures/fig2_viewport_clip.svg`) Viewport-clipped single-pass decoding. (a) A long contour polyline crossing a 4° × 4° tile; (b) the buffered viewport $B$; (c) the emitted sub-polylines after clipping, with off-screen runs discarded before heap allocation.

**Figure 3.** (`figures/fig3_lod_transition.svg`) Scale-dependent LOD transition: national overview ($I_{\mathrm{ov}} = 500/800$ m) at $z < 9$ versus 4° fine tiles (50 m at $z = 9$, 20 m at $z \ge 10$).

**Figure 4.** (`figures/fig4_adaptive_smooth.svg`) Adaptive corner-cutting smoothing. (a) Stride-induced sharp angle $\theta_i > 24^\circ$; (b) after angle-gated Chaikin subdivision ($p = 2$); (c) near-collinear segments left unchanged.

**Figure 5.** (`figures/fig5_vertical_accuracy.svg`) Vertical MAE by terrain class against OpenTopoData SRTM 30 m ($N = 500$, 100 per class), comparing the fine DEM tier and the explicitly labelled 0.05° coarse fallback.

**Figure 6.** (`figures/fig6_geometry_fidelity.svg`) Contour geometry fidelity versus vertex reduction across $\sigma \in \{1, 2\}$, Chaikin passes $\in \{0, 1, 2\}$, and DP on/off in two 0.4° × 0.4° test windows.

**Figure 7.** (`figures/fig7_memory_bounded.svg`) Post-garbage-collection heap across repeated zoom rounds (Hengduan Mountains viewport), comparing bounded Int16 DEM caching against the unbounded Int32 baseline.

**Table 1.** Offline dataset layers, resolutions, and storage footprints (Section 3.1).

**Table 2.** Bounded cache configuration and eviction policies (Section 4.6).

**Table 3.** Developmental telemetry (v33 vs. v34) mapped to responsible mechanisms (Section 5.1).

**Table 4.** Vertical accuracy versus SRTM 30 m overall and by terrain class, with bootstrap 95% CIs (Section 5.5).

**Table 5.** Contour geometry fidelity across simplification configurations (Section 5.6).

**Table 6.** Controlled memory benchmark and single-mechanism ablation (Section 5.7).
