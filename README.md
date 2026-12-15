# Canadian Lakes Public Plow Tracker

A standalone, public, **live** plow tracker for Canadian Lakes, Michigan —
built outside Muse so drivers can open it in a normal browser from a
textable link, and everyone can watch all five vehicles live on one big north+south map.

**Why this is a separate app:** a public page inside Muse is static — it
has no server, so it cannot relay live GPS positions or sync road
completions between phones. The Muse live tracker is account-tied and has
no public link. This app has its own small server, so it can do both.

## What it does

- **One big map, north + south, 249 unique roads, 76.9 mi:** Red Single
  Axle 74 roads / 22.82 mi (Bantry Bay Court re-added 2026-12-13),
  Orange Single Axle 54 / 18.88 mi (Washington Avenue and Spruce Street
  removed 2026-12-13), Backhoe 36 / 5.75 mi, Road Grader (Truck 4, dark
  green, north) 61 / 18.21 mi, North Truck (Truck 5, blue) 29 / 16.01 mi.
  The 5 shared north roads (Timberlane, Lost Canyon, Birdie, North
  Island, Ranger) are on both north lists, drawn pink/magenta, counted
  once in the 249 site total, and completable by either vehicle.
  Admin opens framed on the whole site; driver links open on their own
  truck and can zoom/pan out. The editable trace-to-add/delete map is
  linked from the tracker at `/whole-site-map.html` and links back.
- **Live, no reload:** driver phones send GPS every ~3 seconds; the server
  pushes positions and completions to every open admin/driver screen over
  Server-Sent Events. Truck pins glide between updates; road colours
  change in place.
- **Progressive green + end-to-end completion, same as the Muse tracker:**
  each road is split into ~20 m sections. As the truck drives, the sections
  it has actually passed turn green on the map, section by section — so
  turning off mid-road leaves only the driven part green. A road still
  counts DONE (and turns fully green) only once the truck's GPS has come
  within 45 m of **both** ends of the road **and** covered at least 80%
  of its ~20 m sections. Both ends alone is not enough — a road's ends
  sit on other roads, so driving those can hit both ends without ever
  driving the road itself (Deerfield Road was falsely marked done at
  38% covered on 2026-11-23). Loop roads need the start plus
  the far side of the loop. Drivers can also tap a road to mark it done
  by hand.
- **Any truck can do anybody's road:** if a driver ends up on another
  truck's route and actually drives that road — both ends and at least
  80% of it — it turns green for everyone (admin, the road's own truck,
  and the helper). Just passing its ends does not count it done.
- **Start/Stop + Follow, every truck (2026-12-15):** a sticky bar
  under the Plow | Salt tabs always shows **Start tracking** /
  **Stop tracking** and **Follow my truck** after unlock — driver
  links (locked to their truck), plain page + truck PIN (that truck),
  and admin. Admin also gets a **Track as** selector to start/follow
  any truck (plow 1–5 incl. Backhoe, Road Grader and North Truck;
  salt 1–3 — grader/backhoe don't salt) without a driver link.
  Tapping Start tracking turns on follow — the map pans to keep the
  truck centred, so no manual zooming/panning while driving.
  Dragging the map pauses follow; the "Follow my truck" button turns
  it back on.
- **Breadcrumb trail:** every GPS fix also leaves a black dotted trail,
  on a route road or not — so if a driver takes an extra
  road that isn't on the map, the trail still shows exactly where they
  went. A parked truck doesn't pile up points (only moves over 10 m
  are added, capped at 2,000 points per truck per run). **Everyone
  sees everyone:** every PIN sees all five vehicles' pins, trails and
  green progress live; only a driver's road list/count and
  tracking/marking stay locked to its own truck.
- **Drive it your way:** drivers do roads in any order; the list order is
  only a suggestion.
- **Driver-only links:** `?driver=1&truck=1` (Red), `?driver=1&truck=2`
  (Orange), `?driver=1&truck=3` (Backhoe), `?driver=1&truck=4` (Road
  Grader), `?driver=1&truck=5` (North Truck) lock that phone to one
  truck for tracking/marking — no admin view, no truck switcher, own
  road list/count — while still seeing everyone live. The admin view
  (plain link, no `?driver=1`) shows all five vehicles live.
