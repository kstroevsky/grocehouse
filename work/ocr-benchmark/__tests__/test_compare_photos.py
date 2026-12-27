import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from compare_photos import compare, load_runs


class ComparePhotos(unittest.TestCase):
    def test_compare_by_proof_including_losses_and_changed_amounts(self):
        def row(ms, hint):
            return ("digest", dict(ms=ms, recognized=1, totalHint=hint, status=422))
        low = {1: row(11, 120), 2: row(12, None), 3: row(10, 300)}
        high = {3: row(60, None), 1: row(20, 220), 2: row(30, 120)}
        report = compare(low, high)
        self.assertEqual(report["totalHint"], {"thumbnail_only": 1, "original_only": 1, "both": 1})
        self.assertEqual(report["different_nonempty_totals"], 1)
        self.assertEqual(report["originals"]["native_ms_median"], 30)
        self.assertEqual(report["originals"]["native_ms_p95"], 60)
        with self.assertRaises(ValueError):
            compare(low, {1: high[1]})
        with self.assertRaises(ValueError):
            compare(low, {**high, 3: ("different", high[3][1])})

    def test_reject_repeated_reserved_missing_or_substituted_results(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "out").mkdir()
            (root / "input").mkdir()
            (root / "input/1").write_bytes(b"test")
            digest = hashlib.sha256(b"test").hexdigest()
            (root / "chosen.json").write_text(json.dumps({"1": dict(proof_id=22, source_md5="source", sha=digest)}))
            capture = dict(hash=digest, ms=40, result=dict(lines=[]))
            (root / "out/1.json").write_text(json.dumps(capture))
            row = dict(id="1", recognized=0, ms=40, error="empty")
            replay = root / "after.json"
            replay.write_text(json.dumps([row]))
            self.assertEqual(load_runs([root], {22}), {22: ("source", row)})
            for runs, eligible in [([root, root], {22}), ([root], {99})]:
                with self.assertRaises(ValueError):
                    load_runs(runs, eligible)
            for bad in [[], [row, row], [dict(row, recognized=1)], [dict(row, ms=50)], [dict(row, status=200)]]:
                replay.write_text(json.dumps(bad))
                with self.assertRaises(ValueError):
                    load_runs([root], {22})
            replay.write_text(json.dumps([row]))
            (root / "input/1").write_bytes(b"changed")
            with self.assertRaises(ValueError):
                load_runs([root], {22})
