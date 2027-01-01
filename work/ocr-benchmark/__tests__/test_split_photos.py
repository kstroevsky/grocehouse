import sys
import tempfile
import unittest
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from split_photos import partition


class InventorySplit(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.rows = []
        for proof, location, shade in [(3, 10, 10), (4, 10, 80), (5, 11, 80), (28, 12, 180)]:
            path = Path(folder.name) / f"{proof}.png"
            Image.new("L", (32, 32), shade).save(path)
            self.rows.append(dict(proof_id=proof, location_id=location,
                                  source_md5=str(proof), path=str(path)))

    def test_group_before_assignment_and_pin_prior_exposure(self):
        rows = partition(self.rows, set())
        self.assertEqual([r["review_similarity"] for r in rows], [False, True, True, False])
        self.assertEqual([r["split"] for r in rows], ["reserved"] * 4)
        # 5 shares bytes with 4, which shares a location with 3.
        pinned = partition(self.rows, {5})
        self.assertEqual([r["split"] for r in pinned], ["development"] * 3 + ["reserved"])
        self.assertEqual(partition(self.rows[::-1], {5}), pinned[::-1])

    def test_similar_but_different_files_are_flagged_and_retained(self):
        for i, row in enumerate(self.rows[:2]):
            row["location_id"] = i + 1
            im = Image.linear_gradient("L").resize((64, 64))
            im.putpixel((0, 0), i)
            im.save(row["path"])
        a, b = partition(self.rows[:2], {4})
        self.assertNotEqual(a["sha256"], b["sha256"])
        self.assertTrue(a["review_similarity"] and b["review_similarity"])
        self.assertEqual(a["split"], "development")

    def test_unknown_prior_and_missing_location_fail_closed(self):
        with self.assertRaises(ValueError):
            partition(self.rows, {99})
        self.rows[0]["location_id"] = None
        with self.assertRaises(ValueError):
            partition(self.rows, set())
