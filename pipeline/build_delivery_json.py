"""
Build docs/delivery.json for the Delivery Visualizer page.

OFFLINE helper -- not part of the daily pipeline and never touches Supabase.
Input: Savant "pitch arsenal" leaderboard CSV exports, one file per season
(the same exports historical_ingest.py reads). Each row is one pitcher x one
pitch type and carries release_pos_x / release_pos_z / release_extension /
arm_angle plus a pitch count.

Usage:
    python build_delivery_json.py docs/delivery.json 2017=a.csv 2018=b.csv ... 2026=z.csv

For every pitcher-season the file holds the pitch-count-weighted average
release point, plus one entry per pitch type (so the page can split by pitch).
Coordinates are Statcast's, in feet, from the catcher's view:
    x  release_pos_x   negative = third-base side (right-handers), positive = first-base side
    z  release_pos_z   height above the ground
    e  release_extension  feet in front of the rubber
    a  arm_angle       degrees above horizontal (0 = sidearm, 90 = straight over the top);
                       not tracked before 2020.
Handedness is not in the exports, so it is read from the sign of a pitcher's
average x across all his seasons (right-handers release from the third-base side).
"""
import json
import sys

import numpy as np
import pandas as pd

MIN_PITCHER_SEASON_PITCHES = 50   # drop tiny samples from the league cloud
MIN_PITCH_TYPE_PITCHES = 25       # same floor the model uses per pitch type


def wmean(vals, w):
    vals = pd.to_numeric(vals, errors="coerce")
    m = vals.notna() & (w > 0)
    if not m.any():
        return None
    return float(np.average(vals[m], weights=w[m]))


def r(v, d=2):
    return None if v is None or (isinstance(v, float) and np.isnan(v)) else round(v, d)


def main(out_path, pairs):
    pitchers = {}
    seasons = []
    for pair in pairs:
        season, path = pair.split("=", 1)
        season = int(season)
        seasons.append(season)
        df = pd.read_csv(path)
        df = df.dropna(subset=["release_pos_x", "release_pos_z"])
        df["pitches"] = pd.to_numeric(df["pitches"], errors="coerce").fillna(0)
        for pid, g in df.groupby("player_id"):
            if g["pitches"].sum() < MIN_PITCHER_SEASON_PITCHES:
                continue
            w = g["pitches"]
            rec = pitchers.setdefault(str(int(pid)), {"n": g["player_name"].iloc[0], "s": {}})
            by_type = {}
            for t, gt in g.groupby("pitch_type"):
                if gt["pitches"].sum() < MIN_PITCH_TYPE_PITCHES:
                    continue
                wt = gt["pitches"]
                by_type[t] = [r(wmean(gt["release_pos_x"], wt)), r(wmean(gt["release_pos_z"], wt)),
                              r(wmean(gt["release_extension"], wt)), r(wmean(gt["arm_angle"], wt), 1),
                              int(wt.sum())]
            rec["s"][str(season)] = {
                "x": r(wmean(g["release_pos_x"], w)), "z": r(wmean(g["release_pos_z"], w)),
                "e": r(wmean(g["release_extension"], w)), "a": r(wmean(g["arm_angle"], w), 1),
                "p": int(w.sum()), "t": by_type,
            }

    # Handedness from the pooled sign of x (right-handers release at negative x).
    for rec in pitchers.values():
        xs = [(s["x"], s["p"]) for s in rec["s"].values() if s["x"] is not None]
        mean_x = sum(x * p for x, p in xs) / sum(p for _, p in xs)
        rec["h"] = "R" if mean_x < 0 else "L"

    out = {"seasons": sorted(seasons), "pitchers": pitchers}
    with open(out_path, "w") as f:
        json.dump(out, f, separators=(",", ":"), ensure_ascii=False)
    n_ps = sum(len(p["s"]) for p in pitchers.values())
    print(f"wrote {out_path}: {len(pitchers)} pitchers, {n_ps} pitcher-seasons, seasons {sorted(seasons)}")


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2:])
