// Canadian Lakes Public Plow + Salt Trackers — standalone server.
//
// Zero-dependency Node.js (Node 20+). Serves the frontends from public/
// and relays live GPS positions + road completions between driver phones
// and Grayson's admin maps over Server-Sent Events (SSE). No page reload
// is needed: the browser keeps one SSE connection open and the server
// pushes every position/completion to it the moment it arrives.
//
// TWO COMPLETELY SEPARATE SYSTEMS on one service (2026-12-13):
//   * PLOW tracker — / , /api/* — five vehicles (Red, Orange, Backhoe,
//     Road Grader, North Truck), 249 roads, state in data/state.json.
//   * SALT tracker — /salt.html, /api/salt/* — three salt trucks, ONE
//     shared salt road list (all three trucks can do the same route;
//     any salt truck can complete any salt road and it counts once),
//     state in data/salt-state.json, roads in public/salt-routes.json
//     (starts empty; Grayson traces the salt roads on
//     /salt-route-map.html and Muse loads them in).
// Salt runs never touch plow progress and vice versa: separate routes,
// state files, SSE clients, feeds and PINs (SALT1_PIN..SALT3_PIN; the
// admin PIN is shared). A plow PIN does not unlock salt and a salt PIN
// does not unlock plow.
//
// Same rules in both systems (v11 rules):
//   * A road counts DONE only once the truck's GPS has come within 45 m
//     of BOTH ends of that road AND covered at least 80% of its ~20 m
//     sub-segments. One end reached = STARTED, never done. Both ends
//     alone is NOT enough (Deerfield Road falsely marked done at 38%
//     covered on 2026-11-23 — the 80% rule stops that).
//   * ANY truck can complete ANY road in its system, under the same
//     accuracy rule. Shared roads (plow north grader+truck; every salt
//     road) are single entries counted once in totals, on every
//     belonging truck's list.
//   * PROGRESSIVE GREEN: covered ~20 m sub-segments turn green section
//     by section; partial coverage never counts as done.
//   * Breadcrumb trail: every GPS fix appends to that truck's trail
//     (only after moving >10 m, capped at 2,000 points), drawn as a
//     black dotted line on-road or off. Trails are visible to every
//     PIN in that system (everyone sees everyone).
//   * Loop roads need the start point plus the far side of the loop.
//   * Drivers may tap a road to mark it done by hand, and drive in any
//     order ("Drive it your way").
//
// Access: every truck has a PIN, and the admin has a PIN. Positions are
// accepted with that truck's PIN or the admin PIN (admin Test run
// simulation); completions with a belonging truck's PIN or the admin
// PIN. EVERYONE SEES EVERYONE within a system: any valid PIN sees all
// vehicles' live pins, dotted trails, progress and feed. What stays
// scoped is the driver's own road list/count and tracking/marking lock
// (for salt, every truck's list is the same shared list). No PIN =
// routes/map only, no live data.
// Defaults are in .env.example — CHANGE THEM before sharing the links
// publicly. Set via environment: TRUCK1_PIN..TRUCK5_PIN,
// SALT1_PIN..SALT3_PIN, ADMIN_PIN. PORT defaults to 3000. DATA_DIR
// defaults to ./data (on hosts with ephemeral disks a restart/redeploy
// starts a fresh run — see README).

'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const GPS_MATCH_METERS = 45;
const COMPLETION_COVERAGE_PCT = 80; // a road also needs >=80% of its ~20 m sections covered before it counts DONE
const SEGMENT_METERS = 20; // sub-segment length for progressive green coverage
const TRAIL_MIN_METERS = 10; // only add a trail point after moving this far
const TRAIL_MAX_POINTS = 2000; // per truck, per run; oldest points drop off

const ADMIN_PIN = process.env.ADMIN_PIN || '9999';
const LANDMARKS = [
  { lat: 43.568905, lon: -85.287453, label: 'Sand pile — dead-end turnaround on Seven Mile Rd, closest to 100th Ave' },
  { lat: 43.64184, lon: -85.38378, label: 'Home — truck parking, 150th Ave & 12 Mile Rd' },
];

