# Task 4 — Heights: terrain, bridges, underground m2 (design)

Date: 2026-12-28 · Status: proposed · Scope: one roadmap task (small change)

## Intent

Vehicles must sit correctly on the 3D map: on terrain at street level, on
bridge decks where routes are elevated, and visibly *underground* where the
m2 runs through its tunnel — instead of the current "everything floats at
terrain + 12 m and draws over the ground" behaviour.

## Goals

- Per-shape-point surface classification (surface / elevated / underground)
  derived from real OSM tags already cached in `.osm_cache/`.
- Vehicles at realistic heights: street level on surface, sampled deck height
  on bridges (TLM3D tileset already loaded by the map), estimated depth in
  tunnels.
- Underground m2 sections shown clearly via the chosen **x-ray approach**:
  badge sinks to true depth, drawn semi-transparent over terrain, plus a
  dashed line on the surface tracing each underground run.
- All estimated values labelled in the UI (project rule: never invent data).
- Python tests for the new flags; browser verification pass with screenshots.

## Non-goals

- No new data sources beyond what is cached/loaded today.
- No height work for straight-line fallback trips (boats, unmapped lines) —
  they have no geometry to classify (known limitation, see below).
- Funicular (🚠) geometry matching — currently no OSM relation mapping;
  follow-up, not this task.
- Performance work (task 5) and UI filters (task 6).

## Constraints

- The SBB GTFS feed carries no height information; OSM tags are the only
  source (`tunnel`, `bridge`, `layer`, `covered`).
- `startTransit(viewer)` runs **before** the 3D tilesets finish loading
  (lausanne-live-map.html:69-77) and tileset refs are local — bridge
  sampling needs a registry/hook.
- OSM cache is 24.7 h old; current `CACHE_MAX_AGE_S = 6 h` would force a full
  Overpass re-fetch even though the needed tags are already cached.
- CesiumJS 1.120 from CDN; no build step (until task 8).

## Approaches considered (underground display)

- **A — X-ray (chosen by user):** vehicle at true depth, semi-transparent
  badge drawn over terrain, dashed surface line per underground run. Keeps
  the live position visible *and* reads as underground.
- B — True occlusion: vehicle hidden under terrain, only surface line left.
  Physically correct but loses the m2's live position. Rejected.
- C — Surface dim: badge stays at street level, dimmed + tag. Simplest but
  does not show the section as underground. Rejected.

## Design

### 1. Data — `build_shapes.py` → `shapes.js`

- `fetch_rail_ways` / `fetch_road_ways` keep way **tags** (already present in
  the cached Overpass responses; currently discarded).
- Per-point class from the member way's tags:
  - `tunnel=yes|building_passage` or `layer < 0` → **underground**
    (flag `2` for layer −1 or unlabeled, `3` for layer ≤ −2);
  - else `bridge=yes` or `layer ≥ 1` → **elevated** (flag `1`);
  - else surface (flag `0`, implicit).
  - `covered=yes` without tunnel/layer stays surface (conservative).
- Classes ride through `simplify` (same keep-mask), orientation and reversal
  exactly like coordinates.
- Output: optional top-level `"flags"` array parallel to `"shapes"`; entry is
  `null` for shapes with no non-surface point, else an int array the same
  length as the point list. Shapes without any flags keep the exact current
  format → backward compatible.
- `CACHE_MAX_AGE_S`: 6 h → 72 h. Rationale: task 9 rebuilds daily; a 6 h TTL
  re-fetches all of Overpass every rebuild for a stable bbox. 72 h covers the
  daily cadence with margin.
- Stats printout gains underground/elevated point counts per mode.

### 2. Client — `transit.js`

- Surface offset: terrain + 12 m → terrain **+ 2.5 m** (vehicle height) for
  stops and shape points alike.
- Height per shape point, by flag:
  - surface → sampled terrain + 2.5 m;
  - elevated → **TLM3D deck height** sampled via
    `Cesium3DTileset.sampleHeightMostDetailed` for the flagged points of each
    shape (one call per shape, at load); fallback until/unless a sample
    resolves: terrain + 8 m, marked *estimated*;
  - underground → terrain − 15 m × |layer| (flag 2 → −15 m, flag 3 → −30 m),
    marked *estimated* (no above-ground geometry exists to sample).
- X-ray rendering:
  - badge `color` switches to ~45 % alpha while the vehicle's current
    segment is underground (per-frame, cheap);
  - dashed surface polyline per contiguous underground run (≥ 2 points), at
    terrain + 3 m, colour `#d6336c` (m2 badge colour), width ~4;
    dash material to be confirmed in Cesium 1.120 — fallback: translucent
    solid line.
- Info panel: selected vehicle in tunnel → "🚇 tunnel (depth estimated)";
  on a bridge with fallback height → "🌉 deck height estimated". Panel
  footer gains: "Tunnel depths and unsampled bridge decks are estimates."
  (satisfies the label-estimates rule).

### 3. HTML — `lausanne-live-map.html`

- Tileset loop stores refs: `window.TILESETS = {buildings, trees, bridges}`;
  after the `swisstlm3d` tileset loads, call
  `window.__bridgesReady?.(tiles)` so transit can (re)start deck sampling.

### 4. Tests & verification

- `test_shapes.py` extended: flags length == points length; values ∈ {1,2,3};
  at least one underground flag exists and it belongs to an m2 trip; at least
  one elevated flag exists; reversed shapes keep flags aligned with points
  (stop positions still monotonic, flags consistent at those positions).
- `pytest` green (task 1–3 tests must stay green).
- Browser pass (chrome-devtools): serve folder, open map, screenshot
  overview; fly to the m2 tunnel section → verify x-ray badge + dashed line;
  fly to a flagged bridge → verify deck height vs fallback; confirm no visual
  regressions on bus/tram/train lines. Screenshots saved under
  `docs/screenshots/` (feeds task 10).
- If the OSM cache is accepted after the TTL bump, no network fetch is needed;
  otherwise one `--refresh` run (rate-limit backoff already handled).

## Known limitations (documented, not fixed here)

- Straight-line fallback trips (boats, unmapped lines) carry no OSM class →
  they keep terrain + 2.5 m everywhere; a boat over the lakebed renders at
  terrain height but stays visible (billboards ignore depth test).
- Funicular lines have no shape matching yet → steep straight lines clip into
  the hillside (follow-up task candidate).
- Deck sampling depends on TLM3D coverage; misses fall back to the labelled
  estimate.

## What's left to the builder

- Exact dash API verification in Cesium 1.120; sampling retry timing against
  the tileset load order; whether single-point underground runs warrant a
  marker (default: no, runs ≥ 2 points only).