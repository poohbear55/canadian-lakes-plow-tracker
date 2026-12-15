// End-to-end tests for the standalone public tracker.
// Run: npm test   (starts the real server on a random port, DATA_DIR in a
// temp folder, default PINs; no network beyond localhost is needed except
// the Leaflet CDN, which the tests do not fetch.)
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'plow-test-'));
process.env.TRUCK1_PIN = '1101';
process.env.TRUCK2_PIN = '2202';
process.env.TRUCK3_PIN = '3303';
process.env.TRUCK4_PIN = '4404';
process.env.TRUCK5_PIN = '5505';
process.env.ADMIN_PIN = '9999';
process.env.SALT1_PIN = '7101';
process.env.SALT2_PIN = '7202';
process.env.SALT3_PIN = '7303';
// Salt test fixture: two shared salt roads (all 3 salt trucks), used
// for the API tests below. The shipped public/salt-routes.json holds
// Grayson's real traced salt route (29 roads, loaded 2026-12-13).
const saltFixture = path.join(process.env.DATA_DIR, 'salt-routes-fixture.json');
fs.writeFileSync(saltFixture, JSON.stringify([
  { id: 9001, truck: 1, trucks: [1, 2, 3], order: 1, name: 'Salt Test Lane', miles: 0.14, estMin: 2, area: 'Salt', center: [43.591, -85.31],
    lines: [[[43.59, -85.31], [43.5905, -85.31], [43.591, -85.31], [43.5915, -85.31], [43.592, -85.31]]] },
  { id: 9002, truck: 1, trucks: [1, 2, 3], order: 2, name: 'Salt Test Drive', miles: 0.14, estMin: 2, area: 'Salt', center: [43.601, -85.31],
    lines: [[[43.60, -85.31], [43.6005, -85.31], [43.601, -85.31], [43.6015, -85.31], [43.602, -85.31]]] },
]));
process.env.SALT_ROUTES_FILE = saltFixture;

const { server, roadEnds } = require('../server.js');

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const j = async (url, opts) => {
    const res = await fetch(base + url, opts);
    const body = await res.text();
    let json = null;
    try { json = JSON.parse(body); } catch { /* html */ }
    return { status: res.status, json, body };
  };
  const post = (url, obj) => j(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });

  // 1. Routes load: 249 unique roads on one big north+south map —
  //    Red 74 (Bantry Bay Court re-added 2026-12-13), Orange 54,
  //    Backhoe 36, Road Grader 61, North Truck 29; the 5 shared north
  //    roads count on both north lists but once in the 249 total
  //    (74+54+36+61+29-5 = 249).
  let r = await j('/api/routes');
  assert.equal(r.status, 200);
  assert.equal(r.json.routes.length, 249, '249 unique roads');
  for (const [t, n, miles] of [[1, 74, 22.82], [2, 54, 18.88], [3, 36, 5.75], [4, 61, 18.21], [5, 29, 16.01]]) {
    const tr = r.json.trucks.find((x) => x.truck === t);
    assert.equal(tr.roads, n, `truck ${t} roads`);
    assert.equal(tr.miles, miles, `truck ${t} miles`);
  }
  assert.equal(r.json.landmarks.length, 2, 'sand pile + HOME markers');
  assert.ok(r.json.routes.some((x) => x.name === 'Bantry Bay Court' && x.truck === 1), 'Bantry Bay Court on Red');
  const shared = r.json.routes.filter((x) => x.trucks && x.trucks.length === 2);
  assert.equal(shared.length, 5, '5 shared grader+north-truck roads');
  assert.ok(shared.every((x) => x.trucks.includes(4) && x.trucks.includes(5)), 'shared roads belong to trucks 4+5');
  assert.ok(!r.json.routes.some((x) => x.name === 'Rose Court' && (x.truck === 4 || (x.trucks || []).includes(4))), 'Rose Court never on grader');
  console.log('ok: routes 249 unique (74/54/36/61/29, 5 shared counted once), Bantry on Red, 2 landmarks');

  // 2. Frontend serves and contains the driver-lock logic.
  r = await j('/');
  assert.equal(r.status, 200);
