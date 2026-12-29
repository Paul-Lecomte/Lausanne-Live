async function startTransit(viewer) {
  const C = Cesium, T = window.TRANSIT;
  const panel = document.createElement('div');
  panel.style.cssText = 'position:fixed;right:12px;left:12px;bottom:calc(70px + env(safe-area-inset-bottom,0px));max-width:420px;margin-left:auto;background:#fff;color:#14232b;padding:12px';
  document.body.append(panel);
  if (!T) { panel.textContent = 'No timetable yet. Run build_data.py, then reload.'; return; }
  panel.innerHTML = '<b id="clock"></b> <span id="count"></span><br><input id="time" type="range" min="0" max="86399" step="60" style="width:100%" aria-label="Time of day"><div><button data-s="1">1×</button> <button data-s="10">10×</button> <button data-s="60">60×</button> <button id="now">Now</button></div><div id="info">Click a vehicle to follow it.</div><small>Scheduled positions: real OSM route geometry where mapped, straight lines otherwise (boats, unmapped lines). Tunnel depths and unsampled bridge decks are estimates. Data: opentransportdata.swiss + OSM</small>';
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

  const style = k => k === 1000 ? ['⛴️', '#1d70b8'] : k >= 1300 ? ['🚠', '#7b4fa0'] : (k >= 400 && k < 500) ? ['🚇', '#d6336c'] : (k >= 700 && k < 900) ? ['🚌', '#e8890c'] : (k >= 900 && k < 1000) ? ['🚊', '#2b8a3e'] : ['🚆', '#c92a2a'];
  const images = {};
  function badge(line, kind) {
    const key = kind + line;
    if (images[key]) return images[key];
    const [icon, color] = style(kind), c = document.createElement('canvas');
    c.width = 112; c.height = 52;
    const g = c.getContext('2d');
    g.fillStyle = color; g.beginPath(); g.roundRect(2, 2, 108, 48, 24); g.fill();
    g.strokeStyle = '#fff'; g.lineWidth = 4; g.stroke();
    g.textBaseline = 'middle'; g.font = '26px sans-serif'; g.fillText(icon, 10, 28);
    g.fillStyle = '#fff'; g.font = 'bold 24px sans-serif'; g.fillText(line, 46, 28, 58);
    return images[key] = c;
  }
  const layer = viewer.scene.primitives.add(new C.BillboardCollection());
  const vehicles = T.trips.map(([line, kind, head, calls], i) => ({ i, line, kind, head, calls,
    lastCallIdx: 0,
    b: layer.add({ id: i, show: false, image: badge(line, kind), scale: 0.5, position: pos[calls[0][2]], disableDepthTestDistance: Number.POSITIVE_INFINITY }) }));

  // Task 5: precompute sorted trip windows for binary search
  const activeTrips = T.trips
    .map(([line, kind, head, calls], i) => ({ i, first: calls[0][0], last: calls[calls.length - 1][1] }))
    .sort((a, b) => a.first - b.first);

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

  let time = zurich(), speed = 1, selected = null, last = performance.now(), ui = 0;
  $('time').oninput = e => { time = +e.target.value; };
  $('now').onclick = () => { time = zurich(); speed = 1; };
  panel.querySelectorAll('[data-s]').forEach(b => b.onclick = () => { speed = +b.dataset.s; });
  new C.ScreenSpaceEventHandler(viewer.scene.canvas).setInputAction(e => {
    const hit = viewer.scene.pick(e.position);
    selected = hit && typeof hit.id === 'number' ? vehicles[hit.id] : null;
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

  viewer.scene.preRender.addEventListener(() => {
    const now = performance.now();
    time = (time + (now - last) / 1000 * speed) % 86400; last = now;
    let count = 0;
    // Task 5: binary search for active trips, then iterate only those
    const activeIndices = findActiveTrips(time);
    for (const ti of activeIndices) {
      const v = vehicles[ti];
      const c = v.calls;
      // Check if trip is still running (last >= time)
      if (time > c[c.length - 1][1]) {
        v.b.show = false;
        continue;
      }
      v.b.show = true;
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
      v.b.scale = v === selected ? 0.8 : 0.5;
    }
    if (now - ui < 250) return;
    ui = now;
    $('clock').textContent = hm(time); $('time').value = time;
    $('count').textContent = count + ' vehicles moving, timetable for ' + T.date;
    $('info').textContent = !selected ? 'Click a vehicle to follow it.' : !selected.b.show ? 'This trip is not running now.' :
      (() => {
        const p = currentPoint(selected);
        const flag = p ? p.flag : 0;
        // label every estimate in the UI (ground rule); deck status is the
        // per-point truth, not merely "tileset loaded" (ledger ruling)
        let suffix = '';
        if (flag === 2 || flag === 3) suffix = ' 🚇 tunnel (depth estimated)';
        else if (flag === 1) suffix = (p && p.deck) ? ' 🌉 bridge (deck sampled)' : ' 🌉 bridge (deck height estimated)';
        return `Line ${selected.line} to ${selected.head}. Next: ${T.stops[selected.next[2]][2]} at ${hm(selected.next[0])}.${suffix}`;
      })();
    if (selected && selected.b.show) viewer.camera.lookAt(selected.b.position, new C.HeadingPitchRange(viewer.camera.heading, -0.7, 700));
    if (selected) viewer.camera.lookAtTransform(C.Matrix4.IDENTITY);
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
    const tunnelColor = C.Color.fromCssColorString('#d6336c').withAlpha(0.7);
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
