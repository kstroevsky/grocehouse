# Nutrition panel review on the Mi A3 · 26 December 2026

**Decision. Keep manual entry as the default.** The revised parser offered five values across three of 186 annotated regions. Each matched the visible package text. The other 183 regions yielded no suggestions. This is too little evidence to claim reliable recognition or time saved. Keep every suggested row unselected until the user checks it.

## What was measured

An isolated Android release build (`com.kstroevsky.groceries.panelqa`, arm64, Android API 30) loaded public nutrition-table crops into its private cache over USB loopback. It ran the app's JPEG normalization, bundled ML Kit recognizer, panel parser and preview crop generation. Neither a receipt nor a household product was created. The temporary app was removed and the USB routing table matched its original state after each run.

The [Open Food Facts nutrition-table detection dataset](https://huggingface.co/datasets/openfoodfacts/nutrition-table-detection/tree/d59dcee85ecb44831831a85f7b345501db2b4071) contains package photos and manually annotated table locations. Image credit goes to Open Food Facts contributors under [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/). No photos are checked in. The boxes do not provide ground truth for nutrient values. The test applied EXIF orientation, expanded the annotated box by one percentage point of image width and height on each side within the image, limited the longest edge to 2,000 pixels and encoded JPEG at quality 96.

The development sample contained all 130 annotated regions from the validation split and eight extra training images selected by product-code prefix for language variety. After freezing the parser, a separate run included 48 more training crops. These were the first 48 training rows with prefixes 50, 93, 94, 60 or 20–29 in dataset order. None had matching input bytes with the development sample. One product code, 26052656, occurred in both sets with different images. These samples include other languages, serving columns, drinks, rotated images and partial tables. They do not measure recall on eligible German or English panels.

| Mi A3 run | Regions | Regions with suggestions | Proposed values | Median | p95 |
|---|---:|---:|---:|---:|---:|
| Original parser on development sample | 138 | 0 | 0 | 453 ms | 705 ms |
| Revised parser on same sample | 138 | 2 | 4 | 434.5 ms | 693 ms |
| Revised parser on additional sample | 48 | 1 | 1 | 449.5 ms | 737 ms |
| Revised parser overall | 186 | 3 | 5 | 438 ms | 693 ms |

Every region completed without a processing exception. Timings use wall time on the phone from normalization through optional crop creation, excluding file transfer, camera use and human review. Percentiles use nearest rank. The runs do not establish a speed improvement.

## Findings and checks

ML Kit recognized 3,467 lines in the initial run. It frequently returned the nutrient labels and amounts as separate boxes. Requiring a complete row in one OCR line rejected even legible tables. The revision allows an unambiguous horizontal match beneath a single reference column. It also reads an explicit stacked kcal amount below a kJ entry, without converting kJ. It never pairs lists by position. Confidence cutoffs are heuristics, including 0.65 for split cells. Full rows still require 0.8 where confidence is supplied.

Manual checks against the source crops produced these results per 100 g.

| Image ID | Proposed values | Values withheld or observations |
|---|---|---|
| 0043647020017_2 | 268 kcal, carbohydrate 67 g | OCR returned the letter O for zero in fat and protein. |
| 4000412010907_1 | 299 kcal, carbohydrate 69 g | Fat was printed as less than 0.5 g. The protein label was misread. |
| 50571680_1 | 254 kcal | Fat, protein and carbohydrate cells were below the split-cell confidence threshold. |

The manually inspected 100 ml drink (50300853_1) and two dual-column labels (20719159_3 and 20608668_3) produced no proposals. Clear panels also went unanswered, including 27429464_2 and 0067312002832_4. Five matching suggestions are a diagnostic finding, not an accuracy estimate.

## Remaining acceptance

Measure user-taken photos from actual household packages through the camera, picker and correction UI. Compare time and edits with manual entry on the same packages. Check denial, dismissal, restart, stale drafts, glare, curved labels, missing cells and mixed languages. Volume panels, dual-column selection and ingredient capture remain outside this parser. Avoid further confidence tuning on this set.

## Build evidence

- Original revision `431877c`. QA APK SHA-256 `340cb612b39af42d03a649343d9afdeec53409831d74af358054c40e5660f4dc`.
- Revised parser SHA-256 `ffc12257fb6526f6b4e32240d81480a257b7e85f0ba50366ea076dc430d5e02b`. QA APK SHA-256 `1268b1dad3c619ffc5c71b49c77439f730b5467fc812339dea30b3c7af9b2284`.
- Local results file `panel-results.csv` SHA-256 `c823394512274facfc7c2acb13876199cd6fa9c9528f8b8542ad5b233a6c637e`. Empty reference cells indicate ungraded samples. An empty array indicates a negative check. A null reference value indicates a withheld or uncertain reading.
