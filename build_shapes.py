"""Task 3: build shapes.js — map-match GTFS stops onto real OSM geometry.

The SBB GTFS feed has no shapes.txt, so route geometry comes from OpenStreetMap
route relations (overpass-api.de). For every (line, kind) in data.js we:

  1. fetch OSM route relations in the bbox (route=bus|trolleybus|tram|subway|
     light_rail|train; note: Lausanne's single-digit "bus" lines are mapped
     as route=trolleybus in OSM),
  2. match them to GTFS lines by case-insensitive ref,
  3. fetch member-way geometry (rail members from a bbox-limited railway-way
     query, road members by id batches),
  4. concatenate into one polyline per relation, simplify (Douglas-Peucker),
     and orient it so projected stops increase with GTFS stop order,
  5. project every in-area stop of the line onto the polyline (max 120 m off),
  6. give each trip the shape when ALL its stops project and the positions are
     monotonic along travel; reversed direction trips get a reversed copy;
     everything else keeps the old straight-line behaviour (null).

Output: shapes.js  ->  window.SHAPES = {"shapes": [...], "trips": [...]}
trips is parallel to TRANSIT.trips; each entry is null or
[shape_idx, [pos, ...]] with pos = float point index, increasing along travel.

Run: python build_shapes.py          (reuses <6 h-old OSM cache in .osm_cache/)
     python build_shapes.py --refresh (force re-fetch from Overpass)
"""
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

W, S, E, N = 6.50, 46.47, 6.75, 46.59
LAT0 = (S + N) / 2
KM_PER_DEG = 111.320
COS_LAT0 = math.cos(math.radians(LAT0))
SIMIFY_TOL_KM = 0.0045      # Douglas-Peucker tolerance (~4.5 m)
STOP_MAX_DEV_KM = 0.120     # a stop may be at most 120 m from the polyline
CACHE_MAX_AGE_S = 72 * 3600  # 72 h: task 9 rebuilds daily; 6 h would re-fetch all of Overpass
CACHE_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                         ".osm_cache")
UA = {"User-Agent": "lausanne-live-map/1.0 (portfolio project)"}

# GTFS route_type (Swiss extended profile) -> OSM route= values to match
KIND_ROUTES = {
    700: {"bus", "trolleybus"},
    705: {"bus", "trolleybus"},
    900: {"tram"},
    401: {"subway", "light_rail"},
    102: {"train"},
    103: {"train"},
    106: {"train"},
    109: {"train"},
}
RAILWAY_RE = "^(rail|tram|subway|light_rail|narrow_gauge|monorail|funicular)$"


def classify_way_tags(tags):
    """Classify a way's surface status from OSM tags (Task 4 heights).

    Returns: 0=surface, 1=elevated, 2=underground(layer -1), 3=underground(layer <=-2).
    covered=yes without tunnel/layer stays surface (conservative).
    """
    layer = tags.get("layer")
    tunnel = tags.get("tunnel", "")
    bridge = tags.get("bridge", "")

    try:
        layer_val = int(layer) if layer else 0
    except ValueError:
        layer_val = 0

    # Underground: explicit tunnel tag or negative layer
    if tunnel in ("yes", "building_passage") or layer_val < 0:
        return 2 if layer_val in (-1, 0) else 3

    # Elevated: bridge tag or positive layer
    if bridge == "yes" or layer_val >= 1:
        return 1

    return 0


