# Viewport-Clipped Progressive Decoding for Offline Multi-Resolution Contour Maps on Mobile and Desktop GIS

**Running title:** Offline Progressive Contour Rendering

**Article type:** Original Research Article

---

## Title Page

**Author:** CHEN Xuan, Nanjing Water Group Co., Ltd., Nanjing, Jiangsu 210000, China. Email: 624476258@qq.com

**Corresponding author:** CHEN Xuan, Nanjing Water Group Co., Ltd., Nanjing, Jiangsu 210000, China. Email: 624476258@qq.com. ORCID iD: https://orcid.org/0009-0003-3409-1764

**Conflict of interest:** The author declares no conflicts of interest.

**Funding:** This research received no specific grant from any funding agency in the public, commercial, or not-for-profit sectors.

**Acknowledgements:** The author thanks the field testers who reported offline usability issues during prototype development.

**Data availability statement:** The prototype implementation (v35) is publicly available at https://github.com/cx8080/offline-contour-atlas (MIT licence), including all source code, the compact contour and DEM codecs, the data-generation and preprocessing scripts, the vendored rendering libraries, all experiment scripts and result JSON files, and a copy of this manuscript. Elevation data derive from the publicly accessible AWS Terrain Tiles (Terrarium) archive (`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`, no registration or API key required), from which both the 20-m-interval contours and the ~65-m DEM grids were generated; contours and DEM are therefore mutually consistent. Independent elevation validation used OpenTopoData's `srtm30m` and `aster30m` services. The precomputed tile archives (~5.2 GB fine contour tiles, ~8.4 GB DEM tiles, 65 MB national overview) are not hosted in the code repository because of file-size limits and can be regenerated with the supplied scripts or obtained from the author upon reasonable request.

**Ethics approval:** Not applicable.

---

## Abstract

Offline terrain maps must keep decoded memory bounded during interactive national-archive exploration. We present a viewport-clipped progressive decoding framework for a 20-m-interval contour atlas of China derived from a ~65-m public DEM, with a global spherical extension. Clipping occurs during single-pass varint decoding, complemented by an 8-level frame budget, latitude-corrected Douglas–Peucker simplification, angle-gated Chaikin smoothing, bounded LRU caches, and Int16 DEM quantization. Across 500 inland points, fine-tier elevation attains MAE 10.37 m (95% CI [9.48, 11.27]) against independent ASTER GDEM 30 m and 7.40 m against SRTM 30 m, versus 112.87 m for the coarse fallback. Rendering reduces vertices 2.94–4.32× at 55.5–55.8 m mean deviation with zero intra-level intersections. On a 340-step schedule it is 4.4× faster per step than a Leaflet Canvas eager-decoding baseline, with higher peak heap and a residual increasing post-GC trend. Contour rendering and elevation query are offline; routing is online-only.

**Keywords:** contour rendering; offline GIS; progressive decoding; level of detail; mobile cartography; elevation query

---

## 1. Introduction

Topographic contour maps remain the primary cartographic representation of terrain for hiking, route planning, and field surveying. Within geographical information science (Goodchild, 1992), Web mapping services have made contour and hillshade layers widely accessible, but they presuppose continuous network connectivity and server-side rendering. In mountainous regions—where cellular coverage is unreliable and where terrain detail matters most—offline availability of terrain visualisation and elevation query is a functional requirement. At the same time, high-resolution contour data are exceptionally demanding for client-side rendering: a 20-m contour interval over a large territory generates tens of millions of vertices, and a single high-zoom tile may encode several hundred contour levels and tens of thousands of polylines (Yang, Purves, & Weibel, 2004).

The engineering problem is therefore not merely data storage but *bounded interactive decoding*: the client must be able to pan and zoom continuously over a continental archive while keeping both heap usage and per-frame latency within the limits of a mobile WebView (typically 512 MB–1 GB of JavaScript heap). Three failure modes dominate naive implementations. First, **eager whole-tile decoding** materializes the entire encoded tile as JavaScript arrays even when the viewport covers a small fraction of its extent; in our system, decoding a single 4°×4° tile at zoom 11 originally produced approximately 24.9 million vertices and roughly 1.5 GB of heap allocation while the visible window covered about 0.2° of latitude. Second, **unbounded level and tolerance caches** accumulate decoded polylines across repeated zoom transitions, producing monotonic heap growth and eventual out-of-memory crashes. Third, **generic line simplification applied to stride-sampled source data** preserves neither topology nor visual smoothness: when the source polylines have already been decimated by regular vertex skipping, distance-based simplification cannot remove the characteristic zig-zag artefacts, and high-relief mountain areas become an illegible tangle of intersecting strokes.

This paper describes an offline-first contour atlas whose primary subject is a national-scale contour system for China, supplemented by a global spherical view with bathymetric contours. We make four contributions:

1. A **viewport-clipped single-pass decoding** algorithm that integrates bounding-box extraction into varint decoding, reducing resident vertices from the total archive to the visible subset plus a one-cell buffer, with formal memory complexity analysis (Section 4.2).
2. A **level-budgeted progressive decoding** schedule combined with scale-quantized LOD selection and bounded LRU caches, which eliminates first-load freezes and heap growth under repeated zooming (Sections 4.3–4.6).
3. An **adaptive corner-cutting smoothing** operator that couples Douglas–Peucker simplification with angle-gated Chaikin subdivision, restoring cartographic smoothness without cross-line topological operations and without the $2^p$ vertex growth of full Chaikin subdivision (Section 4.5).
4. A **two-tier offline elevation query** with explicit precision labelling, together with offline route elevation profiling and a bounded Int16 DEM/navigation-mask cache preventing auxiliary terrain-derivative preloading from reintroducing unbounded heap growth (Sections 4.6–4.7).

We deliberately delimit the offline claim: contour rendering, elevation querying, and roadbook elevation profiles operate without connectivity, whereas point-to-point routing and turn-by-turn navigation call optional online services (Section 4.8). The remainder of this paper is organized as follows. Section 2 reviews related work. Section 3 describes the datasets and architecture. Section 4 presents the method in formal terms. Section 5 reports developmental telemetry and controlled validation, including an independent reference DEM and an external Leaflet baseline. Sections 6 and 7 discuss limitations and conclude.

---

## 2. Related Work

### 2.1 Progressive vector transmission and level of detail

Progressive transmission of vector maps has been studied since the reactive-tree and multi-scale spatial indexing literature (van Oosterom, 1993; Bertolotto & Egenhofer, 2001). Bertolotto and Egenhofer (2001) proposed progressive streaming operators for Web vector maps; Yang et al. (2007) analysed compression and streaming operators for Internet vector delivery, emphasizing transfer volume rather than client-side decoded memory. More recent work organizes vector data in progressive tile structures (Zheng et al., 2025) and optimizes vector tile production for spatial data infrastructures (Wallner et al., 2022). Efficient rendering of large vector maps on 3D terrain surfaces has also been addressed through specialized vector data models (Wang & Chen, 2022), and progressive registration of tile maps has been studied for multi-feature alignment (Zhang & Deng, 2023). In contrast, our setting assumes that compressed data are already resident on the device; the bottleneck shifts from bandwidth to *decoded-object lifetime*. Tile pyramids and spatial indexing are standard in Web mapping, but most implementations decode complete tiles or full layers and rely on browser garbage collection, which performs poorly when large nested arrays are allocated repeatedly during interactive zooming.