// ---- geometry helpers (shared by both systems) ----
function distMeters(lat, lon, pt) {
  const latM = 111132;
  const lonM = 111320 * Math.cos((lat * Math.PI) / 180);
  return Math.hypot((lon - pt[1]) * lonM, (lat - pt[0]) * latM);
}

// The two ends a truck must reach. For multi-polyline roads, the ends are
// the pair of polyline endpoints farthest apart. When those meet (a loop,
// or a stub shorter than one GPS radius), the second end is the point of
// the road farthest from the first — the far side of the loop.
// Caches are keyed by road object, so plow and salt road ids can never
// collide.
const endsCache = new WeakMap();
function roadEnds(road) {
  if (endsCache.has(road)) return endsCache.get(road);
  const endpoints = [];
  const allPoints = [];
  for (const line of road.lines || []) {
    if (!line || !line.length) continue;
    endpoints.push(line[0], line[line.length - 1]);
    for (const p of line) allPoints.push(p);
  }
  let result;
  if (!endpoints.length) {
    result = { endA: road.center, endB: road.center, isLoop: false };
  } else {
    let endA = endpoints[0];
    let endB = endpoints[0];
    let best = -1;
    for (let i = 0; i < endpoints.length; i++) {
      for (let j = i + 1; j < endpoints.length; j++) {
        const d = distMeters(endpoints[i][0], endpoints[i][1], endpoints[j]);
        if (d > best) { best = d; endA = endpoints[i]; endB = endpoints[j]; }
      }
    }
    let isLoop = best < GPS_MATCH_METERS;
    if (isLoop) {
      let far = endA; let farD = -1;
      for (const p of allPoints) {
        const d = distMeters(endA[0], endA[1], p);
        if (d > farD) { farD = d; far = p; }
      }
      endB = far;
    }
    result = { endA, endB, isLoop };
  }
  endsCache.set(road, result);
  return result;
}

// ---- progressive coverage: split each road into ~20 m sub-segments ----
const segmentsCache = new WeakMap();
function roadSegments(road) {
  if (segmentsCache.has(road)) return segmentsCache.get(road);
  const segs = [];
  for (let li = 0; li < (road.lines || []).length; li++) {
    const line = road.lines[li];
    if (!line || line.length < 2) continue;
    const pts = [line[0]];
    let acc = 0; // metres since the last sampled point, along this line
    for (let i = 1; i < line.length; i++) {
      let curFrom = line[i - 1];
      const to = line[i];
      let remaining = distMeters(curFrom[0], curFrom[1], to);
      while (acc + remaining >= SEGMENT_METERS && remaining > 0) {
        const need = SEGMENT_METERS - acc;
        const t = need / remaining;
        const p = [curFrom[0] + (to[0] - curFrom[0]) * t, curFrom[1] + (to[1] - curFrom[1]) * t];
        pts.push(p);
        curFrom = p;
        remaining = distMeters(curFrom[0], curFrom[1], to);
        acc = 0;
      }
      acc += remaining;
    }
    const lastPt = line[line.length - 1];
    if (distMeters(pts[pts.length - 1][0], pts[pts.length - 1][1], lastPt) > 0.1) pts.push(lastPt);
    for (let i = 0; i + 1 < pts.length; i++) segs.push({ a: pts[i], b: pts[i + 1], line: li });
  }
  segmentsCache.set(road, segs);
  return segs;
}

// Distance (m) from a GPS point to a line segment, in a local flat
// projection centred on the segment start.
function pointSegmentDistMeters(lat, lon, a, b) {
  const latM = 111132;
  const lonM = 111320 * Math.cos((lat * Math.PI) / 180);
  const bx = (b[1] - a[1]) * lonM;
  const by = (b[0] - a[0]) * latM;
  const px = (lon - a[1]) * lonM;
  const py = (lat - a[0]) * latM;
  const len2 = bx * bx + by * by;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, (px * bx + py * by) / len2));
  return Math.hypot(px - bx * t, py - by * t);
}