- **Markers:** Red starts Buchanan & Highland Trail, Orange starts
  Buchanan & East Royal Rd, Backhoe starts Buchanan & West Royal Rd,
  Road Grader and North Truck start 120th Ave at Red Feather Trail.
  Sand pile at the dead-end turnaround on Seven Mile Rd by 100th Ave;
  HOME at the barn, NE corner of 150th Ave & 12 Mile Rd.

## PINs — change these before sharing

Every truck has a PIN, and the admin has a PIN. A position or a manual
mark is only accepted with the PIN for that truck (shared north roads
accept either north PIN). Any valid PIN sees all five vehicles live.
No PIN = routes and map only, no live data.

**Defaults (change them — see Deploy below):**

| Who | PIN |
|---|---|
| Red Single Axle (Truck 1) | `1101` |
| Orange Single Axle (Truck 2) | `2202` |
| Backhoe (Truck 3) | `3303` |
| Road Grader (Truck 4) | set `TRUCK4_PIN` — Grayson picks the code |
| North Truck (Truck 5) | set `TRUCK5_PIN` — Grayson picks the code |
| Admin (Grayson — all trucks + reset) | `9999` |

Set them with environment variables `TRUCK1_PIN`..`TRUCK5_PIN`, `ADMIN_PIN` (see `.env.example`). On Render they are set
in the dashboard; the included `render.yaml` generates random ones —
copy them from the dashboard and give each driver only their own.

> These are simple 4-digit codes, not bank-grade security. They stop a
> random person with a forwarded link from watching the trucks or faking
> positions, but anyone Grayson tells a PIN to can use it. If a PIN leaks,
> change it in the hosting dashboard and re-share that truck's link.

## How it works (tech, in one paragraph)

Zero-dependency Node.js (Node 20+), no build step, no database to set
up. `server.js` serves the frontend from `public/` and keeps the current
run in memory + `data/state.json`. Positions arrive at
`POST /api/position`, completions are computed server-side, and every
connected browser gets the new state instantly over `GET /api/events`
(SSE). The map is Leaflet with OpenStreetMap tiles (loaded from a CDN,
so drivers need mobile data — same as any map app). One server instance
is the source of truth, so all five vehicles stay in sync.

## Try it locally

```bash
cd canadian-lakes-plow-public-tracker
node server.js            # http://localhost:3000
npm test                  # end-to-end tests (routes, PINs, end-to-end rule, SSE, reset)
```

Then open `http://localhost:3000/?driver=1&truck=2`, enter PIN `2202`,
tap **Start GPS tracking**. To watch all five trucks simulated at once,
open the admin view (`http://localhost:3000/`, admin PIN) and tap
**▶ Test run — all 5 trucks** — each vehicle drives its own roads in
order over about 4–5 minutes, pins, dotted trails and green progress
live; **■ Stop test run** halts it. The test marks roads done like a
real run, so afterwards press **Start a new run (clears done roads)**
to clear it. The button is admin-only and never appears on driver
links; it posts with the admin PIN already entered, so no truck PINs
are needed for a demo. To watch one simulated drive without a truck:
`node scripts/simulate.js http://localhost:3000 2 2202 "Valley Court"`
— it drives Orange down Valley Court and back, 3 seconds a step, and
the admin view (open `http://localhost:3000/`, PIN `9999`) should show
it go amber, then green.

Note: phone GPS (`navigator.geolocation`) only works on HTTPS pages or
`localhost`. The hosted deploys below all give you HTTPS automatically.

## Deploy — option 1 (recommended): Render, free tier

No credit card needed for the free tier. You need a free Render account
and a GitHub account to hold the code.

1. Put this folder in a GitHub repo (e.g. `canadian-lakes-plow-tracker`).
   If you don't have git set up, in this folder: `git init`, `git add .`,
   `git commit -m "Public plow tracker"`, create the repo on GitHub, then
   `git remote add origin <repo URL>` and `git push -u origin main`.
2. In Render: **New > Blueprint**, pick the repo. Render reads
   `render.yaml` and creates the web service.
