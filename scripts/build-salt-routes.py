#!/usr/bin/env python3
"""Build public/salt-routes.json from Grayson's traced salt marks.

Usage: build-salt-routes.py <marks.txt>

Each trace is map-matched segment-by-segment against the known road
pool embedded in public/salt-route-map.html (plow roads + possible
missed + county). Short (<0.03 mi) name flickers at intersections are
absorbed into the surrounding road. Traces are chunked into ~15 m
pieces and overlapping pieces (same stretch traced twice, within a
trace far apart or across traces) are dropped so no stretch counts
twice. Contiguous pieces on one named road become one stretch; all
stretches of the same named road merge into a single salt entry
(multi-line geometry, trucks [1,2,3] — one shared route).
Unmatched stretches keep their traced geometry as 'Salt segment N'.
"""
import json, math, re, sys
from collections import defaultdict

MARKS = sys.argv[1]
ROOT = __file__.rsplit('/scripts/', 1)[0]

txt = open(MARKS).read()
traces = []
for m in re.finditer(r"^(\d+)\. ADD road,? (?:‘([^’]*)’ \(Salt route — all 3 salt trucks\), )?~([\d.]+) mi, points: (.+)$", txt, re.M):
    pts = [tuple(map(float, p.split(','))) for p in m.group(4).split(' -> ')]
    traces.append(dict(n=int(m.group(1)), mi=float(m.group(3)), pts=pts))
assert traces, 'no traces parsed'

html = open(f'{ROOT}/public/salt-route-map.html').read()
geo = json.loads(re.search(r'const GEO = (\{.*\});\nconst LABELS', html, re.S).group(1))

lat0 = 43.585
kx = 111320 * math.cos(math.radians(lat0)); ky = 110540
def xy(p): return ((p[1] + 85.30) * kx, (p[0] - lat0) * ky)
def hav(a, b):
    R = 3959; p = math.pi / 180
    s = math.sin((b[0]-a[0])*p/2)**2 + math.cos(a[0]*p)*math.cos(b[0]*p)*math.sin((b[1]-a[1])*p/2)**2
    return 2 * R * math.asin(math.sqrt(s))

segs = []
for f in geo['features']:
    g = f['geometry']
    lines = g['coordinates'] if g['type'] == 'MultiLineString' else [g['coordinates']]
    for line in lines:
        pts = [(c[1], c[0]) for c in line]
        for a, b in zip(pts, pts[1:]):
            segs.append((f['properties']['name'], xy(a), xy(b)))
