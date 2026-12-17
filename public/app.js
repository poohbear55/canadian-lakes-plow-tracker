// Canadian Lakes Public Plow Tracker — frontend.
// One page, no framework. Live updates arrive over Server-Sent Events
// (/api/events); the map is never reloaded — pins glide and road colours
// change in place. Coverage is progressive: the server splits each road
// into ~20 m sub-segments and reports which are covered; the base line
// stays the truck colour and covered sections draw green on top, so a
// road only counts DONE (fully green) once both ends have been reached.
// Breadcrumb trail: state.trails carries each visible truck's path for
// this run; it draws as a black dotted line, on-road or off, so an extra
// road that isn't on the map still shows where the truck actually went.
// (Black, not the truck colour, so it stands out against the red/orange/
// purple roads and the green covered sections.)
// Driver links (?driver=1&truck=N) lock the phone to that truck for
// tracking/marking and its own road list: no admin view, no truck
// switcher, ever. But everyone sees everyone (2026-12-13): every PIN
// sees all five vehicles' pins, dotted trails and green progress on
// one big north+south map. Trucks: 1 Red, 2 Orange, 3 Backhoe,
// 4 Road Grader (dark green), 5 North Truck (blue); the 5 shared
// north roads (trucks:[4,5]) draw pink/magenta until done.
// Start/Stop tracking + Follow my truck (fixed 2026-12-15): the sticky
// track bar under the Plow|Salt tabs shows in EVERY unlocked view —
// driver links (locked to their truck), plain page + truck PIN (that
// truck), and admin (with a "Track as" selector for any truck: plow
// 1-5 incl. North Truck/grader/backhoe, salt 1-3). Admin PIN posts
// positions for the selected truck; server accepts it for any truck
// in both systems. Reset/Test run stay admin-only, never driver links.
// Admin-only Test run (2026-12-13): simulates all five trucks driving
// their routes at once, posting positions with the admin PIN already
// entered (server accepts it for any truck). Never on driver links.
(function () {
  'use strict';
  // One frontend, two systems: plow (default) and salt (/salt.html sets
  // window.TRACKER_CONFIG before loading this file). Salt is completely
  // separate — own API namespace, own PIN storage, three trucks sharing
  // one route list.
  const CFG = window.TRACKER_CONFIG || {};
  const API = CFG.apiBase || '/api';
  const STORE = CFG.storagePrefix || 'plow';
  const params = new URLSearchParams(location.search);
  const isDriverLink = params.get('driver') === '1' || location.hash.indexOf('driver') >= 0;
  const ALL_TRUCKS = CFG.trucks ? Object.keys(CFG.trucks).map(Number) : [1, 2, 3, 4, 5];
  const linkTruck = ALL_TRUCKS.includes(Number(params.get('truck'))) ? Number(params.get('truck')) : null;
  const driverOnly = isDriverLink || !!linkTruck;

  const TRUCKS = CFG.trucks || {
    1: { name: 'Red Single Axle', color: '#d62728' },
    2: { name: 'Orange Single Axle', color: '#e67e22' },
    3: { name: 'Backhoe', color: '#7d3c98' },
    4: { name: 'Road Grader', color: '#145a32' },
    5: { name: 'North Truck', color: '#2471a3' },
  };
  const SHARED_COLOR = CFG.sharedColor || '#c2185b'; // shared-route road colour
  const roadTrucks = (road) => (road.trucks && road.trucks.length ? road.trucks : [road.truck]);
  const roadsForTruck = (t) => ROUTES.filter((r) => roadTrucks(r).includes(t));
  const orderFor = (road, t) => (road.orders && road.orders[t] != null ? road.orders[t] : road.order);
  const STARTS = {};
  let ROUTES = [];
  let LANDMARKS = [];
  let state = null; // last /api/state or SSE payload
  let pin = sessionStorage.getItem(STORE + '.pin') || '';
  let pinScope = null; // 'admin' or 1..5
  let myTruck = driverOnly ? linkTruck : null; // driver: fixed; admin: null (all)
  let tracking = false;
  let watchId = null;
  let lastSent = 0;
  let lastPos = null;
  let wakeLock = null;
  let heartbeatId = null;
  const posQueue = [];
  let followMe = false; // driver follow mode: map pans to keep the truck centred
  let testTimer = null; // admin Test run interval, null when not running
  let testPaths = null; // truck -> [[lat, lon], ...] simulated drive path
  let testIndex = null; // truck -> next waypoint index to post

  const $ = (id) => document.getElementById(id);

  // ---------- Plow | Salt tabs (2026-12-13) ----------
  // Every truck driver (and admin) can switch between the plow tracker
  // and the separate salt tracker from the tab bar at the top. Driver
  // identity carries across where it exists: plow trucks 1-3 open the
  // same-numbered salt driver link, salt trucks 1-3 open the
  // same-numbered plow driver link, admin opens admin. Plow trucks
  // 4-5 (Road Grader / North Truck) have no salt equivalent, so their
  // Salt tab opens the plain salt page, where they can log in with a
  // salt PIN if they also run salt — never a wrong-truck driver link
  // and never the admin view. PIN storage stays separate per system
  // (STORE prefix), so switching tabs asks for that system's PIN.
  const SYSTEM = STORE === 'salt' ? 'salt' : 'plow';
  function otherTabHref(system, isDriver, truck) {
    if (system === 'plow') {
      return isDriver && truck >= 1 && truck <= 3
        ? '/salt.html?driver=1&truck=' + truck
        : '/salt.html';
    }
    return isDriver && truck >= 1 && truck <= 3
      ? '/?driver=1&truck=' + truck
      : '/';
  }
  window.__trackerTabHref = otherTabHref; // exposed for tests
  (function setupTabs() {
    const plowTab = $('tabPlow');
    const saltTab = $('tabSalt');
    if (!plowTab || !saltTab) return;
    const other = otherTabHref(SYSTEM, driverOnly, linkTruck);
    if (SYSTEM === 'plow') {
      saltTab.href = other;
      plowTab.href = location.pathname + location.search; // stay put
    } else {
      plowTab.href = other;
      saltTab.href = location.pathname + location.search;
    }
  })();
  const fmtAgo = (iso) => {
    if (!iso) return 'never';
    const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
    if (s < 5) return 'just now';
    if (s < 60) return s + 's ago';
    return Math.floor(s / 60) + 'm ago';
  };

  // ---------- map ----------
  // One big map, whole site: admin/default framing covers south routes,
// Buchanan Rd split, and north routes up toward Hayes Rd. Driver links
  // re-focus on their own truck after unlock; they can zoom/pan out.
  const WHOLE_SITE_BOUNDS = [[43.548, -85.345], [43.632, -85.245]];
  const map = L.map('map').fitBounds(WHOLE_SITE_BOUNDS);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '&copy; OpenStreetMap contributors',
  }).addTo(map);
  const roadLayers = new Map(); // roadId -> {layer, overlay, road}
  const trailLayers = {}; // truck -> L.polyline (breadcrumb trail)
  const pinLayers = {}; // truck -> {marker, from, to, startTs}
  const labelLayer = L.layerGroup().addTo(map);

  // Base colour: a road stays its truck colour until it is DONE, when the
  // whole line is green. Partial progress is shown by the green overlay
  // (refreshCoverage), never by recolouring the whole road amber.
  function roadColor(road) {
    if (state && state.doneRoadIds && state.doneRoadIds.includes(road.id)) return '#2ca02c';
    if (roadTrucks(road).length > 1) return SHARED_COLOR;
    return TRUCKS[road.truck].color;
  }
  function progressFor(road) {
    const prog = state && state.progress ? state.progress.find((p) => p.roadId === road.id) : null;
    if (!prog) return { covered: [], total: (road.segments || []).length, pct: 0 };
    const total = prog.totalSegments || (road.segments || []).length;
    const covered = prog.covered || [];
    return { covered, total, pct: total ? Math.round((covered.length / total) * 100) : 0 };
  }
  function drawRoads() {
    for (const road of ROUTES) {
      if (roadLayers.has(road.id)) continue;
      const latlngs = road.lines.map((line) => line.map((p) => [p[0], p[1]]));
      const layer = L.polyline(latlngs, { color: roadColor(road), weight: 5, opacity: 0.9 }).addTo(map);
      const overlay = L.layerGroup().addTo(map); // green covered sub-segments
      layer.bindPopup(() => roadPopup(road));
      layer.on('click', () => layer.openPopup());
      roadLayers.set(road.id, { layer, overlay, road });
    }
    refreshRoadColors();
  }
  function refreshRoadColors() {
    for (const { layer, road } of roadLayers.values()) layer.setStyle({ color: roadColor(road) });
    refreshCoverage();
  }
  // Green overlay: draw the covered ~20 m sub-segments (from /api/routes),
  // grouped into contiguous runs within one original polyline line, so a
  // run never jumps across a gap between disconnected pieces of a road.
  // A done road is fully green. Updated in place on every SSE state push.
  function refreshCoverage() {
    for (const { overlay, road } of roadLayers.values()) {
      overlay.clearLayers();
      const segs = road.segments || [];
      if (!segs.length) continue;
      const done = state && state.doneRoadIds && state.doneRoadIds.includes(road.id);
      const covered = done ? segs.map((_, i) => i) : progressFor(road).covered.slice().sort((a, b) => a - b);
      if (!covered.length) continue;
      let run = [covered[0]];
      const flush = () => {
        if (!run.length) return;
        const pts = [[segs[run[0]].a[0], segs[run[0]].a[1]]];
        for (const idx of run) pts.push([segs[idx].b[0], segs[idx].b[1]]);
        overlay.addLayer(L.polyline(pts, { color: '#2ca02c', weight: 6, opacity: 0.95 }));
        run = [];
      };
      for (let i = 1; i < covered.length; i++) {
        const prev = covered[i - 1];
        const cur = covered[i];
        if (cur === prev + 1 && segs[cur].line === segs[prev].line) run.push(cur);
        else { flush(); run = [cur]; }
      }
      flush();
    }
  }
  // Breadcrumb trails: one black dotted polyline per visible truck,
  // grown live from state.trails on every SSE push.
  // Dotted + thinner than the solid road lines, so it reads as "where
  // the truck actually drove" even where it overlaps a road — and it
  // keeps drawing where there is no road at all. Everyone sees everyone's trail — all five vehicles,
  // whatever PIN unlocked the page. An empty trail (new run / reset)
  // removes the line.
  function refreshTrails() {
    for (const t of ALL_TRUCKS) {
      const entry = (state.trails || []).find((x) => x.truck === t);
      const pts = entry ? entry.points || [] : [];
      const show = pts.length >= 2;
      if (!show) {
        if (trailLayers[t]) { map.removeLayer(trailLayers[t]); delete trailLayers[t]; }
        continue;
      }
      const latlngs = pts.map((p) => [p.lat, p.lon]);
      if (trailLayers[t]) trailLayers[t].setLatLngs(latlngs);
      else {
        trailLayers[t] = L.polyline(latlngs, {
          color: '#000000', weight: 4, opacity: 0.9, dashArray: '1 6', lineCap: 'round',
        }).addTo(map);
      }
    }
  }
  function roadPopup(road) {
    const done = state && state.doneRoadIds.includes(road.id);
    const prog = progressFor(road);
    const status = done ? 'DONE ✓' : prog.covered.length > 0
      ? 'STARTED — ~' + prog.pct + '% covered (' + prog.covered.length + '/' + prog.total + ' sections plowed)'
      : 'Not started';
    const canMark = pinScope === 'admin' || roadTrucks(road).includes(pinScope);
    const btn = canMark
      ? '<br><button data-road="' + road.id + '" data-done="' + (done ? '0' : '1') + '" class="markBtn">' + (done ? 'Mark NOT done' : 'Mark done') + '</button>'
      : '';
    return '<b>' + road.name + '</b><br>' + roadTrucks(road).map((t) => TRUCKS[t].name).join(' + ') + ' · order ' + orderFor(road, myTruck || road.truck) +
      '<br>' + road.miles + ' mi · ~' + road.estMin + ' min<br>Status: <b>' + status + '</b>' + btn;
  }
  document.addEventListener('click', async (e) => {
    const b = e.target.closest && e.target.closest('.markBtn');
    if (!b) return;
    const roadId = Number(b.dataset.road);
    const done = b.dataset.done === '1';
    const r = await fetch(API + '/complete', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roadId, pin, done, driverName: driverName() }) });
    if (!r.ok) alert('Could not save — check your PIN.');
    else map.closePopup();
  });

  // Road-name labels appear as you zoom in (zoom 15+), only for roads in view.
  function refreshLabels() {
    labelLayer.clearLayers();
    if (map.getZoom() < 15) return;
    const b = map.getBounds();
    let n = 0;
    for (const road of ROUTES) {
      if (n > 60) break;
      if (!b.contains([road.center[0], road.center[1]])) continue;
      labelLayer.addLayer(L.tooltip({ permanent: true, direction: 'top', className: 'roadLabel', offset: [0, -4] })
        .setLatLng([road.center[0], road.center[1]]).setContent(road.name));
      n++;
    }
  }
  map.on('zoomend moveend', refreshLabels);

  function truckPinIcon(truck) {
    return L.divIcon({ className: 'truckPin', html: '<div class="pinDot" style="background:' + TRUCKS[truck].color + '">' + truck + '</div>', iconSize: [28, 28], iconAnchor: [14, 14] });
  }
  // Smooth glide: animate the existing marker toward each new position.
  function glidePin(truck, lat, lon) {
    let entry = pinLayers[truck];
    if (!entry) {
      entry = pinLayers[truck] = { marker: L.marker([lat, lon], { icon: truckPinIcon(truck) }).addTo(map), from: [lat, lon], to: [lat, lon], startTs: 0 };
      entry.marker.bindTooltip(TRUCKS[truck].name, { direction: 'top' });
      return;
    }
    const cur = entry.marker.getLatLng();
    entry.from = [cur.lat, cur.lng];
    entry.to = [lat, lon];
    entry.startTs = performance.now();
  }
  function animatePins(now) {
    for (const entry of Object.values(pinLayers)) {
      const t = Math.min(1, (now - entry.startTs) / 2500);
      const lat = entry.from[0] + (entry.to[0] - entry.from[0]) * t;
      const lon = entry.from[1] + (entry.to[1] - entry.from[1]) * t;
      entry.marker.setLatLng([lat, lon]);
    }
    requestAnimationFrame(animatePins);
  }
  requestAnimationFrame(animatePins);

  function addMarkers() {
    for (const t of ALL_TRUCKS) {
      const s = STARTS[t];
      if (s) L.marker([s.lat, s.lon], { icon: L.divIcon({ className: 'startPin', html: '★', iconSize: [20, 20], iconAnchor: [10, 10] }) })
        .addTo(map).bindTooltip(s.label);
    }
    for (const lm of LANDMARKS) {
      L.marker([lm.lat, lm.lon], { icon: L.divIcon({ className: 'lmPin', html: '◆', iconSize: [20, 20], iconAnchor: [10, 10] }) })
        .addTo(map).bindTooltip(lm.label);
    }
  }

  // ---------- state rendering (in place, no reload) ----------
  function render() {
    if (!state) return;
    $('runLabel').textContent = state.run ? state.run.label : '—';
    const total = state.totalRoads || ROUTES.length;
    $('doneCount').textContent = state.doneCount || 0;
    $('totalCount').textContent = total;
    refreshRoadColors();
    refreshTrails();
    // pins
    for (const p of state.positions || []) glidePin(p.truck, p.lat, p.lon);
    // truck cards
    const cards = $('truckCards');
    cards.innerHTML = '';
    // Truck cards: everyone sees all five vehicles live.
    for (const t of ALL_TRUCKS) {
      const roads = roadsForTruck(t);
      const done = roads.filter((r) => state.doneRoadIds.includes(r.id)).length;
      const pos = (state.positions || []).find((p) => p.truck === t);
      const div = document.createElement('div');
      div.className = 'truckCard';
      div.innerHTML = '<b style="color:' + TRUCKS[t].color + '">' + TRUCKS[t].name + '</b> — ' + done + '/' + roads.length + ' done' +
        (pos ? '<br>Last seen ' + fmtAgo(pos.receivedAt) + (pos.accuracy ? ' · ±' + Math.round(pos.accuracy) + ' m' : '') : '<br>Not seen yet');
      cards.appendChild(div);
    }
    // road list (own truck for drivers, all for admin — admin list shows each truck in turn)
    const list = $('roadList');
    list.innerHTML = '';
    const listTrucks = pinScope === 'admin' ? ALL_TRUCKS : [myTruck || pinScope];
    let suggested = null;
    for (const t of listTrucks) {
      if (!t) continue;
      // Admin list: shared roads appear once (under the grader); a
      // driver's own list includes its shared roads.
      const roads = roadsForTruck(t)
        .filter((r) => pinScope !== 'admin' || r.truck === t)
        .sort((a, b) => orderFor(a, t) - orderFor(b, t));
      for (const road of roads) {
        const done = state.doneRoadIds.includes(road.id);
        if (!done && !suggested) suggested = road;
        const prog = progressFor(road);
        const li = document.createElement('li');
        li.className = done ? 'done' : (prog.covered.length > 0 ? 'started' : '');
        li.innerHTML = '<label><input type="checkbox" data-road="' + road.id + '"' + (done ? ' checked' : '') + '> ' +
          orderFor(road, t) + '. ' + road.name + ' — ' + road.miles + ' mi' + (prog.covered.length > 0 && !done ? ' · ~' + prog.pct + '% plowed' : '') + '</label>';
        list.appendChild(li);
      }
    }
    $('suggested').textContent = !ROUTES.length
      ? (CFG.emptyMessage || 'No roads loaded yet.')
      : suggested
        ? 'Suggested next: ' + suggested.name + ' (' + TRUCKS[suggested.truck].name + ') — any highlighted road can be done in any order.'
        : 'All roads done — nice work.';
    // feed
    const feed = $('feed');
    feed.innerHTML = '';
    for (const f of (state.feed || []).slice(0, 20)) {
      const li = document.createElement('li');
      li.textContent = (f.type === 'done' ? '✓ ' : f.type === 'started' ? '… ' : '↩ ') + f.name +
        ' — ' + (TRUCKS[f.truck] ? TRUCKS[f.truck].name : '') + (f.source ? ' (' + f.source + ')' : '') + ' · ' + fmtAgo(f.at);
      feed.appendChild(li);
    }
    refreshLabels();
  }
  document.addEventListener('change', async (e) => {
    const cb = e.target.closest && e.target.closest('input[type=checkbox][data-road]');
    if (!cb) return;
    const roadId = Number(cb.dataset.road);
    const r = await fetch(API + '/complete', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roadId, pin, done: cb.checked, driverName: driverName() }) });
    if (!r.ok) { alert('Could not save — check your PIN.'); cb.checked = !cb.checked; }
  });

  // ---------- PIN gate ----------
  function driverName() { return (sessionStorage.getItem(STORE + '.name') || '').slice(0, 60); }
  function showPinGate() {
    $('pinGate').classList.remove('hidden');
    const truckName = driverOnly && linkTruck ? TRUCKS[linkTruck].name : 'Admin (all trucks)';
    $('pinTitle').textContent = driverOnly ? 'Enter your ' + truckName + ' PIN' : 'Enter PIN';
    $('pinText').textContent = driverOnly
      ? 'This link is locked to ' + truckName + '. Enter that truck’s PIN to start tracking. No admin view on a driver link.'
      : 'Enter a truck PIN to track that truck, or the admin PIN for the admin view. Either way you see all ' + ALL_TRUCKS.length + ' vehicles live on the one big map.';
    $('pinInput').focus();
  }
  async function unlock() {
    const value = $('pinInput').value.trim();
    if (!value) return;
    const r = await fetch(API + '/state?pin=' + encodeURIComponent(value));
    if (!r.ok) { $('pinError').textContent = 'Wrong PIN — try again.'; return; }
    pin = value;
    sessionStorage.setItem(STORE + '.pin', pin);
    const data = await r.json();
    // Scope: admin PIN counts all 249 unique roads; a truck PIN counts
    // only its own truck's roads (positions/trails are everyone's).
    pinScope = data.scope !== undefined ? data.scope
      : (data.totalRoads === ROUTES.length ? 'admin' : (myTruck || ALL_TRUCKS.find((t) => roadsForTruck(t).length === data.totalRoads)));
    if (driverOnly) pinScope = linkTruck; // driver link is always that truck
    if (driverOnly && !linkTruck) {
      $('pinError').textContent = 'This driver link needs ' + ALL_TRUCKS.map((t) => '&truck=' + t + ' (' + TRUCKS[t].name + ')').join(', ') + '.';
      return;
    }
    if (pinScope === 'admin') myTruck = adminTrackTruck(); // admin tracks as the selected truck
    else myTruck = pinScope;
    $('pinGate').classList.add('hidden');
    state = data;
    render();
    setupAfterUnlock();
    connectSSE();
  }
  $('pinSubmit').addEventListener('click', unlock);
  $('pinInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') unlock(); });

  // Which truck the admin view tracks as: the "Track as" selector,
  // remembered per system for the session, defaulting to Truck 1.
  function adminTrackTruck() {
    const saved = Number(sessionStorage.getItem(STORE + '.trackAs'));
    return ALL_TRUCKS.includes(saved) ? saved : ALL_TRUCKS[0];
  }
  function isAdminView() { return pinScope === 'admin' && !driverOnly; }
  function refreshTrackControls() {
    const name = myTruck && TRUCKS[myTruck] ? TRUCKS[myTruck].name : '';
    $('trackBtn').textContent = '▶ Start tracking' + (name ? ' — ' + name : '');
    $('stopBtn').textContent = '■ Stop tracking' + (name ? ' — ' + name : '');
    const sel = $('trackAsSelect');
    if (sel && myTruck) sel.value = String(myTruck);
  }
  // Populate the admin selector with every truck in this system
  // (plow 1-5, salt 1-3) and wire switching. Switching while tracking
  // retargets the GPS posts to the newly selected truck.
  (function setupTrackAs() {
    const sel = $('trackAsSelect');
    if (!sel) return;
    for (const t of ALL_TRUCKS) {
      const opt = document.createElement('option');
      opt.value = String(t);
      opt.textContent = TRUCKS[t].name;
      sel.appendChild(opt);
    }
    sel.addEventListener('change', () => {
      const t = Number(sel.value);
      if (!ALL_TRUCKS.includes(t)) return;
      myTruck = t;
      sessionStorage.setItem(STORE + '.trackAs', String(t));
      refreshTrackControls();
      if (followMe) setFollow(true); // re-centre on the newly selected truck
    });
  })();
  window.__trackerControls = { trucks: ALL_TRUCKS.slice(), adminTrackTruck }; // exposed for tests

  function setupAfterUnlock() {
    // Start/Stop + Follow show in every unlocked view, in the sticky
    // bar under the tabs — never buried in the side panel.
    $('trackBar').classList.remove('hidden');
    if (!tracking) $('trackBtn').classList.remove('hidden');
    $('followBtn').classList.remove('hidden');
    if (isAdminView()) {
      $('adminNote').classList.remove('hidden');
      $('resetBtn').classList.remove('hidden');
      $('testRunBtn').classList.remove('hidden');
      $('testWarning').classList.remove('hidden');
      $('trackAsWrap').classList.remove('hidden'); // pick any truck to track as
      if (!ALL_TRUCKS.includes(myTruck)) myTruck = adminTrackTruck();
      $('listTitle').textContent = 'All roads';
      map.fitBounds(WHOLE_SITE_BOUNDS); // admin: one big whole-site map
    } else {
      // Driver links / truck PIN: locked to that truck, no selector,
      // never the Test run or reset controls.
      $('testRunBtn').classList.add('hidden');
      $('testStopBtn').classList.add('hidden');
      $('testWarning').classList.add('hidden');
      $('resetBtn').classList.add('hidden');
      $('trackAsWrap').classList.add('hidden');
      $('driverNote').classList.remove('hidden');
      $('listTitle').textContent = TRUCKS[myTruck].name + ' — roads';
      if (STARTS[myTruck]) map.setView([STARTS[myTruck].lat, STARTS[myTruck].lon], 14);
      else map.fitBounds(WHOLE_SITE_BOUNDS);
    }
    refreshTrackControls();
  }
  $('resetBtn').addEventListener('click', async () => {
    if (!confirm('Start a new run? This clears all done roads and starts fresh.')) return;
    stopTestRun(''); // a running test would just re-mark roads after the reset
    const r = await fetch(API + '/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin }) });
    if (!r.ok) alert('Reset failed — admin PIN required.');
  });

  // Follow mode (driver view): while on, every GPS fix pans the map so
  // the truck stays centred — no manual zooming/panning while driving.
  // Dragging the map turns follow off, so a manual look around is never
  // fought; tapping "Follow my truck" turns it back on.
  function setFollow(on) {
    followMe = on;
    const btn = $('followBtn');
    if (btn) btn.textContent = on ? '◉ Following — tap to pause' : '◎ Follow my truck';
    if (on) {
      const known = state && (state.positions || []).find((p) => p.truck === myTruck);
      const target = lastPos
        ? [lastPos.coords.latitude, lastPos.coords.longitude]
        : known ? [known.lat, known.lon] : null;
      if (target) {
        if (map.getZoom() < 16) map.setZoom(16);
        map.panTo(target, { animate: true });
      }
    }
  }
  $('followBtn').addEventListener('click', () => setFollow(!followMe));
  map.on('dragstart', () => { if (followMe) setFollow(false); });
  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator && tracking && document.visibilityState === 'visible') {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      }
    } catch (e) { /* older browser: screen may sleep */ }
  }
  function startWatch() {
    if (watchId !== null) navigator.geolocation.clearWatch(watchId);
    watchId = navigator.geolocation.watchPosition(sendPosition, (err) => { $('gpsStatus').textContent = 'GPS error: ' + err.message; }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 10000 });
  }
  function flushQueue() {
    if (!posQueue.length || !navigator.onLine) return;
    const batch = posQueue.splice(0, posQueue.length);
    batch.forEach((body) => {
      fetch(API + '/position', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true })
        .catch(() => posQueue.push(body));
    });
  }
  // iOS/Android suspend web pages in the background: GPS pauses while
  // another app is front or the screen is locked. Wake Lock keeps the
  // screen on while tracking; the moment the page is visible again we
  // restart the watch and flush anything queued, no tap needed.
  document.addEventListener('visibilitychange', () => {
    if (!tracking) return;
    if (document.visibilityState === 'visible') { requestWakeLock(); startWatch(); flushQueue(); }
  });
  window.addEventListener('pageshow', () => { if (tracking) { requestWakeLock(); startWatch(); flushQueue(); } });
  window.addEventListener('online', flushQueue);
  function sendPosition(pos, force) {
    const now = Date.now();
    if (!force && now - lastSent < 3000) return;
    lastSent = now;
    lastPos = pos;
    if (followMe && document.visibilityState === 'visible') map.panTo([pos.coords.latitude, pos.coords.longitude], { animate: true });
    const body = { truck: myTruck, pin, lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy || null, driverName: driverName(), clientTs: now };
    fetch(API + '/position', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true })
      .then((r) => { if (!r.ok) throw new Error('post failed'); })
      .catch(() => { posQueue.push(body); if (posQueue.length > 500) posQueue.shift(); });
    $('gpsStatus').textContent = 'Tracking ' + TRUCKS[myTruck].name + ' — screen stays on, keep this page open. ' + new Date().toLocaleTimeString();
  }
  $('trackBtn').addEventListener('click', () => {
    if (!ALL_TRUCKS.includes(myTruck)) { alert('Pick a truck to track as first.'); return; }
    if (!navigator.geolocation) { alert('This browser cannot share location.'); return; }
    let name = driverName();
    if (!name) {
      name = prompt('Your name (shown to Grayson on the admin map):') || '';
      sessionStorage.setItem(STORE + '.name', name);
    }
    tracking = true;
    localStorage.setItem(STORE + '.tracking', JSON.stringify({ truck: myTruck, name: driverName() }));
    $('trackBtn').classList.add('hidden');
    $('stopBtn').classList.remove('hidden');
    setFollow(true);
    startWatch();
    requestWakeLock();
    if (heartbeatId) clearInterval(heartbeatId);
    heartbeatId = setInterval(() => { if (tracking && lastPos) sendPosition(lastPos, true); flushQueue(); }, 5000);
  });
  $('stopBtn').addEventListener('click', () => {
    tracking = false;
    localStorage.removeItem(STORE + '.tracking');
    setFollow(false);
    if (watchId !== null) navigator.geolocation.clearWatch(watchId);
    watchId = null;
    if (heartbeatId) { clearInterval(heartbeatId); heartbeatId = null; }
    if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
    $('stopBtn').classList.add('hidden');
    $('trackBtn').classList.remove('hidden');
    $('gpsStatus').textContent = 'Tracking stopped.';
  });

  // ---------- admin Test run: all five trucks at once ----------
  // Each truck drives its own roads in listed order along the real road
  // geometry. Waypoints are resampled every <=90 m along each polyline
  // (both ends always included), so the server's both-ends + >=80%
  // coverage rule completes roads naturally, green section by section.
  // One post per truck every 500 ms: the longest route (Red, ~545
  // waypoints) takes about 4.5 minutes; shorter routes finish sooner.
  // Positions post with the admin PIN already entered — truck PINs are
  // never needed for a demo. Shared roads are driven by both north
  // vehicles, exactly like the real thing.
  const TEST_STEP_METERS = 90;
  const TEST_TICK_MS = 500;
  function distMetersClient(a, b) {
    const latM = 111132;
    const lonM = 111320 * Math.cos((a[0] * Math.PI) / 180);
    return Math.hypot((b[1] - a[1]) * lonM, (b[0] - a[0]) * latM);
  }
  function resampleLine(line) {
    if (!line || !line.length) return [];
    if (line.length === 1) return [line[0]];
    const cum = [0];
    for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + distMetersClient(line[i - 1], line[i]));
    const total = cum[cum.length - 1];
    if (total === 0) return [line[0]];
    const steps = Math.max(1, Math.ceil(total / TEST_STEP_METERS));
    const pts = [];
    let seg = 1;
    for (let s = 0; s <= steps; s++) {
      const d = (total * s) / steps;
      while (seg < cum.length - 1 && cum[seg] < d) seg++;
      const segLen = cum[seg] - cum[seg - 1];
      const t = segLen > 0 ? (d - cum[seg - 1]) / segLen : 0;
      pts.push([
        line[seg - 1][0] + (line[seg][0] - line[seg - 1][0]) * t,
        line[seg - 1][1] + (line[seg][1] - line[seg - 1][1]) * t,
      ]);
    }
    pts[0] = line[0];
    pts[pts.length - 1] = line[line.length - 1];
    return pts;
  }
  function buildTestPath(truck) {
    const path = [];
    const roads = roadsForTruck(truck).slice().sort((a, b) => orderFor(a, truck) - orderFor(b, truck));
    for (const road of roads) {
      for (const line of road.lines || []) {
        for (const p of resampleLine(line)) path.push(p);
      }
    }
    return path;
  }
  function testTick() {
    let active = 0;
    let posted = 0;
    let total = 0;
    for (const t of ALL_TRUCKS) {
      const path = testPaths[t];
      total += path.length;
      posted += Math.min(testIndex[t], path.length);
      if (testIndex[t] >= path.length) continue;
      active++;
      const p = path[testIndex[t]++];
      fetch(API + '/position', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ truck: t, pin, lat: p[0], lon: p[1], accuracy: 5, driverName: 'Test run', clientTs: Date.now() }) })
        .catch(() => {});
    }
    if (!active) {
      stopTestRun('Test run finished — all ' + ALL_TRUCKS.length + ' trucks drove their routes. Press "Start a new run (clears done roads)" to clear it.');
      return;
    }
    $('testStatus').textContent = 'Test run going… ' + Math.round((posted / total) * 100) + '% of the drive posted.';
  }
  function startTestRun() {
    if (pinScope !== 'admin' || driverOnly) return; // admin view only, never a driver link
    if (testTimer) return;
    if (!ROUTES.length) {
      $('testStatus').textContent = CFG.emptyMessage || 'No roads loaded yet — nothing for the test run to drive.';
      return;
    }
    if (!confirm('Start the test run? All ' + ALL_TRUCKS.length + ' trucks will simulate driving their routes and roads will mark done like a real run. Afterwards press "Start a new run (clears done roads)" to clear it.')) return;
    testPaths = {};
    testIndex = {};
    for (const t of ALL_TRUCKS) { testPaths[t] = buildTestPath(t); testIndex[t] = 0; }
    $('testRunBtn').classList.add('hidden');
    $('testStopBtn').classList.remove('hidden');
    testTick();
    testTimer = setInterval(testTick, TEST_TICK_MS);
  }
  function stopTestRun(message) {
    if (testTimer) { clearInterval(testTimer); testTimer = null; }
    testPaths = null;
    testIndex = null;
    if (pinScope === 'admin' && !driverOnly) $('testRunBtn').classList.remove('hidden');
    $('testStopBtn').classList.add('hidden');
    if (message !== undefined) $('testStatus').textContent = message;
  }
  $('testRunBtn').addEventListener('click', startTestRun);
  $('testStopBtn').addEventListener('click', () => {
    stopTestRun('Test run stopped. Press "Start a new run (clears done roads)" to clear what it marked.');
  });

  // ---------- SSE live feed (no reload, reconnects on drop) ----------
  let es = null;
  function connectSSE() {
    if (es) es.close();
    es = new EventSource(API + '/events?pin=' + encodeURIComponent(pin));
    es.onmessage = (ev) => { try { state = JSON.parse(ev.data); render(); } catch { /* ignore */ } };
    es.onerror = () => { /* browser auto-reconnects; state re-syncs on reconnect */ };
  }
  setInterval(() => { if (state) render(); }, 30000); // refresh "last seen" text

  // ---------- boot ----------
  fetch(API + '/routes').then((r) => r.json()).then((data) => {
    ROUTES = data.routes;
    LANDMARKS = data.landmarks;
    for (const t of data.trucks) STARTS[t.truck] = t.start;
    drawRoads();
    addMarkers();
    refreshLabels();
    $('totalCount').textContent = ROUTES.length;
    if (driverOnly && !linkTruck) {
      $('pinText').textContent = 'Pick your truck first — this link needs ' + ALL_TRUCKS.map((t) => '&truck=' + t + ' (' + TRUCKS[t].name + ')').join(', ') + '.';
    }
    // If we already have a PIN this session, try it silently.
    if (pin) {
      $('pinInput').value = pin;
      unlock();
    } else {
      showPinGate();
    }
  }).catch(() => {
    document.body.insertAdjacentHTML('beforeend', '<p style="color:red;padding:1em">Could not load routes from the server. Check your connection and reload.</p>');
  });
})();
