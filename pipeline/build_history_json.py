"""
Build the static per-pitcher history files the site's movement chart overlays.

Reads the offline historical scores written by historical_ingest.py
(historical_uscore_quotients.csv: one row per pitcher / pitch type / season,
2017-2025) and writes one small JSON file per pitcher to docs/history/<player_id>.json.
The site fetches a pitcher's file only when someone opens his detail panel, so
nothing is loaded up front and the live Supabase pipeline is not involved.

Usage:  python build_history_json.py <historical_uscore_quotients.csv> [out_dir]

Re-run it (and commit docs/history/) whenever historical_ingest.py is re-run,
for example after a scoring change, so the past-season scores stay in step with
the live model. Each row is scored against its own season's league, as always.

Row keys (kept short to keep the files small):
  s=season  t=pitch type  v=velo (mph)  i=induced vertical break (in)
  h=horizontal break (in, arm-side +)  sp=spin (rpm)  u=usage rate (0-1)
  sc=display score (uScore+, 100 = league average that season)
"""
import json
import math
import sys
from pathlib import Path

import pandas as pd


def _num(v, nd):
    if v is None or (isinstance(v, float) and math.isnan(v)):
        return None
    return int(round(float(v))) if nd == 0 else round(float(v), nd)


def main(csv_path: str, out_dir: str = "docs/history") -> None:
    df = pd.read_csv(csv_path)
    df = df.dropna(subset=["ivb_in", "horizontal_in"])
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    for old in out.glob("*.json"):
        old.unlink()
    n_files = n_rows = 0
    for pid, g in df.groupby("player_id"):
        rows = [
            {
                "s": int(r.season), "t": r.pitch_type,
                "v": _num(r.velo, 1), "i": _num(r.ivb_in, 1), "h": _num(r.horizontal_in, 1),
                "sp": _num(r.spin_rpm, 0), "u": _num(r.usage_rate, 3), "sc": _num(r.display_score, 0),
            }
            for r in g.sort_values(["pitch_type", "season"]).itertuples()
        ]
        (out / f"{int(pid)}.json").write_text(json.dumps({"rows": rows}, separators=(",", ":")))
        n_files += 1
        n_rows += len(rows)
    print(f"wrote {n_files} pitcher files ({n_rows} pitcher-pitch-season rows) to {out}")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    main(sys.argv[1], *(sys.argv[2:3]))