### 2.2 Line generalization and cartographic smoothness

Map generalization distinguishes geometric simplification, smoothing, and topological conflict resolution (Weibel & Dutton, 1999; Mackaness, Ruas, & Sarjakoski, 2007). Recent work addresses automated generalization of contour clusters at multiple scales (Wang et al., 2024) and weighted median filtering for terrain and contour generalization (Brown, 2024). The Douglas–Peucker algorithm (Douglas & Peucker, 1973) remains the baseline for vertex reduction, and Chaikin's corner-cutting subdivision (Chaikin, 1974) is a standard curve-smoothing operator. Applying full Chaikin subdivision doubles the vertex count per pass (fourfold after two passes), which is prohibitive under a mobile vertex budget. Our angle-gated variant applies subdivision only where the turning angle exceeds a threshold, motivated by the observation that contour artefacts from stride-sampled sources are localized at sharp corners rather than distributed uniformly along the line. Because each polyline is treated independently, the operator cannot introduce new intersections *between* contours; it only attenuates intra-line angular artefacts. Topological correctness is preserved by construction, while full cartographic generalization of dense mountain contours would require area- and relief-aware operators beyond the scope of this paper.

### 2.3 Offline and mobile cartography

Ubiquitous and mobile cartography has long emphasized adaptation to device capabilities and context of use (Kraak & Ormeling, 2020; Slocum, McMaster, Kessler, & Howard, 2009). Practical offline map systems typically pre-render raster tiles or restrict themselves to coarse zoom levels. Our approach keeps vector contours as the primary representation at all scales, switching between a nationally generalized overview and 4° fine tiles rendered through WebGL with a Canvas fallback. OpenStreetMap-derived routing (Haklay & Weber, 2008; Luxen & Vetter, 2011) provides multiple route alternatives as an online service, while elevation is sampled from locally stored DEM grids derived from public elevation products (Farr et al., 2007).

---

## 3. Data and System Architecture

### 3.1 Study area and datasets

The primary study area is mainland China, characterized by extreme relief gradients—from coastal plains to the Qinghai–Tibet Plateau and the Hengduan Mountains, where elevation exceeds 7,000 m within a few tens of kilometres. All elevation products are derived from the publicly accessible AWS Terrain Tiles (Terrarium) archive (`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`; elevation in metres = $R \cdot 256 + G + B/256 - 32768$), using the preprocessing scripts released with this work. Four offline data layers are precomputed and shipped with the application. `[Table 1 near here]`

**Important scaling caveat.** Contours are generated with a 20-m *display interval* by marching squares over a ~65-m DEM grid (Terrarium z11; approximately 76 m per pixel at the equator and ~66 m at 30°N). The 20-m interval therefore represents vertical interpolation of a coarser elevation field rather than independent 20-m elevation measurement; its effective vertical accuracy is evaluated in Section 5.5 (10.37 m MAE against independent ASTER GDEM 30 m; P95 absolute error 30.10 m). Accordingly, we make no survey-grade claim for individual 20-m contour lines, and lower zoom levels display coarser intervals (500–800 m) appropriate to screen resolution.

Because contours and DEM grids are generated from the same Terrarium elevation source, they are mutually consistent (Table 1); online basemap overlays use GCJ-02, with coordinate transformation moved into the GPU vertex shader in the WebGL path so that the GPU performs no per-vertex trigonometric conversion on the CPU. A separate global extension renders a spherical globe with ocean bathymetric contours and tiles at z0–z8; it is treated here as a qualitative generalization demonstration rather than a benchmarked primary study area.

### 3.2 Runtime architecture

The application is a single-page Web application with no CDN dependencies. It executes in three packaging targets: (i) a browser/PWA with a Service Worker providing network-first caching; (ii) an Electron desktop build that relocates `userData` to a portable directory so that no application data are written to the system drive; and (iii) an Android APK built with Capacitor, where `androidScheme: https` permits `fetch` of bundled assets, with a `<script>`/base64 fallback for `file://` execution. Rendering uses WebGL when available and degrades to Leaflet Canvas otherwise; adaptive smoothing passes are set to two for WebGL and one for Canvas. In the WebGL path, WGS84→GCJ-02 conversion occurs in the vertex shader; in the Canvas fallback path, the same conversion is performed on the CPU during vertex preparation, which is one reason the mobile Canvas profile uses fewer smoothing passes. A Web Worker decodes DEM tiles off the main thread and transfers an `Int16Array` via structured cloning with buffer transfer, preventing elevation queries from blocking rendering.

---

## 4. Methods

### 4.1 Compact encoding

Let a contour dataset be a set of levels $\mathcal{L} = \{l_i\}$; each level $l_i$ contains polylines $P_{i,j} = \langle p_1, \dots, p_n \rangle$ with $p_k = (\lambda_k, \phi_k)$ in degrees, scaled by $10^4$ to integer coordinates $(\hat{x}_k, \hat{y}_k)$. For each polyline we store its first point as an absolute zigzag-encoded integer pair and subsequent points as zigzag-encoded deltas:

$$
\Delta_k = \hat{x}_k - \hat{x}_{k-1}, \qquad \nabla_k = \hat{y}_k - \hat{y}_{k-1}, \qquad k = 2,\dots,n . \tag{1}
$$

Zigzag mapping $z(d) = (d \ll 1) \oplus -(d \ \&\ 1)$ maps signed increments to small unsigned integers, encoded as base-128 varints and wrapped in base64. For DEM grids, a planar-prediction residual further reduces entropy:

$$
\hat{e}_{p} = d_p + \hat{e}_{p-1} + \hat{e}_{p-w} - \hat{e}_{p-w-1}, \tag{2}
$$

where $w$ is the grid width and $d_p$ is the zigzag-decoded residual at cell $p$. Both encodings are decoded by a single-pass varint reader with no intermediate string allocation.

### 4.2 Viewport-clipped single-pass decoding

Let the viewport bounding box inflated by a buffer be $B = [w, s, e, n]$ (west, south, east, north). Define the clipped representation of a level as the union of maximal consecutive inside-vertex runs:

$$
\mathcal{D}_B(l_i) = \bigcup_{j} \mathrm{seg}\{\,p \in P_{i,j} : p \in B\,\}, \tag{3}
$$

where $\mathrm{seg}(\cdot)$ emits each maximal run of at least two retained vertices as a sub-polyline, and outside runs are discarded before heap allocation. Unlike geometric line clipping, Equation (3) computes no intersection with the boundary of $B$; the resulting truncation at a tile edge is therefore bounded by at most one sampling step along the source polyline, which is negligible relative to the 60–305 m source vertex spacing. Algorithm 1 implements this in one pass over the varint stream.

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

