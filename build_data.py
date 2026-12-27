"""Usage: python3 build_data.py [gtfs.zip] [YYYYMMDD]  -> data.js (Lausanne area, one day)"""
import csv, io, json, os, sys, zipfile, datetime as dt, urllib.request
URL = "https://data.opentransportdata.swiss/en/dataset/timetable-2027-gtfs2020/permalink"
W, S, E, N = 6.50, 46.47, 6.75, 46.59
path = sys.argv[1] if len(sys.argv) > 1 else "gtfs.zip"
if not os.path.exists(path):
    print("Downloading timetable (about 100 MB)...")
    urllib.request.urlretrieve(URL, path)
day = dt.datetime.strptime(sys.argv[2], "%Y%m%d").date() if len(sys.argv) > 2 else dt.date.today()
z = zipfile.ZipFile(path)
def rows(name):
    return csv.DictReader(io.TextIOWrapper(z.open(name), "utf-8-sig"))

def active(d):
    key, weekday = d.strftime("%Y%m%d"), d.strftime("%A").lower()
    ids = {r["service_id"] for r in rows("calendar.txt")
           if r[weekday] == "1" and r["start_date"] <= key <= r["end_date"]}
    for r in rows("calendar_dates.txt"):
        if r["date"] == key:
            (ids.add if r["exception_type"] == "1" else ids.discard)(r["service_id"])
    return ids

today, before = active(day), active(day - dt.timedelta(1))
stops, index = [], {}
for r in rows("stops.txt"):
    lat, lon = float(r["stop_lat"]), float(r["stop_lon"])
    if W <= lon <= E and S <= lat <= N:
        index[r["stop_id"]] = len(stops)
        stops.append([round(lon, 6), round(lat, 6), r["stop_name"]])
routes = {r["route_id"]: (r["route_short_name"], int(r["route_type"])) for r in rows("routes.txt")}
trips = {r["trip_id"]: r for r in rows("trips.txt") if r["service_id"] in today | before}

def secs(t):
    h, m, s = map(int, t.split(":"))
    return h * 3600 + m * 60 + s

print("Reading stop times (this is the slow part)...")
calls = {}
for r in rows("stop_times.txt"):
    if r["trip_id"] in trips and r["stop_id"] in index:
        calls.setdefault(r["trip_id"], []).append((int(r["stop_sequence"]),
            secs(r["arrival_time"]), secs(r["departure_time"]), index[r["stop_id"]]))
out = []
for tid, c in calls.items():
    t = trips[tid]
    if len(c) < 2:
        continue
    c.sort()
    line, kind = routes[t["route_id"]]
    head = t.get("trip_headsign", "")
    in_today = t["service_id"] in today
    in_before = t["service_id"] in before
    # GTFS allows times past 24:00 (e.g. 87720 = 00:22 next day); the map clock
    # wraps at 86400, so past-midnight operation needs shifted copies.
    crosses = c[-1][2] > 86400        # trip runs past midnight (last departure)
    starts_after = c[0][1] >= 86400   # first in-area arrival is at/after midnight
                                      # (the map clock wraps, so it never equals 86400)
    if in_before and crosses:
        # Previous day's service still running at 00:00: shift onto today's clock.
        out.append([line, kind, head, [[a - 86400, d - 86400, s] for _, a, d, s in c]])
    if in_today:
        if not starts_after:
            # Visible from its start until 24:00 (or its real end, if earlier).
            out.append([line, kind, head, [[a, d, s] for _, a, d, s in c]])
        if crosses and not in_before:
            # Keep it visible from 00:00 to its real end; when the service also
            # ran yesterday, the before-branch above already emitted this copy.
            out.append([line, kind, head, [[a - 86400, d - 86400, s] for _, a, d, s in c]])
with open("data.js", "w", encoding="utf-8") as f:
    f.write("window.TRANSIT=" + json.dumps({"date": day.isoformat(), "stops": stops, "trips": out}, ensure_ascii=False, separators=(",", ":")) + ";")
print(f"data.js: {len(out)} trips, {len(stops)} stops, {day}")
