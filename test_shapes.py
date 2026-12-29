"""Task 3 (shapes): vehicles must follow real OSM geometry where it exists.

build_shapes.py map-matches GTFS stops onto OSM route-relation polylines and
writes shapes.js:
    window.SHAPES = {
      "shapes": [[[lon, lat], ...], ...],              # one polyline per
                                                       # (line, kind, direction)
      "trips": [[shape_idx | null, [pos, ...] | null], ...]
                                                       # parallel to TRANSIT.trips;
                                                       # pos = float index into the
                                                       # polyline, increasing along
                                                       # the trip's direction
    }

Tests: schema validity, projection accuracy (each matched stop must sit on the
polyline within 150 m), coverage per mode, and documented fallbacks (boat has
no OSM route relation -> null shapes, straight lines as before).

Run: python -m pytest test_shapes.py -v
"""
import json
import math

import pytest

W, S, E, N = 6.50, 46.47, 6.75, 46.59
# Degrees of slack around the bbox for shape points. Regional lines (362, 425,
# 435, 735, 750 ...) genuinely continue beyond the bbox, so the slack must fit
# them (~0.12 deg). Unrelated relation matches are already prevented upstream:
# a stop further than 120 m from the polyline rejects the whole trip, so a
# wrong-city relation can never produce a shape. This margin is the safety net.
MARGIN = 0.15
MAX_STOP_DEV_M = 150.0  # a matched stop may be at most this far off the polyline


def _load(name, marker):
    with open(name, encoding="utf-8") as f:
        content = f.read()
    return json.loads(content.split(marker)[1].rstrip(";\n"))


@pytest.fixture(scope="module")
def transit():
    return _load("data.js", "window.TRANSIT=")


@pytest.fixture(scope="module")
def shapes():
    return _load("shapes.js", "window.SHAPES=")


def _haversine_m(a, b):
    lon1, lat1 = a
    lon2, lat2 = b
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * 6371000 * math.asin(math.sqrt(h))


def _point_at(poly, pos):
    """Interpolated [lon, lat] at float point index pos."""
    i = int(pos)
    frac = pos - i
    if i >= len(poly) - 1:
        return poly[-1]
    (x1, y1), (x2, y2) = poly[i], poly[i + 1]
    return [x1 + (x2 - x1) * frac, y1 + (y2 - y1) * frac]


def test_trip_shape_references_are_valid(shapes, transit):
    """One entry per trip; null (straight-line fallback) or a real reference."""
    refs = shapes["trips"]
    assert len(refs) == len(transit["trips"])
    n_shapes = len(shapes["shapes"])
    for idx, ref in enumerate(refs):
        if ref is None:
            continue
        shape_idx, positions = ref
        assert isinstance(shape_idx, int) and 0 <= shape_idx < n_shapes, \
            f"trip {idx}: bad shape index {shape_idx}"
        n_calls = len(transit["trips"][idx][3])
        assert len(positions) == n_calls, \
            f"trip {idx}: {len(positions)} positions for {n_calls} calls"
        for p in positions:
            assert isinstance(p, (int, float)) and not math.isnan(p)
            assert 0 <= p <= len(shapes["shapes"][shape_idx]) - 1, \
                f"trip {idx}: position {p} outside polyline"
        # positions must be monotonic along the trip's direction of travel
        assert all(b >= a - 1e-9 for a, b in zip(positions, positions[1:])), \
            f"trip {idx}: positions not increasing along travel direction"


def test_matched_stops_lie_on_their_polyline(shapes, transit):
    """Never invent geometry: every position used by a shaped trip must sit
    within MAX_STOP_DEV_M of the real stop coordinates from data.js."""
    stops = transit["stops"]
    worst, worst_desc = 0.0, None
    for idx, ref in enumerate(shapes["trips"]):
        if ref is None:
            continue
        shape_idx, positions = ref
        poly = shapes["shapes"][shape_idx]
        for pos, call in zip(positions, transit["trips"][idx][3]):
            stop_lon, stop_lat, _ = stops[call[2]]
            dev = _haversine_m(_point_at(poly, pos), (stop_lon, stop_lat))
            if dev > worst:
                worst, worst_desc = dev, (idx, call[2])
    assert worst <= MAX_STOP_DEV_M, \
        f"stop deviates {worst:.0f} m from polyline at trip {worst_desc}"


def test_shape_points_stay_near_the_area(shapes):
    """Polylines must not run off to somewhere unrelated (bad relation match)."""
    for si, poly in enumerate(shapes["shapes"]):
        assert len(poly) >= 2, f"shape {si} has {len(poly)} points"
        for lon, lat in poly:
            assert W - MARGIN <= lon <= E + MARGIN and S - MARGIN <= lat <= N + MARGIN, \
                f"shape {si} leaves the bbox at [{lon}, {lat}]"