3. In the Render dashboard for the service, open **Environment** and
   note the four generated PINs (`TRUCK1_PIN`, `TRUCK2_PIN`,
   `TRUCK3_PIN`, `ADMIN_PIN`). Change them to codes you'll remember,
   or keep the generated ones — either way, write them down.
4. Wait for the deploy to finish. Render gives you a URL like
   `https://canadian-lakes-plow-tracker.onrender.com`.
5. Your links (replace the domain with yours):
   - Admin (Grayson): `https://<your-app>.onrender.com/`
   - Red driver: `https://<your-app>.onrender.com/?driver=1&truck=1`
   - Orange driver: `https://<your-app>.onrender.com/?driver=1&truck=2`
   - Backhoe driver: `https://<your-app>.onrender.com/?driver=1&truck=3`
   Text each driver their link **plus their PIN only**.
6. Test it: open the admin link, enter the admin PIN, then open a
   driver link on another phone (or the simulate script) and watch the
   pin move and a road go amber, then green.

**Free-tier caveats (honest):** the free service sleeps after ~15 minutes
with no visitors, so the first load after a quiet spell takes ~30–60
seconds to wake up. During a storm, once anyone has it open it stays
awake. The free disk is also ephemeral: if Render restarts or redeploys
the service, the current run resets to 0 done (routes are unaffected —
they're in the code). If that matters, Render's $7/month Starter plan
keeps it awake and lets you attach a persistent disk (set `DATA_DIR` to
the disk mount path).

## Deploy — option 2: Fly.io

Needs a Fly.io account and `flyctl` installed. It does not sleep like
Render's free tier, but Fly asks for a card on file.

```bash
fly launch --no-deploy   # accept the settings in fly.toml
fly secrets set TRUCK1_PIN=1101 TRUCK2_PIN=2202 TRUCK3_PIN=3303 ADMIN_PIN=9999
fly deploy
fly open                 # shows your https://<app>.fly.dev URL
```
Links are the same shape as above, with the `.fly.dev` domain.

## Deploy — option 3: Docker / any VPS

```bash
docker build -t plow-tracker .
docker run -d -p 3000:3000 \
  -e TRUCK1_PIN=1101 -e TRUCK2_PIN=2202 -e TRUCK3_PIN=3303 -e ADMIN_PIN=9999 \
  -v plow-data:/app/data --name plow-tracker plow-tracker
```
Put it behind HTTPS (e.g. Caddy/Nginx) — phone GPS will not work over
plain HTTP on a public host.

## Salt tracker — separate system, same service (2026-12-13)

A completely separate salt route system lives on the same Railway
service (no extra cost), with its own pages, state and PINs. Salt runs
never touch plow progress and vice versa.

- **One shared salt route, three salt trucks:** Salt Truck 1/2/3 all
  share the same road list — any salt truck can complete any salt road
  and it counts once for everybody. Same live rules as plow: pins
  everyone-sees-everyone, dotted trails, progressive green, amber
  started, done only both ends + >=80% covered, driver links locked to
  their own truck, admin view, admin Test run button, reset run.
- **Pages:** salt admin `/salt.html`, salt driver links
  `/salt.html?driver=1&truck=1..3`, editable salt route map
  `/salt-route-map.html`. APIs are namespaced under `/api/salt/*`
  (health/routes/state/events/position/complete/reset); state persists
  separately in `data/salt-state.json`.
- **Salt roads loaded (2026-12-13):** Grayson traced 18 salt traces
  (~15.91 mi) on the editable salt route map; they were map-matched
  to named roads, overlaps removed (~0.23 mi), and loaded into
  `public/salt-routes.json` as **29 named roads / 15.56 mi** (each
  `trucks:[1,2,3]`; rebuild with `scripts/build-salt-routes.py
  <marks.txt>`). The editable salt map shows the loaded roads teal
  over the grey reference roads; trace more roads there, Copy my
  marks, and paste to Muse to add them.
- **Plow | Salt tabs (2026-12-13):** both tracker pages have a tab
  bar at the top so every truck driver (and admin) can switch between
  the plow tracker and the salt tracker. Driver identity carries
  across where it exists: plow trucks 1-3 open the same-numbered salt
  driver link and salt trucks 1-3 open the same-numbered plow driver
  link; admin opens admin. Plow trucks 4-5 (Road Grader / North
  Truck) have no salt equivalent, so their Salt tab opens the plain
  salt page to log in with a salt PIN — never a wrong-truck link.
- **Salt PINs:** set `SALT1_PIN`, `SALT2_PIN`, `SALT3_PIN` in Railway
  Variables to codes Grayson picks before sharing the salt driver
  links. The admin PIN (`ADMIN_PIN`) is shared with the plow admin.
  Salt PINs do not unlock plow and plow PINs do not unlock salt.

## Updating on Railway (Grayson)

Railway does not auto-deploy. After a push to GitHub main:
1. Open the Railway project, service `canadian-lakes-plow-tracker`.
2. Settings -> Source -> Upstream Repo -> **Check for updates** -> **Update**.
3. Variables tab: add `TRUCK4_PIN`/`TRUCK5_PIN` and
   `SALT1_PIN`/`SALT2_PIN`/`SALT3_PIN` with codes you pick (before
   sharing those driver links).
4. A redeploy resets the live run to 0 done — update between storms.

## What still needs Grayson

1. **A hosting account** — a free Render account (recommended) or
   Fly.io. I did not create one and did not deploy this anywhere: no
   public live URL exists yet, and I will not invent one. The code is
   ready; the 15-minute deploy above is the only remaining step.
2. **The PINs** — keep the defaults for a test, but change them before
   the links go to the drivers, and give each driver only their PIN.
3. **Who gets the admin link** — anyone with the admin link + admin PIN
   sees all five vehicles live. Keep that PIN to yourself.
4. **A quick live check with a real phone** — I verified the server
   end-to-end locally (see below), but the GPS glide on a moving truck
   and the Leaflet map on a driver's phone can only be proven by
   driving it once, as with the Muse tracker.

## What was verified here (and what was not)

Verified locally (`npm test`, re-run 2026-12-13 after the north +
everyone-sees-everyone upgrade):
- 249 unique roads load, 74/54/36/61/29 per vehicle (5 shared counted
  once), Bantry Bay Court on Red, Rose Court not on the grader.
- PINs enforced (401 with no/wrong PIN); every PIN sees all five
  vehicles' pins/trails, counts stay own-truck; a shared road driven
  by Truck 5 completes once and counts for both north lists.
- End-to-end rule: Montreal Lane went amber at one end, green only at
  both ends; Orange driving at Red's road ends did not complete it.
- SSE stream delivered a new position to a connected admin client
  without a reload; manual mark-done/undo and admin reset work.
- Live smoke test: Valley Court (Orange) went amber then green on the
  real server, and the state file persisted it.

NOT verified (needs a real deployment + a real phone):
- A public URL (nothing is deployed yet — see above).
- GPS tracking from a moving phone, the Leaflet map tiles on a driver's
  phone, and the pin glide at road speed. The map tiles come from
  OpenStreetMap's public tile server via the Leaflet CDN; if a driver
  has no data signal, the map won't load (the road list still works).
- Behaviour under five phones sending at once for a whole storm
  (in-memory state + one Node process is fine for five vehicles, but it
  has not been load-tested beyond that).

## Files

| File | What it is |
|---|---|
| `server.js` | The whole backend for both systems: static file serving, plow `/api/*` and salt `/api/salt/*` (routes/state/events SSE/position/complete/reset), isolated state. Zero dependencies. |
| `public/index.html`, `public/app.js`, `public/style.css` | The frontend: Leaflet map, driver/admin views, PIN gate, GPS tracking, smooth pins, road list + feed. |
| `public/routes.json` | Plow routes + geometry (249 roads). Regenerate with `scripts/extract-routes.py`. |
| `public/salt.html`, `public/salt-routes.json`, `public/salt-route-map.html` | Salt tracker page, shared salt road list (29 roads / 15.56 mi), editable salt tracing map. |
| `test/test.js` | End-to-end tests (`npm test`). |
| `scripts/simulate.js` | Drives one truck down one road so you can watch the admin map. |
| `render.yaml`, `fly.toml`, `Dockerfile` | Deploy configs. |
| `.env.example` | PIN / port settings. |