// ---- one tracker system (plow or salt) ----
// cfg: { key, runLabel, routes, pins, trucks, starts, stateFile }
function makeSystem(cfg) {
  const ROUTES = cfg.routes;
  const ROAD_BY_ID = new Map(ROUTES.map((r) => [r.id, r]));
  const ALL_TRUCKS = Object.keys(cfg.trucks).map(Number);
  const roadTrucks = (road) => (road.trucks && road.trucks.length ? road.trucks : [road.truck]);
  const roadsForTruck = (t) => ROUTES.filter((r) => roadTrucks(r).includes(t));

  function freshState() {
    return {
      run: { id: 1, label: cfg.runLabel + ' — ' + new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }), startedAt: new Date().toISOString(), active: true },
      positions: {},        // truck -> {truck, lat, lon, accuracy, driverName, receivedAt, clientTs}
      trails: {},           // truck -> [{lat, lon, at}] — breadcrumb trail for this run
      progress: {},         // roadId -> {roadId, endA: bool, endB: bool, covered: [segment indices]}
      done: {},             // roadId -> {roadId, doneAt, source: 'gps'|'manual', driverName}
      feed: [],             // newest first, capped
      history: [],          // finished runs: {label, startedAt, endedAt, doneCount}
    };
  }
  let state = freshState();
  function loadState() {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      if (fs.existsSync(cfg.stateFile)) {
        const s = JSON.parse(fs.readFileSync(cfg.stateFile, 'utf8'));
        if (s && s.run && s.positions && s.done) {
          state = s;
          if (!state.trails) state.trails = {};
        }
      }
    } catch (e) { console.error(cfg.key + ' state load failed, starting fresh:', e.message); }
  }
  function saveState() {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(cfg.stateFile, JSON.stringify(state));
    } catch (e) { console.error(cfg.key + ' state save failed:', e.message); }
  }
  loadState();

  const clients = new Set(); // {res, scope: 'admin' | truckNumber}
  function broadcast() {
    const payload = publicState();
    for (const c of clients) {
      try { c.res.write('data: ' + JSON.stringify(filterState(payload, c.scope)) + '\n\n'); } catch { /* drop on next write */ }
    }
  }
  function publicState() {
    const doneIds = Object.keys(state.done).map(Number);
    return {
      run: state.run,
      doneRoadIds: doneIds,
      doneCount: doneIds.length,
      totalRoads: ROUTES.length,
      progress: Object.values(state.progress).filter((p) => ROAD_BY_ID.has(p.roadId)).map((p) => {
        const total = roadSegments(ROAD_BY_ID.get(p.roadId)).length;
        const covered = (p.covered || []).slice().sort((a, b) => a - b);
        return {
          roadId: p.roadId,
          endsHit: (p.endA ? 1 : 0) + (p.endB ? 1 : 0),
          covered,
          coveredCount: covered.length,
          totalSegments: total,
          pct: total ? Math.round((covered.length / total) * 100) : 0,
        };
      }),
      positions: Object.values(state.positions),
      trails: Object.entries(state.trails || {}).map(([truck, points]) => ({ truck: Number(truck), points: points || [] })),
      feed: state.feed.slice(0, 50),
      history: state.history,
    };
  }
  // Everyone sees everyone within the system; only the count stays
  // scoped to the driver's own truck list (for salt that list is the
  // whole shared route, so every salt count matches the site total).
  // `scope` is included so the frontend never has to guess admin vs
  // driver from counts (salt driver and admin totals are identical).
  function filterState(s, scope) {
    if (scope === 'admin') return { ...s, scope: 'admin' };
    const myRoads = new Set(roadsForTruck(scope).map((r) => r.id));
    return {
      ...s,
      scope,
      doneCount: s.doneRoadIds.filter((id) => myRoads.has(id)).length,
      totalRoads: myRoads.size,
    };
  }
  function scopeForPin(pin) {
    if (!pin) return null;
    if (String(pin) === String(ADMIN_PIN)) return 'admin';
    for (const t of ALL_TRUCKS) if (String(pin) === String(cfg.pins[t])) return t;
    return null;
  }
  function pushFeed(item) {
    state.feed.unshift({ ...item, at: new Date().toISOString() });
    state.feed = state.feed.slice(0, 100);
  }

  // POST position — driver GPS. Body: {truck, pin, lat, lon, accuracy?, driverName?}
  // The truck's own PIN, or the admin PIN for any truck (admin Test run).
  function handlePosition(body) {
    const truck = Number(body.truck);
    if (!ALL_TRUCKS.includes(truck)) return { error: 'bad truck', code: 400 };
    const pinOk = String(body.pin || '') === String(cfg.pins[truck]) || String(body.pin || '') === String(ADMIN_PIN);
    if (!pinOk) return { error: 'wrong pin for this truck', code: 401 };
    const lat = Number(body.lat), lon = Number(body.lon);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
      return { error: 'bad lat/lon', code: 400 };
    }
    const driverName = String(body.driverName || '').slice(0, 60);
    const receivedAt = new Date().toISOString();
    state.positions[truck] = { truck, lat, lon, accuracy: body.accuracy ?? null, driverName, receivedAt, clientTs: body.clientTs ?? null };
    if (!state.trails) state.trails = {};
    const trail = state.trails[truck] || (state.trails[truck] = []);
    const lastTrail = trail[trail.length - 1];
    if (!lastTrail || distMeters(lat, lon, [lastTrail.lat, lastTrail.lon]) > TRAIL_MIN_METERS) {
      trail.push({ lat, lon, at: receivedAt });
      while (trail.length > TRAIL_MAX_POINTS) trail.shift();
    }
    const newlyCompleted = [];
    const inProgress = [];
    // Any truck can complete any road in this system.
    for (const road of ROUTES) {
      if (state.done[road.id]) continue;
      const ends = roadEnds(road);
      const prev = state.progress[road.id] || { roadId: road.id, endA: false, endB: false, covered: [] };
      const hitA = prev.endA || distMeters(lat, lon, ends.endA) <= GPS_MATCH_METERS;
      const hitB = prev.endB || distMeters(lat, lon, ends.endB) <= GPS_MATCH_METERS;
      const segs = roadSegments(road);
      const coveredSet = new Set(prev.covered || []);
      let coveredChanged = false;
      for (let i = 0; i < segs.length; i++) {
        if (coveredSet.has(i)) continue;
        if (pointSegmentDistMeters(lat, lon, segs[i].a, segs[i].b) <= GPS_MATCH_METERS) {
          coveredSet.add(i);
          coveredChanged = true;
        }
      }
      const endsChanged = hitA !== prev.endA || hitB !== prev.endB;
      if (!coveredChanged && !endsChanged) continue;
      state.progress[road.id] = { roadId: road.id, endA: hitA, endB: hitB, covered: [...coveredSet].sort((a, b) => a - b) };
      const coveredPct = segs.length ? Math.round((coveredSet.size / segs.length) * 100) : 0;
      if (hitA && hitB && coveredPct >= COMPLETION_COVERAGE_PCT) {
        state.done[road.id] = { roadId: road.id, doneAt: new Date().toISOString(), source: 'gps', driverName };
        newlyCompleted.push({ id: road.id, name: road.name });
        pushFeed({ type: 'done', truck, roadId: road.id, name: road.name, source: 'gps', driverName });
      } else if (endsChanged) {
        inProgress.push({ id: road.id, name: road.name, endsHit: (hitA ? 1 : 0) + (hitB ? 1 : 0) });
        pushFeed({ type: 'started', truck, roadId: road.id, name: road.name, endsHit: (hitA ? 1 : 0) + (hitB ? 1 : 0), driverName });
      }
    }
    saveState();
    broadcast();
    return { ok: true, newlyCompleted, inProgress };
  }

  // POST complete — manual tap-to-mark. Body: {roadId, pin, done, driverName?}
  function handleComplete(body) {
    const road = ROAD_BY_ID.get(Number(body.roadId));
    if (!road) return { error: 'unknown road', code: 400 };
    const pinOk = String(body.pin || '') === String(ADMIN_PIN) || roadTrucks(road).some((t) => String(body.pin || '') === String(cfg.pins[t]));
    if (!pinOk) return { error: 'wrong pin for this truck', code: 401 };
    const driverName = String(body.driverName || '').slice(0, 60);
    if (body.done) {
      state.done[road.id] = { roadId: road.id, doneAt: new Date().toISOString(), source: 'manual', driverName };
      const total = roadSegments(road).length;
      state.progress[road.id] = { roadId: road.id, endA: true, endB: true, covered: Array.from({ length: total }, (_, i) => i) };
      pushFeed({ type: 'done', truck: road.truck, roadId: road.id, name: road.name, source: 'manual', driverName });
    } else {
      delete state.done[road.id];
      delete state.progress[road.id];
      pushFeed({ type: 'undone', truck: road.truck, roadId: road.id, name: road.name, driverName });
    }
    saveState();
    broadcast();
    return { ok: true };
  }

  function handleReset(body) {
    if (String(body.pin || '') !== String(ADMIN_PIN)) return { error: 'admin pin required', code: 401 };
    const history = state.history || [];
    history.unshift({ ...state.run, endedAt: new Date().toISOString(), doneCount: Object.keys(state.done).length });
    state = freshState();
    state.history = history;
    state.run.id = history.length + 1;
    saveState();
    broadcast();
    return { ok: true, run: state.run };
  }

  function routesPayload() {
    return {
      trucks: ALL_TRUCKS.map((t) => ({
        truck: t, name: cfg.trucks[t].name, color: cfg.trucks[t].color,
        roads: roadsForTruck(t).length,
        miles: Math.round(roadsForTruck(t).reduce((s, r) => s + r.miles, 0) * 100) / 100,
        start: cfg.starts[t] || null,
      })),
      landmarks: LANDMARKS,
      routes: ROUTES.map((r) => ({ ...r, segments: roadSegments(r) })),
    };
  }

  return {
    key: cfg.key, ROUTES, ALL_TRUCKS, clients,
    get state() { return state; },
    publicState, filterState, scopeForPin, handlePosition, handleComplete,
    handleReset, routesPayload,
  };
}

