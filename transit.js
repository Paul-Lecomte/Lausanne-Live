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
  function shapeCart(si) {
    if (si in shapeCache) return shapeCache[si];
    const pts = S.shapes[si];
    // Task 4 heights: per-point surface class (0 surface, 1 elevated,
    // 2 underground layer -1, 3 underground layer <= -2); null = all surface
    const flags = (S.flags && S.flags[si]) ? S.flags[si] : null;
    const sc = pts.map(p => C.Cartographic.fromDegrees(p[0], p[1]));
    const heightsOf = (base) => sc.map((c, i) => {
      const flag = flags ? flags[i] : 0;
      const h = base[i];
      if (flag === 2) return h - 15;   // underground, layer -1 (estimated)
      if (flag === 3) return h - 30;   // underground, layer <= -2 (estimated)
      // Elevated and surface: TLM3D deck sampling lands in Task 5; until then
      // elevated points ride terrain + 2.5 m like surface ones
      return h + 2.5;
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
    b: layer.add({ id: i, show: false, image: badge(line, kind), scale: 0.5, position: pos[calls[0][2]], disableDepthTestDistance: Number.POSITIVE_INFINITY }) }));

  let time = zurich(), speed = 1, selected = null, last = performance.now(), ui = 0;
  $('time').oninput = e => { time = +e.target.value; };
  $('now').onclick = () => { time = zurich(); speed = 1; };
  panel.querySelectorAll('[data-s]').forEach(b => b.onclick = () => { speed = +b.dataset.s; });
  new C.ScreenSpaceEventHandler(viewer.scene.canvas).setInputAction(e => {
    const hit = viewer.scene.pick(e.position);
    selected = hit && typeof hit.id === 'number' ? vehicles[hit.id] : null;
  }, C.ScreenSpaceEventType.LEFT_CLICK);

  // Surface class (0-3) of a vehicle's current position; 0 when unknown or
  // off-geometry. Defined at startTransit scope: the info panel and Task 6's
  // badge tint both consume it (ledger ruling).
  const getFlag = (v) => {
    if (!S || !S.trips[v.i]) return 0;
    const [si, poss] = S.trips[v.i];
    const flags = (S.flags && S.flags[si]) ? S.flags[si] : null;
    if (!flags) return 0;
    // Find current position in the trip's call sequence
    const c = v.calls;
    let i = 0;
    while (i < c.length - 1 && time >= c[i + 1][0]) i++;
    const [, dep] = c[i], next = c[i + 1];
    if (!next || time <= dep) {
      const pos = poss[i];
      return flags[Math.floor(pos)] || 0;
    } else {
      const frac = Math.min(1, Math.max(0, (time - dep) / Math.max(1, next[0] - dep)));
      const p0 = poss[i], p1 = poss[i + 1];
      const pf = p0 + (p1 - p0) * frac;
      return flags[Math.floor(pf)] || 0;
    }
  };

  viewer.scene.preRender.addEventListener(() => {
    const now = performance.now();
    time = (time + (now - last) / 1000 * speed) % 86400; last = now;
    let count = 0;
    for (const v of vehicles) {
      const c = v.calls;
      v.b.show = time >= c[0][0] && time <= c[c.length - 1][1];
      if (!v.b.show) continue;
      count++;
      let i = 0;
      while (i < c.length - 1 && time >= c[i + 1][0]) i++;
      const [, dep, from] = c[i], next = c[i + 1];
      const ref = S ? S.trips[v.i] : null;
      const cart = ref ? shapeCart(ref[0]) : null;
      if (!next || time <= dep) {
        v.b.position = cart ? cart[Math.floor(ref[1][i])] : pos[from];
      } else {
        const frac = Math.min(1, Math.max(0, (time - dep) / Math.max(1, next[0] - dep)));
        if (cart) {
          const p0 = ref[1][i], p1 = ref[1][i + 1];
          const pf = Math.min(cart.length - 1, p0 + (p1 - p0) * frac);
          const k = Math.min(cart.length - 2, Math.floor(pf));
          v.b.position = C.Cartesian3.lerp(cart[k], cart[k + 1], Math.min(1, pf - k), new C.Cartesian3());
        } else {
          v.b.position = C.Cartesian3.lerp(pos[from], pos[next[2]], frac, new C.Cartesian3());
        }
      }
      v.next = next || c[i];
      v.b.scale = v === selected ? 0.8 : 0.5;
    }
    if (now - ui < 250) return;
    ui = now;
    $('clock').textContent = hm(time); $('time').value = time;
    $('count').textContent = count + ' vehicles moving, timetable for ' + T.date;
    $('info').textContent = !selected ? 'Click a vehicle to follow it.' : !selected.b.show ? 'This trip is not running now.' :
      (() => {
        const flag = getFlag(selected);
        // Task 5 adds the elevated-deck status once TLM3D sampling lands
        const suffix = (flag === 2 || flag === 3) ? ' 🚇 tunnel (depth estimated)' : '';
        return `Line ${selected.line} to ${selected.head}. Next: ${T.stops[selected.next[2]][2]} at ${hm(selected.next[0])}.${suffix}`;
      })();
    if (selected && selected.b.show) viewer.camera.lookAt(selected.b.position, new C.HeadingPitchRange(viewer.camera.heading, -0.7, 700));
    if (selected) viewer.camera.lookAtTransform(C.Matrix4.IDENTITY);
  });
}
