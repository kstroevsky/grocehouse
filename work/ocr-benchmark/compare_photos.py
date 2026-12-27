"""Compare complete Open Prices device runs by proof, without logging receipt text.

Each run directory has chosen.json (indexed manifest), input/<id>,
out/<id>.json (device observations), and after.json (API replay rows).
Pass the thumbnail run first, then one or more disjoint original runs.
"""
import argparse
from collections import Counter
import hashlib
import json
from math import ceil, isfinite
from pathlib import Path
from statistics import median


def load_runs(directories, development):
    results = {}
    for folder in directories:
        chosen = json.loads((folder / "chosen.json").read_text())
        rows = json.loads((folder / "after.json").read_text())
        if len(rows) != len(chosen) or {r["id"] for r in rows} != chosen.keys():
            raise ValueError("Replay coverage differs from selected images")
        for row in rows:
            key = row["id"]
            if not key.isdecimal():
                raise ValueError("Expected a numeric input index")
            source = chosen[key]
            proof = source["proof_id"]
            if proof not in development or proof in results:
                raise ValueError("Unexpected or repeated proof")
            capture = json.loads((folder / "out" / (key + ".json")).read_text())
            digest = hashlib.sha256((folder / "input" / key).read_bytes()).hexdigest()
            if digest != source["sha"] or digest != capture["hash"]:
                raise ValueError("Device input digest mismatch")
            if (row["recognized"] != len(capture["result"]["lines"])
                    or row["ms"] != capture["ms"] or not isfinite(row["ms"]) or row["ms"] < 0):
                raise ValueError("Replay does not match device output")
            if "status" in row:
                if row["status"] not in (200, 422) or "error" in row or not row["recognized"]:
                    raise ValueError("Unexpected API outcome")
            elif row.get("error") not in ("empty", "date", "submission"):
                raise ValueError("Missing replay outcome")
            results[proof] = (source["source_md5"], row)
    return results


def summarize(rows):
    times = sorted(r["ms"] for r in rows)
    return {
        "images": len(rows),
        "native_ms_median": round(median(times), 1),
        "native_ms_p95": round(times[ceil(len(times) * .95) - 1], 1),
        "outcomes": Counter(str(r.get("status", r.get("error"))) for r in rows),
        "with_text": sum(bool(r["recognized"]) for r in rows),
        "with_total_hint": sum(bool(r.get("totalHint")) for r in rows),
        "with_guide": sum(bool(r.get("guides")) for r in rows),
        "guide_rows": sum(r.get("guides", 0) for r in rows),
    }


def compare(low, high):
    if not low or low.keys() != high.keys() or any(low[p][0] != high[p][0] for p in low):
        raise ValueError("Expected matching proofs and source digests")
    pairs = [(low[p][1], high[p][1]) for p in low]
    report = {"thumbnails": summarize([a for a, _ in pairs]), "originals": summarize([b for _, b in pairs])}
    for key in ("recognized", "totalHint", "guides"):
        labels = {(True, True): "both", (False, False): "neither",
                  (True, False): "thumbnail_only", (False, True): "original_only"}
        report[key] = Counter(labels[bool(a.get(key)), bool(b.get(key))] for a, b in pairs)
    report["different_nonempty_totals"] = sum(
        1 for a, b in pairs if a.get("totalHint") and b.get("totalHint") and a["totalHint"] != b["totalHint"]
    )
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("frozen", type=Path)
    parser.add_argument("thumbnails", type=Path)
    parser.add_argument("originals", type=Path, nargs="+")
    args = parser.parse_args()
    inventory = json.loads(args.frozen.read_text())
    eligible = {x["proof_id"] for x in inventory if x["split"] == "development" and not x["review_similarity"]}
    print(json.dumps(compare(load_runs([args.thumbnails], eligible), load_runs(args.originals, eligible)), indent=2))