// ---- plow system (unchanged behavior/counts) ----
const plow = makeSystem({
  key: 'plow',
  runLabel: 'Plow run',
  routes: JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'routes.json'), 'utf8')),
  pins: {
    1: process.env.TRUCK1_PIN || '1101',
    2: process.env.TRUCK2_PIN || '2202',
    3: process.env.TRUCK3_PIN || '3303',
    4: process.env.TRUCK4_PIN || '4404',
    5: process.env.TRUCK5_PIN || '5505',
  },
  trucks: {
    1: { name: 'Red Single Axle', short: 'Red', color: '#d62728' },
    2: { name: 'Orange Single Axle', short: 'Orange', color: '#e67e22' },
    3: { name: 'Backhoe', short: 'Backhoe', color: '#7d3c98' },
    4: { name: 'Road Grader', short: 'Grader', color: '#145a32' },
    5: { name: 'North Truck', short: 'North Truck', color: '#2471a3' },
  },
  starts: {
    1: { lat: 43.5907, lon: -85.3199, label: 'Red start — Buchanan Rd & Highland Trail' },
    2: { lat: 43.5906, lon: -85.3147, label: 'Orange start — Buchanan Rd & East Royal Rd' },
    3: { lat: 43.5906, lon: -85.309, label: 'Backhoe start — Buchanan Rd & West Royal Rd' },
    4: { lat: 43.61862, lon: -85.324, label: 'Road Grader start — 120th Ave at Red Feather Trail' },
    5: { lat: 43.61862, lon: -85.324, label: 'North Truck start — 120th Ave at Red Feather Trail' },
  },
  stateFile: path.join(DATA_DIR, 'state.json'),
});

