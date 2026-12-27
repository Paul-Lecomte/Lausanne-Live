"""Task 2 (fast contract tests): data.js timetable consistency + midnight visibility.

data.js schema (written by build_data.py, consumed by transit.js):
  {date, stops: [[lon, lat, name], ...],
   trips: [[line, kind, headsign, [[arrival_s, departure_s, stop_idx], ...]], ...]}
All times are seconds since 00:00 of the service day. Trips of the previous
day's service that still run past midnight carry negative times. transit.js
keeps its clock in [0, 86400) and shows a vehicle while
first_arrival <= time <= last_departure.

Run: python -m pytest test_task2.py -v
Official-feed cross-reference lives in test_task2_official.py (slow, reads gtfs.zip).
"""
import json

import pytest


@pytest.fixture(scope="module")
def transit():
    with open("data.js", encoding="utf-8") as f:
        content = f.read()
    return json.loads(content.split("window.TRANSIT=")[1].rstrip(";\n"))


def test_schema_integrity(transit):
    assert transit["date"] == "2026-12-27"
    stops = transit["stops"]
    assert len(stops) > 1000
    for lon, lat, name in stops:
        assert 6.4 <= lon <= 6.9 and 46.4 <= lat <= 46.7, f"stop outside bbox: {name}"
    n = len(stops)
    for line, kind, head, calls in transit["trips"]:
        assert isinstance(kind, int) and kind > 0
        assert len(calls) >= 2, f"{line} to {head}: fewer than 2 in-area stops"
        arrivals = [c[0] for c in calls]
        departures = [c[1] for c in calls]
        assert arrivals == sorted(arrivals), f"{line} to {head}: arrivals not monotonic"
        assert departures == sorted(departures), f"{line} to {head}: departures not monotonic"
        for a, d, s in calls:
            assert a <= d, f"{line}: arrival {a} after departure {d}"
            assert 0 <= s < n, f"{line}: stop index {s} out of range"


def test_all_four_modes_present(transit):
    kinds = {t[1] for t in transit["trips"]}
    assert any(700 <= k < 800 for k in kinds), "no bus (700-799) trips"
    assert any(400 <= k < 500 for k in kinds), "no metro (400-499) trips"
    assert any(100 <= k < 200 for k in kinds), "no rail (100-199) trips"
    assert any(1000 <= k < 1100 for k in kinds), "no boat (1000-1099) trips"
    m2 = [t for t in transit["trips"] if t[0] == "M2"]
    assert len(m2) > 100, f"expected many M2 trips, got {len(m2)}"


def test_no_trip_is_unreachable(transit):
    """A trip whose whole window lies beyond 24:00 (GTFS times > 86400) can
    never be shown, because the transit.js clock wraps at 86400."""
    unreachable = [
        t for t in transit["trips"]
        if max(0, t[3][0][0]) > min(86399, t[3][-1][1])
    ]
    assert not unreachable, (
        f"{len(unreachable)} trips can never be displayed, e.g. "
        f"line {unreachable[0][0]!r} to {unreachable[0][2]!r} "
        f"window [{unreachable[0][3][0][0]}, {unreachable[0][3][-1][1]}]"
    )


def test_trips_crossing_midnight_stay_visible(transit):
    """A trip running past 24:00 must also exist with all times shifted by
    -86400, so it stays on screen from 00:00 until its real end instead of
    vanishing at midnight."""
    by_key = {}
    for t in transit["trips"]:
        key = (t[0], t[1], t[2], tuple(c[2] for c in t[3]))
        by_key.setdefault(key, []).append(t)
    vanishing = []
    for t in transit["trips"]:
        first_arr, last_dep = t[3][0][0], t[3][-1][1]
        if first_arr <= 86400 < last_dep:  # crosses midnight
            key = (t[0], t[1], t[2], tuple(c[2] for c in t[3]))
            if not any(o is not t and o[3][0][0] == first_arr - 86400
                       for o in by_key[key]):
                vanishing.append(t)
    assert not vanishing, (
        f"{len(vanishing)} trips vanish at 24:00 while still running, e.g. "
        f"line {vanishing[0][0]!r} to {vanishing[0][2]!r} "
        f"window [{vanishing[0][3][0][0]}, {vanishing[0][3][-1][1]}]"
    )
