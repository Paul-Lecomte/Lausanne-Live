# Lausanne Live

A 3D web map of public transport around Lausanne, built as a portfolio project.
CesiumJS globe with swisstopo terrain, SWISSIMAGE imagery and 3D Tiles
(buildings, trees, bridges), animated with the real Swiss GTFS timetable.

**Current stack:** plain HTML + JavaScript (`lausanne-live-map.html`,
`transit.js`), Python data pipeline (`build_data.py`, `build_shapes.py`).
No build step yet — see task 8 for the planned Vite + TypeScript migration.

## Roadmap

Legend: `[x]` done and verified in the repo · `[ ]` not started.
See [Verification status](#verification-status) for what has *not* been
verified yet.

- [x] **1. Run it on real data.** Fix all errors; route types give the right
  icons; the m2 appears.
- [x] **2. Check positions against the official timetable** for a bus, the m2,
  a train and a boat, including after midnight.
- [x] **3. Make vehicles follow real geometry.** The feed has no `shapes.txt`,
  so routes are map-matched to OpenStreetMap route relations.
- [x] **4. Fix heights.** Vehicles must sit correctly on terrain and bridges;
  underground m2 sections must be shown clearly.
- [x] **5. Performance.** Smooth on a mid-range phone at peak hour.
- [x] **6. UI.** Mode and line filters, stop search, next departures on stop
  click, reliable follow camera, mobile layout.
- [ ] **7. Fun.** Day/night lighting, short trails, a guided m2 ride.
- [ ] **8. Move to Vite and TypeScript**, with tests for calendar, midnight
  and interpolation logic.
- [ ] **9. Deploy as a static site**, with a scheduled GitHub Action that
  rebuilds the data daily (Europe/Zurich date).
- [ ] **10. Write this README for real:** screenshots, data credits and the
  hardest problem solved.

**Optional (ask first):** live delays with GTFS Realtime. It needs an API key,
which must stay server-side.

## Done so far — details

### 1. Real data (`build_data.py` → `data.js`)

- Downloads the 2027 Swiss GTFS from opentransportdata.swiss and builds one
  day for the Lausanne bbox (`6.50–6.75 E, 46.47–46.59 N`).
- Verified output in repo: `data.js` ≈ 2.4 MB, date 2026-12-27, real stop
  names from the official feed.
- Mode icons are keyed off GTFS `route_type` in `transit.js`:
  boat ⛴️ (1000), funicular 🚠 (≥1300), metro 🚇 (400–499), bus 🚌 (700–899),
  tram 🚊 (900–999), train 🚆 (otherwise).
- The **m2 is present** in `data.js` as `route_type 401` trips
  (e.g. "M2 → Epalinges, Croisettes").

### 2. Timetable verification (`test_task2.py`, `test_task2_official.py`)

- Contract tests: schema integrity, all four modes present (bus, m2, train,
  boat), no unreachable trips, trips crossing midnight stay visible.
- Official cross-reference: every sampled `data.js` trip traces back to the
  official timetable; sampled routes all represented; post-midnight entries
  traceable.
- Fix included (`056cc3c`): GTFS allows times past 24:00 while the map clock
  wraps at 86400, so past-midnight trips get shifted copies — previous-day
  service still running at 00:00, and today's service crossing midnight.

### 3. Real geometry (`build_shapes.py` → `shapes.js`)

- Confirmed: the SBB GTFS feed has **no `shapes.txt`**, so route geometry comes
  from OpenStreetMap route relations via Overpass (bus/trolleybus/tram/subway/
  light rail/rail; Lausanne's single-digit "bus" lines are mapped as
  `route=trolleybus` in OSM).
- Pipeline: match relations to GTFS lines by ref → fetch member ways →
  concatenate, simplify (Douglas–Peucker ≈ 4.5 m), orient along travel
  direction → project every in-area stop (max 120 m deviation) → trips get the
  shape only when all stops project and positions are monotonic; reversed
  directions get a reversed copy; everything else (boats, unmapped lines)
  keeps straight-line fallback (`null`).
- `shapes.js` ≈ 585 KB; `transit.js` interpolates along the polyline and falls
  back to stop-to-stop straight lines where no shape exists.
- Tests (`test_shapes.py`): valid shape references, stops lie on their
  polyline, points stay near the area, per-mode coverage, deduplication per
  direction.

## Verification status

Honest list of what has **not** been verified yet (per project rules):

- **Browser run / E2E:** Tasks 1–4 now have browser verification (see
  `docs/screenshots/`). Task 4 adds: surface vehicles at +2.5 m, x-ray badges
  for underground m2, dashed tunnel lines, sampled TLM3D bridge deck heights.
  Still no automated E2E tests (roadmap task 8 will add Vite + TypeScript +
  tests).
- **Visual correctness of shapes:** `test_shapes.py` checks geometry
  constraints, not that a vehicle visibly rides the right street on screen.
  Browser screenshots in `docs/screenshots/` provide manual verification.
- **Heights:** ✅ Task 4 complete. Vehicles sit at terrain + 2.5 m on surface,
  sampled TLM3D deck heights on bridges (fallback: terrain + 8 m, labelled
  estimated), terrain − 15 m / − 30 m in tunnels (labelled estimated). X-ray
  rendering shows underground sections clearly.
- **UI:** ✅ Task 6 complete. Mode chips (bus/tram/metro/train/boat/cable) and
  a line filter gate which vehicles render; stop search (debounced, up to 6
  results) flies to a stop and lists its next 5 departures from the real
  timetable; the vehicle flicker is fixed by sweeping shown vehicles each
  frame; mobile layout collapses the HUD into a full-width sheet under 600 px.

**Known limitations (documented, not fixed):**
- Straight-line fallback trips (boats, unmapped lines) carry no OSM class →
  they keep terrain + 2.5 m everywhere.
- Funicular lines have no shape matching yet → steep straight lines clip into
  the hillside (follow-up task candidate).
- Deck sampling depends on TLM3D coverage; misses fall back to the labelled
  estimate.

## Ground rules

- Never invent data; anything estimated must be labelled in the UI.
- Commit after each task.
- Report what could not be verified.

## Run it locally

```bash
# 1. Build one day of timetable data (downloads ~100 MB GTFS on first run)
python build_data.py                 # or: python build_data.py gtfs.zip 20270615

# 2. Build OSM route geometry (caches Overpass responses in .osm_cache/ for 6 h)
python build_shapes.py               # add --refresh to force re-fetch

# 3. Serve the folder and open lausanne-live-map.html
python -m http.server 8080
```

Tests: `pytest` (Python 3.12+; `test_task2*.py` need `data.js`,
`test_shapes.py` needs `shapes.js`).

## Data credits

- **Timetable:** [opentransportdata.swiss](https://data.opentransportdata.swiss)
  — 2027 GTFS2020 dataset (Swiss public transport).
- **Route geometry:** © [OpenStreetMap](https://www.openstreetmap.org/)
  contributors, ODbL — fetched via the Overpass API.
- **Terrain & imagery:** swisstopo (terrain, SWISSIMAGE) via CesiumJS.
- **3D tiles:** buildings, trees, bridges (as loaded by the map).
- **Engine:** [CesiumJS](https://cesium.com/) 1.120 (Apache-2.0).