// ---- salt system (separate; roads loaded later from Grayson's marks) ----
// SALT_ROUTES_FILE is a test-only override; production reads
// public/salt-routes.json (empty list until salt roads are traced).
const saltRoutesFile = process.env.SALT_ROUTES_FILE || path.join(PUBLIC_DIR, 'salt-routes.json');
let saltRoutes = [];
try { saltRoutes = JSON.parse(fs.readFileSync(saltRoutesFile, 'utf8')); } catch { saltRoutes = []; }
if (!Array.isArray(saltRoutes)) saltRoutes = [];
const salt = makeSystem({
  key: 'salt',
  runLabel: 'Salt run',
  routes: saltRoutes,
  pins: {
    1: process.env.SALT1_PIN || '6101',
    2: process.env.SALT2_PIN || '6202',
    3: process.env.SALT3_PIN || '6303',
  },
  trucks: {
    1: { name: 'Salt Truck 1', short: 'Salt 1', color: '#00acc1' },
    2: { name: 'Salt Truck 2', short: 'Salt 2', color: '#ad1457' },
    3: { name: 'Salt Truck 3', short: 'Salt 3', color: '#558b2f' },
  },
  starts: {}, // salt start points not set yet — no invented markers
  stateFile: path.join(DATA_DIR, 'salt-state.json'),
});