def overpass(query, tag, refresh=False):
    """Run an Overpass QL query, caching the raw JSON under .osm_cache/."""
    os.makedirs(CACHE_DIR, exist_ok=True)
    path = os.path.join(CACHE_DIR, tag + ".json")
    if not refresh and os.path.exists(path):
        if time.time() - os.path.getmtime(path) < CACHE_MAX_AGE_S:
            with open(path, encoding="utf-8") as f:
                return json.load(f)
    payload = urllib.parse.urlencode({"data": query}).encode("utf-8")
    delay = 60
    for attempt in range(1, 5):
        try:
            req = urllib.request.Request(
                "https://overpass-api.de/api/interpreter",
                data=payload, headers=UA)
            with urllib.request.urlopen(req, timeout=240) as r:
                data = json.loads(r.read().decode("utf-8"))
            with open(path, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False)
            return data
        except urllib.error.HTTPError as e:
            detail = ""
            try:
                raw = e.read().decode("utf-8", "replace")
                detail = re.sub(r"\s+", " ",
                                re.sub(r"<[^>]+>", " ", raw)).strip()[:160]
            except Exception:  # noqa: BLE001
                pass
            if e.code == 429 and attempt < 4:
                print(f"  overpass {tag}: rate-limited (429), "
                      f"backing off {delay}s ...")
                time.sleep(delay)
                delay *= 2
                continue
            print(f"  overpass {tag}: attempt {attempt} failed: {e} {detail}")
            time.sleep(10)
        except Exception as e:  # noqa: BLE001 - network blips, retry
            print(f"  overpass {tag}: attempt {attempt} failed: {e}")
            time.sleep(delay)
            delay = min(delay * 2, 240)
    raise RuntimeError(f"overpass query {tag} failed after retries")


def load_transit():
    with open("data.js", encoding="utf-8") as f:
        content = f.read()
    return json.loads(content.split("window.TRANSIT=")[1].rstrip(";\n"))


# ---------- geometry helpers (all work in km-ish scaled coords) ----------

def scale(pt):
    return (pt[0] * KM_PER_DEG * COS_LAT0, pt[1] * KM_PER_DEG)


def unscale(xy):
    return (round(xy[0] / (KM_PER_DEG * COS_LAT0), 5),
            round(xy[1] / KM_PER_DEG, 5))


def simplify(points, tol, classes=None):
    """Iterative Douglas-Peucker on scaled (km) points; keeps endpoints.

    If classes is provided, returns (simplified_points, kept_classes).
    Otherwise returns simplified_points (backward compatible).
    """
    n = len(points)
    if n <= 2:
        return (points, classes) if classes is not None else points
    keep = [False] * n
    keep[0] = keep[-1] = True
    stack = [(0, n - 1)]
    while stack:
        i, j = stack.pop()
        if j <= i + 1:
            continue
        ax, ay = points[i]
        bx, by = points[j]
        dx, dy = bx - ax, by - ay
        seg_len = math.hypot(dx, dy)
        best, best_k = -1.0, -1
        for k in range(i + 1, j):
            px, py = points[k]
            if seg_len < 1e-12:
                d = math.hypot(px - ax, py - ay)
            else:
                d = abs(dy * (px - ax) - dx * (py - ay)) / seg_len
            if d > best:
                best, best_k = d, k
        if best > tol:
            keep[best_k] = True
            stack.append((i, best_k))
            stack.append((best_k, j))
    result_pts = [p for p, k in zip(points, keep) if k]
    if classes is not None:
        result_cls = [c for c, k in zip(classes, keep) if k]
        return (result_pts, result_cls)
    return result_pts


def project_stop(px, py, poly):
    """Nearest point on polyline -> (pos_float, dist_km) or None if too far."""
    best_d, best_pos = STOP_MAX_DEV_KM + 1, None
    for i in range(len(poly) - 1):
        ax, ay = poly[i]
        bx, by = poly[i + 1]
        dx, dy = bx - ax, by - ay
        ll = dx * dx + dy * dy
        if ll < 1e-18:
            t, cx, cy = 0.0, ax, ay
        else:
            t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / ll))
            cx, cy = ax + t * dx, ay + t * dy
        d = math.hypot(px - cx, py - cy)
        if d < best_d:
            best_d, best_pos = d, i + t
    if best_pos is None or best_d > STOP_MAX_DEV_KM:
        return None
    return (best_pos, best_d)


# ---------- OSM fetching ----------

def fetch_relations(refresh):
    q = (f'[out:json][timeout:120];('
         f'relation["route"~"^(bus|trolleybus|tram|subway|light_rail|train|boat)$"]'
         f'({S},{W},{N},{E}););out tags;')
    data = overpass(q, "relations_tags", refresh)
    out = []
    for e in data.get("elements", []):
        t = e.get("tags", {})
        out.append({"id": e["id"], "route": t.get("route", ""),
                    "ref": t.get("ref", ""), "name": t.get("name", "")})
    return out