The critical property is that coordinate deltas are always consumed (line 6) even when the point is not emitted (line 7), so stride sampling $\sigma$ preserves stream alignment. Note that line 4 always retains the first vertex when inside $B$, whereas line 7 retains subsequent vertices with $p \equiv 0 \pmod{\sigma}$; for $\sigma = 2$ this makes the first retained interval one source step rather than two, affecting at most one point per emitted sub-polyline. Setting $\sigma = 2$ on memory-constrained devices halves the number of retained vertices without re-encoding the source; its geometric cost is quantified in Section 5.6.

### 4.3 Progressive level-budgeted decoding

Decoding an entire tile synchronously blocks the main thread for several seconds in dense mountain terrain. We therefore decode at most $B_{\mathrm{lvl}}$ levels per animation frame, where $B_{\mathrm{lvl}} = 8$ on desktop and $B_{\mathrm{lvl}} = 24$ in the low-memory profile (justified because $\sigma = 2$ halves per-level cost). Levels are selected by the current LOD interval (Section 4.4); levels not required by the current interval are never decoded and any previously decoded instances of them are released. A `decodePending` flag prevents the render pipeline from locking the tile as complete until all required levels have been decoded.

### 4.4 Scale-dependent LOD and quantized simplification

We define two interval functions over zoom $z$:

$$
I_{\mathrm{ov}}(z) = \begin{cases}500\ \mathrm{m}, & z < 8\\ 800\ \mathrm{m}, & z \ge 8\end{cases}
\qquad
I_{\mathrm{fine}}(z) = \begin{cases}0\ (\text{overview}), & z < 9\\ 50\ \mathrm{m}, & z = 9\\ 20\ \mathrm{m}, & z \ge 10.\end{cases} \tag{4}
$$

Coarsening $I_{\mathrm{ov}}$ at $z \ge 8$ is essential in high-relief areas: at an 800-m interval the Hengduan Mountains require roughly 24 displayed levels rather than 107, preventing the "tangled lines" phenomenon caused by packing dozens of dense polylines into a single screen.

For geometric simplification, the quantization $\hat{z} = \mathrm{round}(z)$ and pixel-derived tolerance

$$
\tau(\hat{z}) = \max\!\left(10^{-5},\ \frac{360}{256 \cdot 2^{\hat{z}}} \cdot c(\hat{z})\right), \quad
c(\hat{z}) = \begin{cases}1.4, & \hat{z} < 9\\ 0.8, & \hat{z} \ge 9\end{cases} \tag{5}
$$

ensure that a mouse-wheel step does not generate a new tolerance key and trigger a full re-decimation pass. Douglas–Peucker is applied with a latitude correction $k_x = \max(0.2, \cos \bar{\phi})$ to avoid over-simplification at high latitudes; perpendicular distance is measured in $(k_x \lambda, \phi)$ coordinates. Because $\tau$ is derived from equatorial degrees while DP distance uses $k_x$-scaled longitude, the effective screen-space tolerance is latitude-dependent and somewhat conservative at high latitudes; we did not attempt a per-latitude analytic correction. Decimated variants are cached per tolerance key with a bounded cardinality of two (approximately $\pm 1$ zoom level).

### 4.5 Adaptive corner-cutting smoothing

Stride-decimated source polylines contain sharp angular artefacts that distance-based simplification cannot eliminate. For a vertex $a_i$ with predecessor $a_{i-1}$ and successor $a_{i+1}$, let $\theta_i$ be the angle between the incoming vector $\overrightarrow{a_{i-1}a_i}$ and the outgoing vector $\overrightarrow{a_i a_{i+1}}$. We apply Chaikin corner cutting to segment $\overrightarrow{a_i a_{i+1}}$ only when $\theta_i > 24^\circ$ (equivalently $\cos\theta_i < 0.913$), replacing it with two points at parameters $1/4$ and $3/4$:

$$
q_{2i} = \tfrac{3}{4}a_i + \tfrac{1}{4}a_{i+1}, \qquad
q_{2i+1} = \tfrac{1}{4}a_i + \tfrac{3}{4}a_{i+1}. \tag{6}
$$

Endpoints are treated conservatively. Unaffected near-collinear segments remain straight, so the vertex count grows by far less than the $2^p$ factor of full Chaikin subdivision ($p$ passes), and the original line trajectory is preserved. Because the operator is applied independently to each polyline, it cannot create inter-contour intersections; it is a targeted intra-line smoothness correction rather than a full topological generalization. Passes are set to $p=2$ under WebGL and $p=1$ under Canvas on mobile devices.

### 4.6 Bounded caches and low-memory payload release

Six distinct decoded object pools are bounded to prevent monotonic heap growth under repeated zoom (Table 2). These bounds apply to *decoded* objects; encoded base64 payloads retained on desktop remain archive-proportional and are counted explicitly in Section 4.9.

In addition, when the LOD interval changes, decoded level entries inconsistent with the new interval are proactively nulled while their encoded base64 strings remain available for re-decoding (~30 ms per level). On devices detected as low-memory—defined by `jsHeapSizeLimit < 1.5 GB` or a touch screen with minimum dimension < 900 px, plus a `?lowmem=1` test hook—the encoded base64 payloads are released **only after** all required levels have been decoded (`decodePending = false`), and a subsequent viewport move outside the previous decode box triggers a forced reload of that tile. Releasing mid-progression was found in earlier builds to drop levels permanently; gating release on completion avoids this failure mode. Desktop builds retain base64 payloads because frequent WebGL panning makes in-place re-decoding cheaper than reload-induced allocation spikes.

A second accumulation path concerns auxiliary DEM and navigation-mask tiles used for elevation queries, roadbook profiles, and terrain-label statistics. Each 4° DEM tile is a 6144 × 6400 grid; storing it as `Int32Array` allocated ~157 MB per tile, and computing label statistics over a 3 × 3 tile neighbourhood caused `NAV_DEM` to grow without eviction. We therefore quantize decoded elevations to `Int16Array` (global elevations lie within ±32,767 m; verified identical to `Int32Array` at all 500 accuracy samples), halving residency to ~78 MB, and enforce LRU caps of 4 tiles on desktop and 2 on low-memory devices for both caches. The Web Worker slices the base64 payload instead of parsing the full ~126 MB JSON object, lowering transient decode peaks without changing decoded values.

### 4.7 Two-tier offline elevation query

Point elevation is obtained by bilinear interpolation over the nearest local DEM tile:

$$
\hat{h}(\lambda,\phi) = (1-t_x)(1-t_y)e_{i,j} + t_x(1-t_y)e_{i,j+1} + (1-t_x)t_y e_{i+1,j} + t_x t_y e_{i+1,j+1}, \tag{7}
$$