// ---- HTTP server ----
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}

async function handleApi(sys, action, req, res, url) {
  if (action === 'health') return sendJson(res, 200, { ok: true, run: sys.state.run.label, doneCount: Object.keys(sys.state.done).length, totalRoads: sys.ROUTES.length });
  if (action === 'routes') return sendJson(res, 200, sys.routesPayload());
  if (action === 'state') {
    const scope = sys.scopeForPin(url.searchParams.get('pin'));
    if (!scope) return sendJson(res, 401, { error: 'pin required — enter your truck PIN (driver) or the admin PIN' });
    return sendJson(res, 200, sys.filterState(sys.publicState(), scope));
  }
  if (action === 'events') {
    const scope = sys.scopeForPin(url.searchParams.get('pin'));
    if (!scope) return sendJson(res, 401, { error: 'pin required' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write('data: ' + JSON.stringify(sys.filterState(sys.publicState(), scope)) + '\n\n');
    const client = { res, scope };
    sys.clients.add(client);
    const hb = setInterval(() => { try { res.write(': heartbeat\n\n'); } catch { /* closed */ } }, 25000);
    req.on('close', () => { clearInterval(hb); sys.clients.delete(client); });
    return;
  }
  if (req.method === 'POST' && action === 'position') {
    const r = sys.handlePosition(await readBody(req));
    return r.error ? sendJson(res, r.code, { error: r.error }) : sendJson(res, 200, r);
  }
  if (req.method === 'POST' && action === 'complete') {
    const r = sys.handleComplete(await readBody(req));
    return r.error ? sendJson(res, r.code, { error: r.error }) : sendJson(res, 200, r);
  }
  if (req.method === 'POST' && action === 'reset') {
    const r = sys.handleReset(await readBody(req));
    return r.error ? sendJson(res, r.code, { error: r.error }) : sendJson(res, 200, r);
  }
  return sendJson(res, 404, { error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;

    if (p.startsWith('/api/salt/')) return handleApi(salt, p.slice('/api/salt/'.length), req, res, url);
    if (p.startsWith('/api/')) return handleApi(plow, p.slice('/api/'.length), req, res, url);

    // Static files (frontends). Only files under public/, no directory escape.
    let file = p === '/' ? '/index.html' : p;
    const filePath = path.normalize(path.join(PUBLIC_DIR, file));
    if (!filePath.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: 'forbidden' });
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
      return;
    }
    return sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJson(res, 500, { error: 'server error' });
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`Canadian Lakes Plow + Salt Trackers listening on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
    console.log(`Plow routes loaded: ${plow.ROUTES.length} roads, ${Object.keys(plow.state.done).length} done in current run.`);
    console.log(`Salt routes loaded: ${salt.ROUTES.length} roads, ${Object.keys(salt.state.done).length} done in current run.`);
    console.log('Set TRUCK1_PIN..TRUCK5_PIN/SALT1_PIN..SALT3_PIN/ADMIN_PIN env vars to change the default PINs.');
  });
}
module.exports = {
  server, roadEnds, roadSegments, pointSegmentDistMeters, plow, salt,
  // legacy plow-bound exports
  handlePosition: plow.handlePosition, handleComplete: plow.handleComplete,
  ROUTES: plow.ROUTES, scopeForPin: plow.scopeForPin,
  publicState: plow.publicState, filterState: plow.filterState,
};