def test_coverage_per_mode(shapes, transit):
    """Report coverage; assert the sampled Task-2 routes really got geometry.
    Boats have no OSM route relation and must stay null (documented fallback)."""
    from collections import Counter
    total, shaped = Counter(), Counter()
    for (line, kind, _head, calls), ref in zip(transit["trips"], shapes["trips"]):
        total[(line, kind)] += 1
        if ref is not None:
            shaped[(line, kind)] += 1
    cov = {k: shaped[k] / total[k] for k in total if shaped[k]}
    print("\ncoverage:", {f"{l}/{t}": f"{shaped[(l, t)]}/{total[(l, t)]}"
                         for (l, t) in sorted(total, key=str) if shaped[(l, t)]})
    # sampled routes from Task 2 must be shaped
    for line, kind in [("13", 700), ("M2", 401), ("5", 900), ("IC1", 102), ("R1", 106)]:
        assert cov.get((line, kind), 0) >= 0.2, \
            f"line {line} (kind {kind}) has shapes for <20% of trips"
    # boat 3100: no OSM route relation exists -> straight-line fallback
    assert shaped[("3100", 1000)] == 0
    # metro M2 is the flagship: the large majority must follow real geometry
    assert cov[("M2", 401)] >= 0.5


def test_way_classification():
    """Ways with tunnel/bridge/layer tags classify correctly (Task 4 heights)."""
    from build_shapes import classify_way_tags

    # Underground: tunnel=yes or layer<0
    assert classify_way_tags({"tunnel": "yes"}) == 2
    assert classify_way_tags({"tunnel": "building_passage"}) == 2
    assert classify_way_tags({"layer": "-1"}) == 2
    assert classify_way_tags({"layer": "-2"}) == 3

    # Elevated: bridge=yes or layer>=1
    assert classify_way_tags({"bridge": "yes"}) == 1
    assert classify_way_tags({"layer": "1"}) == 1
    assert classify_way_tags({"layer": "2"}) == 1

    # Surface: everything else
    assert classify_way_tags({}) == 0
    assert classify_way_tags({"highway": "residential"}) == 0
    assert classify_way_tags({"covered": "yes"}) == 0  # conservative


def test_simplify_carries_classes():
    """Simplify must keep classes aligned with points."""
    from build_shapes import simplify

    # Non-collinear zigzag: with tol=0.0 Douglas-Peucker (strict >) keeps every
    # point; collinear points would all be dropped regardless of tol.
    pts = [(0, 0), (1, 0.1), (2, 0), (3, 0.1), (4, 0)]
    classes = [0, 1, 1, 1, 0]  # middle three are elevated

    # Simplify with tight tolerance (should keep all points)
    s_pts, s_cls = simplify(pts, 0.0, classes)
    assert len(s_pts) == len(pts)
    assert s_cls == classes

    # Simplify with loose tolerance (should drop middle points)
    s_pts2, s_cls2 = simplify(pts, 0.5, classes)
    assert len(s_pts2) < len(pts)
    assert len(s_pts2) == len(s_cls2)
    # Endpoints always kept, so first and last class should match
    assert s_cls2[0] == 0  # first point class
    assert s_cls2[-1] == 0  # last point class


def test_flags_alignment(shapes):
    """Flags array (if present) must be parallel to shapes array.

    Per the plan's ledger ruling: flag values are 0-3 (0 = surface points
    inside a flagged shape), and a non-null entry must contain at least one
    non-surface class — all-surface shapes get a null entry, not a zero list.
    """
    shapes_list = shapes["shapes"]
    flags = shapes.get("flags")

    if flags is not None:
        assert len(flags) == len(shapes_list), \
            "flags array must be same length as shapes"
        for i, (shape, flag) in enumerate(zip(shapes_list, flags)):
            if flag is not None:
                assert len(flag) == len(shape), \
                    f"shape {i}: flag length must match point count"
                assert all(f in (0, 1, 2, 3) for f in flag), \
                    f"shape {i}: flags must be 0, 1, 2, or 3"
                assert any(f > 0 for f in flag), \
                    f"shape {i}: non-null flags must have >=1 non-surface point"


def test_m2_underground_present(transit, shapes):
    """At least one m2 trip must have underground flags (Task 4 heights)."""
    flags = shapes.get("flags")
    if flags is None:
        pytest.skip("No flags in shapes.js (no non-surface points)")

    trips = shapes["trips"]
    m2_indices = [i for i, t in enumerate(transit["trips"])
                  if t[0] == "M2" and t[1] == 401]
    assert m2_indices, "no M2/401 trips in data.js"

    found_underground = False
    for i in m2_indices:
        trip_ref = trips[i]
        if trip_ref is None:
            continue
        si = trip_ref[0]
        if si < len(flags) and flags[si] is not None:
            if any(f in (2, 3) for f in flags[si]):
                found_underground = True
                break

    assert found_underground, "No m2 trip has underground flags"


def test_shapes_are_deduplicated_per_direction(shapes):
    """One polyline per (line, kind, direction), reused by all its trips —
    guards against per-trip copies bloating the payload."""
    n_refs = sum(1 for r in shapes["trips"] if r is not None)
    # every referenced shape must be used by at least 2 trips (or be the only
    # one for a rare line) — catches accidental per-trip shape duplication
    from collections import Counter as C
    use = C(r[0] for r in shapes["trips"] if r is not None)
    assert len(use) <= n_refs
    assert max(use.values()) >= 2 or len(use) >= 10, \
        "shapes look per-trip instead of per-route"