grid = defaultdict(list)
for i, s in enumerate(segs):
    for x in range(int(min(s[1][0], s[2][0])//50)-1, int(max(s[1][0], s[2][0])//50)+2):
        for y in range(int(min(s[1][1], s[2][1])//50)-1, int(max(s[1][1], s[2][1])//50)+2):
            grid[(x, y)].append(i)

def nearest(p):
    x, y = xy(p); best = (1e9, None)
    for i in grid.get((int(x//50), int(y//50)), []):
        a, b = segs[i][1], segs[i][2]
        vx, vy = b[0]-a[0], b[1]-a[1]; L = vx*vx + vy*vy
        t = 0 if L == 0 else max(0, min(1, ((x-a[0])*vx + (y-a[1])*vy) / L))
        d = math.hypot(x-(a[0]+t*vx), y-(a[1]+t*vy))
        if d < best[0]: best = (d, i)
    return best

def smooth(labels):
    while True:
        runs = []
        for i, l in enumerate(labels):
            if runs and runs[-1][0] == l[0]:
                runs[-1][2] = i; runs[-1][3] += l[1]
            else:
                runs.append([l[0], i, i, l[1]])
        small = [r for r in runs if r[3] < 0.03]
        if not small or len(runs) == 1: break
        r = min(small, key=lambda x: x[3]); idx = runs.index(r)
        target = runs[idx-1][0] if idx > 0 else runs[idx+1][0]
        for i in range(r[1], r[2]+1): labels[i][0] = target
    return labels

pieces = []
for t in traces:
    labels = []
    for a, b in zip(t['pts'], t['pts'][1:]):
        d, i = nearest(((a[0]+b[0])/2, (a[1]+b[1])/2))
        labels.append([segs[i][0] if d <= 40 else None, hav(a, b), a, b])
    smooth(labels)
    cur = None
    for name, mi, a, b in labels:
        if cur is None or cur['name'] != name or cur['mi'] >= 0.0093:
            if cur: pieces.append(cur)
            cur = dict(name=name, mi=0.0, pts=[a], trace=t['n'])
        cur['mi'] += mi; cur['pts'].append(b)
    if cur: pieces.append(cur)

acc = defaultdict(float)
for p in pieces:
    p['arc'] = acc[p['trace']]; acc[p['trace']] += p['mi']
    p['xy'] = xy(p['pts'][len(p['pts'])//2])

kept_grid = defaultdict(list); removed = 0.0; removed_by = defaultdict(float)
for idx, p in enumerate(pieces):
    x, y = p['xy']; dup = False
    for dx in (-1, 0, 1):
        for dy in (-1, 0, 1):
            for j in kept_grid.get((int(x//15)+dx, int(y//15)+dy), []):
                q = pieces[j]
                if q['trace'] == p['trace'] and abs(q['arc'] - p['arc']) < 0.06: continue
                if math.hypot(x-q['xy'][0], y-q['xy'][1]) < 10: dup = True; break
    p['kept'] = not dup
    if dup:
        removed += p['mi']; removed_by[p['trace']] += p['mi']
    else:
        kept_grid[(int(x//15), int(y//15))].append(idx)

stretches = []; cur = None; gap = 0.0
for p in pieces:
    if p['kept'] and cur and cur['name'] == p['name'] and cur['trace'] == p['trace'] and gap <= 0.04:
        cur['mi'] += p['mi']; cur['pts'].extend(p['pts'][1:]); gap = 0.0
    elif p['kept']:
        if cur: stretches.append(cur)
        cur = dict(name=p['name'], mi=p['mi'], pts=list(p['pts']), trace=p['trace']); gap = 0.0
    else:
        gap += p['mi']
        if gap > 0.04 and cur: stretches.append(cur); cur = None; gap = 0.0
if cur: stretches.append(cur)

def simplify(pts, min_m=4):
    out = [pts[0]]
    for p in pts[1:-1]:
        if math.hypot(xy(p)[0]-xy(out[-1])[0], xy(p)[1]-xy(out[-1])[1]) >= min_m:
            out.append(p)
    if pts[-1] != out[-1]: out.append(pts[-1])
    return [[round(a, 5), round(b, 5)] for a, b in out]

by_name = {}; order = []; unnamed = 0
for s in stretches:
    name = s['name']
    if not name:
        unnamed += 1; name = f'Salt segment {unnamed}'
    if name not in by_name:
        by_name[name] = []; order.append(name)
    by_name[name].append(s)

routes = []
for i, name in enumerate(order):
    lines = [simplify(s['pts']) for s in by_name[name]]
    miles = round(sum(hav(tuple(a), tuple(b)) for line in lines for a, b in zip(line, line[1:])), 2)
    longest = max(lines, key=len)
    center = longest[len(longest)//2]
    routes.append(dict(id=9001+i, truck=1, trucks=[1, 2, 3], order=i+1, name=name,
                       miles=miles, estMin=max(1, round(miles*10)), area='Salt route — shared (all 3 salt trucks)',
                       center=center, lines=lines))

with open(f'{ROOT}/public/salt-routes.json', 'w') as fh:
    json.dump(routes, fh, indent=1)
    fh.write('\n')

print(f"traces {len(traces)} traced {sum(t['mi'] for t in traces):.2f} mi")
print(f"overlap removed {removed:.2f} mi " + str({k: round(v, 2) for k, v in sorted(removed_by.items()) if v > 0.005}))
print(f"stretches {len(stretches)} -> entries {len(routes)} total {sum(r['miles'] for r in routes):.2f} mi unnamed {unnamed}")
for r in routes:
    print(r['order'], r['name'], r['miles'], 'lines', len(r['lines']))
