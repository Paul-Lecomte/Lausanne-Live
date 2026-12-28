"""Task 2 (official cross-reference): every sampled data.js trip must trace back
to the official SBB / opentransportdata.swiss GTFS in gtfs.zip — no invented
times, no invented stop positions.

Sampled (route_short_name, route_type) pairs: one bus (13), the M2 metro,
long-distance and RER trains (IC1, R1, R2, R3, RE34), a tram (5) and the
CGN boat (3100), including post-midnight operation.

Slow: scans trips.txt (185 MB) and stop_times.txt (1.77 GB) once, ~1-2 min.
Run: python -m pytest test_task2_official.py -v
"""
import csv
import io
import json
import zipfile

import pytest

W, S, E, N = 6.50, 46.47, 6.75, 46.59
SAMPLED = {("13", "700"), ("M2", "401"), ("IC1", "102"), ("R1", "106"),
           ("R2", "106"), ("R3", "106"), ("RE34", "106"), ("5", "900"),
           ("3100", "1000")}
SHIFT = -86400


def secs(t):
    """GTFS 'HH:MM:SS' (may exceed 24:00) -> seconds since service midnight."""
    h, m, s = map(int, t.split(":"))
    return h * 3600 + m * 60 + s


@pytest.fixture(scope="module")
def transit():
    with open("data.js", encoding="utf-8") as f:
        content = f.read()
    return json.loads(content.split("window.TRANSIT=")[1].rstrip(";\n"))


@pytest.fixture(scope="module")
def official():
    """Rebuild the official stop table and sampled trips from gtfs.zip."""
    z = zipfile.ZipFile("gtfs.zip")

    def reader(name):
        return csv.reader(io.TextIOWrapper(z.open(name), "utf-8-sig", newline=""))

    # stops.txt: in-area stops in file order, same contract as build_data.py
    stop_idx, stop_list = {}, []
    rows = reader("stops.txt")
    h = next(rows)
    c_id, c_lon, c_lat, c_name = (h.index(x) for x in
                                  ("stop_id", "stop_lon", "stop_lat", "stop_name"))
    for r in rows:
        lon, lat = float(r[c_lon]), float(r[c_lat])
        if W <= lon <= E and S <= lat <= N:
            stop_idx[r[c_id]] = len(stop_list)
            stop_list.append([round(lon, 6), round(lat, 6), r[c_name]])

    # routes.txt: route_ids belonging to sampled (short_name, type) pairs
    rows = reader("routes.txt")
    h = next(rows)
    c_rid, c_short, c_type = (h.index(x) for x in
                              ("route_id", "route_short_name", "route_type"))
    rid_key = {}
    for r in rows:
        if (r[c_short], r[c_type]) in SAMPLED:
            rid_key[r[c_rid]] = (r[c_short], r[c_type])

    # trips.txt: candidate trips on sampled routes -> (short, type, headsign)
    rows = reader("trips.txt")
    h = next(rows)
    c_tid, c_rid, c_head = (h.index(x) for x in
                            ("trip_id", "route_id", "trip_headsign"))
    cand = {}
    for r in rows:
        key = rid_key.get(r[c_rid])
        if key:
            cand[r[c_tid]] = key + (r[c_head],)

    # stop_times.txt: one pass, keep in-area calls of candidate trips
    rows = reader("stop_times.txt")
    h = next(rows)
    c_tid, c_arr, c_dep, c_sid, c_seq = (h.index(x) for x in
        ("trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"))
    raw = {}
    for r in rows:
        t = r[c_tid]
        if t in cand:
            si = stop_idx.get(r[c_sid])
            if si is not None:
                raw.setdefault(t, []).append(
                    (int(r[c_seq]), secs(r[c_arr]), secs(r[c_dep]), si))

    by_key = {}
    for t, calls in raw.items():
        if len(calls) < 2:
            continue
        calls.sort()
        by_key.setdefault(cand[t], []).append([[a, d, s] for _, a, d, s in calls])
    return {"stops": list(stop_list), "by_key": by_key}


def _shifted(calls):
    return [[a + SHIFT, d + SHIFT, s] for a, d, s in calls]


def test_stop_table_matches_official(official, transit):
    """Coordinates, names and order of every stop must equal the official feed."""
    assert transit["stops"] == official["stops"]


def test_every_sampled_route_represented(official, transit):
    """Each sampled (short, type) pair must appear in both data.js and the
    official by_key (whose keys are (short, type, headsign) triples)."""
    kinds_seen = {(t[0], t[1]) for t in transit["trips"]}
    official_pairs = {(k[0], k[1]) for k in official["by_key"]}
    for short, rtype in SAMPLED:
        assert (short, int(rtype)) in kinds_seen, \
            f"no data.js trips for sampled route {short} ({rtype})"
        assert (short, rtype) in official_pairs, \
            f"no official trips found for sampled route {short} ({rtype})"


def test_sampled_trips_traceable_to_official(official, transit):
    """Every data.js entry of a sampled route must equal an official trip's
    in-area calls exactly, or exactly after one -86400 shift (midnight rule).
    Each sampled route must contribute at least one checked trip."""
    by_key = official["by_key"]
    untraced, checked = [], 0
    checked_per_route = {}
    for line, kind, head, calls in transit["trips"]:
        key = (line, str(kind), head)
        if key not in by_key:
            continue
        checked += 1
        checked_per_route[(line, kind)] = checked_per_route.get((line, kind), 0) + 1
        if not any(occ == calls or _shifted(occ) == calls for occ in by_key[key]):
            untraced.append((line, kind, head, calls[0], calls[-1]))
    for short, rtype in SAMPLED:
        assert checked_per_route.get((short, int(rtype)), 0) > 0, \
            f"no checked trips for sampled route {short} ({rtype})"
    assert checked > 500, f"expected many sampled trips in data.js, checked {checked}"
    assert not untraced, (
        f"{len(untraced)} sampled trips do not trace to the official feed, e.g. "
        f"line {untraced[0][0]!r} to {untraced[0][2]!r} "
        f"window [{untraced[0][3][0]}, {untraced[0][4][1]}]"
    )


def test_post_midnight_entries_traceable(official, transit):
    """Entries living outside [0, 86400] (negative times or past 24:00) must
    still trace to official times — shifted by exactly one day, never invented."""
    by_key = official["by_key"]
    bad, n_mid = [], 0
    for line, kind, head, calls in transit["trips"]:
        first, last = calls[0][0], calls[-1][1]
        if first >= 0 and last <= 86400:
            continue
        n_mid += 1
        key = (line, str(kind), head)
        if key not in by_key:
            continue
        if not any(occ == calls or _shifted(occ) == calls for occ in by_key[key]):
            bad.append((line, kind, head, first, last))
    assert n_mid > 100, f"expected many post-midnight entries, got {n_mid}"
    assert not bad, f"{len(bad)} post-midnight entries untraced: {bad[:3]}"
