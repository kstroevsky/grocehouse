"""Freeze an Open Prices development and evaluation split before OCR.

Inputs are a local JSON array of records (path, proof_id, location_id,
source_md5) and a JSON array of previously reviewed proof IDs. Keep both
inputs and the output private. The split does not establish photo provenance.
"""
import argparse
from collections import defaultdict
import hashlib
import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps


def fingerprint(path):
    with Image.open(path) as image:
        image.draft("RGB", (140, 200))
        gray = ImageOps.exif_transpose(image).convert("L")
        pixels = np.asarray(gray.resize((9, 8)))
        mask = np.packbits(pixels[:, 1:] > pixels[:, :-1])
        tile = np.asarray(gray.resize((16, 16)), dtype=float)
    normalized = (tile - tile.mean()) / max(1, tile.std())
    return int.from_bytes(mask.tobytes(), "big"), normalized.flatten().astype(np.float32)


def partition(records, reviewed):
    """Keep transitive matches together, including all photos from one store."""
    if set(reviewed) - {row["proof_id"] for row in records}:
        raise ValueError("Reviewed proof absent from inventory")
    parent = list(range(len(records)))

    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    first = {}
    features = []
    hashes = []
    flagged = set()
    for i, row in enumerate(records):
        path = Path(row["path"])
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        hashes.append(digest)
        for key in ("proof_id", "location_id", "source_md5"):
            if not row[key]:
                raise ValueError(f"Missing {key} at index {i}")
            parent[root(i)] = root(first.setdefault((key, row[key]), i))
        mask, tile = fingerprint(path)
        # Shared layouts can resemble duplicate photos. Quarantine for visual
        # review without treating a similar pair as one confirmed purchase.
        for j, (other_mask, other_tile) in enumerate(features):
            if hashes[j] == digest or (
                (mask ^ other_mask).bit_count() <= 7 and tile @ other_tile > 218
            ):
                parent[root(i)] = root(j)
                flagged.update((i, j))
        features.append((mask, tile))

    groups = defaultdict(list)
    for i, row in enumerate(records):
        groups[root(i)].append(row["proof_id"])
    reserved = set()
    for ids in groups.values():
        seed = f"openprices-v1:{min(ids)}".encode()
        if not reviewed.intersection(ids) and int(hashlib.sha256(seed).hexdigest(), 16) % 5 == 0:
            reserved.update(ids)
    return [
        dict(proof_id=row["proof_id"], sha256=hashes[i], review_similarity=i in flagged,
             split="reserved" if row["proof_id"] in reserved else "development")
        for i, row in enumerate(records)
    ]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("inventory", "reviewed", "output"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    result = partition(json.loads(args.inventory.read_text()), set(json.loads(args.reviewed.read_text())))
    # Refuse to replace an already frozen split.
    with args.output.open("x") as output:
        json.dump(result, output)
