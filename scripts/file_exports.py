#!/usr/bin/env python3
"""File raw Teslascope export folders (imports/teslascope/teslascope-export-*)
into imports/teslascope/<vehicle-name>/<year>/ using vehicle.csv + drive dates."""
import csv, shutil, sys
from collections import Counter
from pathlib import Path

root = Path(__file__).resolve().parent.parent / "imports" / "teslascope"

def year_of(d: Path):
    for fname, col in (("drives.csv", "Date"), ("charges.csv", "Created At")):
        p = d / fname
        if not p.exists():
            continue
        ys = Counter(r[col][:4] for r in csv.DictReader(p.open()) if r.get(col))
        if ys:
            return ys.most_common(1)[0][0]
    return None

for d in sorted(root.glob("teslascope-export-*")):
    try:
        name = next(csv.DictReader((d / "vehicle.csv").open()))["Name"].strip().lower()
    except Exception as e:
        print(f"SKIP {d.name}: no readable vehicle.csv ({e})"); continue
    year = year_of(d)
    if not (name and year):
        print(f"SKIP {d.name}: couldn't determine vehicle/year"); continue
    dest = root / name.replace(" ", "-") / year
    if dest.exists() and any(p.name != ".DS_Store" for p in dest.iterdir()):
        print(f"SKIP {d.name}: {dest.relative_to(root)} already has files"); continue
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists():
        shutil.rmtree(dest)
    shutil.move(str(d), str(dest))
    print(f"{d.name} -> {dest.relative_to(root)}")