where $t_x, t_y \in [0,1]$ are fractional grid offsets. When no DEM tile covers the query (notably in the lightweight APK that ships only nine Nanjing tiles), the system falls back to a 0.05° national coarse grid and **explicitly labels** the result as approximate (`≈ coarse`), returning `null` over sea. Precision stratification is therefore communicated to the user rather than silently conflated.

### 4.8 Routing, elevation profile, and coordinate compliance

Point-to-point routing calls public OSRM servers with `alternatives=3`, returning one primary and up to two alternative WGS84 routes; an online Gaode (Amap) URI is offered for turn-by-turn navigation within China using GCJ-02. **Both services require network connectivity; in fully offline mode the application provides contour rendering, elevation querying, and route elevation profiling of previously stored routes, but cannot compute new point-to-point routes.** Route elevation profiles are sampled from the same DEM pipeline, and the 1400×950 roadbook profile canvas plots cumulative elevation gain/loss. WGS84→GCJ-02 conversion is executed in the WebGL shader on the GPU path and on the CPU in the Canvas fallback path. All research figures in this paper show method schematics and local experimental windows without administrative boundaries; public release of a national map product in China would require the applicable map-compilation review and source attribution.

### 4.9 Memory complexity

Let $V_B$ denote the number of source vertices inside the buffered viewport $B$, $L$ the number of decoded levels retained, $K_{\mathrm{fine}}$ the number of resident fine tiles, $N_{\mathrm{dem}} = 6144 \times 6400$ the cells per 4° DEM tile, and $\sigma$ the stride factor. Under eager decoding, peak decoded memory is $O(V_{\mathrm{total}})$, where $V_{\mathrm{total}}$ is the full archive (millions of vertices per tile). Under Algorithm 1 with bounded caches, the resident *decoded* vertex and grid memory is bounded by

$$
M_{\mathrm{dec}} = O\!\left( \min(K_{\mathrm{ov}}, L)\cdot \frac{|V_B|}{\sigma}
    + K_{\mathrm{fine}}\cdot \frac{|V_{B,\mathrm{tile}}|}{\sigma}
    + K_{\mathrm{dem}}\cdot N_{\mathrm{dem}} \right), \tag{8}
$$

where $|V_{B,\mathrm{tile}}|$ is the clipped visible subset of a fine tile rather than the whole tile. On memory-constrained devices, encoded payloads are released after completion, so total resident memory is bounded by Equation (8); on desktop, retained base64 payloads add an archive-proportional term $O(|A_{\mathrm{loaded}}|)$ (~5.2 GB for the complete fine-tile archive). Crucially, $M_{\mathrm{dec}}$ is independent of archive size and depends on viewport area and cache cardinality, which is the structural reason repeated zooming no longer accumulates decoded heap.

---

## 5. Results

### 5.1 Developmental telemetry: memory and frame time

The following values are **developmental telemetry** recorded by the instrumented prototype during iterative optimization (v33→v34), not controlled cross-tool benchmarks. They demonstrate the effect of the proposed mechanisms; controlled benchmarks are reported in Sections 5.5–5.8. `[Table 3 near here]`

A controlled A/B comparison of smoothing passes (0, 1, 2) confirmed that angle-gated Chaikin removes stride-induced sharp-corner artefacts without introducing cross-line intersections; quantitative vertex-reduction, geometric-deviation, and intersection-count results are reported in Section 5.6. Figure 8 shows the resulting cartographic appearance of the Hengduan Mountains at $z = 8$ under the 800-m overview interval, with transparent elevation tinting and terrain labels annotated with mean elevation.

### 5.2 Elevation query and functional verification

In the lightweight build lacking local DEM tiles outside Nanjing, the coarse-grid fallback returned 3,549 m at a Gansu sample, 3,669 m at a Sichuan sample, and 1,160 m near Chengdu, and `null` over sea; all coarse results were flagged `≈ coarse`. Functional checklists passed 8/8 on mobile and 6/6 on desktop, covering offline launch, coordinate modes, contour rendering, elevation measurement, route alternatives, roadbook profile, and Gaode handoff. APK signature, zipalign, and certificate consistency were verified. These 163–208 MB mobile heap readings were obtained on the **lightweight APK containing only nine Nanjing fine tiles** during development; they are not a full-archive mobile benchmark (Section 5.8).

### 5.3 Global extension

The auxiliary global view renders a spherical globe with a 4096×4096 texture and ocean bathymetric contours from a z0–z8 tile pyramid (87,381 tiles), with 286 place labels, OSRM hiking routing, and Gaode URI handoff within China. It is a qualitative demonstration that the encoding and tile-pyramid organisation extend to planetary scale; no performance or accuracy claims are made for it here.

### 5.4 Controlled evaluation setup

All controlled experiments use exact Python ports of the shipped codecs (`decode_lib.py`, cross-checked sample-by-sample against `dem-worker.js` in Node.js) and reproducible scripts released in the repository's `experiments/` directory. Five evaluations were conducted: (i) vertical accuracy against two reference DEMs, one related (SRTM 30 m) and one independent (ASTER GDEM 30 m); (ii) contour geometry fidelity against reference contours from the same source grid; (iii) an external-tool baseline using standard Leaflet Canvas with eager full-level decoding on the same national overview and zoom schedule; (iv) repeated fixed-schedule memory and frame-time benchmarks for the desktop default and low-memory profiles; and (v) single-mechanism ablation, plus a low-memory regression check (`exp5_lowmem_smoke.mjs`). QGIS was not installed in the evaluation environment; the Leaflet Canvas baseline is therefore used as the external comparison on identical hardware and data.

### 5.5 Vertical accuracy: related and independent references

Five hundred points were sampled with a fixed seed (20261226), 100 each from five terrain classes—plain (115–118.5°E, 34–37.5°N), hill (112–116°E, 25–28.5°N), plateau (88–93°E, 30–33°N), high mountain (98–100.5°E, 27–30°N), and basin (104–107°E, 29.5–32°N). All five boxes are inland; no coastal box was used. Reference elevations were obtained from the public OpenTopoData services `srtm30m` and `aster30m` (ASTER GDEM 30 m; Abrams et al., 2020). All 500 queries returned non-null values on both services, so no water-mask exclusion was needed. Both product tiers were then evaluated by exact ports of `elevAt` (fine DEM) and `tintElevAt` (coarse fallback). `[Table 4 near here]`

Because the product archive derives from AWS Terrarium, which itself compiles SRTM and other public elevation sources, the SRTM comparison quantifies product-versus-reference consistency and resampling error rather than absolute ground truth. The ASTER GDEM comparison is more independent: ASTER derives from optical stereo correlation rather than SRTM radar (Abrams et al., 2020), although both are public global compilations and neither is survey-grade GNSS. The two references themselves disagree with MAE 7.50 m and RMSE 9.76 m across the same 500 points, providing a scale for the irreducible reference ambiguity.

