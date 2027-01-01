async function startTransit(viewer) {
  const C = Cesium, T = window.TRANSIT;
  const panel = document.createElement('div');
  panel.className = 'hud';
  document.body.append(panel);
  if (!T) { panel.textContent = 'No timetable yet. Run build_data.py, then reload.'; return; }
  panel.innerHTML =
    '<div class="hudhead"><span id="clock"></span><span id="count"></span></div>' +
    '<input id="time" type="range" min="0" max="86399" step="60" aria-label="Time of day">' +
    '<div class="seg" role="group" aria-label="Playback speed">' +
      '<button data-s="1">1×</button><button data-s="10">10×</button><button data-s="60">60×</button>' +
      '<button id="now">Now</button></div>' +
    '<div id="modes" role="group" aria-label="Filter by transport mode">' +
      '<button class="chip on" data-mode="bus" style="--c:var(--bus)" aria-pressed="true"><i aria-hidden="true"></i>Bus</button>' +
      '<button class="chip on" data-mode="tram" style="--c:var(--tram)" aria-pressed="true"><i aria-hidden="true"></i>Tram</button>' +
      '<button class="chip on" data-mode="metro" style="--c:var(--metro)" aria-pressed="true"><i aria-hidden="true"></i>Metro</button>' +
      '<button class="chip on" data-mode="train" style="--c:var(--train)" aria-pressed="true"><i aria-hidden="true"></i>Train</button>' +
      '<button class="chip on" data-mode="boat" style="--c:var(--boat)" aria-pressed="true"><i aria-hidden="true"></i>Boat</button>' +
      '<button class="chip on" data-mode="funicular" style="--c:var(--funicular)" aria-pressed="true"><i aria-hidden="true"></i>Cable</button>' +
    '</div>' +
    '<div class="fields">' +
    '<input id="linefilter" type="text" placeholder="Line, e.g. M2" aria-label="Filter by line">' +
    '<input id="stopsearch" type="text" placeholder="Search stops…" aria-label="Search stops" autocomplete="off"></div>' +
    '<div id="stopresults"></div>' +
    '<div id="info" class="info">Click a vehicle or a stop.</div>' +
    '<p class="fineprint">Scheduled positions: real OSM route geometry where mapped, straight lines otherwise (boats, unmapped lines). Tunnel depths and unsampled bridge decks are estimates. Data: opentransportdata.swiss + OSM</p>';
  const $ = id => document.getElementById(id);
  const zurich = () => { const [h, m, s] = new Date().toLocaleTimeString('en-GB', { timeZone: 'Europe/Zurich' }).split(':').map(Number); return h * 3600 + m * 60 + s; };
  const hm = s => new Date(((s + 86400) % 86400) * 1000).toISOString().slice(11, 16);

  const carto = T.stops.map(s => C.Cartographic.fromDegrees(s[0], s[1]));
  try { await C.sampleTerrain(viewer.terrainProvider, 13, carto); } catch (e) { console.warn(e); }
  const pos = carto.map(c => C.Cartesian3.fromRadians(c.longitude, c.latitude, (c.height || 600) + 2.5));

  // Task 3: real geometry from OSM route matching (build_shapes.py -> shapes.js).
  // S.trips[i] is null (straight-line fallback) or [shapeIdx, [posPerCall, ...]]
  // where pos is a float point index into S.shapes[shapeIdx], increasing along
  // the trip's direction of travel.
  const S = (window.SHAPES && Array.isArray(window.SHAPES.trips)
    && window.SHAPES.trips.length === T.trips.length) ? window.SHAPES : null;
  const shapeCache = {};
  // Task 5: TLM3D deck heights keyed "si:i" — consumed by shapeCart's build()
  // so a late terrain sample can never clobber a sampled deck (ledger ruling)
  const deckSample = {};
  function shapeCart(si) {
    if (si in shapeCache) return shapeCache[si];
    const pts = S.shapes[si];
    // Task 4 heights: per-point surface class (0 surface, 1 elevated,
    // 2 underground layer -1, 3 underground layer <= -2); null = all surface
    const flags = (S.flags && S.flags[si]) ? S.flags[si] : null;
    const sc = pts.map(p => C.Cartographic.fromDegrees(p[0], p[1]));
    const heightsOf = (base) => sc.map((c, i) => {
      const deck = deckSample[si + ':' + i];
      if (deck !== undefined) return deck + 2.5;  // sampled TLM3D bridge deck
      const flag = flags ? flags[i] : 0;
      const h = base[i];
      if (flag === 2) return h - 15;   // underground, layer -1 (estimated)
      if (flag === 3) return h - 30;   // underground, layer <= -2 (estimated)
      // Elevated without a deck sample: terrain + 8 m, labelled "estimated"
      // in the info panel (spec: unsampled bridge decks)
      if (flag === 1) return h + 8;
      return h + 2.5;                  // surface
    });
    const build = () => {
      const heights = heightsOf(sc.map(c => c.height || 600));
      shapeCache[si] = sc.map((c, i) =>
        C.Cartesian3.fromRadians(c.longitude, c.latitude, heights[i]));
    };
    // async: until the terrain sample resolves, callers fall back to straight lines
    C.sampleTerrain(viewer.terrainProvider, 12, sc).then(build).catch(() => {
      const heights = heightsOf(sc.map(() => 600));
      shapeCache[si] = sc.map((c, i) =>
        C.Cartesian3.fromRadians(c.longitude, c.latitude, heights[i]));
    });
    return null;
  }

  // Task 5: TLM3D bridge deck sampling. The HTML page calls this when the
  // bridges tileset finishes loading; defined inside startTransit because it
  // needs S, shapeCache and deckSample (ledger ruling).
  window.__bridgesReady = async (tileset) => {
    if (!S || !S.shapes) return;
    // collect every elevated point across all shapes
    const elevatedPoints = [], elevatedIndices = [];
    for (let si = 0; si < S.shapes.length; si++) {
      const flags = (S.flags && S.flags[si]) ? S.flags[si] : null;
      if (!flags) continue;
      const pts = S.shapes[si];
      for (let i = 0; i < pts.length; i++) {
        if (flags[i] === 1) {  // elevated
          elevatedPoints.push(C.Cartographic.fromDegrees(pts[i][0], pts[i][1]));
          elevatedIndices.push([si, i]);
        }
      }
    }
    if (!elevatedPoints.length) return;
    let heights;
    try {
      heights = await tileset.sampleHeightMostDetailed(elevatedPoints);
    } catch (e) {
      console.warn('TLM3D sampling failed, using estimated heights:', e);
      return;
    }
    let sampled = 0;
    for (let k = 0; k < elevatedIndices.length; k++) {
      const h = heights ? heights[k] : null;
      if (h === null || h === undefined || !isFinite(h)) continue;  // keep estimate
      const [si, i] = elevatedIndices[k];
      deckSample[si + ':' + i] = h;
      sampled++;
    }
    // rebuild cached entries so deck heights take effect; shapes not yet
    // cached pick the deck up when their terrain sample resolves
    for (const si of new Set(elevatedIndices.map(e => e[0]))) {
      delete shapeCache[si];
      shapeCart(si);
    }
    console.log('TLM3D tileset ready, sampled ' + sampled + '/' +
                elevatedIndices.length + ' bridge deck points');
  };
  // the tileset may have loaded before startTransit got this far — cover both
  // load orderings (ledger ruling on the Task 4/5 race)
  if (window.TILESETS && window.TILESETS.bridges) window.__bridgesReady(window.TILESETS.bridges);

  // UI redesign: mode colors shared by badges, chips and departure rows.
  const MODE_COLORS = { bus: '#f59f00', tram: '#40c057', metro: '#f06595', train: '#ff6b6b', boat: '#4dabf7', funicular: '#b197fc' };
  const modeColor = k => MODE_COLORS[modeOf(k)];
  // Lighten a hex color by amt% toward white (badge gradient top)
  const lighten = (hex, amt) => {
    const n = parseInt(hex.slice(1), 16);
    const f = v => Math.min(255, Math.round(v + (255 - v) * amt / 100));
    return 'rgb(' + f(n >> 16 & 255) + ',' + f(n >> 8 & 255) + ',' + f(n & 255) + ')';
  };
  // Shade a hex color by amt% toward black (negative) — used for the 3D
  // isometric body's side faces so they read as shadowed.
  const shade = (hex, amt) => {
    const n = parseInt(hex.slice(1), 16);
    const f = v => Math.max(0, Math.round(v * (1 + amt / 100)));
    return 'rgb(' + f(n >> 16 & 255) + ',' + f(n >> 8 & 255) + ',' + f(n & 255) + ')';
  };
  // White pictogram centered on (0,0) in a ~26px box; `color` is the badge
  // fill, used for cut-out details (windows, wheels) so they read at small sizes.
  function drawIcon(g, mode, color) {
    g.save();
    g.fillStyle = '#fff'; g.strokeStyle = '#fff';
    const box = (x, y, w, h, r) => { g.beginPath(); g.roundRect(x, y, w, h, r); g.fill(); };
    const wheel = (x, y, r) => { g.beginPath(); g.arc(x, y, r, 0, 7); g.fill(); };
    if (mode === 'bus') {
      box(-11, -7, 22, 12, 3);
      g.fillStyle = color; g.fillRect(-8, -4, 6, 5); g.fillRect(2, -4, 6, 5);
      g.fillStyle = '#fff'; wheel(-6, 6, 2.6); wheel(6, 6, 2.6);
    } else if (mode === 'tram') {
      g.lineWidth = 2; g.beginPath(); g.moveTo(0, -6); g.lineTo(-5, -12); g.moveTo(0, -6); g.lineTo(5, -12); g.stroke();
      box(-10, -6, 20, 12, 3);
      g.fillStyle = color; g.fillRect(-7, -3, 5, 5); g.fillRect(2, -3, 5, 5);
      g.fillStyle = '#fff'; wheel(-5, 7, 2.4); wheel(5, 7, 2.4);
    } else if (mode === 'metro') {
      g.font = '800 21px Inter, system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText('M', 0, 1);
    } else if (mode === 'train') {
      g.beginPath(); g.moveTo(-10, -7); g.lineTo(4, -7); g.quadraticCurveTo(11, -7, 11, 1); g.lineTo(11, 3); g.lineTo(-10, 3); g.closePath(); g.fill();
      g.fillStyle = color; g.fillRect(-7, -4, 5, 4); g.fillRect(0, -4, 5, 4);
      g.fillStyle = '#fff'; wheel(-5, 6, 2.4); wheel(6, 6, 2.4);
    } else if (mode === 'boat') {
      box(-5, -6, 9, 7, 1.5);
      g.fillRect(6, -6, 2.5, 7);
      g.beginPath(); g.moveTo(-12, 2); g.lineTo(12, 2); g.lineTo(7, 8); g.lineTo(-8, 8); g.closePath(); g.fill();
    } else { // funicular
      g.lineWidth = 2; g.beginPath(); g.moveTo(-12, -9); g.lineTo(12, -9); g.stroke();
      g.save(); g.rotate(-0.1);
      box(-6, -6, 12, 13, 2.5);
      g.fillStyle = color; g.fillRect(-3.5, -3, 7, 5);
      g.restore();
    }
    g.restore();
  }
  const images = {};
  // Vehicle badge: 3D isometric vehicle marker. Cesium's BillboardCollection
  // does NOT dedupe shared canvases in its texture atlas — every billboard
  // gets its own atlas slot — so 8000+ vehicles at 144x56 produced an
  // 18334x7246 atlas that exceeds the 16384px MAX_TEXTURE_SIZE and uploads
  // as black rectangles. Keeping the canvas small (96x40) keeps the packed
  // atlas under the limit. The marker is drawn as a shaded 3D isometric body
  // (top + two side faces) so vehicles read as solid objects, not flat pills.
  const BADGE_W = 96, BADGE_H = 40;
  function badge(line, kind) {
    const key = kind + line;
    if (images[key]) return images[key];
    const color = modeColor(kind), c = document.createElement('canvas');
    c.width = BADGE_W; c.height = BADGE_H;
    const g = c.getContext('2d');
    const cx = BADGE_W / 2, cy = BADGE_H / 2 + 2;
    // Isometric 3D body: a rounded box seen from above-front. Three shaded
    // faces (top brightest, left/right darker) give it volume.
    const bw = 30, bh = 16, bd = 11;  // body width, height, depth (iso)
    const topY = cy - bh - bd;
    // shadow ellipse on the "ground"
    g.fillStyle = 'rgba(0,0,0,.28)';
    g.beginPath(); g.ellipse(cx, cy + 6, bw * 0.62, 5, 0, 0, 7); g.fill();
    // left face (darkest)
    g.fillStyle = shade(color, -34);
    g.beginPath();
    g.moveTo(cx - bw / 2, topY + bd);
    g.lineTo(cx, topY + bd + bh);
    g.lineTo(cx, cy + bh);
    g.lineTo(cx - bw / 2, cy);
    g.closePath(); g.fill();
    // right face (mid)
    g.fillStyle = shade(color, -16);
    g.beginPath();
    g.moveTo(cx + bw / 2, topY + bd);
    g.lineTo(cx, topY + bd + bh);
    g.lineTo(cx, cy + bh);
    g.lineTo(cx + bw / 2, cy);
    g.closePath(); g.fill();
    // top face (brightest, mode color) with subtle gradient
    const grad = g.createLinearGradient(cx - bw / 2, topY, cx + bw / 2, topY + bd);
    grad.addColorStop(0, lighten(color, 26)); grad.addColorStop(1, color);
    g.fillStyle = grad;
    g.beginPath();
    g.moveTo(cx, topY);
    g.lineTo(cx + bw / 2, topY + bd);
    g.lineTo(cx, topY + bd + bh);
    g.lineTo(cx - bw / 2, topY + bd);
    g.closePath(); g.fill();
    // white outline around the whole body for contrast against imagery
    g.strokeStyle = 'rgba(255,255,255,.9)'; g.lineWidth = 1.5; g.lineJoin = 'round';
    g.beginPath();
    g.moveTo(cx, topY);
    g.lineTo(cx + bw / 2, topY + bd);
    g.lineTo(cx + bw / 2, cy);
    g.lineTo(cx, cy + bh);
    g.lineTo(cx - bw / 2, cy);
    g.lineTo(cx - bw / 2, topY + bd);
    g.closePath(); g.stroke();
    // mode pictogram on the top face
    g.save(); g.translate(cx, topY + bd + 1); g.scale(0.62, 0.62); drawIcon(g, modeOf(kind), color); g.restore();
    // line number badge at the bottom
    g.fillStyle = 'rgba(13,17,23,.82)';
    g.beginPath(); g.roundRect(cx - 20, cy + bh - 2, 40, 15, 7); g.fill();
    g.fillStyle = '#fff'; g.font = '800 12px Inter, system-ui, sans-serif';
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(line, cx, cy + bh + 5, 36);
    return images[key] = c;
  }
  // Task 6: transport-mode filter. Kind codes follow GTFS route_type semantics
  // (same ranges modeOf uses): 1000 boat, >=1300 funicular, 400-499 metro,
  // 700-899 bus, 900-999 tram, everything else train.
  const modeOf = k => k === 1000 ? 'boat' : k >= 1300 ? 'funicular'
    : (k >= 400 && k < 500) ? 'metro' : (k >= 700 && k < 900) ? 'bus'
    : (k >= 900 && k < 1000) ? 'tram' : 'train';
  const modesOn = new Set(['bus', 'tram', 'metro', 'train', 'boat', 'funicular']);
  let lineQuery = '';

  const layer = viewer.scene.primitives.add(new C.BillboardCollection());
  const vehicles = T.trips.map(([line, kind, head, calls], i) => ({ i, line, kind, head, calls,
    lastCallIdx: 0,
    b: layer.add({ id: i, show: false, image: badge(line, kind), scale: 0.7, position: pos[calls[0][2]], disableDepthTestDistance: Number.POSITIVE_INFINITY }) }));

  // Task 5: precompute sorted trip windows for binary search
  const activeTrips = T.trips
    .map(([line, kind, head, calls], i) => ({ i, first: calls[0][0], last: calls[calls.length - 1][1] }))
    .sort((a, b) => a.first - b.first);
  // Task 6: stop search. Index by lowercased name; first stop per name wins
  // (same platform, different direction, is redundant for search).
  const stopIndex = new Map();
  T.stops.forEach((s, i) => {
    const name = (s[2] || '').toLowerCase();
    if (name && !stopIndex.has(name)) stopIndex.set(name, i);
  });

  // Task 5: binary search to find trips that started before or at `time`
  function findActiveTrips(time) {
    let lo = 0, hi = activeTrips.length - 1, idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (activeTrips[mid].first <= time) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const result = [];
    for (let i = idx; i >= 0 && activeTrips[i].first <= time; i--) {
      result.push(activeTrips[i].i);
    }
    return result;
  }

  let time = zurich(), speed = 1, selected = null, selectedStop = null, last = performance.now(), ui = 0;
  $('time').oninput = e => { time = +e.target.value; };
  $('now').onclick = () => { time = zurich(); speed = 1; };
  panel.querySelectorAll('[data-s]').forEach(b => b.onclick = () => { speed = +b.dataset.s; });

  // Task 6: mode chips. One listener on #modes handles all six chips
  // (event delegation; the chips are re-created only if innerHTML is replaced).
  $('modes').onclick = e => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const mode = chip.dataset.mode;
    if (modesOn.has(mode)) { modesOn.delete(mode); chip.classList.remove('on'); chip.setAttribute('aria-pressed', 'false'); }
    else { modesOn.add(mode); chip.classList.add('on'); chip.setAttribute('aria-pressed', 'true'); }
  };
  // Task 6: line filter — case-insensitive substring on the line badge.
  $('linefilter').oninput = e => { lineQuery = e.target.value.trim().toLowerCase(); };

  // Task 6: stop search with 250 ms debounce. Substring match on stop name,
  // at most 6 results, click flies to the stop and opens its departures.
  let searchTimer = 0;
  $('stopsearch').oninput = e => {
    clearTimeout(searchTimer);
    const q = e.target.value.trim().toLowerCase();
    searchTimer = setTimeout(() => {
      const out = $('stopresults');
      out.innerHTML = '';
      if (!q) return;
      const hits = [];
      for (const [name, idx] of stopIndex) {
        if (name.includes(q)) hits.push(idx);
        if (hits.length >= 6) break;
      }
      for (const idx of hits) {
        const s = T.stops[idx];
        const b = document.createElement('button');
        b.className = 'stopresult';
        b.textContent = s[2];
        b.onclick = () => {
          viewer.camera.flyTo({ destination: C.Cartesian3.fromDegrees(s[0], s[1], 1200), duration: 1.5, orientation: { heading: 0, pitch: C.Math.toRadians(-35), roll: 0 } });
          showDepartures(idx);
        };
        out.append(b);
      }
      if (!hits.length) out.textContent = 'No stops found.';
    }, 250);
  };

  // Task 6: next departures at a stop, shown in #info. Uses the same
  // scheduled-timetable data as vehicle positions — never invented.
  function showDepartures(stopIdx) {
    selected = null;
    selectedStop = stopIdx;
    const rows = [];
    for (const [line, kind, head, calls] of T.trips) {
      for (const [arr, dep, from] of calls) {
        if (from !== stopIdx) continue;
        if (dep < time - 30) continue;  // departed a while ago; skip
        rows.push({ dep, line, kind, head });
      }
    }
    rows.sort((a, b) => a.dep - b.dep);
    const next = rows.slice(0, 5);
    if (!next.length) {
      $('info').textContent = 'No departures at ' + T.stops[stopIdx][2] + ' later today.';
      return;
    }
    $('info').innerHTML = '<div class="dephead"><b>' + T.stops[stopIdx][2] + '</b><span>next departures</span></div>' + next.map(r => {
      const mins = Math.round((r.dep - time) / 60);
      const when = mins <= 0 ? 'now' : mins === 1 ? '1 min' : mins + ' min';
      return '<div class="dep"><span class="linebadge" style="background:' + modeColor(r.kind) + '">' + r.line + '</span>' +
        '<span class="dest">to ' + r.head + '</span><span class="when">' + hm(r.dep) + ' · ' + when + '</span></div>';
    }).join('');
  }

  new C.ScreenSpaceEventHandler(viewer.scene.canvas).setInputAction(e => {
    const hit = viewer.scene.pick(e.position);
    if (hit && typeof hit.id === 'number') {
      selected = vehicles[hit.id];
      selectedStop = null;
      $('stopresults').innerHTML = '';
      $('stopsearch').value = '';
    } else {
      // Task 6: click a stop billboard → departures panel. Stops are point
      // primitives added elsewhere; for now just clear selection on empty click.
      selected = null;
      selectedStop = null;
    }
  }, C.ScreenSpaceEventType.LEFT_CLICK);

  // Current position of a vehicle along its shape: { si, i (point index),
  // flag (0-3 surface class), deck (TLM3D height sampled for this point) }.
  // null when the trip has no shape. Defined at startTransit scope: the info
  // panel and Task 6's badge tint both consume it (ledger ruling).
  const currentPoint = (v) => {
    if (!S || !S.trips[v.i]) return null;
    const [si, poss] = S.trips[v.i];
    const pts = S.shapes[si];
    if (!pts || !pts.length) return null;
    // Find current position in the trip's call sequence
    const c = v.calls;
    let i = 0;
    while (i < c.length - 1 && time >= c[i + 1][0]) i++;
    const [, dep] = c[i], next = c[i + 1];
    let pf;
    if (!next || time <= dep) {
      pf = poss[i];
    } else {
      const frac = Math.min(1, Math.max(0, (time - dep) / Math.max(1, next[0] - dep)));
      pf = poss[i] + (poss[i + 1] - poss[i]) * frac;
    }
    const pi = Math.min(pts.length - 1, Math.max(0, Math.floor(pf)));
    const flags = (S.flags && S.flags[si]) ? S.flags[si] : null;
    return { si, i: pi,
      flag: flags ? (flags[pi] || 0) : 0,
      deck: deckSample[si + ':' + pi] !== undefined };
  };
  const getFlag = (v) => { const p = currentPoint(v); return p ? p.flag : 0; };

  // Task 6: flicker fix. The binary-search loop only visits trips whose
  // window *starts* before `time`, so a trip whose window has ended keeps
  // whatever `show` it had last frame (stale flicker). Track the set of
  // shown vehicles and hide the ones no longer active each frame.
  const shownNow = new Set();

  viewer.scene.preRender.addEventListener(() => {
    const now = performance.now();
    time = (time + (now - last) / 1000 * speed) % 86400; last = now;
    let count = 0;
    // Task 5: binary search for active trips, then iterate only those
    const activeIndices = findActiveTrips(time);
    // Task 6: reset shown-set; rebuild as we visit active trips
    const newShown = new Set();
    for (const ti of activeIndices) {
      const v = vehicles[ti];
      const c = v.calls;
      // Check if trip is still running (last >= time)
      if (time > c[c.length - 1][1]) {
        v.b.show = false;
        continue;
      }
      // Task 6: mode + line filter gate
      const mode = modeOf(v.kind);
      if (!modesOn.has(mode)) { v.b.show = false; continue; }
      if (lineQuery && !v.line.toLowerCase().includes(lineQuery)) { v.b.show = false; continue; }
      v.b.show = true;
      newShown.add(ti);
      count++;

      // Task 5: use cached call index, re-scan only when time crosses a boundary
      if (time < c[v.lastCallIdx][0]) {
        // Time went backward (slider moved back), reset cache
        v.lastCallIdx = 0;
      }
      while (v.lastCallIdx < c.length - 1 && time >= c[v.lastCallIdx + 1][0]) {
        v.lastCallIdx++;
      }
      const [, dep, from] = c[v.lastCallIdx], next = c[v.lastCallIdx + 1];

      const ref = S ? S.trips[v.i] : null;
      const cart = ref ? shapeCart(ref[0]) : null;
      if (!next || time <= dep) {
        v.b.position = cart ? cart[Math.floor(ref[1][v.lastCallIdx])] : pos[from];
      } else {
        const frac = Math.min(1, Math.max(0, (time - dep) / Math.max(1, next[0] - dep)));
        if (cart) {
          const p0 = ref[1][v.lastCallIdx], p1 = ref[1][v.lastCallIdx + 1];
          const pf = Math.min(cart.length - 1, p0 + (p1 - p0) * frac);
          const k = Math.min(cart.length - 2, Math.floor(pf));
          v.b.position = C.Cartesian3.lerp(cart[k], cart[k + 1], Math.min(1, pf - k), new C.Cartesian3());
        } else {
          v.b.position = C.Cartesian3.lerp(pos[from], pos[next[2]], frac, new C.Cartesian3());
        }
      }
      // X-ray badges (Task 6): underground vehicles render translucent so the
      // badge reads as "seen through" the terrain; toggle-guarded so the Color
      // is not reallocated every frame
      const underground = getFlag(v) >= 2;
      if (v.b._xray !== underground) {
        v.b._xray = underground;
        v.b.color = underground ? C.Color.fromBytes(255, 255, 255, 115) : C.Color.WHITE;
      }
      v.next = next || c[v.lastCallIdx];
      v.b.scale = v === selected ? 0.7 : 0.5;
    }
    // Task 6: hide every vehicle shown last frame but not in newShown (flicker fix)
    for (const ti of shownNow) if (!newShown.has(ti)) vehicles[ti].b.show = false;
    shownNow.clear();
    for (const ti of newShown) shownNow.add(ti);
    if (now - ui < 250) return;
    ui = now;
    $('clock').textContent = hm(time); $('time').value = time;
    $('count').textContent = count + ' vehicles moving, timetable for ' + T.date;
    // Task 6: if a stop is selected, don't overwrite its departures;
    // if a vehicle is selected, show vehicle info (unless trip ended).
    if (!selected && selectedStop === null) {
      $('info').textContent = 'Click a vehicle or a stop.';
    } else if (selected && !selected.b.show) {
      $('info').textContent = 'This trip is not running now.';
    } else if (selected) {
      $('info').textContent = (() => {
        const p = currentPoint(selected);
        const flag = p ? p.flag : 0;
        // label every estimate in the UI (ground rule); deck status is the
        // per-point truth, not merely "tileset loaded" (ledger ruling)
        let suffix = '';
        if (flag === 2 || flag === 3) suffix = ' 🚇 tunnel (depth estimated)';
        else if (flag === 1) suffix = (p && p.deck) ? ' 🌉 bridge (deck sampled)' : ' 🌉 bridge (deck height estimated)';
        return `Line ${selected.line} to ${selected.head}. Next: ${T.stops[selected.next[2]][2]} at ${hm(selected.next[0])}.${suffix}`;
      })();
    }
    // Task 6: smooth follow camera. Track the selected vehicle via Cesium's
    // native lookAtTracking; reset when selection clears.
    if (selected && selected.b.show) {
      viewer.camera.lookAt(selected.b.position, new C.HeadingPitchRange(viewer.camera.heading, -0.7, 700));
    } else if (viewer.camera._lookAtTarget) {
      viewer.camera.lookAtTransform(C.Matrix4.IDENTITY);
      viewer.camera._lookAtTarget = null;
    }
    if (selected) viewer.camera._lookAtTarget = selected;
  });

  // Task 6: dashed surface traces for underground runs — the x-ray companion.
  // Async (ledger ruling): terrain is sampled first so lines sit at
  // terrain+3 m; unsampled Cartographic heights would float at ellipsoid+3.
  async function createTunnelLines() {
    if (!S || !S.flags) return;
    // collect every underground run of >= 2 consecutive points
    const runs = [];
    for (let si = 0; si < S.shapes.length; si++) {
      const flags = S.flags[si];
      if (!flags) continue;
      const pts = S.shapes[si];
      let runStart = -1;
      for (let i = 0; i <= pts.length; i++) {
        const isUnderground = i < pts.length && (flags[i] === 2 || flags[i] === 3);
        if (isUnderground && runStart === -1) {
          runStart = i;
        } else if (!isUnderground && runStart !== -1) {
          if (i - runStart >= 2) runs.push(pts.slice(runStart, i));
          runStart = -1;
        }
      }
    }
    if (!runs.length) return;
    const allPts = runs.flat().map(p => C.Cartographic.fromDegrees(p[0], p[1]));
    let sampled;
    try {
      sampled = await C.sampleTerrain(viewer.terrainProvider, 12, allPts);
    } catch (e) {
      console.warn('tunnel line terrain sample failed:', e);
      sampled = allPts;
    }
    const tunnelColor = C.Color.fromCssColorString('#f06595').withAlpha(0.7);
    let material;
    try {
      material = new C.PolylineDashMaterialProperty({ color: tunnelColor, dashLength: 16.0 });
    } catch (e) {
      material = tunnelColor;  // spec-sanctioned fallback: translucent solid
    }
    let k = 0;
    for (const run of runs) {
      const positions = run.map(p => {
        const c = sampled[k++];
        return C.Cartesian3.fromRadians(c.longitude, c.latitude, (c.height || 600) + 3);
      });
      viewer.entities.add({
        polyline: { positions, width: 4, material, clampToGround: false }
      });
    }
    console.log('tunnel surface lines drawn:', runs.length);
  }
  createTunnelLines().catch(e => console.warn('tunnel lines:', e));
}
