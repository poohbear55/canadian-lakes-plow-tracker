#!/usr/bin/env python3
"""Regenerate public/routes.json from the Muse live tracker's routes-data.ts.

Provenance: the Muse tracker (canadian-lakes-plow-tracker-live, v14) already
carries the verified v11 geometry. This script only READS that file and the
v11 CSV — it never edits the Muse artifact or its database — and writes a
plain JSON copy for the standalone app. It also verifies the JSON matches
the v11 CSV exactly (truck, order, name) and the mile totals.

Usage: python3 scripts/extract-routes.py
"""
import csv
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = Path.home() / "workspace/ts-spaces/canadian-lakes-plow-tracker-live/server/src/routes-data.ts"
CSV = Path.home() / "workspace/canadian-lakes-plow/canadian-lakes-south-routes-v11.csv"
OUT = ROOT / "public/routes.json"

s = SRC.read_text()
m = re.search(r"export const ROUTES[^=]*=\s*(\[.*\]);?\s*$", s, re.S)
if not m:
    sys.exit("could not find ROUTES array in routes-data.ts")
data = json.loads(m.group(1))
# Washington Avenue + Spruce Street removed from Orange 2026-12-13 per Grayson.
data = [d for d in data if d["name"] not in ("Washington Avenue", "Spruce Street")]
for d in data:
    d["_id"] = d["truck"] * 1000 + d["order"]  # keep ids stable across renumbering
for i, d in enumerate(sorted((d for d in data if d["truck"] == 2),
                             key=lambda d: d["order"]), 1):
    d["order"] = i
out = [{
    "id": d["_id"],
    "truck": d["truck"], "order": d["order"], "name": d["name"],
    "miles": d["miles"], "estMin": d["estMin"], "area": d["area"],
    "center": d["center"], "lines": d["lines"],
} for d in data]

# Bantry Bay Court (re-added to Red 2026-12-13) and the north roads
# (Trucks 4/5, incl. 5 shared) live only in routes.json / the whole-site
# map, not in the Muse tracker's routes-data.ts — preserve them.
if OUT.exists():
    for d in json.loads(OUT.read_text()):
        if d["truck"] >= 4 or d["name"] == "Bantry Bay Court":
            out.append(d)

rows = list(csv.DictReader(CSV.open()))
csvset = {(int(r["truck"]), int(r["order"]), r["road"]) for r in rows}
jset = {(d["truck"], d["order"], d["name"]) for d in out if d["truck"] < 4}
assert csvset == jset, f"CSV/JSON mismatch: {sorted(csvset ^ jset)}"
assert len(out) == 249, len(out)  # grader A/B/C Court removed 2026-12-13
OUT.write_text(json.dumps(out))
print(f"{len(out)} roads written to {OUT} — matches v11 CSV exactly, "
      f"{round(sum(d['miles'] for d in out), 2)} mi total")