Against ASTER GDEM 30 m, the fine DEM tier attains MAE **10.37 m** (bootstrap 95% CI [9.48, 11.27]; RMSE 14.44 m; P95 30.10 m; bias +2.19 m), while the explicitly labelled 0.05° coarse fallback attains MAE 112.87 m (CI [97.49, 129.31]). Against SRTM 30 m, the corresponding figures are 7.40 m (CI [6.61, 8.22]) and 111.74 m. A paired comparison of absolute errors confirms that the fine tier is more accurate than the fallback under both references (SRTM: mean difference −104.33 m, $z = -12.90$, $p \approx 4.6 \times 10^{-38}$, normal approximation). Terrain stratification is pronounced: against ASTER, fine-tier MAE rises from 6.24 m on plains to 16.43 m in high mountains, whereas coarse-tier MAE rises from 20.97 m to 327.67 m. This justifies the explicit `≈ coarse` label: the fallback provides national coverage without silently presenting 5-km-grid values as survey-grade elevations. It also bounds the interpretation of the 20-m display interval: with 10.37 m MAE and 30.10 m P95 error, individual 20-m contour lines are interpolated terrain approximations, not measurements accurate to 20 m.

### 5.6 Contour geometry fidelity

Two 0.4° × 0.4° windows—Hengduan Mountains (99.0–99.4°E, 28.0–28.4°N; 3,200 m level) and Nanjing (118.6–119.0°E, 32.0–32.4°N; 100 m level)—were evaluated against reference contours generated by marching squares on the same AWS Terrarium $z=9$ grid with the identical isolated-spike filter used by `tools/regen_fine_v2.py`. Product contours were decoded from the shipped 4° fine tiles and processed by exact `chaikinLine` and `decimateLine` ports. Both point sets were resampled at 60 m in a shared local metric frame and restricted to the same window; bidirectional nearest-neighbour distance provides a sampled upper bound on the Hausdorff distance within the 60 m sampling interval. This experiment measures **pipeline fidelity to the same source grid**, not absolute geometric accuracy against ground truth. `[Table 5 near here]`

The shipped configuration (Table 5; $\sigma=2$, $p=2$, DP at $z=10$ tolerance) reduces vertices by 4.32× (Hengduan) and 2.94× (Nanjing) relative to the unsimplified reference, with mean nearest-neighbour deviation 55.5 m and 55.8 m—below one-fifth of the 305 m source grid spacing. Stride sampling $\sigma=2$ adds 15.3 m and 16.0 m of mean deviation relative to $\sigma=1$ at the same $p=2$ setting. Zero proper intra-level segment intersections were detected in both windows at the shipped configuration; this claim is limited to the two 0.4° × 0.4° windows and the two evaluated contour levels. Maximum deviations are substantially larger than the mean (402.5 m in Hengduan and 236.7 m in Nanjing), reflecting localized displacement where steep terrain and simplification interact. Two DP-only variants ($p=0$) in the flat Nanjing window exhibited 5,012.1 m and 5,026.8 m single-point Hausdorff outliers caused by over-simplification of one edge segment; angle-gated smoothing ($p\ge 1$) eliminated these outliers, reducing Hausdorff to 222.8–236.7 m. Configurations with Chaikin without DP show vertex ratios below 1.0× (vertex expansion up to 2.56×), which is the expected cost of subdivision and is reported explicitly in Table 5 rather than hidden.

### 5.7 External-tool baseline and repeated memory benchmark

A conventional baseline was implemented in Leaflet 1.x with its Canvas renderer: it loads the same 65 MB national overview, decodes complete levels eagerly (no viewport clipping, no DP, no smoothing, no level budget, no bounded cache), and draws every polyline with `L.polyline`. It uses the same LOD intervals and the same 340-step zoom schedule ($z4 \rightarrow z12 \rightarrow z4$, 17 steps per round, 120 ms dwell, explicit `gc()` at each round boundary) in headless Edge on Windows (1280 × 800, `--enable-precise-memory-info`) over the Hengduan Mountains viewport (28.8°N, 99.5°E). The baseline does not implement fine-tile loading, so at $z \ge 9$ it draws fewer vertices than the proposed system—a conservative bias in the baseline's favour on memory.

The Leaflet baseline attains TTFC 29.4 s, median step 1,354 ms, P95 step 2,102 ms, 359 long tasks (≥50 ms), peak heap 1,612 MB, and post-GC heap stable at 467–479 MB. On the same schedule, the proposed framework attains TTFC 22.0 ± 9.6 s and median step 307.8 ± 52.1 (4.40× faster than the baseline), while additionally loading fine tiles and DEM. Its transient peak heap (2,977 ± 127) and final post-GC heap (1,355 ± 266) are **higher** than the baseline's; this is an honest trade-off of WebGL buffer allocation and auxiliary DEM residency for a 5× reduction in per-step latency and finer high-zoom detail. `[Table 6 near here]`

For statistical reliability, the proposed framework was then run five independent times with fresh page loads. Peak heap was 2,977.4 ± 126.6 MB (mean ± SD), final post-GC heap 1,354.6 ± 265.5 MB, median step time 307.8 ± 52.1 ms, and TTFC 22.0 ± 9.6 ms. Mann–Kendall trend tests on the per-round post-GC series yielded a residual increasing post-GC trend (Mann–Kendall z = 2.01–4.54 in 5/5 runs). Previously, an unbounded Int32 DEM cache on this schedule produced peak heap 4,949 MB and post-GC heap growing monotonically from 210 MB to 3,861 MB (Figure 7); Int16 quantization plus bounded DEM/mask LRU reduced final post-GC heap from 3,861 MB to 1,354.6 ± 265.5 MB, but five independent runs still show a statistically significant increasing within-session trend (Mann–Kendall z = 2.01–4.54), so growth is mitigated rather than eliminated. A low-memory profile (`?lowmem=1`, simulating mobile-like bounds inside desktop Edge) produced peak heap 2,012.0 ± 89.6 MB, final post-GC 673.8 ± 217.9 MB, median step 329.0 ± 66.6 ms, and TTFC 13.5 ± 2.9 s, with a significant increasing post-GC trend in 3 of 5 runs (z = 2.56–2.95); this is a desktop simulation, not a real-device long-run measurement.

### 5.8 Single-mechanism ablation

To isolate each mechanism under identical conditions, a 10-round (170-step) ablation disabled one mechanism at a time by a single documented source substitution applied in memory by the test server (Table 7). `[Table 7 near here]`

Viewport clipping is the dominant guard against peak allocation and latency (disabling it adds 914 MB peak and 2.34× median step time), whereas bounding the auxiliary DEM cache is the dominant guard against residual accumulation (2,146 MB higher post-GC heap when removed). The remaining mechanisms trade small latency changes for bounds: $\sigma=2$ cuts median step time by 2.49×, the progressive budget avoids 2,156 ms P95 spikes, and removing the overview LRU nearly doubles final post-GC heap (2,289 vs. 1,078 MB).

---

## 6. Discussion