def fetch_members(rel_ids, refresh):
    """Ordered member lists for the candidate relations (chunked queries).

    Overpass QL has no comma-separated id lists — multiple ids must be a
    union of single-id statements: (rel(1); rel(2););out;
    """
    members = {}
    for i in range(0, len(rel_ids), 60):
        chunk = rel_ids[i:i + 60]
        body = "".join(f"rel({x});" for x in chunk)
        q = f"[out:json][timeout:180];({body});out;"
        data = overpass(q, f"members_{chunk[0]}", refresh)
        for e in data.get("elements", []):
            members[e["id"]] = [
                {"type": m.get("type"), "ref": m.get("ref") or m.get("id"),
                 "role": m.get("role", "")}
                for m in e.get("members", [])]
        time.sleep(8)
    return members


def fetch_rail_ways(refresh):
    q = (f'[out:json][timeout:240];way["railway"~"{RAILWAY_RE}"]'
         f'({S},{W},{N},{E});out geom;')
    data = overpass(q, "rail_ways", refresh)
    idx = {}
    for e in data.get("elements", []):
        if e["type"] != "way":
            continue
        geom = [[g["lon"], g["lat"]] for g in e.get("geometry", [])]
        idx[e["id"]] = (geom, e.get("tags", {}))
    return idx


def fetch_road_ways(way_ids, refresh):
    idx = {}
    ids = sorted(way_ids)
    for i in range(0, len(ids), 1000):
        chunk = ids[i:i + 1000]
        body = "".join(f"way({x});" for x in chunk)
        q = f"[out:json][timeout:240];({body});out geom;"
        data = overpass(q, f"road_ways_{chunk[0]}", refresh)
        for e in data.get("elements", []):
            if e["type"] != "way":
                continue
            geom = [[g["lon"], g["lat"]] for g in e.get("geometry", [])]
            idx[e["id"]] = (geom, e.get("tags", {}))
        time.sleep(20)
    return idx


def build_polyline(member_list, rail_idx, road_idx):
    """Concatenate member-way geometries in member order (km-scaled).

    Returns (pts, missing, classes): classes is parallel to pts — the
    classify_way_tags result of each point's source way (Task 4 heights).
    """
    pts, classes, missing = [], [], 0
    for m in member_list:
        if m["type"] != "way" or m["ref"] is None:
            continue
        entry = rail_idx.get(m["ref"]) or road_idx.get(m["ref"])
        if entry is None:
            missing += 1
            continue
        g, tags = entry
        if len(g) < 2:
            missing += 1
            continue
        cls = classify_way_tags(tags)
        gs = [scale(p) for p in g]
        if pts and math.dist(pts[-1], gs[0]) < 1e-6:
            gs = gs[1:]
        elif pts and math.dist(pts[-1], gs[-1]) < 1e-6:
            gs = gs[::-1][1:]
        pts.extend(gs)
        classes.extend([cls] * len(gs))
    return pts, missing, classes


# ---------- main ----------

def _new_line_stats():
    return {"shaped": 0, "no_rel": 0, "no_proj": 0, "nonmono": 0}