assert.ok(r.body.includes('driver') && r.body.includes('app.js'), 'index serves with driver mode');
  assert.ok(r.body.includes('/whole-site-map.html'), 'tracker links to editable whole-site map');
  assert.ok(r.body.includes('249 roads'), 'one big map subtitle');
  console.log('ok: frontend serves, driver-lock code present');

  // 3. PINs enforced: no pin / wrong pin rejected.
  assert.equal((await j('/api/state')).status, 401);
  assert.equal((await post('/api/position', { truck: 1, pin: '0000', lat: 43.59, lon: -85.31 })).status, 401);
  console.log('ok: PINs enforced (401 without/wrong PIN)');

  // 4. End-to-end rule on Montreal Lane (Truck 1, order 1, id 1001):
  //    one end -> STARTED, not done; both ends + driving the middle
  //    (>=80% covered) -> DONE. Ends alone are not enough — the middle
  //    segment is more than 45 m from either end, so a truck that only
  //    touched both ends (e.g. from intersecting roads) must not
  //    complete it.
  const routes = (await j('/api/routes')).json.routes;
  const road = routes.find((x) => x.id === 1001);
  assert.ok(Array.isArray(road.segments) && road.segments.length >= 3, 'routes carry ~20 m segments for progressive green');
  const ends = roadEnds(road);
  r = await post('/api/position', { truck: 1, pin: '1101', lat: ends.endA[0], lon: ends.endA[1], driverName: 'Test' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.newlyCompleted, [], 'one end must not complete');
  assert.equal(r.json.inProgress.length, 1, 'one end = in progress');
  let st = await j('/api/state?pin=9999');
  assert.equal(st.json.doneCount, 0, 'still 0 done after one end');
  assert.ok(!st.json.doneRoadIds.includes(1001), 'one end must not mark road done');
  let prog = st.json.progress.find((p) => p.roadId === 1001);
  assert.ok(prog && prog.coveredCount > 0, 'one end covers some segments (green overlay)');
  assert.ok(prog.pct > 0 && prog.pct < 100, 'one end is partial coverage, not 100%');
  r = await post('/api/position', { truck: 1, pin: '1101', lat: ends.endB[0], lon: ends.endB[1], driverName: 'Test' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.newlyCompleted, [], 'both ends without the middle must not complete');
  st = await j('/api/state?pin=9999');
  assert.equal(st.json.doneCount, 0, 'still 0 done after both ends only');
  const midSeg = road.segments[Math.floor(road.segments.length / 2)];
  r = await post('/api/position', { truck: 1, pin: '1101', lat: (midSeg.a[0] + midSeg.b[0]) / 2, lon: (midSeg.a[1] + midSeg.b[1]) / 2, driverName: 'Test' });
  assert.equal(r.json.newlyCompleted.length, 1, 'both ends + middle driven = completed');
  assert.equal(r.json.newlyCompleted[0].id, 1001);
  st = await j('/api/state?pin=9999');
  assert.equal(st.json.doneCount, 1);
  assert.ok(st.json.doneRoadIds.includes(1001));
  console.log('ok: end-to-end rule — Montreal Lane partial green at one end, green at both');

  // 4b. Progressive coverage mid-road: driving the middle of a road (never
  //     reaching either end) turns only that section green and never
  //     counts the road done.
  r = await post('/api/reset', { pin: '9999' });
  assert.equal(r.status, 200);
  const mid = road.segments[Math.floor(road.segments.length / 2)];
  const midLat = (mid.a[0] + mid.b[0]) / 2, midLon = (mid.a[1] + mid.b[1]) / 2;
  r = await post('/api/position', { truck: 1, pin: '1101', lat: midLat, lon: midLon, driverName: 'Test' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.newlyCompleted, [], 'mid-road position must not complete');
  st = await j('/api/state?pin=9999');
  assert.equal(st.json.doneCount, 0, 'mid-road: still 0 done');
  assert.ok(!st.json.doneRoadIds.includes(1001), 'mid-road: road must NOT be in doneRoadIds');
  prog = st.json.progress.find((p) => p.roadId === 1001);
  assert.ok(prog && prog.coveredCount > 0, 'mid-road: covered segments non-empty');
  assert.ok(prog.pct > 0 && prog.pct < 100, 'mid-road: partial pct, not 100%');
  const firstCovered = prog.coveredCount;
  // Driving a different section adds coverage without completing the road.
  const other = road.segments[0];
  await post('/api/position', { truck: 1, pin: '1101', lat: (other.a[0] + other.b[0]) / 2, lon: (other.a[1] + other.b[1]) / 2, driverName: 'Test' });
  st = await j('/api/state?pin=9999');
  prog = st.json.progress.find((p) => p.roadId === 1001);
  assert.ok(prog.coveredCount >= firstCovered, 'second section adds (or keeps) coverage');
  assert.equal(st.json.doneCount, 0, 'two sections still must not complete the road');
  console.log('ok: progressive green — mid-road position covers only driven sections, road not done');

  // 4b2. False-positive guard (Deerfield Road, 2026-11-23): its south
  //      end is a point on Fawn Lake Drive and its north end is a point
  //      on Main Street, so driving those two roads hits both ends
  //      without ever driving Deerfield itself. Both ends alone must
  //      NOT complete it; driving Deerfield end-to-end must.
  r = await post('/api/reset', { pin: '9999' });
  assert.equal(r.status, 200);
  const deer = routes.find((x) => x.id === 2047);
  assert.ok(deer, 'Deerfield Road in routes');
  const dEnds = roadEnds(deer);
  r = await post('/api/position', { truck: 2, pin: '2202', lat: dEnds.endA[0], lon: dEnds.endA[1], driverName: 'Test' });
  assert.equal(r.status, 200);
  r = await post('/api/position', { truck: 2, pin: '2202', lat: dEnds.endB[0], lon: dEnds.endB[1], driverName: 'Test' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.newlyCompleted.filter((x) => x.id === 2047), [], 'both ends from other roads must not complete Deerfield');
  st = await j('/api/state?pin=9999');
  assert.ok(!st.json.doneRoadIds.includes(2047), 'Deerfield must NOT be done after both ends only');
  prog = st.json.progress.find((p) => p.roadId === 2047);
  assert.ok(prog && prog.pct < 80, 'Deerfield coverage after ends only is under 80% (' + (prog ? prog.pct : 0) + '%)');
  // Now actually drive Deerfield, segment by segment.
  for (const seg of deer.segments) {
    await post('/api/position', { truck: 2, pin: '2202', lat: (seg.a[0] + seg.b[0]) / 2, lon: (seg.a[1] + seg.b[1]) / 2, driverName: 'Test' });
  }
  st = await j('/api/state?pin=9999');
  assert.ok(st.json.doneRoadIds.includes(2047), 'driving Deerfield end-to-end must complete it');
  console.log('ok: accuracy — Deerfield not done from intersecting roads, done once actually driven');

  // 4c. Breadcrumb trail: a moving truck leaves a trail in order, on-road
  //     or off; a parked truck does not spam points; trails are scoped
  //     by PIN and cleared on reset.
  r = await post('/api/reset', { pin: '9999' });
  assert.equal(r.status, 200);
  const trailPts = [[43.5900, -85.3100], [43.5902, -85.3100], [43.5904, -85.3100], [43.5906, -85.3100]]; // ~22 m apart
  for (const [lat, lon] of trailPts) {
    r = await post('/api/position', { truck: 1, pin: '1101', lat, lon, driverName: 'Test' });
    assert.equal(r.status, 200);
  }
  st = await j('/api/state?pin=9999');
  let trails = st.json.trails || [];
  let t1 = trails.find((t) => t.truck === 1);
  assert.ok(t1, 'admin sees Truck 1 trail');
  assert.equal(t1.points.length, trailPts.length, 'one trail point per move');
  assert.deepEqual(t1.points.map((p) => [p.lat, p.lon]), trailPts, 'trail points in driving order');
  // Stationary repeat (same spot) and a tiny <10 m shuffle add nothing.
  await post('/api/position', { truck: 1, pin: '1101', lat: 43.5906, lon: -85.3100, driverName: 'Test' });
  await post('/api/position', { truck: 1, pin: '1101', lat: 43.59065, lon: -85.3100, driverName: 'Test' });
  st = await j('/api/state?pin=9999');
  t1 = (st.json.trails || []).find((t) => t.truck === 1);
  assert.equal(t1.points.length, trailPts.length, 'parked truck does not spam trail points');
  // Truck 2 drives elsewhere; EVERYONE sees EVERYONE's trail.
  await post('/api/position', { truck: 2, pin: '2202', lat: 43.5800, lon: -85.3000, driverName: 'Test' });
  await post('/api/position', { truck: 2, pin: '2202', lat: 43.5802, lon: -85.3000, driverName: 'Test' });
  for (const pin of ['1101', '2202', '4404', '5505']) {
    st = await j('/api/state?pin=' + pin);
    trails = st.json.trails || [];
    assert.equal(trails.length, 2, 'PIN ' + pin + ' sees both trails (everyone sees everyone)');
    assert.ok(st.json.positions.length >= 2, 'PIN ' + pin + ' sees all positions');
  }
  st = await j('/api/state?pin=9999');
  assert.equal((st.json.trails || []).length, 2, 'admin sees both trails');
  // Reset clears trails.
  r = await post('/api/reset', { pin: '9999' });
  assert.equal(r.status, 200);
  st = await j('/api/state?pin=9999');
  assert.deepEqual(st.json.trails || [], [], 'reset clears trails');
  console.log('ok: breadcrumb trail — ordered points, no parked spam, everyone sees everyone, cleared on reset');

  // 4d. Trail colour is black, green coverage is untouched: the dotted
  //     trail polyline in app.js must be black, and the green overlay
  //     colour (#2ca02c) must still be there.
  r = await j('/app.js');
  assert.equal(r.status, 200);
  assert.ok(r.body.includes("color: '#000000'"), 'trail polyline is black');
  assert.ok(r.body.includes("dashArray: '1 6'"), 'trail is still dotted');
  assert.ok(r.body.includes("color: '#2ca02c'"), 'green covered-section colour unchanged');
  console.log('ok: black dotted trail in app.js, green fill-in untouched');

  // 4e. Follow mode: driver map pans to the truck, drag pauses it.
  assert.ok(r.body.includes('followMe') && r.body.includes('panTo'), 'follow mode pans map to GPS fix');
  assert.ok(r.body.includes("map.on('dragstart'"), 'dragging the map pauses follow');
  assert.ok(r.body.includes('setFollow(true)'), 'follow turns on when tracking starts');
  r = await j('/');
  assert.ok(r.body.includes('followBtn') && r.body.includes('Follow my truck'), 'Follow button on the page');
  console.log('ok: follow mode — map follows the truck, drag pauses it, button present');

  // 5. Cross-truck help (2026-11-23, per Grayson): any truck can do
  //    anybody's road. Truck 2 at Montreal Lane's ends only must NOT
  //    complete Truck 1's road (accuracy rule — ends alone, under 80%);
  //    Truck 2 actually driving Montreal Lane end-to-end MUST complete
  //    it, and it must show green to admin and to Truck 1 too.
  r = await post('/api/reset', { pin: '9999' });
  assert.equal(r.status, 200);
  await post('/api/position', { truck: 2, pin: '2202', lat: ends.endA[0], lon: ends.endA[1] });
  await post('/api/position', { truck: 2, pin: '2202', lat: ends.endB[0], lon: ends.endB[1] });
  st = await j('/api/state?pin=9999');
  assert.ok(!st.json.doneRoadIds.includes(1001), 'Truck 2 at Red road ends only must not complete it');
  for (const seg of road.segments) {
    await post('/api/position', { truck: 2, pin: '2202', lat: (seg.a[0] + seg.b[0]) / 2, lon: (seg.a[1] + seg.b[1]) / 2, driverName: 'Test' });
  }
  st = await j('/api/state?pin=9999');
  assert.ok(st.json.doneRoadIds.includes(1001), 'Truck 2 driving Montreal Lane end-to-end must complete it');
  st = await j('/api/state?pin=1101');
  assert.ok(st.json.doneRoadIds.includes(1001), 'Truck 1 sees the road its helper finished as done');
  assert.equal(st.json.doneCount, 1, 'Truck 1 done count counts its own road');
  st = await j('/api/state?pin=2202');
  assert.ok(st.json.doneRoadIds.includes(1001), 'helper truck also sees the helped road green');
  assert.equal(st.json.doneCount, 0, 'helper done count still counts only its own truck roads');
  console.log('ok: cross-truck help — Orange driving Montreal Lane end-to-end completes it, ends only do not');

  // 6. Everyone sees everyone live; only the count is own-truck scoped.
  st = await j('/api/state?pin=2202');
  assert.equal(st.json.totalRoads, 54, 'Orange count is its own 54 roads');
  assert.ok(st.json.positions.some((p) => p.truck === 2), 'Orange sees its own position');
  st = await j('/api/state?pin=9999');
  assert.equal(st.json.totalRoads, 249, 'admin counts 249 unique roads');
  console.log('ok: everyone-sees-everyone state — all positions/trails, own-truck counts');

  // 6b. North vehicles: grader (4) and north truck (5) track like
  //     everyone else; a shared road driven by Truck 5 completes once
  //     and counts for both north lists; Truck 4 PIN sees Truck 5 live.
  r = await post('/api/reset', { pin: '9999' });
  assert.equal(r.status, 200);
  const ranger = routes.find((x) => x.name === 'Ranger Drive');
  assert.ok(ranger && ranger.trucks && ranger.trucks.includes(4) && ranger.trucks.includes(5), 'Ranger Drive shared 4+5');
  for (const seg of ranger.segments) {
    await post('/api/position', { truck: 5, pin: '5505', lat: (seg.a[0] + seg.b[0]) / 2, lon: (seg.a[1] + seg.b[1]) / 2, driverName: 'Test' });
  }
  st = await j('/api/state?pin=4404');
  assert.equal(st.json.totalRoads, 61, 'grader count 61');
  assert.ok(st.json.doneRoadIds.includes(ranger.id), 'shared road done by north truck shows done to grader');
  assert.equal(st.json.doneCount, 1, 'shared road counts in grader done count');
  assert.ok(st.json.positions.some((p) => p.truck === 5), 'grader PIN sees north truck pin live');
  assert.ok((st.json.trails || []).some((t) => t.truck === 5), 'grader PIN sees north truck trail');
  st = await j('/api/state?pin=5505');
  assert.equal(st.json.totalRoads, 29, 'north truck count 29');
  assert.equal(st.json.doneCount, 1, 'shared road counts in north truck done count');
  st = await j('/api/state?pin=9999');
  assert.equal(st.json.doneCount, 1, 'shared road counted once in site total');
  // Manual mark on a shared road accepts either north PIN.
  r = await post('/api/complete', { roadId: ranger.id, pin: '4404', done: false });
  assert.equal(r.status, 200, 'grader PIN can unmark shared road');
  r = await post('/api/complete', { roadId: ranger.id, pin: '5505', done: true });
  assert.equal(r.status, 200, 'north truck PIN can mark shared road');
  console.log('ok: trucks 4/5 — shared road completes once, counts for both, everyone sees everyone');

  // 7. SSE live stream: a position posted after connecting arrives without reload.
  const ctrl = new AbortController();
  const stream = await fetch(base + '/api/events?pin=9999', { signal: ctrl.signal });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  const chunks = [];
  const readPump = (async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value).toString());
      if (chunks.join('').includes('TestSSE')) break;
    }
  })();
  await post('/api/position', { truck: 3, pin: '3303', lat: 43.59, lon: -85.30, driverName: 'TestSSE' });
  await Promise.race([readPump, new Promise((_, rej) => setTimeout(() => rej(new Error('SSE timeout')), 5000))]);
  ctrl.abort();
  assert.ok(chunks.join('').includes('TestSSE'), 'SSE delivered the new position');
  console.log('ok: SSE live stream pushes new positions without reload');

  // 8. Manual tap-to-mark override, then undo.
  r = await post('/api/complete', { roadId: 3001, pin: '3303', done: true, driverName: 'Test' });
  assert.equal(r.status, 200);
  st = await j('/api/state?pin=9999');
  assert.ok(st.json.doneRoadIds.includes(3001), 'manual complete works');
  prog = st.json.progress.find((p) => p.roadId === 3001);
  assert.ok(prog && prog.coveredCount === prog.totalSegments && prog.pct === 100, 'manual complete marks all segments green');
  r = await post('/api/complete', { roadId: 3001, pin: '3303', done: false });
  st = await j('/api/state?pin=9999');
  assert.ok(!st.json.doneRoadIds.includes(3001), 'manual undo works');
  prog = st.json.progress.find((p) => p.roadId === 3001);
  assert.ok(!prog || prog.coveredCount === 0, 'manual undo clears covered segments');
  console.log('ok: manual mark done / undo (all segments green, then cleared)');

  // 9. Admin reset clears the run.
  await post('/api/position', { truck: 1, pin: '1101', lat: ends.endA[0], lon: ends.endA[1] });
  await post('/api/position', { truck: 1, pin: '1101', lat: ends.endB[0], lon: ends.endB[1] });
  r = await post('/api/reset', { pin: '9999' });
  assert.equal(r.status, 200);
  st = await j('/api/state?pin=9999');
  assert.equal(st.json.doneCount, 0, 'reset clears done roads');
  assert.deepEqual(st.json.progress, [], 'reset clears covered segments too');
  console.log('ok: admin reset starts a fresh run');

  // 10. Admin Test run (2026-12-13): the admin PIN posts positions for
  //     any truck 1-5 (so Grayson can simulate all five from the admin
  //     view without truck PINs); wrong PINs and another truck's PIN
  //     are still 401; driving a road with the admin PIN completes it
  //     under the same both-ends + >=80% rule.
  r = await post('/api/reset', { pin: '9999' });
  assert.equal(r.status, 200);
  for (const t of [1, 2, 3, 4, 5]) {
    const c = routes.find((x) => x.truck === t).center;
    r = await post('/api/position', { truck: t, pin: '9999', lat: c[0], lon: c[1], driverName: 'Test run' });
    assert.equal(r.status, 200, 'admin PIN accepted for truck ' + t + ' position');
  }
  st = await j('/api/state?pin=9999');
  assert.equal(st.json.positions.length, 5, 'all five simulated trucks have live pins');
  assert.equal((await post('/api/position', { truck: 4, pin: '0000', lat: 43.61, lon: -85.30 })).status, 401, 'wrong PIN still 401');
  assert.equal((await post('/api/position', { truck: 5, pin: '0000', lat: 43.61, lon: -85.30 })).status, 401, 'wrong PIN still 401 (truck 5)');
  assert.equal((await post('/api/position', { truck: 1, pin: '2202', lat: 43.59, lon: -85.31 })).status, 401, "another truck's PIN does not post for truck 1");
  r = await post('/api/reset', { pin: '9999' });
  assert.equal(r.status, 200);
  for (const seg of road.segments) {
    await post('/api/position', { truck: 1, pin: '9999', lat: (seg.a[0] + seg.b[0]) / 2, lon: (seg.a[1] + seg.b[1]) / 2, driverName: 'Test run' });
  }
  st = await j('/api/state?pin=9999');
  assert.ok(st.json.doneRoadIds.includes(1001), 'admin-PIN drive completes Montreal Lane end-to-end');
  console.log('ok: admin Test run positions — admin PIN works for trucks 1-5, wrong/other-truck PIN 401, road completes');

  // 10b. Test run UI is admin-only: button + stop + reset warning on
  //      the page, shown only in the admin branch of setupAfterUnlock,
  //      hidden in the driver branch, and startTestRun itself refuses
  //      non-admin/driver-link scopes.
  r = await j('/');
  assert.ok(r.body.includes('id="testRunBtn"') && r.body.includes('Test run — all 5 trucks'), 'Test run button on page');
  assert.ok(r.body.includes('id="testStopBtn"') && r.body.includes('Stop test run'), 'Stop test run button on page');
  assert.ok(r.body.includes('id="testWarning"') && r.body.includes('Start a new run (clears done roads)'), 'test warning references reset');
  assert.ok(r.body.includes('class="hidden">▶ Test run'), 'Test run button starts hidden (admin unlock shows it)');
  r = await j('/app.js');
  assert.ok(r.body.includes("if (pinScope !== 'admin' || driverOnly) return;"), 'startTestRun refuses driver/non-admin');
  assert.ok(r.body.includes("$('testRunBtn').classList.remove('hidden')"), 'admin branch shows Test run button');
  assert.ok(r.body.includes("$('testRunBtn').classList.add('hidden')"), 'driver branch hides Test run button');
  assert.ok(r.body.includes('buildTestPath') && r.body.includes('TEST_TICK_MS'), 'test path builder + throttled posting present');
  console.log('ok: Test run UI admin-only — hidden by default, driver branch hides it, start guard present');

  // 11. SALT system (2026-12-13): completely separate from plow.
  //     Shipped salt routes = Grayson's 18 traces loaded as 29 named
  //     roads / 15.56 mi; the fixture above loads 2 shared roads for
  //     the API tests.
  const shippedSalt = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'salt-routes.json'), 'utf8'));
  assert.equal(shippedSalt.length, 29, 'shipped salt roads = 29');
  assert.equal(Math.round(shippedSalt.reduce((a, x) => a + x.miles, 0) * 100) / 100, 15.56, 'shipped salt miles = 15.56');
  assert.ok(shippedSalt.every((x) => x.trucks.length === 3 && x.lines.length >= 1), 'shipped salt roads shared by all 3 trucks');
  for (const nm of ['East Royal Road', 'West Royal Road', 'Timberlane Drive', 'Lost Canyon Drive', 'Golf Port Drive North', 'Main Street'])
    assert.ok(shippedSalt.some((x) => x.name === nm), 'salt route includes ' + nm);
  r = await j('/api/salt/health');
  assert.equal(r.status, 200); assert.equal(r.json.totalRoads, 2, 'salt fixture roads');
  assert.ok(r.json.run.startsWith('Salt run'), 'salt run label');
  r = await j('/api/salt/routes');
  assert.equal(r.json.trucks.length, 3, '3 salt trucks');
  for (const tr of r.json.trucks) assert.equal(tr.roads, 2, 'every salt truck shares the whole route');
  assert.ok(r.json.routes.every((x) => x.trucks.length === 3), 'salt roads belong to all 3 trucks');
  r = await j('/salt.html');
  assert.equal(r.status, 200);
  assert.ok(r.body.includes('Salt Tracker') && r.body.includes('Test run — all 3 salt trucks'), 'salt page + test button');
  assert.ok(r.body.includes("/api/salt"), 'salt page uses salt API');
  r = await j('/salt-route-map.html');
  assert.equal(r.status, 200);
  assert.ok(r.body.includes('Salt Route Map') && r.body.includes('Salt route marks'), 'editable salt map serves');
  assert.ok(r.body.includes('cl-salt-route-marks-v2'), 'salt marks own localStorage key');
  assert.ok(r.body.includes('SALT_ROADS') && r.body.includes('count-salt">29<'), 'salt map shows 29 loaded teal roads');
  assert.ok(!r.body.includes('name="tracevehicle"'), 'no per-truck assignment on salt map');
  console.log('ok: salt pages serve — tracker, editable map, 29 shipped salt roads, shared list');

  // 11b. PIN isolation: salt PINs do not unlock plow, plow PINs do not
  //      unlock salt, wrong/other-truck salt PIN 401, admin PIN works.
  assert.equal((await j('/api/state?pin=7101')).status, 401, 'salt PIN rejected by plow');
  assert.equal((await j('/api/salt/state?pin=1101')).status, 401, 'plow PIN rejected by salt');
  assert.equal((await j('/api/salt/state')).status, 401, 'salt state needs PIN');
  assert.equal((await post('/api/salt/position', { truck: 1, pin: '7202', lat: 43.59, lon: -85.31 })).status, 401, "another salt truck's PIN 401");
  assert.equal((await post('/api/salt/position', { truck: 4, pin: '7101', lat: 43.59, lon: -85.31 })).status, 400, 'no salt truck 4');
  for (const t of [1, 2, 3]) {
    r = await post('/api/salt/position', { truck: t, pin: '9999', lat: 43.59, lon: -85.31, driverName: 'Test run' });
    assert.equal(r.status, 200, 'admin PIN accepted for salt truck ' + t);
  }
  st = await j('/api/salt/state?pin=7101');
  assert.equal(st.json.scope, 1, 'salt driver scope reported');
  assert.equal(st.json.positions.length, 3, 'salt everyone-sees-everyone positions');
  assert.equal(st.json.totalRoads, 2, 'salt driver total = shared route');
  st = await j('/api/salt/state?pin=9999');
  assert.equal(st.json.scope, 'admin', 'salt admin scope reported');
  console.log('ok: salt PIN scoping — isolated from plow, admin test-run positions work');

  // 11c. Shared-route completion counts once: Salt Truck 2 drives Salt
  //      Test Lane end-to-end; it is done once in the total and shows
  //      done to all three salt trucks; plow state is untouched.
  r = await post('/api/salt/reset', { pin: '9999' }); assert.equal(r.status, 200);
  r = await post('/api/reset', { pin: '9999' }); assert.equal(r.status, 200);
  const saltRoads = (await j('/api/salt/routes')).json.routes;
  const saltLane = saltRoads.find((x) => x.id === 9001);
  for (const seg of saltLane.segments) {
    await post('/api/salt/position', { truck: 2, pin: '7202', lat: (seg.a[0] + seg.b[0]) / 2, lon: (seg.a[1] + seg.b[1]) / 2, driverName: 'Test' });
  }
  st = await j('/api/salt/state?pin=9999');
  assert.equal(st.json.doneCount, 1, 'shared salt road counted once');
  assert.ok(st.json.doneRoadIds.includes(9001));
  for (const pin of ['7101', '7202', '7303']) {
    st = await j('/api/salt/state?pin=' + pin);
    assert.equal(st.json.doneCount, 1, 'salt PIN ' + pin + ' sees shared road done');
    assert.ok((st.json.trails || []).some((t) => t.truck === 2), 'salt PIN ' + pin + ' sees truck 2 trail');
  }
  st = await j('/api/state?pin=9999');
  assert.equal(st.json.doneCount, 0, 'plow done untouched by salt driving');
  assert.equal(st.json.positions.length, 0, 'plow positions untouched by salt');
  // Manual mark accepts any salt truck PIN (shared route).
  r = await post('/api/salt/complete', { roadId: 9002, pin: '7303', done: true });
  assert.equal(r.status, 200, 'any salt PIN can mark shared road');
  st = await j('/api/salt/state?pin=9999');
  assert.equal(st.json.doneCount, 2);
  console.log('ok: salt shared route — any truck completes, counts once, plow untouched');

  // 11d. Reset isolation: plow reset does not clear salt; salt reset
  //      does not clear plow.
  r = await post('/api/complete', { roadId: 1001, pin: '1101', done: true }); assert.equal(r.status, 200);
  r = await post('/api/reset', { pin: '9999' }); assert.equal(r.status, 200);
  st = await j('/api/salt/state?pin=9999');
  assert.equal(st.json.doneCount, 2, 'plow reset leaves salt run alone');
  r = await post('/api/complete', { roadId: 1001, pin: '1101', done: true }); assert.equal(r.status, 200);
  r = await post('/api/salt/reset', { pin: '9999' }); assert.equal(r.status, 200);
  st = await j('/api/salt/state?pin=9999');
  assert.equal(st.json.doneCount, 0, 'salt reset clears salt');
  assert.deepEqual(st.json.trails || [], [], 'salt reset clears salt trails');
  st = await j('/api/state?pin=9999');
  assert.equal(st.json.doneCount, 1, 'salt reset leaves plow run alone');
  assert.equal(st.json.totalRoads, 249, 'plow still 249');
  console.log('ok: salt/plow reset isolation');


  // 12. Plow | Salt tabs (2026-12-13): tab bar on both tracker pages,
  //     visible to admin and every driver; other-tab link preserves
  //     driver identity where it exists (trucks 1-3), plow trucks 4-5
  //     land on the plain salt login page (no wrong-truck link, no
  //     admin), admin goes admin-to-admin.
  r = await j('/');
  assert.ok(r.body.includes('id="trackerTabs"') && r.body.includes('id="tabPlow"') && r.body.includes('id="tabSalt"'), 'plow page has Plow|Salt tabs');
  assert.ok(r.body.includes('class="trackerTab active" href="/"'), 'Plow tab active on plow page');
  r = await j('/salt.html');
  assert.ok(r.body.includes('id="trackerTabs"') && r.body.includes('id="tabPlow"') && r.body.includes('id="tabSalt"'), 'salt page has Plow|Salt tabs');
  assert.ok(r.body.includes('class="trackerTab active" href="/salt.html"'), 'Salt tab active on salt page');
  r = await j('/style.css');
  assert.ok(r.body.includes('#trackerTabs') && r.body.includes('.trackerTab.active'), 'tab styles served');
  r = await j('/app.js');
  const fnMatch = r.body.match(/function otherTabHref\([\s\S]*?\n  \}/);
  assert.ok(fnMatch, 'otherTabHref mapping function present');
  const otherTabHref = eval('(' + fnMatch[0] + ')');
  assert.equal(otherTabHref('plow', false, null), '/salt.html', 'plow admin -> salt admin');
  for (const t of [1, 2, 3])
    assert.equal(otherTabHref('plow', true, t), '/salt.html?driver=1&truck=' + t, 'plow driver ' + t + ' -> salt driver ' + t);
  for (const t of [4, 5])
    assert.equal(otherTabHref('plow', true, t), '/salt.html', 'plow driver ' + t + ' -> plain salt login (no salt equivalent)');
  assert.equal(otherTabHref('salt', false, null), '/', 'salt admin -> plow admin');
  for (const t of [1, 2, 3])
    assert.equal(otherTabHref('salt', true, t), '/?driver=1&truck=' + t, 'salt driver ' + t + ' -> plow driver ' + t);
  console.log('ok: Plow|Salt tabs — both pages, active state, driver/admin link mapping');

  // 13. Start/Stop + Follow for EVERY truck (2026-12-15): sticky track
  //     bar under the tabs on both pages (not buried in the side
  //     panel), admin "Track as" selector covering every truck in the
  //     system (plow 1-5 incl. grader/backhoe/North Truck, salt 1-3),
  //     controls unhidden in every unlocked view, and the admin PIN
  //     accepted for a position post as any plow truck (salt already
  //     covered in 11b).
  for (const page of ['/', '/salt.html']) {
    r = await j(page);
    for (const id of ['trackBar', 'trackAsWrap', 'trackAsSelect', 'trackBtn', 'stopBtn', 'followBtn', 'gpsStatus'])
      assert.ok(r.body.includes('id="' + id + '"'), page + ' has #' + id);
    assert.ok(r.body.includes('Start tracking') && r.body.includes('Stop tracking') && r.body.includes('Follow my truck'), page + ' start/stop/follow labels');
    assert.ok(r.body.indexOf('id="trackBar"') < r.body.indexOf('<main>'), page + ' track bar above map/side panel');
    assert.ok(r.body.indexOf('id="trackBar"') > r.body.indexOf('id="trackerTabs"'), page + ' track bar under tabs');
  }
  r = await j('/style.css');
  assert.ok(r.body.includes('#trackBar') && r.body.includes('position: sticky'), 'track bar is sticky');
  r = await j('/app.js');
  assert.ok(r.body.includes("$('trackBar').classList.remove('hidden')"), 'track bar shown on unlock (every view)');
  assert.ok(r.body.includes("$('trackAsWrap').classList.remove('hidden')"), 'admin sees Track as selector');
  assert.ok(r.body.includes("$('trackAsWrap').classList.add('hidden')"), 'driver/truck-PIN view hides selector (locked truck)');
  assert.ok(r.body.includes('for (const t of ALL_TRUCKS)') && r.body.includes('sel.appendChild(opt)'), 'selector populated with every truck in system');
  assert.ok(r.body.includes('myTruck = adminTrackTruck()'), 'admin tracks as selected truck, not null');
  assert.ok(r.body.includes('__trackerControls'), 'tracker controls exposed for tests');
  // Admin PIN position posts accepted for every plow truck 1-5.
  r = await post('/api/reset', { pin: '9999' }); assert.equal(r.status, 200);
  for (const t of [1, 2, 3, 4, 5]) {
    r = await post('/api/position', { truck: t, pin: '9999', lat: 43.59, lon: -85.31, driverName: 'Admin track-as test' });
    assert.equal(r.status, 200, 'admin PIN accepted for plow truck ' + t);
  }
  st = await j('/api/state?pin=9999');
  assert.equal(st.json.positions.length, 5, 'all 5 plow trucks positioned via admin PIN');
  assert.equal(st.json.totalRoads, 249, 'plow still 249');
  r = await post('/api/reset', { pin: '9999' }); assert.equal(r.status, 200);
  console.log('ok: start/stop/follow every truck — sticky bar both pages, admin Track as selector, admin PIN positions plow 1-5 + salt 1-3');


  server.close();
  console.log('\nALL TESTS PASSED');
}
main().catch((e) => { console.error('TEST FAILED:', e); server.close(); process.exit(1); });