The central design insight is that interactive offline contour rendering is bounded by *decoded-object lifetime*, not by storage or transfer volume. Viewport clipping during decoding changes the asymptotic decoded-memory dependency from the archive size to the visible area; bounded caches then prevent residual accumulation when users repeatedly traverse the same zoom range. The measured v33→v34 reduction in resident overview vertices—from approximately 1.53 million to 13,000—is consistent with this analysis and is achieved without simplifying the underlying source data. The controlled benchmark additionally revealed a second accumulation path outside the contour pipeline: auxiliary DEM tiles preloaded for terrain-label statistics. Bounding that cache and halving its per-tile footprint through Int16 quantization were necessary to make heap usage stationary under repeated zooming, indicating that *every* decoded object pool in an offline GIS must be bounded—and that residual pools still warrant identification.

The external Leaflet comparison qualifies the contribution. The proposed framework is roughly five times faster per zoom step and reaches the first contour sooner, while delivering fine tiles and DEM that the baseline does not; however, its peak and post-GC heap are higher than the baseline's. The contribution is therefore a latency- and detail-oriented engineering trade-off backed by bounded decoded memory, not a universal memory reduction over every alternative renderer. Likewise, independent ASTER GDEM validation (MAE 10.37 m) confirms that the product DEM is accurate to roughly one-third of a source pixel, but it also shows that a 20-m display interval over a ~65-m DEM should not be interpreted as survey-grade contour accuracy.

Several further trade-offs deserve explicit discussion. First, stride sampling $\sigma = 2$ and mobile Canvas smoothing with $p = 1$ are deliberate visual-fidelity concessions on constrained devices; Section 5.6 quantifies their cost at 15.3–16.0 m additional mean geometric deviation relative to $\sigma = 1$, well below the 305 m source grid spacing. Second, releasing base64 payloads on low-memory devices converts a memory problem into a reload cost when the viewport moves outside the previous decode box; this is acceptable for panning within a tile but may cause a visible stall on long jumps. Third, treating each polyline independently guarantees the absence of *new* inter-contour crossings within the evaluated windows but does not perform full cartographic generalization; in extremely steep terrain, label and line density remain a visual challenge that would require relief-aware displacement (Mackaness et al., 2007). Fourth, the coarse-grid fallback trades vertical precision for national coverage: MAE against ASTER increases from 10.37 m to 112.87 m overall and from 16.43 m to 327.67 m in high mountains, so explicit `≈ coarse` labelling is essential. Fifth, offline capability does not extend to routing: OSRM and Gaode handoff require connectivity, and an offline-only deployment must either pre-store routes or omit that feature.

Several limitations frame interpretation. Neither SRTM 30 m nor ASTER GDEM 30 m is survey-grade ground truth; validation against GNSS or airborne LiDAR remains future work. The 20-round memory benchmark was executed on a single desktop browser engine and viewport; low-memory behaviour was simulated with `?lowmem=1` on desktop rather than measured on a real Android device over the same long schedule, and the 163–208 MB mobile figures come from the lightweight nine-tile APK. No formal cartographic readability or user study was conducted, so visual quality is illustrated rather than evaluated. The global spherical extension is a qualitative demonstration without quantitative benchmarks. Finally, no cross-tool comparison against QGIS was possible because it was unavailable; Leaflet Canvas provides an external baseline on identical data and hardware, but comparisons with dedicated GIS desktop engines and GPU terrain libraries remain needed.

To support reproducibility, the v35 implementation is released as open source at https://github.com/cx8080/offline-contour-atlas under the MIT licence, with the codecs, instrumentation hooks, all experiment scripts, and raw result JSON files documented in the repository.

---

## 7. Conclusion

We presented an offline-first, multi-resolution contour rendering and elevation-query framework for mobile and desktop GIS. By combining single-pass viewport-clipped varint decoding, progressive level-budgeted decoding, scale-quantized simplification, angle-gated corner-cutting smoothing, and strictly bounded caches over contours, DEM, and navigation masks, the framework sustains interactive zooming over a national 20-m-interval contour archive while substantially slowing, though not eliminating, heap accumulation derived from a ~65-m public DEM. Controlled evaluation establishes 10.37 m MAE against independent ASTER GDEM 30 m (7.40 m against SRTM 30 m), 2.94–4.32× contour vertex reduction at 55.5–55.8 m mean geometric deviation with zero intra-level intersections in two test windows, and a 4.4× median step-time improvement over a standard Leaflet Canvas eager-decoding baseline, at the cost of higher transient peak heap and a residual increasing post-GC trend. The 20-m contour interval is an interpolated display resolution bounded by ~10 m vertical MAE, and routing remains an optional online service. These boundaries make the framework a practical, reproducible route to network-independent topographic visualisation and elevation query on commodity hardware.

---

## Declarations

**Data availability:** Source code, data-generation scripts, experiment scripts, result JSON files, and manuscript are available at https://github.com/cx8080/offline-contour-atlas (MIT licence, build v35). Elevation data derive from the public AWS Terrain Tiles (Terrarium) archive; precomputed contour and DEM tile archives can be regenerated with the supplied scripts or obtained from the author upon reasonable request.

**Funding:** This research received no specific grant from any funding agency in the public, commercial, or not-for-profit sectors.

**Conflict of interest:** The author declares no conflicts of interest.

**ORCID iD:** CHEN Xuan, https://orcid.org/0009-0003-3409-1764

---

## References (APA 7th edition)

Abrams, M., Crippen, R., & Fujisada, H. (2020). ASTER Global Digital Elevation Model (GDEM) and ASTER Global Water Body Dataset (ASTWBD). *Remote Sensing, 12*, 1156. https://doi.org/10.3390/rs12071156

Bertolotto, M., & Egenhofer, M. (2001). Progressive transmission of vector map data over the World Wide Web. *GeoInformatica, 5*, 345–373. https://doi.org/10.1023/A:1012745819426

Brown, L. (2024). Weighted median filtering for terrain and contour generalization. *Proceedings of the ICA, 6*, 1–4. https://doi.org/10.5194/ica-proc-6-4-2024

Chaikin, G. M. (1974). An algorithm for high-speed curve generation. *Computer Graphics and Image Processing, 3*, 346–349. https://doi.org/10.1016/0146-664X(74)90028-8

Douglas, D. H., & Peucker, T. K. (1973). Algorithms for the reduction of the number of points required to represent a digitized line or its caricature. *Cartographica, 10*, 112–122. https://doi.org/10.3138/FM57-6770-U75U-7727

Farr, T. G., Rosen, P. A., Caro, E., Crippen, R., Duren, R., Hensley, S., Kobrick, M., Paller, M., Rodriguez, E., Roth, L., Seal, D., Shaffer, S., Shimada, J., Umland, J., Werner, M., Oskin, M., Burbank, D., & Alsdorf, D. (2007). The Shuttle Radar Topography Mission. *Reviews of Geophysics, 45*, RG2004. https://doi.org/10.1029/2005RG000183

Goodchild, M. F. (1992). Geographical information science. *International Journal of Geographical Information Systems, 6*, 31–45. https://doi.org/10.1080/02693799208901893