def main():
    refresh = "--refresh" in sys.argv
    T = load_transit()
    stops = T["stops"]
    trips = T["trips"]

    # line index: (line, kind) -> stop idx set, and the richest sample trip
    line_stops, sample = {}, {}
    for line, kind, head, calls in trips:
        key = (line, kind)
        line_stops.setdefault(key, set()).update(c[2] for c in calls)
        if key not in sample or len(calls) > len(sample[key][3]):
            sample[key] = (line, kind, head, calls)

    print("fetching OSM route relations ...")
    rels = fetch_relations(refresh)
    by_ref = {}
    for r in rels:
        by_ref.setdefault((r["route"], r["ref"].casefold()), []).append(r)

    candidates = {}   # (line, kind) -> [relation dicts]
    for key in line_stops:
        line, kind = key
        routes = KIND_ROUTES.get(kind)
        if routes is None:
            continue
        for route in sorted(routes):
            for r in by_ref.get((route, line.casefold()), []):
                candidates.setdefault(key, []).append(r)
    n_rels = sum(len(v) for v in candidates.values())
    print(f"matched {len(candidates)}/{len(line_stops)} lines to OSM relations "
          f"({n_rels} relations total)")

    rel_ids = sorted({r["id"] for v in candidates.values() for r in v})
    ref_of = {r["id"]: r for v in candidates.values() for r in v}
    print(f"fetching members of {len(rel_ids)} relations ...")
    members = fetch_members(rel_ids, refresh)

    print("fetching railway way geometry (bbox) ...")
    rail_idx = fetch_rail_ways(refresh)
    road_ids = set()
    for rid in rel_ids:
        if ref_of[rid]["route"] in ("bus", "trolleybus"):
            road_ids.update(m["ref"] for m in members.get(rid, [])
                            if m["type"] == "way" and m["ref"] is not None)
    print(f"fetching {len(road_ids)} road ways for bus/trolleybus relations ...")
    road_idx = fetch_road_ways(road_ids, refresh) if road_ids else {}

    # build + simplify + orient one polyline per relation
    polys = {}   # rel_id -> {"pts": [scaled...], "missing": int} or None
    for key, relist in candidates.items():
        sample_calls = sample[key][3]
        sample_stops = [c[2] for c in sample_calls]
        for r in relist:
            pts, missing, classes = build_polyline(
                members.get(r["id"], []), rail_idx, road_idx)
            if len(pts) < 2:
                polys[r["id"]] = None
                continue
            pts, classes = simplify(pts, SIMIFY_TOL_KM, classes)
            # orient: the sample trip's stops should project increasingly
            proj = [project_stop(*scale(stops[s]), pts) for s in sample_stops]
            got = [(i, p[0]) for i, p in enumerate(proj) if p]
            if len(got) >= 2 and got[-1][1] < got[0][1]:
                pts = pts[::-1]
                classes = classes[::-1]
            polys[r["id"]] = {"pts": pts, "missing": missing, "classes": classes,
                              "n_members": len(members.get(r["id"], []))}

    # project every stop of every line onto each candidate relation
    projections = {}   # (rel_id, stop_idx) -> pos float
    for key, relist in candidates.items():
        for r in relist:
            poly = polys.get(r["id"])
            if not poly or not poly["pts"]:
                continue
            pts = poly["pts"]
            for s in line_stops[key]:
                lon, lat, _ = stops[s]
                pr = project_stop(lon * KM_PER_DEG * COS_LAT0,
                                  lat * KM_PER_DEG, pts)
                if pr:
                    projections[(r["id"], s)] = pr[0]

    # assign shapes per trip
    shapes_out, shape_of, flags_out = [], {}, []
    trip_refs = []
    stats = {"shaped": 0, "no_rel": 0, "no_proj": 0, "nonmono": 0}
    per_line = {}
    for line, kind, head, calls in trips:
        key = (line, kind)
        relist = sorted(candidates.get(key, []), key=lambda r: r["id"])
        if not relist:
            trip_refs.append(None)
            stats["no_rel"] += 1
            per_line.setdefault(key, _new_line_stats())["no_rel"] += 1
            continue
        stop_order = [c[2] for c in calls]
        chosen = None
        saw_all_projected = False
        for r in relist:
            poly = polys.get(r["id"])
            if not poly or not poly["pts"]:
                continue
            poss = [projections.get((r["id"], s)) for s in stop_order]
            if any(p is None for p in poss):
                continue
            saw_all_projected = True
            if all(b >= a - 1e-9 for a, b in zip(poss, poss[1:])):
                chosen = (r["id"], poss, False)
                break
            if all(b <= a + 1e-9 for a, b in zip(poss, poss[1:])):
                chosen = (r["id"], poss, True)
                break
        if chosen is None:
            reason = "nonmono" if saw_all_projected else "no_proj"
            stats[reason] += 1
            trip_refs.append(None)
            per_line.setdefault(key, _new_line_stats())[reason] += 1
            continue
        rid, poss, rev = chosen
        # classes parallel to this relation's points; an all-surface shape
        # gets a null entry, not a zero list (ledger ruling, Task 3)
        shape_classes = polys[rid]["classes"]
        flag_entry = shape_classes if any(c > 0 for c in shape_classes) else None
        # emit only the orientation a trip actually uses — emitting both would
        # leave an orphan polyline whenever a relation's first trip is reversed
        if rev:
            rev_key = (rid, True)
            if rev_key not in shape_of:
                shapes_out.append(
                    [unscale(p) for p in reversed(polys[rid]["pts"])])
                flags_out.append(
                    list(reversed(flag_entry)) if flag_entry else None)
                shape_of[rev_key] = len(shapes_out) - 1
            si = shape_of[rev_key]
            n = len(shapes_out[si]) - 1
            # reversed polyline: original point j sits at n - j; keep travel
            # order so positions stay increasing (a reversed list here would
            # animate vehicles backwards)
            poss = [n - p for p in poss]
        else:
            if rid not in shape_of:
                shapes_out.append([unscale(p) for p in polys[rid]["pts"]])
                flags_out.append(flag_entry)
                shape_of[rid] = len(shapes_out) - 1
            si = shape_of[rid]
        trip_refs.append([si, [round(p, 3) for p in poss]])
        stats["shaped"] += 1
        per_line.setdefault(key, _new_line_stats())["shaped"] += 1

    out = {"shapes": shapes_out, "trips": trip_refs}
    # only emit flags if at least one shape has non-surface points
    if any(cls is not None for cls in flags_out):
        out["flags"] = flags_out
    with open("shapes.js", "w", encoding="utf-8") as f:
        f.write("window.SHAPES=" + json.dumps(out, separators=(",", ":"),
                                              ensure_ascii=False) + ";\n")
    size = os.path.getsize("shapes.js")

    print(f"\nshapes.js written: {size/1e6:.2f} MB, {len(shapes_out)} polylines")
    print(f"trips: {stats['shaped']} shaped, {stats['no_rel']} no OSM relation, "
          f"{stats['no_proj']} stops off geometry (>120 m), "
          f"{stats['nonmono']} non-monotonic stop order")
    print("\nper-line coverage (shaped/total):")
    for key in sorted(per_line, key=str):
        pl = per_line[key]
        total = sum(pl.values())
        flag = "" if pl["shaped"] else "   <-- no geometry"
        print(f"  {key[0]}/{key[1]}: {pl['shaped']}/{total}{flag}")
    zero = [k for k, pl in per_line.items() if not pl["shaped"]]
    if zero:
        print("\nzero-coverage lines — candidate relations:")
        for key in sorted(zero, key=str):
            pl = per_line[key]
            relist = sorted(candidates.get(key, []), key=lambda r: r["id"])
            if not relist:
                print(f"  {key[0]}/{key[1]}: no OSM relation matched "
                      f"({pl['no_rel']} trips)")
                continue
            print(f"  {key[0]}/{key[1]}: {pl['no_proj']} trips stops-off-geometry, "
                  f"{pl['nonmono']} non-monotonic")
            for r in relist:
                p = polys.get(r["id"])
                if not p or not p["pts"]:
                    n_mem = p["n_members"] if p else len(members.get(r["id"], []))
                    n_miss = p["missing"] if p else "?"
                    print(f"      rel {r['id']} ref={r['ref']!r} {r['name']!r}: "
                          f"no usable geometry (members={n_mem}, missing={n_miss})")
                    continue
                n_stops = len(line_stops[key])
                n_proj = sum(1 for s in line_stops[key]
                             if (r["id"], s) in projections)
                print(f"      rel {r['id']} ref={r['ref']!r} {r['name']!r}: "
                      f"pts={len(p['pts'])} members={p['n_members']} "
                      f"missing={p['missing']} stops projected {n_proj}/{n_stops}")
    gaps = [(rid, p["missing"], p["n_members"]) for rid, p in polys.items()
            if p and p["missing"] and p["missing"] / max(1, p["n_members"]) > 0.3]
    if gaps:
        print(f"\nrelations with >30% member ways missing from bbox: {len(gaps)}")


if __name__ == "__main__":
    main()