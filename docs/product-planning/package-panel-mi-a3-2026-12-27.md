# Mi A3 package panel comparison · 27 December 2026

**Keep manual entry as the default.** Separating the reference column from a neighbouring serving column recovers a few readings. This diagnostic does not establish that the camera workflow saves time.

## Test design

The source is the [Open Food Facts nutrition-table detection dataset](https://huggingface.co/datasets/openfoodfacts/nutrition-table-detection) from Open Food Facts contributors, CC BY-SA 3.0. No images are included in the repository. Using the training split in dataset order, we selected the first image per product code beginning with 50 or 20–29 after excluding every code in the [previous run](package-panel-mi-a3-2026-12-26.md). The 223 selected product codes and the 223 input image hashes were distinct. The prefix filter is a sampling choice and makes no claim about market or language. We used the first annotated box, applied EXIF orientation, expanded each side by one percentage point of the corresponding image dimension, limited the longest side to 2,000 pixels, and encoded JPEG at quality 96.

An isolated Android release build ran the app's local JPEG normalization, bundled recognition, panel parser and optional preview crop on the Mi A3. The phone retrieved public test inputs over USB loopback. Timing excludes file transfer, user framing, picker, review and save. This is a fixed-order diagnostic with no randomization. The original build paused after the first pass on sample 142. We restarted the local harness and reran both sizes for that sample, keeping only the complete pair.

## Why the original parser stayed silent

The baseline at `7783abd` proposed zero values at both scales on the first 150 crops.

| Input | Median | p95 | OCR contained an explicit per, je or pro 100 g phrase | Also contained a competing layout or basis clue |
|---|---:|---:|---:|---:|
| Original crop | 426.5 ms | 730 ms | 95 | 90 |
| Long edge resized to 1,200 px | 453 ms | 573 ms | 97 | 91 |

The clues include serving, portion, percentage, volume, preparation text and additional per-unit amounts. They are text matches and do not prove a specific table layout. Nearly all recognized headings encountered the old whole-panel exclusion. Resizing improved the tail latency here but increased median time. On the first 90 OCR outputs the revised parser recovered five values at original size and two at 1,200 pixels. Both sizes returned the same one correct value on the next 60. There is no production resize or second OCR pass.

## Revised parser

Development used OCR results for samples 0–89. We inspected the public image sheets and manually transcribed selected examples before reviewing the remaining OCR results. Samples 90–149 were reserved for replay. After replay we added rejection checks for shared cells and detached inequalities. The final phone build processed all 223 original-size inputs, including 73 additional products whose OCR results had not been used for tuning.

The parser checks alignment against the shorter cell height with a height-ratio limit. It rejects ambiguous leading zeroes, detached comparison symbols and prepared, drained or volume-only panels. A two-column proposal requires a separately recognized per-100-g heading on the left and a serving or weight heading on the right. The serving value is used only to check row structure. Missing cells, merged headings, conflicts and unsupported units remain for manual review. The crop shows both columns and the user still confirms the package, selects individual values and saves explicitly.

| Final Mi A3 run | Crops | Crops with proposals | Proposed values | Median | p95 |
|---|---:|---:|---:|---:|---:|
| Development | 90 | 2 | 5 | 439 ms | 753 ms |
| Reserved for replay | 60 | 1 | 1 | 427.5 ms | 612 ms |
| Additional after final changes | 73 | 0 | 0 | 457 ms | 629 ms |
| Overall | 223 | 3 | 6 | 441 ms | 653 ms |

All six proposals matched the photographed labels on manual inspection.

- `20688165_1` — fat 4.3 g per 100 g. The neighbouring serving column said 0.9 g. This was the only two-column success, in development.
- `20315801_2` — 110 kcal, 10.7 g protein, 3.8 g fat and 8 g carbohydrate per 100 g. A tall energy box had previously overlapped the bottom edge of the header.
- `27421048_2` — 335 kcal per 100 g. Other rows were withheld, including a misread carbohydrate unit.

The revised parser abstained on 220 crops. One correct value outside development, with no proposals on the additional 73, is insufficient to predict usefulness. The dataset includes unsupported layouts and the annotations identify tables, not transcription truth. No precision, recall or household time-saving claim follows. Do not tune on these crops again. The next acceptance step is a timed comparison on household packages using the actual camera, picker and editor, including time spent correcting errors. Keep the manual path readily available.

## Reproducibility

- Original revision `7783abd`. Paired QA APK SHA-256 `4ebdb769ebe32b864623eee2c12f6edb1f4b5ecf839e3c78126bd63b8c7d6421`.
- Final parser SHA-256 `cb1cccb9484b62976aefc69a6663f36fec1e8516e5bfefae3067138d34bf80ba`. Final QA APK SHA-256 `fa85128b2013eeabf2682b615e1969e6bea7e62e45cabcf3207f5173364d23e0`.
- Local results file `panel-results.csv` SHA-256 `55231d730acde482b71c27b162c18e8bc8c1333da3f815ea1031175d2a244a22`. Blank reference cells indicate ungraded samples. A null reference means that a specific value was withheld or uncertain. Results include all 300 baseline passes and 223 final passes, without a processing exception. p95 uses nearest rank.
- Both test installs used a separate package ID. Each was removed, and USB routes matched the original configuration. No household data was used.