Haklay, M., & Weber, P. (2008). OpenStreetMap: User-generated street maps. *IEEE Pervasive Computing, 7*, 12–18. https://doi.org/10.1109/MPRV.2008.80

Kraak, M.-J., & Ormeling, F. (2020). *Cartography: Visualization of Spatial Data* (3rd ed.). CRC Press.

Luxen, D., & Vetter, C. (2011). Real-time routing with OpenStreetMap data. In *Proceedings of the 19th ACM SIGSPATIAL International Conference on Advances in Geographic Information Systems (GIS '11)* (pp. 513–516). ACM. https://doi.org/10.1145/2093973.2094062

Mackaness, W. A., Ruas, A., & Sarjakoski, T. L. (Eds.). (2007). *Generalisation of Geographic Information: Cartographic Modelling and Applications*. Elsevier.

Slocum, T. A., McMaster, R. B., Kessler, F. C., & Howard, H. H. (2009). *Thematic Cartography and Geovisualization* (3rd ed.). Pearson.

van Oosterom, P. (1993). The reactive-tree: A storage structure for a seamless, scale-independent geographic database. *ITC Journal, 1993*(4), 313–319.

Wallner, A. G., Piechl, T., Paulus, G., & Anders, K.-H. (2022). Open source vector tile creation for spatial data infrastructure applications. *AGILE: GIScience Series, 3*, 1–7. https://doi.org/10.5194/agile-giss-3-67-2022

Wang, G., & Chen, J. (2022). A vector data model for efficiently rendering large vector maps on global 3D terrain surfaces. *ISPRS International Journal of Geo-Information, 11*, 234. https://doi.org/10.3390/ijgi11040234

Wang, R., Yan, H., Jin, J., & Gao, X. (2024). Automated generalization of contour cluster considering multi-scale structural similarity relations. *Transactions in GIS, 28*, 2244–2261. https://doi.org/10.1111/tgis.13232

Weibel, R., & Dutton, G. (1999). Generalising spatial data and dealing with multiple representations. In P. A. Longley, M. F. Goodchild, D. J. Maguire, & D. W. Rhind (Eds.), *Geographic Information Systems: Principles and Techniques* (pp. 125–155). Longman.

Yang, B., Purves, R. S., & Weibel, R. (2007). Efficient transmission of vector data over the Internet. *International Journal of Geographical Information Science, 21*, 215–237. https://doi.org/10.1080/13658810600894281

Zhang, D., & Deng, J. (2023). Progressive dynamic registration method for tile maps based on optimum multi-features. *Applied Sciences, 13*, 4282. https://doi.org/10.3390/app13074282

Zheng, S., Zhou, L., Zhong, Y., & Lv, G. (2025). Organizing, transmitting, and accessing vector data in DGGS based on progressive tile structure. *Transactions in GIS, 29*, e13302. https://doi.org/10.1111/tgis.13302

---

## Tables

**Table 1. Offline data layers, resolutions, and storage footprints (build v35).**

| Layer | Content | Resolution / interval | Footprint |
|---|---|---|---|
| National overview | 20-m-interval contours, stride-decimated for low zoom | 500 m / 800 m level selection at z < 9 | 65 MB (single file) |
| Fine tiles | 20-m-interval contours, 4°×4° grid, WGS84 | 50 m at z = 9; 20 m at z ≥ 10 | 166 tiles, 5.2 GB |
| DEM tiles | Elevation grid, planar-predicted varint | ≈65 m grid (z11); 54 MB raw tile, ~4×10⁶ cells | 8.4 GB |
| Tint grid | National coarse elevation raster | 0.05° (~5 km) | 2.2 MB |

**Table 2. Bounded decoded-object pools and eviction policies.**

| Cache | Bound | Eviction policy |
|---|---|---|
| Decoded overview levels | $K_{\mathrm{ov}} = 8$ | FIFO insertion order (approximate LRU) |
| Decimated overview variants | 2 tolerance keys | FIFO |
| Resident fine tiles | $K_{\mathrm{fine}} = 2$ | Off-viewport first, then LRU; only decoded arrays released |
| Fine-tile level tolerances | 2 keys | FIFO |
| Decoded DEM tiles (`Int16Array`) | 4 desktop / 2 low-memory | FIFO insertion order (approximate LRU) |
| Decoded navigation-mask tiles | 4 desktop / 2 low-memory | FIFO insertion order (approximate LRU) |

**Table 3. Developmental telemetry (v33 vs. v34), explicitly separated from controlled benchmarks.**

| Metric | v33 (before) | v34 (after) | Mechanism |
|---|---|---|---|
| Resident national overview vertices | ≈1.53 million | ≈13,000 | Viewport-clipped decoding + bounded level cache |
| Peak mobile heap (lightweight APK, 9 tiles) | 666 MB | 163–208 MB | $\sigma=2$ sampling + base64 release + LRU bounds |
| Hengduan Mountains z8 displayed levels | 107 | 24 | $I_{\mathrm{ov}}(z)=800$ m at $z\ge8$ |
| Hengduan Mountains z8 vertices | 1.21 million | 250,000 | Interval coarsening + tolerance ×2 |
| Worst-case frame (combined stress) | 2.76 s | ≈1.0 s (steady 300–600 ms) | 8 levels/frame budget + DP cache quantization |

*Note:* Desktop full-build peak heap under the controlled 20-round schedule is reported in Section 5.7 rather than here, because v34's retained base64 payloads trade a higher transient peak (2.44–2.96 GB in two early runs) for lower step latency; see Section 6 for the interpretation.

**Table 4. Vertical error versus SRTM 30 m and independent ASTER GDEM 30 m ($N = 500$, bootstrap 95% CIs from 10,000 resamples).**

| Tier / reference | MAE (m) | 95% CI (m) | RMSE (m) | P95 abs. error (m) | Bias (m) | Max abs. error (m) |
|---|---:|---:|---:|---:|---:|---:|
| Fine DEM vs ASTER GDEM (independent) | **10.37** | [9.48, 11.27] | **14.44** | **30.10** | +2.19 | 82.58 |
| Fine DEM vs SRTM (related source) | 7.40 | [6.61, 8.22] | 11.69 | 25.16 | −0.06 | 50.58 |
| Coarse fallback vs ASTER GDEM | 112.87 | [97.49, 129.31] | 215.17 | 489.60 | −12.22 | 1307.00 |
| Coarse fallback vs SRTM | 111.74 | [96.00, 128.57] | 214.93 | 483.45 | −14.47 | 1292.00 |
| SRTM vs ASTER (reference disagreement) | 7.50 | — | 9.76 | 19.00 | +2.25 | 32.00 |

**Table 5. Contour geometry fidelity across all 12 configurations in two 0.4° × 0.4° windows. Vertex ratio = reference vertices / output vertices; values below 1.0× indicate vertex expansion by Chaikin subdivision.**

| Configuration | Hengduan vertices | Ratio | Mean NN (m) | Hausdorff (m) | Nanjing vertices | Ratio | Mean NN (m) | Hausdorff (m) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| $\sigma=1$, $p=0$, no DP | 1,942 | 0.99× | 20.0 | 446.5 | 880 | 0.80× | 18.3 | 222.8 |
| $\sigma=1$, $p=0$, DP | 550 | 3.50× | 39.6 | 355.9 | 315 | 2.24× | 48.7 | **5012.1** |
| $\sigma=1$, $p=1$, no DP | 2,711 | 0.71× | 20.3 | 447.1 | 1,324 | 0.53× | 20.5 | 222.8 |
| $\sigma=1$, $p=1$, DP | 526 | 3.66× | 40.3 | 358.5 | 296 | 2.38× | 41.0 | 222.8 |
| $\sigma=1$, $p=2$, no DP | 3,447 | 0.56× | 20.9 | 466.5 | 1,817 | 0.39× | 20.3 | 222.8 |
| $\sigma=1$, $p=2$, DP | 523 | 3.68× | 40.6 | 352.8 | 295 | 2.39× | 40.8 | 222.8 |
| $\sigma=2$, $p=0$, no DP | 977 | 1.97× | 33.3 | 413.4 | 458 | 1.54× | 34.3 | 222.8 |
| $\sigma=2$, $p=0$, DP | 520 | 3.70× | 46.5 | 398.3 | 267 | 2.64× | 59.3 | **5026.8** |
| $\sigma=2$, $p=1$, no DP | 1,521 | 1.27× | 35.4 | 408.7 | 728 | 0.97× | 37.8 | 222.8 |
| $\sigma=2$, $p=1$, DP | 453 | 4.25× | 54.7 | 394.7 | 250 | 2.82× | 53.6 | 227.4 |
| $\sigma=2$, $p=2$, no DP | 2,056 | 0.94× | 36.6 | 422.1 | 1,028 | 0.69× | 37.4 | 224.7 |
| **$\sigma=2$, $p=2$, DP (shipped)** | **446** | **4.32×** | **55.5** | **402.5** | **240** | **2.94×** | **55.8** | **236.7** |

*Reference vertices:* Hengduan 1,926 (234 chains, 3,200 m level); Nanjing 705 (80 chains, 100 m level).

**Table 6. External Leaflet baseline versus the proposed framework on the identical 340-step schedule.**

| System | TTFC (s) | Median step (ms) | P95 step (ms) | Long tasks | Peak heap (MB) | Final post-GC (MB) | Fine tiles / DEM |
|---|---:|---:|---:|---:|---:|---:|---|
| Leaflet Canvas, eager full-level decode | 29.4 | 1,354 | 2,102 | 359 | 1,612 | 470 | No / No |
| Proposed framework (v35) | 22.0 ± 9.6 | 307.8 ± 52.1 | 1,210.6 ± 168.2 | 610.4 ± 47.4 | 2,977.4 ± 126.6 | 1,354.6 ± 265.5 | Yes / Yes |

**Table 7. Single-mechanism ablation (10 rounds, 170 steps, v35 baseline).**

| Variant | Mechanism disabled | Peak heap (MB) | Final post-GC heap (MB) | Median step (ms) | P95 step (ms) | Long tasks (≥50 ms) |
|---|---|---:|---:|---:|---:|---:|
| `v34_full` | none (baseline) | 3,186 | 1,078 | 262 | 1,696 | 268 |
| `no_viewport_clip` | clipping inside `decodeLevel` | 4,100 | 1,457 | 613 | 2,201 | 376 |
| `sigma1_fine` | $\sigma=2$ stride sampling | 1,908 | 814 | 652 | 2,042 | 325 |
| `budget_unbounded` | 8-level-per-frame budget | 2,894 | 1,081 | 388 | 2,156 | 288 |
| `ov_lvl_unbounded` | overview level LRU ($K_{\mathrm{ov}}=8$) | 3,754 | 2,289 | 220 | 1,734 | 272 |
| `unbounded_nav_dem` | DEM cache LRU + Int16 quantization | **4,361** | **3,224** | 383 | 1,229 | 329 |

---

## Figure Legends

Vector illustrations are provided in `figures/` as both SVG and vector PDF (`fig1`–`fig7` and `fig9`; resolution-independent, equivalent to ≥300 dpi for Wiley submission). Figure 8 is an 1800 × 1100 RGB PNG captured directly from the v35 application.

**Figure 1.** (`figures/fig1_architecture.svg`) System architecture of the offline contour atlas, showing the four data layers, compact codecs, Web Worker DEM decoding, WebGL/Canvas dual rendering backend, and browser/Electron/Capacitor deployment targets.

**Figure 2.** (`figures/fig2_viewport_clip.svg`) Viewport-clipped single-pass decoding. (a) A long contour polyline crossing a 4° × 4° tile; (b) the buffered viewport $B$; (c) the emitted sub-polylines after clipping, with off-screen runs discarded before heap allocation.

**Figure 3.** (`figures/fig3_lod_transition.svg`) Scale-dependent LOD transition: national overview ($I_{\mathrm{ov}} = 500/800$ m) at $z < 9$ versus 4° fine tiles (50 m at $z = 9$, 20 m at $z \ge 10$).

**Figure 4.** (`figures/fig4_adaptive_smooth.svg`) Adaptive corner-cutting smoothing. (a) Stride-induced sharp angle $\theta_i > 24^\circ$; (b) after angle-gated Chaikin subdivision ($p = 2$); (c) near-collinear segments left unchanged.

**Figure 5.** (`figures/fig5_vertical_accuracy.svg`) Vertical MAE by terrain class ($N = 500$, 100 per class): fine DEM tier and labelled 0.05° coarse fallback versus independent ASTER GDEM 30 m and related SRTM 30 m.

**Figure 6.** (`figures/fig6_geometry_fidelity.svg`) Contour geometry fidelity versus vertex reduction across $\sigma \in \{1, 2\}$, Chaikin passes $\in \{0, 1, 2\}$, and DP on/off in two 0.4° × 0.4° test windows.

**Figure 7.** (`figures/fig7_memory_bounded.svg`) Post-garbage-collection heap across repeated zoom rounds (Hengduan Mountains viewport), comparing bounded Int16 DEM caching against the unbounded Int32 baseline.

**Figure 8.** (`figures/fig8_hengduan_z8.png`) Hengduan Mountains at zoom 8 rendered by the v35 prototype under the 800-m overview interval, showing smoothed 20-m-interval contours, transparent elevation tinting, rivers, and relief labels annotated with mean elevation (e.g., Gongga Shan 7,556 m, Meili Snow Mountain 6,740 m). This illustrates the cartographic outcome of interval coarsening and angle-gated smoothing (Sections 4.4–4.5), not survey-grade contour accuracy.

**Figure 9.** (`figures/fig9_external_baseline.svg`) External-tool baseline on the identical 340-step zoom schedule: median step time and peak JS heap for the Leaflet Canvas eager-decoding baseline versus the proposed framework (five-run mean). The proposed framework is 4.4× faster per step while additionally loading fine tiles and DEM, at the cost of higher transient peak heap.
