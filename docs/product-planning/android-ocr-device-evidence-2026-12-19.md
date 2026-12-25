# Android receipt OCR device evidence — 19 December 2026

This checkpoint covers the first native Latin ML Kit implementation and the
read-only local parser preview. It is not an accepted receipt-to-purchase flow.
The parser summary is visible after scrolling the intake screen. Earlier UI
hierarchy captures excluded text below the viewport, which initially appeared
to indicate a missing interpretation.

| Device | Android | Upright OCR image | Native lines | Positioned parser observations | Unresolved geometry/amount issues | Outcome |
| --- | --- | --- | ---: | ---: | ---: | --- |
| Xiaomi Mi A3 | 11 | 2252 × 4000, rotation 0° | 130 | 130 | 42 | Manual review required |
| Samsung Galaxy S22 Ultra (SM-S908E) | Device API 36 | 2252 × 4000, rotation 0° | 134 | 133 | 42 | Manual review required |

Both devices used the same Kaufland receipt pixels, including background
objects outside the paper. The S22 Ultra's Android photo picker was supplied
with an isolated copy whose three EXIF capture-date strings were updated to
19 December 2026 to make the fixture discoverable. The original source file
was preserved byte-for-byte. This derivative is suitable for testing local
recognition and geometry, but its capture timestamp must never be treated as
the actual purchase date.

Both observations were obtained from the on-device accessibility hierarchy
after local recognition and scrolling to the summary. The isolated QA package
was `com.kstroevsky.groceries.receiptocrqa`. The local preview did not upload
observations, create an authoritative draft, confirm a purchase, or change
stock. An independent API connectivity failure remains open. The S22 Ultra
was returned to its prior JamM8 foreground activity after this test.

Private screenshots and hierarchy dumps are retained outside Git under
`~/.codex/artifacts/grocehouse-android-ocr-20261218/device-evidence/`.
Source SHA-256 was
`05d5d630cfa455a9cf576d08a92c95105081e030cd9f86ef25f5c2ff5a98fca2`.
The timestamp-only S22 copy has SHA-256
`8c9c268d03492196c61f5d6a24c917b627c77f2d01d8d94020e68ef1c2507d5b`.

The two engines disagree on line count even with matching pixels. No quality
claim follows from the count. The outstanding 42 issues and substantial
non-receipt background establish the immediate need for a conservative
review/recovery path. Receipt-region extraction and any perspective or
illumination correction must be evaluated against independently labeled
product/price pairs before being enabled.

## Mi A3 isolated purchase rehearsal

On 19 December the release APK built with native submission and QA preview
enabled used package `com.kstroevsky.groceries.ocrsubmitqa` and loopback port
4397. APK SHA-256 was
`a6c2819e1f01f281dbe424d33b98a77962f02959842e8aa9085ec93b875f54b9`.
The build included the changes committed as 57fcfe9 and 77431ad, bundled
Latin ML Kit 16.0.1 and parser p1-ordered-columns-v5.

The test used one synthetic 1200 × 1400 EDEKA image with two rows and a
printed total. The gallery path at quality 1 delivered a JPEG. The PNG and
retained JPEG had the same dimensions and different bytes.

| Artifact | SHA-256 |
| --- | --- |
| Synthetic PNG | `9bc12f8fad3a6a2a106d84769e5111a1d34dde19b17258e340590e2244570652` |
| Retained JPEG from the disposable API | `7b23f8f947f33c9b63120bfaf6285df23ad331d08bc6c2445e8e73c3a55df287` |

Airplane mode was already enabled before first launch. Android reported no
active default network. Analyze queued local evidence. After force-stop and
offline relaunch, Kitchen offered Continue receipt. After connecting the USB
reverse tunnel, relaunching and pressing Analyze again, the intake lookup
returned 404, followed by one successful observation upload. The disposable
Fastify/PGlite instance ran without extraction strategies in legacy test scope.

| Observed checkpoint | Attempts | Drafts | Purchases | Lots |
| --- | ---: | ---: | ---: | ---: |
| Review opened with both prices held | 1 | 1 | 0 | 0 |
| MILCH €1.00 reviewed and approved | 1 | 1 | 1 | 1 |
| After restart, BROT €2.00 reviewed and approved | 1 | 1 | 1 | 2 |
| Final force-stop and relaunch | 1 | 1 | 1 | 2 |

The displayed total was €3.00. Both labels and prices matched, with no
extra rows. Both amounts required an explicit save. The displayed 1× values
were not independently printed counts. The suggested day was used because
the fixture has no date. No recovery photos were used. Private test artifacts
and the synthetic fixture generator are in the device evidence directory
under `submitqa/`. The tunnel and disposable server were stopped after testing.

This run did not simulate a lost response, transfer between phones, measure
peak memory or verify signed-in startup. The lost-response and transfer
checks ran in software. The prior S22 Ultra results cover local preview only.
The next device check is a pending transfer with interrupted import and a
lost successful reply. Keep ordinary native submission disabled pending
those checks, real receipt evaluation and independent household scoring.

## Interrupted V5 transfer and lost OCR response on Mi A3

Two isolated release installations on the same handset used independent
PGlite databases and media stores. Both builds used the prior submission
bundle with the Android producer enabled and USB loopback port 4397. The
source and destination servers listened on ports 4398 and 4399 respectively.
The source app was stopped before switching the tunnel. This exercised
application isolation on one phone, with legacy test access and no extractor.

| Package suffix | APK SHA-256 |
| --- | --- |
| ocrsourceqa | `9fe3fbc8c20ea0ce28df593f13bc289d94676cd12cc43d0ef5edd2725a95ae77` |
| ocrtargetqa | `e07907e48d0dfe07673f9facd9571a669e94f4d51418217910246922164677a6` |

The source queued the synthetic receipt offline. A V5 export held one
`receipt_native_create` with seven native lines, zero normalization issues
and a 57,032-byte JPEG. The archive was 84,749 bytes with SHA-256
`5936375db654bd2b64c7b1081b4f2ab35a013a72feaabd07ce7a30cfc1e8f04c`.
The original archive and its Downloads copy matched. The embedded media,
command image digest and destination media matched the retained JPEG above.

The test server dropped three successful import-finalization responses.
After force-stop and relaunch, Resume import reused the staged upload.
The server received one chunk PUT overall. The fourth finalization returned
three existing records and zero new records. The app restored the pending
receipt. After an intake lookup returned 404, the server accepted the native
submission and dropped its successful reply. The phone showed a queued
retry. After another force-stop and launch, the app looked up the accepted
intake and reopened review. Only one observation POST reached the server.

| Destination after each step | Drafts | Attempts | Purchases | Lots | Movements | Price observations |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Interrupted import | 0 | 0 | 0 | 0 | 0 | 0 |
| Lost OCR reply | 1 | 1 | 0 | 0 | 0 | 0 |
| Reviewed and approved MILCH | 1 | 1 | 1 | 1 | 1 | 1 |
| Restarted, approved BROT and restarted again | 1 | 1 | 1 | 2 | 2 | 2 |

The source ledger remained empty. Both products were provisional, so the
zero alias rows do not establish learning for resolved products. Cross-phone
transfer, authenticated offline startup and real shop accuracy remain open.
Private evidence is under `submitqa/transfer/`. This test preceded the
change to preserve supported picker bytes.

## Selected PNG preservation on Mi A3

The follow-up release `com.kstroevsky.groceries.ocrbytesqa` (APK SHA-256
`18c0eed8ba83b785416ab4dae356c26a4b156c730780f3af28de52f0c76d1c4c`)
skipped application JPEG conversion for supported native input. The gallery
selection and server media both matched the synthetic PNG above. A byte
comparison against the original 28,508-byte file passed. One observation
POST produced one review with MILCH €1.00 and BROT €2.00, total €3.00.
Both lines required review and all purchase, lot, movement and price counts
remained zero. This verifies the gallery PNG route only. The interrupted
transfer test used the earlier JPEG-producing build.

## Authenticated offline startup on Mi A3

Release `com.kstroevsky.groceries.ocrauthqa`, APK SHA-256
`76301dab594006d3b201679037f3c92a3c978f65854237178484a9ec81e8a6f3`,
enabled authenticated sessions, experimental offline session restoration
and native OCR submission. The API used a disposable household with legacy
access disabled and a 30-minute test session. Airplane mode remained on.

1. With the USB tunnel connected, first sign-in returned 200 from both
   the session and household snapshot endpoints.
2. With the tunnel removed and no active default network, force-stop and
   relaunch opened Kitchen. The snapshot request displayed a network error.
   Selecting the synthetic PNG and pressing Analyze queued the receipt.
   A second offline restart showed Continue receipt.
3. After restoring the tunnel and restarting, session validation and
   snapshot loading succeeded. The pending receipt still showed Continue
   receipt. Pressing Analyze performed one intake lookup (404) and one
   successful observation upload. The original PNG digest matched on the
   server. The review reconciled at €3.00. No purchase was confirmed.
4. After test-session revocation, online restart returned 401 and displayed
   Connect household. Removing the tunnel and restarting again also showed
   Connect household.

Private evidence is under `submitqa/transfer/auth/`. This test covers
revocation observed online before the next offline startup. An offline
device cannot learn of a new revocation until it reconnects. Expired and
malformed records were exercised in software. Offline restoration remains
disabled by default.

## Mi A3 to S22 Ultra transfer and repeat shop

The S22 Ultra (SM-S908E) received the Mi A3 V5 archive identified above
(`5936375d…e8f04c`). The SHA-256 matched after the copy. A fresh isolated
`ocrbytesqa` installation used the same PNG-preservation APK identified above
(`18c0eed8…6d1c4c`). A new disposable PGlite database on port 4399 used
legacy QA access, with no external inference configured.

One import chunk restored the pending receipt. After restart the destination
submitted the original JPEG evidence once. The server dropped the successful
reply. A second restart fetched intake status and the authoritative draft
without repeating the upload. The destination JPEG digest matched the
archive. This part exercised replay of Mi A3 observations on Samsung.

The tester explicitly selected New for MILCH and BROT. Both prices remained
held. The following counts were observed on the destination.

| Checkpoint | Purchases | Lots | Movements | Prices | Aliases |
| --- | ---: | ---: | ---: | ---: | ---: |
| Both product identities selected | 0 | 0 | 0 | 0 | 0 |
| MILCH €1.00 reviewed and approved | 1 | 1 | 1 | 1 | 1 |
| Restart, BROT €2.00 reviewed and approved | 1 | 2 | 2 | 2 | 2 |
| Final restart | 1 | 2 | 2 | 2 | 2 |

The Samsung then recognized a new synthetic EDEKA PNG with the same labels
and changed prices. Its 28,422 bytes matched server media, SHA-256
`78f09b14d90468adb9c7c055156ebcb3daa5b84038decbb00dc7008649da6191`.
The two labels matched their saved products without manual selection.
MILCH €1.10 and BROT €2.20 reconciled at €3.30. Both amounts still required
review. The second draft left ledger and alias counts unchanged. These
related synthetic inputs cannot establish accuracy or effort on real trips.
Private artifacts are under `submitqa/transfer/s22transfer/`.

### Review upgrade at 200% font scale

The first Samsung build clipped line and printed-total save labels. A
release upgrade in place (APK SHA-256
`cc1a473b0465462c7a9fac4df6326176c084a1e2ebcc7b1de751fbb9727f8d5c`)
preserved the pending €3.30 review. The operating system font scale stayed
at 2.0. All three save buttons wrapped below their input and remained fully
visible. Clearing the MILCH amount disabled Save. Entering `1.10` enabled
it again. Saving both amounts left the first purchase's ledger unchanged
until the tester approved both lines together.

After approval and again after restart the destination held two purchases,
two drafts, two extraction attempts, four lots, four movements, four price
observations and two aliases. The repeated labels required zero product
selections on the second receipt versus two on the first. Both receipts
still required two price saves each. The physical result covers this
synthetic pair only.

## Real Kaufland hierarchy and normalization replay

The same November development receipt was selected from the Mi A3 and
S22 Ultra galleries using the two hashes in the initial evidence above.
A temporary isolated release (`ocrlayoutqa`, APK SHA-256
`aed7a6fe9f75b4d9b750f55fdd46cd4c9c643c9ce53b049813c04687fe91d38b`)
sent the QA preview hierarchy to a private USB loopback collector. The
instrumentation was removed and both temporary installations uninstalled.
The measurements cover the native recognition call through JS resolution,
excluding selection, normalization, network and review.

| Device | First call | Repeat | Native lines | v1 issues | v2 issues on replay |
| --- | ---: | ---: | ---: | ---: | ---: |
| Mi A3 | 2443 ms | 1847 ms | 130 | 42 | 4 |
| Samsung S22 Ultra | 803 ms | 755 ms | 130 | 42 | 4 |

The four hierarchies matched exactly, including coordinates and confidence.
These are repeated observations of one purchase. The earlier Samsung
134-line summary was a separate run. No cause for that difference was
established. Private captures and local probes are under `device-evidence/layout/`.

The 42 v1 flags comprised 35 ordinary amounts with separate A/B tax
letters, five savings notices, one tax summary and one box extending
two pixels below the image. A second tax summary was split as if A were
a product label. A diagnostic parse bypassing the issue gate produced 38
rows instead of 37 and €113.32 of charges. The first 37 amounts matched
by index, yet an accented savings notice shifted labels, and the bag
received €56.66. This unsafe diagnostic result was never approved.

Version 2 replay retained 125 positioned observations. Four complete
savings notices were excluded from the purchase rows. Two tax summaries,
one corrupted notice and one unavailable box still required recovery.
The parser independently rejected 37 labels versus 38 charge groups.
The lower flag count is a diagnostic improvement only. Automatic
interpretation of this purchase remains unresolved.

The original 3,268,775-byte JPEG has 220 bytes of Samsung metadata after
its primary end marker. The previous upload check rejected the image
before persistence. Replaying all four captures against the updated
disposable API with that original image returned 422 for manual recovery
each time. The retained hash matched and there was one source, one failed
attempt, zero drafts, zero purchases and zero lots. Each v2 envelope
used 105,463 bytes before transport.

The Mi A3 then ran the normal version 2 QA release (APK SHA-256
`f1002d3e7e2542fdcbbe45435232959065bca2d1c216f891051504a91bfdc852`)
with the November gallery JPEG and manually entered 2026-11-12. The
observation POST returned 422 and the intake lookup returned 200. Enter
failed receipt manually opened the item entry form. The retained image
matched the original SHA-256, with one source and one failed attempt.
Draft, purchase and lot counts stayed zero. No manual purchase was submitted.

## Samsung tilted-footer preview

The read-only QA preview was tested on the S22 Ultra using the November
development receipt and the same gallery copy identified above. The
isolated APK SHA-256 was
`04b53f08965ef232e6d9fb2f3df3ebe5613e1a84b63d9d452affa4b0bcb42d3f`.
The app was offline from the test API. No upload or approval was requested.

The large printed total sits at the same image height as the last item
label. The following card payment repeats that amount. The experiment
uses the median slope of up to five nearby tax-tagged prices and checks
the right edge of the price column. It requires separate, uniquely aligned
total and card-payment amounts and a matching sum of parsed charges. Only
the diagnostic reparse omits the projected total. The original observation
hierarchy and the API's interpretation are unchanged.

The handset displayed 130 native lines, 125 positioned observations,
four unresolved issues and 37 provisional rows totaling €56.66. A check
of all rendered rows against the development annotation by sequence found
37/37 matching signed amounts, 23/37 exact labels and 36/37 matching roles.
One misread deposit was marked for inspection rather than displayed as
stock. Replaying the four saved hierarchies gave the same results and
26/26 matching displayed acquisition quantities on annotated stock rows.
These are correlated checks on one receipt. Price agreement by position
cannot verify the product identity of a misread label. The observed
205,542 KiB PSS was one post-preview sample, not a peak measurement.

The experiment is restricted to the QA preview. It must not be used to
approve stock. Test additional independent tilted receipts, especially
ones with repeated item prices, conflicting tender amounts and missing
geometry, before considering changes to shared interpretation.

## Samsung price-column experiment on three development receipts

All three source hashes matched the development manifest. The test read
the selected files from Mi A3 storage and copied them through a private
USB connection into the isolated S22 Ultra application's cache. A temporary
release entry point ran bundled recognition twice per image and collected
the read-only preview. It removed cached images after each pair of runs.
The temporary installation and tunnel were removed. The test exercised
neither gallery selection nor submission. Private evidence is under
`device-evidence/layout/three/`.

The baseline test APK was
`6da435a70af1adfacfa7012818587009715ed54a835e101e52ce14c1a2ac3a23`.
It returned 37 provisional rows for November Kaufland and none for either
other input. The experiment APK was
`73bd0cf54daa841ce7258e45b6f1fd7b03805a29c80294df983ae18b4c227afa`.
Both passes agreed on the following results. Each purchase counts once.

| Receipt | Recognition ms, first / repeat | Total | Signed amounts by row | Exact labels | Roles | Displayed stock quantities |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| E-Center | 658 / 583 | €20.15 | 11/11 | 9/11 | 11/11 | 7/7 |
| September Kaufland | 657 / 612 | €61.75 | 21/21 | 14/21 | 20/21 | 15/15 |
| November Kaufland | 751 / 711 | €56.66 | 37/37 | 23/37 | 36/37 | 26/26 |
| Combined | | | 69/69 | 46/69 | 67/69 | 48/48 |

The first call per receipt follows the order in the table in a single
process. Timing covers the recognition call only. There were no extra or
missing rows by count. The two role misses were suspected deposits shown
for inspection. Ten label mismatches disappear under a case-insensitive
comparison retaining only letters and digits. They remain exact-label
misses. Displayed quantity matches do not establish that each quantity was
explicitly recognized or that package sizes were correct.

The QA fallback uses repeated right-column prices, separate unit-price
calculations and a printed total. It checks a duplicated final letter in
the total label against an equal card-payment amount. The original issue
counts remain seven, three and four respectively. All three still require
manual recovery. The experiment uses development inputs inspected during
implementation and cannot establish generalization or safe automatic
matching. Neither the submission envelope nor ordinary draft creation
uses the experimental column boundary.

## Resolution benchmark on both phones

A temporary isolated release (`ocrscaleqa`, APK SHA-256
`e2862774311d7965ee995ddaa6f557ebbea85b9f4b7b554ab23901bc33987999`)
processed the three development JPEGs on both phones. All 96 runs matched
the original file hashes before resizing. Four passes per receipt rotated
the order of the four sizes. Full resolution used the current file decoder.
The smaller variants used Android ImageDecoder with a software bitmap and
a target long edge. Differences may reflect the decoder as well as scale.
No processing copy replaced an original.

| Long edge | Mi A3 median ms | S22 Ultra median ms | Mi A3 correct row counts | S22 correct row counts |
| --- | ---: | ---: | ---: | ---: |
| 4000 | 1462.5 | 623.5 | 12/12 | 12/12 |
| 3200 | 1098 | 404.5 | 0/12 | 0/12 |
| 2560 | 1029 | 353.5 | 0/12 | 0/12 |
| 2048 | 973.5 | 328.5 | 4/12 | 0/12 |

Medians include decoding, recognition and native result construction.
They exclude download, input hashing, JS interpretation and UI. Counts
refer to the experimental read-only preview. They include failures in
the denominator, with only three distinct purchases per phone. The 2048
Mi A3 variant produced the correct 21 September rows, no E-Center rows and
38 November rows instead of 37. The latter counted the €56.66 total as
an extra charge, giving €113.32. No purchase took place. All four erroneous
previews were suppressed when replayed with the new guard.

Process PSS sampled after recognition did not demonstrate a memory saving.
The median at 4000 versus 2048 was 223 versus 242.5 MiB on Mi A3 and
279 versus 319 MiB on Samsung. Process reuse and allocation history limit
these observations. These samples do not measure peak memory. Battery
temperature readings went from 26.4 to 27.0 °C and 25.2 to 25.8 °C
respectively while USB-connected. No energy conclusion follows.

Keep full resolution. No reduced size preserved the baseline across the
three receipts. The temporary builds and tunnels were removed. The
private observations are in `device-evidence/layout/three/resolution/`.

## Similar retailer labels on the S22 Ultra

The isolated release APK SHA-256 was
`bf9753badc2b70789db9e006882b8764332cf19bef26cd263ffce6cc1c121183`.
The measurement harness had been removed. The test used a disposable
household with a seeded EDEKA alias for Mungobohnen. A synthetic PNG
contained MUNGOBAHNEN and BROT. The retained image hash matched the source.
The first line showed an optional match. Database inspection showed no
selected catalog product before the tap. Match linked only that line.
Wrong removed the mapping and the suggestion stayed absent when the
picker closed. The ordinary catalog remained available. Both confidence
values remained 0.2 and no purchase was recorded.

A separate string-only experiment used the full-size Samsung development
previews and simulated a complete alias catalog from the annotations.
Of 48 stock labels, 36 already matched after existing normalization. Eight
of the other twelve had a unique same-label suggestion. Four had no hint.
This deliberately optimistic comparison assumed matching package signatures
and used the same purchase labels as the catalog. It does not measure
real repeat-trip usefulness or eligible automatic selection accuracy.

## Targeted label trials on the S22 Ultra

The isolated benchmark (APK SHA-256
`f1700fcbfcceadfa1a14df67b940556cf61cd4f2713f0239e8eef9f1a06ec563`)
matched the three original development hashes, recognized the full images
and then ran 207 label crops through bundled ML Kit. All 69 rows were
included as controls. The harness matched preview labels to native line
prefixes in vertical order. It estimated the label width proportionally for
lines with trailing calculations. The same decoded image and recognizer
were reused within a receipt. Each crop had a white margin. Median crop
times exclude full-image decoding and transfer. They are not integrated
latency estimates.

| Crop treatment | Exact labels | Fixed / regressed | Exact stock labels | Stock fixed / regressed | Median ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Full-image baseline | 46/69 | | 33/48 | | |
| Horizontal strip | 43/69 | 7 / 10 | 25/48 | 1 / 9 | 53 |
| Deskewed strip | 48/69 | 11 / 9 | 33/48 | 6 / 6 | 32 |
| Deskewed, 1.5× scale and contrast gain | 48/69 | 10 / 8 | 28/48 | 3 / 8 | 47 |

A higher confidence score did not reliably identify improvements. For
example, among the six stock labels regressed by deskewing, two incorrect
readings scored higher than the original. Do not replace stock labels or
infer prices from these crops. The two suspected deposits both produced
Pfandartikel with the enhanced treatment, motivating a bounded QA check.
The measurements are development evidence for these inputs only. Private
captures are under `device-evidence/layout/three/retry/`.

### Integrated deposit check

Only the local QA preview may request a single second reading, and only
for a unique suspect label corroborated by another deposit price. The
ordinary submission, original observations, role and price remain unchanged.
Missing support, an ambiguous location or any inconclusive reading leaves
the original warning in place. The cropped text is never submitted.

The initial upright-only implementation skipped both Kaufland JPEGs
because they use EXIF orientation 6. The region decoder now inverts EXIF
before decoding, then renders the private crop upright. A synthetic
off-center label was recognized in all eight EXIF orientations on both
phones. This checks region mapping, not full-scene OCR accuracy.

With bounded JPEG decoding, the horizontal crop recovered September
but missed November on both phones. Enhanced deskewing did the reverse.
The final experiment used deskewing only when vertical drift across
the top edge was at least one quarter of the text height. This threshold
was chosen on the same two examples and is not qualified for release.

| Input | S22 Ultra added time | Mi A3 added time | Result on both |
| --- | ---: | ---: | --- |
| E-Center | 0 ms | 0 ms | No crop requested |
| September Kaufland | 90 ms | 129 ms | Pfandartikel from plain crop |
| November Kaufland | 99 ms | 150 ms | Pfandartikel from enhanced crop |

Times are single measurements from JS through the native call and back.
The release test harness APK SHA-256 was
`6f0cc51481bcb1152bc1440bda77ee8df29b12d0a317876ea2389462bbe369c7`.
The six full-image source hashes matched. The generated preview strings
matched the baseline after removing the added crop notes. Both installations,
the temporary collector and USB tunnels were removed. The three
development receipts remain in manual recovery for authoritative intake.

## Version 3 price-column review

The S22 Ultra opened an authoritative E-Center review with 11 rows totaling
€20.15. The isolated release harness (APK SHA-256
`2ab6b10b3a1fb25e61fbfacc7753720fd7ddafe1f73cb2a0c6a9895580a250e0`)
substituted the frozen JPEG for gallery selection through a private USB
connection. The purchase day was entered as 2026-11-12. Recognition,
outbox submission, review and restart used the app workflow against a
disposable Fastify/PGlite server. The server's retained bytes matched
the original. Before and after force-stop and Resume review the database
held one source, one attempt, one draft, 11 held amounts, five unknown
stock quantities, zero purchases and zero lots.

After tightening the competing-row and unmatched-number checks, both
saved Samsung captures of each development receipt were replayed with
the original images against the updated API. The E-Center draft had
11/11 signed prices correct by row. Full confirmation with omitted IDs
and explicit selection of every row both returned 409. November and
September Kaufland both returned 422 for manual recovery. Six submissions
left three sources, three attempts, one draft, zero purchases and zero lots.
No real purchase was confirmed.

A separate synthetic integration test verified held deposits, the quantity
and amount checks in both orders, partial approval, final approval and
idempotent replay. It finished with one purchase and two lots. The clean
release APK without the input substitution built successfully (SHA-256
`2c9f4650aac34b9277a23c31b61fc334057e6672e91b462091dca927ce45c703`).
The physical demonstration predates the final stricter checks. The final
build's gallery path and physical confirmation remain unverified. The
ordinary producer stays disabled pending broader evaluation.

## Version 4 cash receipt and uncertain deposit

The isolated S22 Ultra release harness (APK SHA-256
`a58779a4a83e92a88fbe58f984d62989a810dc18d78f96e1cab9a4e6a568032a`)
used the September Kaufland development photo through a private USB
fixture input. The retained source matched SHA-256
`0c7824a5eee5f55ac2e55abc87c42228d64ce23ee26db7fe3760d5becd3a392a`.
The original was unchanged. No remote inference was configured.

The app opened an authoritative €61.75 review with 21 held amounts,
eight unknown stock quantities, three deposits and one unclassified
€0.50 line. After checking the development annotation, the tester chose
Save as deposit. The API accepted one line PATCH. After force-stop and
Resume review, the same draft had four deposits, zero unclassified lines,
20 held amounts and eight unknown quantities. The database still held
one source, one attempt, one draft, zero purchases and zero lots.

The final distinct-amount check was added after the handset run.
Replaying both captures per purchase with the original images accepted
E-Center and September Kaufland. All 32 signed prices matched by row and
all 32 rows were held. November Kaufland stayed in manual recovery.
The six requests left three sources, three attempts, two drafts and no
purchases or lots. Synthetic tests exercised both role choices, invalid
and stale edits, changed-intent conflicts, and replay. No real purchase
was confirmed. The fixture build and tunnels were removed.

The final isolated release was rebundled after the shared validation
change. APK SHA-256 was
`7fcb1515494e983773f88a18f6ccfca5fd25bb71806680081fb99f3ee65c6365`.
The bundle contains the QA API loopback address but no fixture endpoint.

## November Kaufland authoritative review

The S22 Ultra opened the November review using a temporary isolated
fixture input (APK SHA-256
`0f844be6440efd977fddeaeebfd92aab1f6a32b559083082d1f0ffe8cc39c297`).
This was the development implementation before the version 5 gate. The
final version 5 release used the Mi A3 gallery picker with no input
substitution (APK SHA-256
`b48cb673a8e505eead8e10d0dda2878681da54c49633ce531aa001b25c0998ee`).
Both retained the original November JPEG hash from the first report.
Each ran against a separate disposable API with no external extractor.

Each phone made one upload. After force-stop and Resume review the same
37 rows totaled €56.66. All 37 amounts stayed held. There were eight
deposits, one unclassified line, and 18 unknown stock quantities.
No purchase or lot was created. Both temporary installations and USB
tunnels were removed.

The version 5 parser requires independent geometric support for both
the total and payment. It keeps the original evidence intact. This
case also had a clipped transaction reference with a fully located
numeric element, a vertical background glyph, a repeated savings notice
with a misread letter, and a space inside one price. These rules were
developed against the same three purchases and are not held-out results.

| Final API replay, two captures per purchase | Rows | Signed prices matching by order | Total | Held |
| --- | ---: | ---: | ---: | ---: |
| November Kaufland | 37 | 37 | €56.66 | 37 |
| E-Center | 11 | 11 | €20.15 | 11 |
| September Kaufland | 21 | 21 | €61.75 | 21 |

Both full confirmation forms returned 409 on all unreviewed drafts.
Six requests produced three sources, three attempts, three drafts and
zero purchases or lots. Separately, replaying the column fallback on the
96 saved resolution observations matched row counts, signed prices and
totals on all 24 full-size observations. It rejected the other 72,
including the four doubled baskets. That comparison exercised the
fallback only. It does not establish label accuracy, inferred quantities,
or an acceptance rate on new receipts. Private records are under
`device-evidence/layout/three/column/`.

## One-item review on Mi A3

The isolated release APK SHA-256 was
`3d13cee7488b873e7356cb1677924ecde31b970ae1d17d7bc205c2bb6a245cfa`.
The original November JPEG was selected through the Android gallery
and submitted to a disposable local API. The first row matched the
development annotation for one piece at €1.69. Tapping the one-item
action produced one quantity PATCH and one control-press event.
The number of held amounts fell from 37 to 36 and unknown stock
quantities from 18 to 17. After force-stop and Resume review the same
row still had one piece at €1.69. The 37 rows still totaled €56.66.
There were no purchases or stock lots. The tunnel and QA installation
were removed.

On the saved full-size development observations, the shared eligibility
rule offered the shortcut on 15 of 18 unknown stock quantities for
November Kaufland, 1 of 5 for E-Center and 6 of 8 for September Kaufland.
The 22 eligible rows agreed with the single-piece count and price in the
annotations by row position. Eligibility does not select a count. Only
the November example above was tapped on the phone. This check does not
measure time saved, accidental selections or coverage on new purchases.

## Inline price comparison on Mi A3

The release harness (APK SHA-256
`993c52de6ff4dae466982aa951bc7956f7f3e829d309154d2db67e124c292241`)
provided the November development photo through a private fixture input
with the real recognition and review workflow. A disposable API generated
the review. Check prices jumped to the first of 37 pending rows. Visual
inspection confirmed the strip showed the first label and highlighted
€1.69 on the tilted image. One explicit single-item save generated one
quantity PATCH. The strip advanced to row 2 and highlighted €0.25 beside
the deposit. The database held 36 unchecked amounts and 17 unknown stock
quantities. The €56.66 total did not change. There were no purchases or
lots. No approval action was exercised through this shortcut.

This run checked the first two displayed rows only. It does not establish
a time saving, validate every OCR association or prove correct placement
for all input orientations. The temporary package and USB tunnels were
removed.

The separate release build without the fixture substitution succeeded.
Its SHA-256 was
`6f6a171167224ba8e9087cd669ae380376603da2f642ef836e338ab7134f9fce`.
The physical strip check used the harness described above.

## Repeated-price review follow-up, December 20

The isolated arm64 Android QA release build succeeded with SHA-256
`7666c8a6e6bdc743eb1bec14f6f0794c2ae5dd850e194652c144f5ee68956bd2`.
Neither handset was connected for this follow-up. The new comparison
screen and lost-response recovery still need a physical check.

Replaying two saved OCR outputs from the same 11-line E-Center development
receipt through the version 5 column reconstruction and review rules
identified the two €1.00 stock rows at positions 6 and 11 in both runs.
Both matched the recorded roles and amounts. Simulating those two price
checks left nine prices to review and five missing quantities. These are
two observations of one receipt. They add no new receipts to the corpus.

The component test exercised separate item and deposit groups, image
failure, deselection and a revision change. A synthetic API test checked
concurrent identical requests, foreign-household access, stale revisions
and a rejected purchase. A separate mobile replay test simulated a lost
response and a newer draft. For physical verification, check both strips
before selecting either row, interrupt the successful reply, restart the
isolated app and verify a single revision increment, an unchanged €20.15
total, nine remaining price holds, five missing quantities and zero
purchases or lots.

## Repeated-price recovery on Mi A3, December 23

At `176a7b1` the isolated arm64 build recorded above was installed on the
Mi A3. The gallery supplied the E-Center development original. After entering
November 12 as the purchase day and running native recognition, review
showed 11 unchecked prices. The only group opened directly. Both strips
showed distinct €1.00 amounts for rows 6 and 11. The original shows the
price column tilts downward relative to the labels. Both boxes were
unchecked initially. Save stayed disabled after the first check and
enabled after the second.

A loopback Fastify/PGlite test server dropped the successful PATCH reply.
The device still showed 11 prices. The server had one committed check at
revision 1 and nine remaining price holds. After force-stop, restoring
responses and relaunching, the app retried the PATCH and fetched the draft.
Resume review showed nine prices left and no repeated-price shortcut.
The database still had one operation at revision 1. Only rows 6 and 11
had confidence 1. Five stock quantities remained missing, the total stayed
€20.15, and there were zero purchases and lots. Purchase approval was
never pressed. This exercise covers the Mi A3 only.

## Open Prices photo benchmark on S22 Ultra, December 23

### Input and limits

The local [Open Prices](https://openfoodfacts.github.io/open-prices/guides/data/)
snapshot contained 100 German originals and 9,332 downloaded worldwide
thumbnails. The supplied metadata identifies the data license as ODbL.
All images, individual identifiers, raw outputs and source URLs remain
outside Git. Use these as development inputs only. They are unsuitable
for measuring the household pilot or the held-out release target.

The review covered all 100 originals, the first 100 thumbnails in the
local candidate order, and 93 more German thumbnails. For the latter,
a screen for portrait shape, variation in color and brightness, and
a brighter center than the margins shortlisted 803 of the other 9,232
thumbnails. All 93 German candidates from that shortlist received visual
review. This procedure favors visible backgrounds and can miss genuine
photos. Review looked for physical paper, perspective, shadows, folds or
surrounding objects. It excluded digital receipts, apparent scans,
non-receipt images, ambiguous crops and some similar shots. Of 293
reviewed inputs, 192 went through the device. A second visual pass removed
five originals and one thumbnail with uncertain provenance from the
reported photo set. No OCR success threshold was used. The remaining
9,139 inputs were outside the review sample. They have no scan labels.

There were 186 different file hashes in the final set. Several pictures
may represent the same purchase. The two resolution groups are different
samples and cannot establish the effect of resizing. The local manifest
records the original and tested SHA-256 values, source URL, preprocessing,
time, line count and German API outcome for each retained image.

### Device and replay

An isolated arm64 release harness at `176a7b1` called the production
`recognizePrivateReceiptImage` sequentially using app-private files on the
S22 Ultra. APK SHA-256 was
`d0a455d353077cc1ff9b31422dc5e107b4daa1b04b4c5eee902482e9ac365770`.
The harness used a local USB reverse tunnel and checked each input digest.
It bypassed the picker. For 37 originals and 34 thumbnails, external
preparation applied EXIF orientation and JPEG quality 95 to WebP or
over-budget inputs, bounding oversized images to 3400 × 3400. Other
inputs kept their bytes. This does not demonstrate native WebP support.

| Retained sample | Nonempty text | Price-like token | Median native call | p95 native call |
| --- | ---: | ---: | ---: | ---: |
| 62 German originals | 62 | 62 | 297 ms | 432 ms |
| 124 thumbnails from 35 countries | 117 | 103 | 162 ms | 217 ms |

These are single calls per image including the first call, timed around
native recognition only. The token check looks for one to five digits,
comma or period, and two adjacent decimal digits. A matching token could
be a tax, tender or unrelated number. For 29 German photos with a
contributor total, 26 had that value somewhere in the text, rising to
28 when permitting spaces after the separator. Neither measure establishes
correct total identification. Thermal status was 0 at two spot checks.
Process PSS was about 204 and 174 MB during and after the batch. Battery
level was 79% on USB at both endpoints. These samples cannot establish
peak memory or battery cost.

The disposable API received all 67 first-pass German inputs using the
version 5 mobile submission builder and metadata dates. There were 67
retained sources and attempts, one draft, zero purchases and zero lots.
The five subsequently excluded originals all required recovery.
Thumbnails were tested for text only.

### Why 61 of 62 German photos needed recovery

- 52 had ambiguous amounts during normalization. Six of these also had
  missing bounds. Of those 52, 37 had at least one flagged line matching
  a rough unit or multiplication pattern. These overlapping diagnostics
  do not prove which lines represent valid charges.
- Of the ten with no normalization flags, four lacked a recognized total
  label, three failed label-to-charge alignment, and two failed total
  reconciliation. One returned a four-row review draft with a matching
  declared total. Its rows remained unconfirmed.
- The column diagnostic returned eight candidates, none reviewable.
  Another input raised an ambiguous unit calculation. No fallback
  produced an additional draft.
- In an offline experiment, 18 photos contained standalone split amounts
  eligible for a decimal-spacing join. Editing line text alone increased
  normalization flags from 265 to 339. Joining adjacent aligned elements
  consistently kept 265 flags. Both yielded the same single parse.
  Production evidence and recognition rules were left untouched.

The next useful experiment is to label the ambiguous quantity and unit
lines against the photos, separating unit prices from paid row amounts.
Require a unique label and charge association and exact reconciliation
before considering any new draft. Preserve manual recovery on disagreement.
Neither the new comparison nor the recognition harness was installed over
a regular app. Both temporary packages and their USB tunnels were removed.

## Version 6 piece calculations, December 23

On the development REWE photo, the paid column and the indented
calculations were printed on different lines. A visual check found four
pieces at €1.19 for €4.76 and two at €0.65 for €1.30. The first unit price
and three tax-tagged paid prices had spaces after the separator in ML Kit
output. A standalone calculation must now pass the version 6 geometry,
adjacency and arithmetic checks in [API and sync](../API_AND_SYNC.md).
Weight-based calculations and separate incomplete count or price fragments
were outside this change.

Replaying the same 62 retained German inputs with the mobile submission
builder and disposable API gave the following outcomes.

| Outcome | Version 5 | Version 6 |
| --- | ---: | ---: |
| Review drafts | 1 | 2 |
| Manual recovery | 61 | 60 |
| Purchases or lots created | 0 | 0 |

Only the REWE result changed. All 12 signed charges matched the photo by
position and summed to €34.64. Only rows 1 and 8 received piece counts.
Ten quantities stayed unknown. The previously accepted four-line receipt
remained reviewable. Both drafts rejected full and first-row confirmation
before review. The earlier three private development receipts also
replayed twice with 69 of 69 amounts matching by position per pass,
three stored attempts and no purchases or lots.

The S22 Ultra ran five selected inputs again in an isolated arm64 release
harness with APK SHA-256
`5ce56f517e8b0246159cb008d6558993dbc6bab63bc6c0d44f6252d6df4f5404`.
It used app-private inputs, bundled recognition, mobile preview and the
version 6 submission builder. The device preview returned the two
counts, their paid prices and the 12-row total. Fresh observations were
replayed on the host with the dataset dates. All five normalized digests
matched those computed on the phone. The disposable API reproduced both
drafts and three recoveries. Full and partial approval requests were
rejected before review. No purchase or stock was created.

The harness used a fixed test day and bypassed the picker, outbox and
interactive approval. These five inputs overlap the development sample.
This run does not measure held-out accuracy or establish the safety of
other receipt formats. The harness and USB tunnel were removed.

The separate release QA build with the ordinary application entry point
also succeeded (arm64 APK SHA-256
`21fbcecdd6979e5be1979135bc98588479ecc0b7b07b2e999deca147454185f9`).
Only the isolated harness was run on the phone for this change.

## Version 7 weighed items and international photos, December 23

### Scope and selection

The initial 186-photo Open Prices development set was extended by 62
thumbnails from previously unrepresented countries. The first pass ranked
remaining candidates using portrait shape, color, center brightness and
visible margins. Up to three per missing country were visually screened.
A second pass examined the remaining files for countries still missing.
Screenshots, apparent scans, non-receipt images and uncertain crops were
excluded. Some photos are of screens showing receipts. The screen was
conservative and did not verify provenance for every file.

The 248 distinct tested file hashes cover 66 of the 80 countries in the
local candidate list. Of these images, 103 were from outside Germany.
The sample includes 62 German originals and 186 thumbnails. The 14 country
codes without a retained photo were AE, GE, HT, IS, KH, LK, LT, LV, LY,
MR, MY, NZ, PY and SK. The sample is neither balanced nor held out.
Country metadata was used for reporting only. No raw photos, individual
identifiers or recognition output were committed.

### Matched weights and paired replay

The same S22 Ultra native observations were used in both submission
versions. Flags for possible kilogram evidence appeared in 55 images.
After checking the tokens, their placement, the currency, the arithmetic
and the separate printed price, 21 calculations remained on 16 images.
The breakdown was 19 EUR, one DKK and one SEK. A Danish calculation
matched 0.240 kg at 70.00 DKK/kg to 16.80 DKK. A Swedish calculation
matched 0.080 kg at 79.90 SEK/kg to 6.39 SEK with the currency suffix in a
separate box. Both stayed read-only. These counts describe the parser's
output. No independent denominator of all weighed items was available.

| Outcome | Version 6 | Version 7 |
| --- | ---: | ---: |
| Input images | 248 | 248 |
| Blocked before submission | 13 | 13 |
| Manual recovery at API | 232 | 231 |
| Review drafts | 3 | 4 |
| Purchases or lots in photo replay | 0 | 0 |

Nine of the blocked inputs had no OCR lines, two lacked a usable purchase
day and two failed submission validation. There were 235 retained attempts
per disposable API run. All four drafts were German. One German original
changed outcome, bringing the original-only result from 2/62 to 3/62.
The other accepted thumbnail was already reviewable in version 6.
No photo from another country produced a purchase draft.

The newly reviewable receipt showed 4.418 kg of watermelon at €1.49/kg
with a separate €6.58 charge. All seven paid amounts matched by position,
including the €0.25 deposit. The six stock rows agreed with the bracketed
count, and the total was €13.78. The five other stock quantities remained
unknown. Full and selected-row confirmation were rejected before review.
A separate synthetic integration test explicitly reviewed and approved
only the weighed row. Repeating approval produced a single lot of 4,418 g
and a €6.58 price observation retaining the mass basis. A separate replay
of the earlier three development originals still matched 69/69 amounts
per pass with no purchases or lots.

### Device check

The S22 Ultra reran 11 selected inputs from Austria, Bulgaria, Denmark,
Finland, Germany, Spain, Sweden and Türkiye. The arm64 harness used the
bundled recognizer, mobile preview and version 7 submission builder. It
returned the full 4.418 kg in preview and the DKK and SEK checks without
purchase rows. The host verified the observation digests and replayed the
fresh observations against a disposable API. Two drafts and nine manual
recoveries matched the expected results. No purchases or lots were created.

The harness used app-private inputs, a fixed test date and a USB tunnel.
It bypassed the picker, outbox and interactive approval. It was removed
along with the tunnel. Its APK SHA-256 was
`ad8ead1a8b599e58c56404810231e9afd7da6029497deae67a4f5f5d6b3a44e2`.
The separate arm64 QA release with the ordinary entry point built with
SHA-256 `acb0b848b45ac9b0ff058925f616a3a83f1ddb7cd936f20eec9926c344510d32`.
That build was not installed.

## Version 8 multilingual totals and euro item columns, December 23

### Same-image replay

The comparator reused all 248 distinct inputs in the version 7 sample,
including 103 outside Germany. Of 80 country codes in the download, 66
had eligible photos. The 14 exclusions above still apply. The test did
not infer currency from country. For example, a photo filed under UZ
showed a Polish `SUMA PLN` label. The preview kept PLN.

A total requires a supported label with a single aligned amount. The
read-only check recognized 51 candidates in 11 country groups, including
12 outside Germany. Examples include Finnish `YHTEENSÄ`, Swedish
`ATT BETALA`, Dutch `TOTAAL`, Polish `SUMA PLN` and English and Spanish
`TOTAL` layouts. Of the 51, 29 carried EUR evidence, two carried PLN
evidence and 20 had no verified currency marker. The amount alone
cannot create a purchase or fill in a manual entry.

Visual inspection during development caught a coupon receipt with a
pre-discount `Summe` and a later `SUMME €`. The final check rejects both
when they compete. It also withheld a number on a payment row without
a matching total amount. Of 64 photos with a contributor-supplied total,
17 had a detected candidate. All 17 matched the contributor amount.
The other 47 had no candidate. These partial annotations and the visual
checks used for development do not establish held-out accuracy.

| Outcome | Version 7 | Version 8 |
| --- | ---: | ---: |
| Images | 248 | 248 |
| Blocked before submission | 13 | 13 |
| Manual recovery at API | 231 | 230 |
| Review drafts | 4 | 5 |
| Purchases or lots created in replay | 0 | 0 |

Only the Irish two-item receipt changed outcome. The total appeared as
`E7.23` in OCR. The photo showed €7.23, a separate EFT payment showed
€7.23, and the €6.59 and €0.64 charges summed to €7.23. The two retained
price regions belonged to the item column. The VAT summary, total and
payment produced no items. Both quantities were unknown and both prices
remained held. Full and selected-row approval requests were rejected
before review. The earlier three private development originals also
replayed twice with all 69 paid amounts matching by row on each pass.

### S22 Ultra check

An isolated arm64 harness ran recognition, local preview and the version
8 submission builder on 18 selected photos from 12 country groups. This
included the Irish receipt, the coupon example and the 12 non-German
total candidates. The host checked the fresh observation digests and
replayed all 18 against a disposable API. There were three drafts, 15
manual recoveries and zero purchases or lots. The harness used private
files and a fixed test date. It bypassed the picker, outbox and interactive
approval. The test package and USB tunnel were removed.

The harness APK SHA-256 was
`09d08f3f7ee1e892d6545e03dfccafb14136c6fefd12f2448dff7abcd12a5d6a`.
The separate arm64 QA release with the ordinary application entry point
built successfully and was not installed. Its APK SHA-256 was
`c708c304986294fa7dba1a4be77eccefed3259235be90e28a4af7f1c26c04dca`.

## Version 9 item and price pairing, December 23

### Same-image replay

The version 8 and version 9 comparison reused 248 distinct Open Prices
development images from 66 countries. The 14 country exclusions described
above still apply. The inputs included the 62 German originals and 186
thumbnails. The only two changed API outcomes were a German original
and a German thumbnail.

| Outcome | Version 8 | Version 9 |
| --- | ---: | ---: |
| Images | 248 | 248 |
| Blocked before submission | 13 | 13 |
| Manual recovery at API | 230 | 228 |
| Review drafts | 5 | 7 |
| Purchases or lots created in replay | 0 | 0 |

- The first receipt contained five grocery rows and a bag. ML Kit split
  cents from euros on four charges. The six separate amounts were €1.99,
  €2.49, €2.49, €1.25, €1.49 and €1.00. The printed total and card
  payment both showed €10.71.
- The other receipt had two tilted rows at €1.99 each. The two original
  price boxes remained distinct. The printed count was two, the total
  was €3.98 and €5.08 cash minus €1.10 change corroborated it.

Both drafts kept all stock counts unknown and all amounts on hold.
Before review, full and selected-row approval requests returned 409.
The earlier three private development originals replayed twice, with
69 of 69 amounts still matching by row in each pass.

### Read-only evidence

The QA preview offered 150 possible pairs across 24 images that still
needed recovery. These included 119 on German images, nine on Finnish
images, six on Irish images, ten on Dutch images and six on Swedish
images. A possible pair is an aid for checking the image. No partial
list was used to create purchases, price observations or inventory.

During visual checking, a slope-only projection associated a Finnish
label with the preceding charge, and a Spanish layout placed a unit
price beside the paid-price column. The final partial matcher suppressed
these cases by requiring agreement with the original boxes and rejecting
competing amounts. Complete blocks have an additional independent check
of printed order across every name and charge.

A faded receipt exposed recognition errors even on correctly located
rows. For example, the OCR text showed 1.88 where the photo and
contributor data indicated 1.89. This receipt remained in recovery.
The 150 suggestions are not an accuracy estimate or verified prices.

### Device check

The S22 Ultra reran 15 inputs from Germany, Spain, Finland, Ireland,
the Netherlands and Sweden. Mobile preview and the version 9 submission
builder ran in an isolated arm64 harness. The host verified observation
digests and replayed the fresh results against the disposable API. The
six expected drafts and nine manual recoveries were reproduced. No
purchases or lots were created. The fixed-date harness used private files
and bypassed the picker, outbox and interactive approval. It and the USB
tunnel were removed.

Harness APK SHA-256 was
`d961eb8f6558447aa75179ca8623e04ad850ca3083188f9d8d993d902bbc8f50`.
The ordinary-entry arm64 QA release built successfully with SHA-256
`21afa4ac15a7aa7b2117733a461145688532e33f19b3bd8aded53b1d8409bbe7`.
That separate build was not installed.

## Manual recovery with the original receipt image, December 23

### Development replay

Reconstructed the failed outbox payloads for all 228 version 9 manual
recoveries from the same 248-image sample. The harness recomputed each
input hash and simulated the matching failed status and local availability.
The mobile workflow recovered 150 possible rows from 24 receipts in
Germany, Ireland, Finland, Sweden and the Netherlands. All 150 produced
valid strip geometry at a test width of 310 layout units. This checks
geometry only. It does not establish correct recognition, rendering on
every phone, or savings in manual entry time.

The remaining 204 receipts offered no suggested names. The row data
contained only a sequence number, label text and source boxes. The
workflow tests also rejected suggestions after a changed fingerprint,
session, source name, URI, size, hash or malformed saved command.
Component tests covered a failed image load, navigation between rows,
a name edited by hand, missing input, switching items and the exact
manual command submitted.

### S22 Ultra

An isolated arm64 release harness replaced only the gallery selection
with an app-private copy of the faded German development receipt.
The diagnostic preview flag was off. The purchase day entered was
January 3, 2025. Bundled recognition and the disposable API produced a
single failed intake. After a force-stop and restart, manual recovery
offered five matches. The second strip showed the printed product name
and highlighted the faded charge. Explicitly copying the name left
quantity and paid amount blank.

The first run also exposed the current date and time in the recovery
form. After updating the isolated package in place, the same saved
intake reopened with the original purchase day and no invented time.
Submitting the incomplete form showed a date and time validation error.
Across the two runs the server saw one observation upload, one source,
one attempt, zero drafts, zero purchases and zero lots. There was no
second analysis or successful manual submission in this device check.
The temporary package and USB tunnel were removed.

The final harness APK SHA-256 was
`d86c304e923cf534f12474b0322772b80f2f0ca2edd0367509ee706ce1b13e2e`.
The separate arm64 QA release with the normal gallery path built with
SHA-256 `010743c8223180d3bf8706c728c3a03bbef006a92834d202085edabc5884cde7`.
The latter was not installed.

## Faded price experiment, December 23

### JPEG crop handling

The S22 Ultra harness replayed 167 price locations from 28 Open Prices
development images. These were the available detector pairs, including
pairs from already reviewable receipts. They covered 14 German originals
and 14 thumbnails from Germany, Finland, Ireland, Sweden and the
Netherlands. The harness verified the file digest and used the corners
from the previous full-image observations. It called the existing
single-label recognizer experimentally. The app does not run this second
pass on prices.

| Harness build | Completed calls | Input errors | Recognition errors | Busy |
| --- | ---: | ---: | ---: | ---: |
| Baseline | 10 | 157 | 0 | 0 |
| Undefined orientation uses stored pixels | 94 | 10 | 57 | 6 |
| Minimum 32-pixel canvas, paced calls | 157 | 10 | 0 | 0 |

Only the two JPEGs with explicit normal orientation completed at baseline.
The native crop reader now handles undefined orientation like normal
orientation. It still applies the existing transforms for rotated and
mirrored images. The final build also adds white margin to very small
working images without stretching the region or adding pixels from a
neighboring price. The harness waited 60 ms before each call in this
last trial, so the change in busy responses is not attributable to
padding alone. No production retry or timing policy changed. The ten
input errors came from the single PNG, outside the JPEG-only label path.
The ordinary full-image reader still accepts PNG.

Of 157 completed JPEG calls, 136 returned nonempty strings. A deliberately
strict reading of one decimal number with optional euro prefix or A/B
suffix yielded 94 parseable amounts. Of these, 93 agreed with the original
pass. The remaining crop turned a visibly correct 0.69 into 0.59. Median
time for a completed crop call in the paced run was 93 ms.

### Why automatic correction was rejected

The comparison used five faded amounts from one receipt and 46 clearer
control amounts from nine other images. The reference was selected by
visual inspection and checked against available contributor and quantity
evidence. The alternatives were the bundled recognizer on the phone
and a local macOS Vision comparison on individually padded crops. The
Vision run used accurate recognition without language correction. It did
not duplicate Android deskewing. Missing or ambiguous readings were
counted as misses.

| Method | Faded amounts correct | Control amounts correct |
| --- | ---: | ---: |
| Original full-image ML Kit | 0/5 | 46/46 |
| Final S22 Ultra crop | 0/5 | 27/46 |
| macOS Vision crop | 0/5 | 29/46 |

These are selected examples, not population accuracy. The original ML Kit
read and its crop both returned 2.25 for an amount whose weight and rate
support 2.29. The crop also returned a string with an extra leading digit
on another line. Agreement between reads is insufficient evidence to
change a price. Keep the original data and require human review.

The isolated arm64 crop harness used these SHA-256 values in run order.

- `ba26257f78ab6677cf183a5949a9db1dfb0641479e6cf76b07d5eee5a247469c`
- `669641991516681514d3f5f48f3842129b794de4080a5d1c36a7decfbfa1e78b`
- `d4c09adb1c365cf45a7e42b923d9ac7fa65a6ee294ed48892b8912cf31a6ecd2`

The harness and tunnel were removed. The native change requires a new
Android binary. It does not change submission versions or persisted data.

### Enlarged price on S22 Ultra

The review strip now offers an optional enlargement after its image
loads. It uses the original price box with space around the edges for
faint signs. The close-up is bounded to five times the strip scale and
keeps the original row visible. It has no connection to recognition,
price editing or approval.

An isolated arm64 release harness supplied the faded original instead of
the gallery picker. The ordinary submission and manual recovery flow
ran with diagnostic preview disabled. On the first and second suggested
rows, the enlarged digits matched the highlighted region. Switching
rows closed the previous enlargement. The faded stroke remained ambiguous
even at higher magnification. The disposable API recorded one upload,
one attempt, no drafts, purchases or stock lots. The harness and USB
tunnel were removed. The repeated-price checkbox behavior was tested
in the component suite, not in this physical run.

The device harness APK SHA-256 was
`e024905d9e3e9908e011ce11fd5e5f5ce1441b458eb5768735662bd07b38fda2`.
The ordinary-entry QA release also built successfully with SHA-256
`e6bf8534e81eba54d0f5e7837b2d1de8b723c8ac3e7103996d6e8699c9a43be5`.
That separate build was not installed.

## Warning about unclear final digits, December 23

In the 248-image development replay, the partial matcher returned the
same 167 label and price pairs in the same order, with unchanged text,
amounts and boxes. The detector looks for a nonnumeric last cent before
an A/B tax suffix on two vertically distinct lines, each within four
price-box heights vertically and one height horizontally of a candidate.
This is a local cue about readability. It cannot determine the missing
digit. The QA summary withholds the suspect price, while the original
observation remains available for diagnostics.

The five known errors on the faded German receipt all triggered the
warning. None of the 46 clearer control prices did. A comparison rule
using a minimum line or numeric element confidence below 0.70 would
also have flagged the five errors and 14 controls. The 51 examples
were selected during development. All five errors came from one
receipt. The other 116 pairs lacked independent reference labels.
These results do not establish precision or recall on new receipts.

Reconstructing the 228 manual recoveries preserved all 150 guided
matches on 24 images. Only the five matches on the faded receipt
were flagged. Comparing the complete API replay records across all
248 inputs found no changes. The disposable API retained 235 attempts
and seven drafts, with no purchases or lots.

The S22 Ultra used the faded image in an isolated app with the picker
replaced by private fixture selection and diagnostic preview disabled.
After one failed analysis, manual recovery opened the first enlarged
price with a warning. Closing it and advancing to the next match
displayed the second warning and its own enlarged price. The item
name, quantity and amount stayed empty. The API recorded one attempt,
zero drafts, zero purchases and zero lots. No manual submission or
purchase approval was exercised. The package and tunnel were removed.

The arm64 harness APK SHA-256 was
`1589bc3bc57c69f375b986ff4aba4916788a0e824fc19bc09116ad3bae5d0c77`.
The separate ordinary-entry QA release built with SHA-256
`d058f9a714680236bc2620a96d5b67e007d5aa6669b2c5c4c92779ea215f700a`
and was not installed.

## Version 10 international originals, December 23

### Same receipts at two resolutions

The earlier 248-image sample included 103 thumbnails from 65 countries
outside Germany. All 103 corresponding originals were retrieved from
the source URLs in the local [Open Prices](https://openfoodfacts.github.io/open-prices/guides/data/)
manifest. Each matched its recorded MD5. The paired report records
SHA-256 digests of the source and tested files. The source files,
OCR observations and individual results stay outside Git.

The S22 Ultra recognized 103 distinct higher-resolution inputs with the
same bundled Latin ML Kit harness used for the thumbnails. Preparation
converted WebP and oversized sources to JPEG quality 95, respecting EXIF
orientation. Of the 47 prepared images, 37 exceeded the 12-megapixel
budget and were bounded to 3400 × 3400. The other 56 kept their bytes.
The median native call took 307 ms and p95 was 410 ms. These timings
exclude transfer, preparation, parsing and review.

| Metric | Thumbnails | Higher-resolution inputs |
| --- | ---: | ---: |
| Images | 103 | 103 |
| Nonempty OCR text | 100 | 103 |
| At least one price-like token | 84 | 98 |
| Version 9 total candidates | 12 | 8 |
| Updated preview total candidates | 12 | 17 |
| Possible item and charge pairs | 31 | 57 |
| Images with possible pairs | 5 | 6 |
| Matched weight calculations | 2 | 6 |
| Version 9 review drafts | 1 | 0 |
| Version 10 review drafts | 1 | 1 |

Eight updated totals appeared at both resolutions and agreed in all
eight cases. Nine appeared only on higher-resolution inputs and four
only on thumbnails. The 17 higher-resolution total candidates came from
13 country groups. I visually checked the candidate amounts against the
images. Of 19 originals with contributor-supplied totals, three produced
a candidate and all three matched. This is a development sample with
partial annotations. It does not establish accuracy on unseen receipts.
The 57 pairs include 31 from one Dutch receipt. They are possible
associations, not verified prices or new stock.

### Why the Irish draft disappeared at higher resolution

The original showed the same €6.59 and €0.64 charges, €7.23 printed
total and €7.23 electronic payment as the thumbnail. On the original,
ML Kit separated the VAT analysis heading and read a horizontal divider
as a small sideways letter. The guarded version 10 path described in
[API and sync](../API_AND_SYNC.md) recovered the two original item
regions, leaving their quantities unknown and both amounts on hold.
Unreviewed full and partial purchase requests returned 409.

The disposable API retained 102 attempts. One input lacked a valid
purchase day and was blocked before submission. Version 10 returned
one draft and 101 manual recoveries, with no purchases or lots. Replaying
the separate earlier 248-image set preserved all seven drafts and every
previous API status. Two additional German preview totals with trailing
euro signs agreed with the images. Both passes over the three private
development receipts retained 69 of 69 amounts in order.

### Physical coverage

The original paired run used harness APK SHA-256
`d0a455d353077cc1ff9b31422dc5e107b4daa1b04b4c5eee902482e9ac365770`.
The version 10 S22 Ultra harness reran 17 of the originals across
14 country groups using app-private inputs and a fixed test date.
Fresh mobile preview and submission digests were checked against host
replay with the source dates. There was one review draft and 16 manual
recoveries. The picker, outbox and interactive approval were outside
this run. Both temporary installations and USB tunnels were removed.

Version 10 harness APK SHA-256 was
`32ca26e5833a747424c2f44b28f7de41abcdba4bb32d636962376bafc9714981`.
The separate ordinary-entry arm64 QA release built successfully with
SHA-256 `08e03c484e70bfdf5d49883c2d96c544d6454b74ca0ffb78bf966cb16b889fc2`.
It was not installed.

## Ordered rows in international manual recovery, December 23

This follow-up used the same 103 higher-resolution files as the version
10 comparison. Only two images changed their suggested rows. The number
of possible item-price pairs rose from 57 to 75. Two pairs belonged to
the already reviewable receipt. Reconstructing the other 101 failed
intakes in the manual workflow yielded 73 possible rows across six photos
in Finland, Ireland, Italy, the Netherlands, Spain and Sweden. All 73
had valid strip geometry at width 310. The earlier 248-image set
retained the same pairs, order and price warnings.

- The Irish original improved from five to 15 pairs. Two identical
  milk charges remained separate. The 15 amounts summed to €66.96.
  OCR sometimes read a leading symbol as a 4. The raw name remains
  editable and the guide never derives a quantity from it.
- The Italian original improved from zero to eight suggested rows.
  The signed sum of 13 charges and five discounts agreed with the
  printed total and the amount paid, both 19.35. Neither the five
  discount rows nor their preceding gross charges were offered.
  The guide did not assign a currency.

The amounts and positions on those 23 suggestions were checked against
the photos. Name recognition still had errors. These two examples
were used for development and do not establish held-out accuracy.
The 103 API outcome records remained identical. There was one review
draft, 101 manual recoveries, one blocked submission and no purchases
or lots. Neither newly supported layout became eligible for approval.

The S22 Ultra reran nine original images through the isolated mobile
preview and submission builder. The device returned all 15 and eight
suggestions respectively. The host verified the fresh observation
digests and replayed one draft and eight recoveries with no purchases
or lots. The harness bypassed the picker and interactive manual form.
It and the temporary USB tunnel were removed.

The arm64 harness APK SHA-256 was
`87e94d2589f97a3fa4481d54d63cbc426439f0a7c5ea6754ab67071bd1f56146`.
The ordinary-entry QA release built successfully with SHA-256
`f065dee0e29c4f625654679d4d6a6148989213705bd5410d73854bce4e566ff1`
and was not installed.

## Item-level promotions in manual recovery, December 23

The mixed-resolution comparison used 248 Open Prices development images
from 66 countries. It combined the 145 German images with the 103
higher-resolution international inputs, one image per proof. The 14
countries without a suitable photo remain outside the test. The changes
affect the guide and diagnostic preview only.

Visual inspection and replay supported 15 item adjustments on three
photos. Repeated purchases were kept separate.

- Germany, eight adjustments. Six 1.99 charges each had a 0.30 reduction.
  Two 0.79 charges each had a 0.10 reduction. The item amounts after the
  discounts were 1.69 and 0.69 respectively.
- Germany, two adjustments. The guide linked 5.99 less 0.70 and 1.19
  less 0.20. It withheld a different item with stacked reductions.
- Italy, five adjustments. Three separate 1.99 charges each had a 1.00
  reduction. The remaining two calculations were 3.60 less 1.10 and
  4.90 less 2.92. All five were previously omitted from the guide.

The guide suppressed three other possible gross amounts without replacing
them. The total candidate count changed from 211 to 221. The simulated
manual workflow for 233 failed intakes provided 202 suggestions across
26 receipts. Every suggested product and linked discount had usable
strip geometry at width 310. The Irish multibuy summary and Singapore
basket promotion produced no item allocations. Only Germany and Italy
had positive real-photo matches. Finnish percentage corroboration was
tested synthetically. These examples do not establish recall or precision
across retailers or countries.

The two overlapping API replays used the 248-image earlier set and the
103 international originals. The before and after API outcome records
matched exactly in each replay. No purchases or lots were created.
Those replays are separate comparisons, not 351 independent receipts.

### Device and regression checks

The S22 Ultra reran 16 images across ten country groups. Replaying the
fresh observations through the final guide reproduced all 15 links.
The initial diagnostic preview omitted the arithmetic when preliminary
rows were already visible. The final preview labels those calculations
as checks to avoid double subtraction.

A separate isolated arm64 release harness opened the eight-discount
receipt through private fixture selection. After the failed intake, both
the gross charge and its negative adjustment were visible. Enlarging the
discount showed the minus sign. Moving to the second identical item reset
the enlargement. Copying its name left quantity and paid amount blank.
No manual submission or approval was exercised. Both test installations
and USB tunnels were removed.

A subsequent synthetic subtotal case exposed a false attachment even
with a balanced total. The final exclusion for non-product labels passed
the regression suite and host replay of the captured observations. The
physical runs preceded that last exclusion.

- Recognition harness SHA-256 `e891f1c7a340cead1f7c50ad5a33f04e8e63f2fb2a2006126987fe831b9a2c83`
- Guide harness SHA-256 `bf02c557157503b2134dcc0a760412d5bfbcedfa741ddea2278dcc766524f93a`
- Final ordinary-entry arm64 QA release SHA-256 `502e95c8aa25f836d9a2257ce3e9793729d8f6004ddf6ded7d12015f41df5cf9` (built, not installed)

## Stacked promotions and basket savings, December 23

The comparison retained the 248-image development set from 66 countries
and added the higher-resolution originals for four previously screened
German thumbnails. These were 252 image inputs for 248 proofs. The
originals were checked against the supplied source digests and their
prepared bytes were verified on the S22 Ultra. Each original had its
own intake identity. An initial run reusing the thumbnail identifiers
correctly rejected the changed bytes. The paired run with separate
identities produced 244 accepted attempts, seven review drafts, 237
manual recoveries and eight inputs blocked before submission. All 248
prior API statuses were unchanged. There were no purchases or stock lots.

Replaying the saved evidence for the 237 failed intakes reproduced the
15 previous item discounts and two separate read-only savings checks.

- German stacked reductions. The full photo resolved two labels that
  could not be verified on the thumbnail. The item was €1.19 less €0.04
  and €0.12, leaving €1.03. The five reductions together matched the
  €1.45 savings summary. The signed charges and card payment both came
  to €16.84. Neither reduction was applied to a different item.
- Irish basket savings. The gross amount of €18.33 less €1.25 matched
  the €17.08 total to pay and debit payment. The breakdown repeated the
  €1.25 reduction. It was checked against the summary and counted once.
  No product received a share of the basket discount.

These are two development examples. There is no independent estimate
of general savings detection accuracy. Synthetic checks covered wrong
signs, mismatched totals, duplicate rows, inconsistent breakdowns,
conflicting currency and unrelated labels.

### Device coverage

The S22 Ultra displayed the German gross price and two distinct
highlighted reductions in manual recovery. The name and quantity
remained empty. The disposable API recorded a single attempt with no
draft, purchase or lot. The harness substituted a private fixture for
gallery selection. It did not submit the form or approve a purchase.
The Irish screen was checked through component tests and captured-data
replay. The phone disconnected before the isolated guide package
could be removed. The local test API was no longer listening.

Guide APK SHA-256 was
`1ba98ad679731959b3365eaa46948860b82fd8a6da5d1ae8b6449c03d1d82d0b`.
The ordinary-entry QA build succeeded with SHA-256
`60879e907e2d25a7e1c54b740154946ce698da57bfe8fad1feb2227acbd8669f`.
That separate build was not installed.

## Manual photo matches without a readable total

Replayed the same 248 development images from 66 countries plus four
higher-resolution versions against a temporary API. All 252 outcomes
matched the previous replay. Eight inputs were blocked, 237 required
manual recovery and seven opened review. Attempts to confirm those
unreviewed drafts were rejected. Purchases and stock lots remained zero.

For the 233 failed intakes in the original set, replaying the saved
submissions through manual recovery increased coverage from 26 images
with 202 row matches to 49 images with 396. The 194 new matches came
from 21 German images, one Slovenian image and one Austrian image.
All fit the crop calculation at width 310. The four additional versions
retained their previous ten matches in one image. Existing matches with
a detected total were unchanged.

A visual pass over the 194 new crops showed why manual checking matters.
Some names retained product codes or misread letters. In one blurred
row OCR reported 1.73 where the photo appeared to show 1.79. The
guide only offers the name after the image loads. Quantities, paid
amounts and the total start empty. These figures measure availability
of photo hints on development inputs, not accuracy on unseen receipts.

Contract, workflow, preview and rendered screen tests passed, including
the missing-total warning, blank fields, image failure and mismatched
evidence. The S22 Ultra was disconnected. The new guide has not been
physically checked and cleanup of the prior isolated test app remains
pending.

The ordinary-entry ARM64 QA build succeeded with SHA-256
`4115c4aa58037e151a73ef7c31033ac9e58e047dc23adf66bae9eda2c5f7b635`. It was not installed.

## Currency warnings during manual recovery

A Swedish photo had seven usable item matches under a SEK heading.
The entry fields accept euros. The manual form now flags possible
currency mismatches beside the total and reminds the user to enter
verified euro amounts for each item. It leaves the amounts empty.
The warning is advisory and never converts a price or changes the
review and confirmation steps.

Replayed all 237 failed intakes from the 252-input comparison using
their original source hashes and saved observations. Fifteen triggered
a warning, including the Swedish example and fourteen without item
matches. Visual inspection found the corresponding marker in each of
the fifteen photos. One dataset country label conflicted with the
printed PLN marker. The app uses receipt evidence alone. The comparison
of per-image row counts and crop availability was unchanged.

This checks the warnings that appeared. Other layouts can still be
missed, including dollar signs detached from prices beside product
names. Product codes containing PLN and OCR substitutions of a dollar
sign for a letter are covered by negative tests. The S22 Ultra was
disconnected, so physical verification of the warning remains open.

The ordinary-entry ARM64 QA build succeeded with SHA-256
`630914a1235501a9fef5855d7092e123716ff06b49f772628004357581a1286f`. It was not installed.

## Quantity calculations and a possible multibuy discount

The development photos included three different placements of a count
and unit price. On the Finnish example the price was beside the product
and the calculation was below it. A German example had a tilted price
column. The Austrian photo had three indented calculations with the
line price opposite each calculation. Only that last layout gained
matches in this change.

The Austrian photo showed 2 × 1.39 beside 2.78, 2 × 6.49 beside 12.98
and 2 × 4.49 beside 8.98. A separate Mengenvorteil of −3.00 followed
the last calculation. The photo lacked a verifiable total. The guide
keeps 8.98 as printed and shows the possible reduction separately.
It never suggests a net charge. Visual inspection of the four crops
at a calculated viewport width of 310 confirmed the printed evidence
was visible. No new recognition pass was required.

The rendered screen tests checked that copying a name requires both
images, an image failure removes the action and all numeric fields
stay empty. Tests with three other valid calculations checked that
a competing label, extra price or stacked discount excludes the
affected match independently of the minimum count.

Across the original 248 images from 66 countries, 50 of the 233 failed
intakes now had 399 matches, up from 49 with 396. All other failed
intakes, including four additional image versions, retained the same
matches. The temporary API replay reproduced all 252 previous outcomes
with seven review drafts, no purchases and no stock lots. The S22 Ultra
was disconnected. This is saved-observation and component evidence,
with physical screen verification still pending.

The ordinary-entry ARM64 QA build succeeded with SHA-256
`06d927d1a6754a0df7c78dc4a7b28820c5579a0b8edc84e356810f79754dfb34`. It was not installed.

## Printed weight and price per kilogram in the manual guide

Replaying the saved submissions for 237 failed intakes expanded six
existing strips on five photos. Four German photos showed garlic,
bananas and celeriac. A Finnish photo showed bananas at 0.466 kg ×
€1.59/kg with a €0.74 charge and tomatoes at 0.394 kg × €3.99/kg with
a €1.57 charge. Each expansion used the same printed charge already
paired with the name. The counts of matches, discounts and usable
crops on all 237 intakes were unchanged.

Checked the bounds of all six names, charges and calculations at
viewport widths 260, 310 and 380. Visual inspection of the original
photo crops at width 310 found the highlighted charge beside the name
and the calculation below. This checks the crop calculation on saved
evidence. The S22 Ultra was disconnected, so actual display size and
readability on the device remain unverified.

Tests covered a mismatched rate, a competing line, a foreign rate,
an unrelated footer without a box and an invalid crop. The rendered
form retained the existing unit and blank quantity and paid amount
after copying the name. No weight, rate or inferred unit entered the
manual purchase command. The API and storage format were unchanged.

The ordinary-entry ARM64 QA build succeeded with SHA-256
`d81a5eab39f432d4633a03be80dda09beeb022ad5b0a5d93f387ad97511ff0d8`. It was not installed.

## S22 Ultra manual recovery checks, December 24

Tested commit `c36c8ba` on a physical Samsung Galaxy S22 Ultra
(SM-S908E). The isolated ARM64 test app used the normal receipt
intake flow with one substitution. Choosing a photo fetched the
selected development JPEG from a private loopback endpoint. The phone
ran native recognition on the photo. The test did not inject OCR
text or bypass the failed-intake source checks.

- **Austria** — The screen warned that no total was verified. The
  third of three matches showed 2 × 4.49 and highlighted 8.98, with
  a separate highlighted −3.00 quantity discount. Copying the name
  filled only the product name. Quantity, item amount and total stayed
  blank. The purchase day remained March 2, 2024, with no time filled.
- **Finland** — The third and eighth matches showed 0.466 kg × 1.59/kg
  and 0.394 kg × 3.99/kg. The charge highlights stayed on 0.74 and
  1.57. The weights and rates were visible together with the names.
  The unit remained piece and quantity and paid amount stayed empty.
- **Sweden** — The seven-match guide warned about SEK above the
  blank EUR total. The item field repeated the euro-only warning.
  No conversion or amount entry occurred.
- **Ireland** — Expanding basket savings showed the three printed
  amounts 18.33, −1.25 and 17.08. The screen warned against assigning
  the saving to one item or deducting it again. The manual total and
  first item fields stayed empty.

All four retained images matched the original SHA-256 digests. Each
native submission returned 422 and each failed-intake status check
returned 200. The isolated database contained four sources and four
attempts, with zero drafts, candidate lines, purchases or stock lots.
The tests stopped before manual submission. These observations cover
the recovery UI on four selected photos. They do not measure general
OCR accuracy, camera capture, gallery access or purchase confirmation.

Test APK SHA-256 was
`30d9720f7a4ffa83315219b166161f37664fb265a3ba12f623edf8ccb802cdc4`.
The previous isolated test package was verified and removed before
installation. After testing, the isolated package and USB forwarding
rule were removed and the temporary API was stopped. No ordinary
installation was changed.

## Expanded Open Prices development benchmark, December 24

### Inventory and reserved data

All 9,432 local files decoded. There were 9,431 unique byte digests.
The conservative similarity screen flagged 1,684 files for inspection.
Similar layouts can belong to different purchases. No files were deleted.

The private inventory was grouped by proof, location, original digest,
identical downloaded bytes and visual similarity, including transitive
connections. The split excluded groups containing 418 previously
screened inputs from the reserve. A second check of the earlier
country review removed three additional candidate files from the
initial 1,160 before any evaluation. The final **1,157 reserved files**
cover 476 locations in 34 countries. They still need photo screening,
purchase-level duplicate checks and independent ground truth. This
reserve is separate from the household acceptance set.

Run the inventory tool locally with Pillow and NumPy. Use the same
ordered inventory and prior review list to reproduce the frozen file.
The output contains private proof identifiers and must stay outside Git.

```sh
python3 work/ocr-benchmark/split_photos.py inventory.json reviewed-ids.json frozen.json
python3 -B -m unittest discover -s work/ocr-benchmark/__tests__
```

The independent regeneration matched every file digest, similarity
flag and reserved assignment. Frozen manifest SHA-256 was
`e11d800e4dd6721ff666edd709b440ac5d1dac9662ae168986dd4a2f8eaf174a`.

### Device run and quality checks

From the earlier 803 portrait candidates, 528 remained after excluding
prior screening, flagged similarity and reserved groups. Visual review
selected 273 likely paper receipt photos across 19 countries. The
other 255 were withheld for reasons including digital images, shelf
labels, possible repeats and uncertain crops. They are not all scans.
France accounts for 177 selections. This is a deliberately selected
development sample with substantial geographic imbalance.

Before observing the new OCR outcomes, the shuffled selection supplied
up to two originals per country and up to twelve from France. All 43
originals matched their source digests. The S22 Ultra ran the previously
recorded isolated Latin recognition harness on 273 thumbnails and the
43 corresponding higher-resolution versions. All 316 tested digests
matched. The benchmark app and USB forwarding rule were removed.

| Input | Text found | Native median / p95 | Total hints | Images with item hints |
| --- | ---: | ---: | ---: | ---: |
| 273 thumbnails | 254 | 155 / 227 ms | 21 | 4 |
| 43 paired thumbnails within those 273 | 41 | 159 / 244 ms | 3 | 1 |
| 43 corresponding higher-resolution images | 43 | 313 / 463 ms | 9 | 2 |

Hint counts use host replay after the empty-box repair below. Timings
exclude preparation, transfer and parsing. All nine higher-resolution
total hints agreed with a visual check of the printed total rows.
Three of the 21 thumbnail hints were visibly wrong. Checks against
the source images confirmed 77.26 read as 11.26, 43.27 as 13.27 and
29.69 as 9.69. Another ambiguous thumbnail was correct at 146.91.
Only one of the nine higher-resolution hints had a declared total
in the metadata. These checks cover emitted hints only. They do not
measure omitted totals, validate product associations or constitute
independent ground truth.

### Empty detector boxes

Before repair, 19 thumbnails had no lines and 22 others failed
submission validation because 29 word boxes had zero width. The
mobile submission now represents zero-area rectangles as unavailable
geometry. It retains the text and explicit zero confidence. A split
with one missing box withholds both halves. The wire schema still
rejects invalid coordinates.

Replay sent all 22 affected cases to manual recovery. The 19 empty
results remained blocked. All 254 nonempty thumbnails and 43 larger
versions required manual recovery. Neither temporary database created
drafts, purchases or stock lots. The prior 252-input regression replay
was byte-identical. Device recognition preceded the repair. The
ordinary-entry ARM64 QA build passed but was not installed. Its SHA-256
was `cb40f18f3319567fe10e9263d43f7ad47aee1a43333ac5723c3e7dff380fb6f9`.

## Full paired resolution comparison on S22 Ultra, December 24

The remaining 230 development photos now have higher-resolution
recognition results. Together with the previous 43, these cover the
same 273 proof IDs from 19 countries as the thumbnail run. This adds
resolution variants, not 230 new purchases. The 1,157 reserved files
were excluded. The same isolated Latin recognition APK processed the
new images on the S22 Ultra. Each original matched its source digest,
and each tested file matched the SHA-256 returned by the phone. The
test package and USB forwarding rule were removed after capture.

The following figures use the parser at `6ade849` before adjusting
French preview labels. The 273 higher-resolution images include the
earlier JPEG preparation for WebP and oversized inputs.

| Measure | Thumbnails | Higher resolution |
| --- | ---: | ---: |
| Images with text | 254 | 273 |
| Native call median | 154.5 ms | 319.2 ms |
| Native call p95 | 227.2 ms | 446.6 ms |
| Read-only total hints | 21 | 44 |
| Images with item hints | 4 | 5 |
| Item hints | 18 | 35 |
| Review drafts | 0 | 0 |

Fifteen pairs had total hints at both resolutions, with three different
values. Only the larger image yielded a total on 29 pairs, and only the
thumbnail did on six. Two pairs had item hints at both resolutions.
Higher resolution recovered missing text, but does not guarantee correct
amounts or item associations.

Run the paired comparison against the private frozen inventory and
the saved pre-change replay directories. It rejects missing or repeated
proofs, mismatched source digests, ineligible inputs and inconsistent
capture counts or timings.

```sh
python3 work/ocr-benchmark/compare_photos.py frozen.json thumbnails originals-43 originals-230
```

### Where extraction stopped

Of the 273 larger inputs, 241 carried normalization issues that blocked
the generic draft parser. They included 238 with ambiguous amounts and
45 with missing geometry, with overlap. Of the 32 left, 29 reached
the generic parser but lacked its supported total label and three
required column reconstruction directly. None produced a supported
reconstruction. All 273 reached manual recovery in the disposable API.

| Retailer metadata | Photos | Normalization issues | Total hints | Photos with item hints |
| --- | ---: | ---: | ---: | ---: |
| Lidl | 25 | 24 | 8 | 0 |
| Monoprix | 20 | 20 | 0 | 0 |
| Bio C' Bon | 18 | 18 | 15 | 0 |
| Intermarché | 17 | 17 | 0 | 0 |
| Biocoop | 16 | 16 | 0 | 0 |
| Delhaize | 13 | 12 | 2 | 2 |
| E.Leclerc | 12 | 12 | 0 | 0 |
| Carrefour Market | 11 | 5 | 0 | 0 |

A diagnostic text screen found ambiguous lines starting with an
amount and a suffix on 104 photos, weight or multiplication patterns
on 97 and tax or percentage patterns on 74. These categories overlap
across photos and are not ground-truth roles. The next comparison
should distinguish a currency or tax tag attached to a charge from
a tax table, price per unit or tender. Removing the ambiguity check
would not establish correct item pairing.

### French total hints after the paired baseline

Visual review of the 44 larger-image total crops found two wrong
hints. One read 6.69 where the receipt and card payment showed 5.69.
The other selected the pre-tax 19.10 beside a tilted amount-payable
label instead of 20.39. Both are now withheld. A separate receipt
showed 23.83, read as 2.83 on the thumbnail and 28.83 on the larger
photo. Neither satisfies the independent payment requirement for
`MONTANT DÛ`. The printed payment is never used to repair a digit.

The revised preview added 17 larger-image hints and withheld those
two, giving 59 of 273. All 59 agreed with visual checks of the
printed rows. The thumbnail preview gained two hints, reaching 23.
This is development evidence on the same examples used to adjust the
rules. It does not measure held-out accuracy or validate the items.

Before and after the change, all 546 input variants had the same
submission and API outcomes, issue counts, item guide counts, weight
checks and discount counts. The 19 empty thumbnails stayed blocked.
Replaying 876 valid saved submissions including earlier sets also
preserved the review-mode total and item pairs. The new rules were
tested by host replay of phone observations. The device was used for
recognition, not for checking the revised preview UI.

The ordinary-entry ARM64 QA build passed with SHA-256
`4dc713f4798f4118d9d9642509218c30c611a18f0bea6555e99575ae61cba9f7`. It was not installed.

## Separating product charges from other amounts

The comparison covered 794 recognition results across 66 countries,
including the earlier 248 development inputs and both resolutions of
the 273 paired photos. This is 521 proof records. No reserved proof
was added. Among 760 failed submissions, the manual guide increased
from 452 matches on 59 images to 540 on 66 images.

| Country | Photos gaining matches | Additional product strips |
| --- | ---: | ---: |
| United Kingdom | 1 | 40 |
| Croatia | 2 | 30 |
| France | 4 | 22 |

Visual inspection covered the additional strips and four removed
Dutch matches. The latter showed two separate one-cent surcharge
lines, a subtotal and the basket saving. Package sizes such as
6 × 330 ml stayed in product descriptions. Price per kilogram,
multiplication, payment and tax rows did not become separate products
in the checked examples. These counts measure available photo hints,
not automatic extraction accuracy. One UK photo accounts for 40 of
the 92 additions. All three tested widths (260, 310 and 380) yielded
usable layouts for the new strips.

All new matches require the existing source and fingerprint checks.
Only names and image locations reach the guide, along with display
flags. The extra matches do not populate the diagnostic price list.
The GBP receipt retained its currency warning. No changes were made
to draft admission, normalized observations or confirmation rules.

The API replay included the same 794 variants plus the four previous
higher-resolution German checks. All 798 outcome records were identical
to baseline. Of these, 27 stopped before submission, 764 required manual
recovery and seven opened review. Attempts to confirm those drafts
without review returned 409. No purchase or stock lot was created.
These results do not increase automatic draft coverage.

### Physical check

On the S22 Ultra, the isolated ARM64 harness supplied one original
French JPEG in place of gallery selection. Native recognition produced
a failed intake with the expected source digest. The guide showed three
separate products priced 2.44, 2.07 and 1.29 with EUR and the printed A
suffix. Neither the 5.80 amount due nor its matching payment appeared
as an item. Choosing the banana name left quantity and paid amount
blank. The temporary API recorded one source, one attempt and zero
drafts, purchases or stock lots. The form was not submitted. The
temporary package and USB forwarding rule were removed.

Test APK SHA-256 was
`44f46935187a71d52d963ffd9d293b4f5a843c089c844eaa912acf35b892bc51`.

## Counted euro columns entering review, December 24

### Admission and comparison

Version 11 adds an independent check for a complete column with a
French amount-due label, tagged EUR prices, a separate electronic
payment and a printed article count. It requires a one-to-one pairing
of at least three products and charges before comparing the sum in
cents. The guide's partial matches cannot authorize a draft. The
existing server-side column parser still checks the derived rows.

Replayed the 252 earlier image variants and 546 paired variants across
66 countries. These are 798 inputs from 521 development proof records.
The separately reserved evaluation files were excluded.

| Submission | Review drafts | Manual recovery | Blocked before submission |
| --- | ---: | ---: | ---: |
| Version 10 replay | 7 | 764 | 27 |
| Version 11 replay | 8 | 763 | 27 |

The only changed outcome was the larger French photo previously used
to check the three manual strips. Prices 2.44, 2.07 and 1.29 matched
the original rows. They summed to the printed 5.80 and the separate
5.80 payment. The printed count was three. The subsequent eligibility
summary and zero cash and change did not become items. The smaller
version did not qualify. This is a development result for a single
new example, with no estimate of accuracy on unseen receipts.

The API returned 409 for attempts to confirm the new draft without
review using no line selection, one line or all lines. Repeated delivery
of the same synthetic submission returned the original draft. Tests
covered shifted charges with an unchanged sum, missing rows, conflicting
counts or tenders, extra charges, zero confidence and ambiguous
adjustments. No replay created a purchase or stock lot.

### S22 Ultra check

The isolated ARM64 harness supplied the original JPEG instead of
opening the gallery. The S22 Ultra performed recognition and the
temporary API verified the source. The first run exposed a product
name in the store title because the derived column began with the
first item. The server now checks the header separately for this
layout and falls back to an unknown store without sufficient evidence.

After the fix, a fresh run showed Intermarché and €5.80 with three
prices left to check. All three printed prices were present and all
quantities were unknown. The retained image digest matched. The
database contained one source, one attempt, one draft, three held
lines, zero purchases and zero stock lots. No price, quantity or
purchase was approved on the device. The test package and USB
forwarding rule were removed and the API stopped.

Device harness APK SHA-256 was
`5a1415321ac231bfa7b8fd24b20abf524bb167132df9d6dababaab4766b54b83`.

The ordinary-entry ARM64 QA build passed with SHA-256
`458b45c37617ec3a9d8a6e780c2120e36e065b2d9b63756c075b4203cf435256`. It was not installed.

## Split piece calculations on cash and card receipts, December 24

Two German development photos showed a count and multiplication sign
in one OCR box and the unit price in another. The existing piece parser
could read the calculation when presented together. The separate EUR
marker beside the printed total also looked like a new column header.
Version 12 checks the complete item block, payment and tax table before
passing the joined calculations and the purchase rows to the existing
column parser. The submitted evidence remains unchanged.

| Submission | Review drafts | Manual recovery | Blocked before submission |
| --- | ---: | ---: | ---: |
| Version 11 replay | 8 | 763 | 27 |
| Version 12 replay | 10 | 761 | 27 |

The comparison used the same 798 variants of 521 development proofs
across 66 countries. Only the two larger German images changed outcome.
The version 11 replay preserved all previous outcomes. The separately
reserved files were excluded. These two examples do not establish
generalization to other layouts.

- The cash receipt had four items totaling €21.94. Cash of €52.00 less
  €30.06 change agreed. The two printed counts each represented two
  pieces. The store remained unknown because the photo lacked a
  recognizable merchant heading.
- The REWE card receipt had five items totaling €11.83. Two chocolate
  products each cost €3.58. Both showed their own 2 × €1.79 calculation.
  The printed 50% and 80% stayed in the names. The gross amounts by
  tax class were €1.69 and €10.14.

Reversing the supplied OCR line order preserved both drafts. Deleting
a product, charge, separated unit price, required payment or tax entry
prevented admission. Removing the entire optional one-line formula on
the cash example left that quantity unknown. Tests also rejected shifted
calculations, contradictory tax classes with an unchanged grand total
and mismatched change. The API rejected confirmation without review
for omitted, partial and complete selections. Replaying a successful
submission returned its original draft.

### S22 Ultra check

The isolated ARM64 harness supplied the two original files in place of
gallery selection. Both retained image digests matched. Each physical
recognition produced one review draft. The phone showed the correct
prices and counts. The repeated-price view showed distinct highlights
for the two chocolate products, zero selected rows and a disabled
verification button. The temporary database contained two attempts,
two drafts, nine held lines, five unknown quantities, zero purchases
and zero stock lots. No prices or quantities were approved on the
phone. The test package and USB forwarding rule were removed and the
temporary API stopped.

Device harness APK SHA-256 was
`8d3222cf24bd95e4830445166244de0cf6fa4a15884f82a893955c243699ea9a`.
The ordinary-entry ARM64 QA build passed with SHA-256
`289652d9369085793410af7318784fcf2094e05d39e29f9ff5837f4ad5bc7a0a`.
It was not installed.

## Italian VAT and French basket discount layouts

Version 13 added two independently checked EUR layouts. The comparison
reused the same 798 image variants of 521 development proof records
from 66 countries. Reserved evaluation files were excluded.

| Submission | Review drafts | Manual recovery | Blocked before submission |
| --- | ---: | ---: | ---: |
| Version 12 replay | 10 | 761 | 27 |
| Version 13 replay | 12 | 759 | 27 |

Only two larger photos entered review. Their thumbnails still required
manual recovery. The version 12 replay matched the earlier outcome
records. One example per new layout is development evidence only.

- **Italy, Eurospar.** The photo showed three articles priced €1.65,
  €0.79 and €1.49. The €3.93 total, electronic payment and amount paid
  matched, with zero change. OCR read the M in COMPLESSIVO as W and
  omitted the VAT decimal separator. The parser accepts that specific
  heading variation only within the complete table. It checks the
  printed VAT digits against the independent calculation by class and
  never derives an item charge from the VAT row.
- **France, Bio C' Bon.** Two €1.95 products remained separate. The
  printed 3% reduction of −€0.12 reconciled with the €3.78 total,
  matching card payment and tax breakdown. The discount remained a
  separate non-stock line without a product or acquisition quantity.
  Its role came from server-side reconstruction. Client-supplied
  discount flags are rejected by the observation schema.

Tests covered missing and shifted rows, conflicting payments, altered
counts, invalid discounts and mismatched tax evidence. The API rejected
attempts to confirm without review with no line selection, one line
and all lines. Replaying a successful submission returned its original
draft. A Spanish example with an ambiguous total label and conflicting
terminal text remained in manual recovery.

### Physical verification

An isolated ARM64 harness supplied each JPEG in place of gallery
selection on the S22 Ultra. Both retained digests matched the selected
files. The phone showed the three Italian product charges with unknown
quantities and separately displayed the two French prices and negative
discount. The repeated-price view began with neither row selected and
the verification button disabled. The disposable API recorded two
attempts, two drafts, six held lines, five stock quantities unknown,
zero purchases and zero stock lots. The phone test ended before any
approval. The test package and USB forwarding rule were removed and
the temporary API was stopped.

Device harness APK SHA-256 was
`1427288846887c97936af4d88cd96ef57637e1ddec3994f5c9db51ff8c859052`.

The ordinary-entry ARM64 QA build passed with SHA-256
`ed417fa5812c85ca47553a55701244b72df71ac4016d02b0ba4e846baa718859`. It was not installed.

## Dutch and French counted tables, December 25

Replayed the same 798 S22 Ultra image variants of 521 development
proof records across 66 countries. Reserved evaluation files were
excluded. The version 13 comparison reproduced all prior outcomes.

| Submission | Review drafts | Manual recovery | Blocked before submission |
| --- | ---: | ---: | ---: |
| Version 13 | 12 | 759 | 27 |
| Version 14 | 14 | 757 | 27 |

Two higher-resolution inputs changed. Their thumbnails still required
manual recovery. The results describe these examples only.

- **Netherlands, Lidl.** Six products and one separate loyalty discount
  of −€0.80 reconciled to €25.54. The printed count, bank payment,
  terminal copy, VAT class totals and printed savings agreed. The
  tilted column required the same unique pairing using the displacement
  measured at both the heading and total. Neither label nor price boxes
  were moved.
- **France, Monoprix.** Four products in two departments totaled €10.12.
  Both counts, the amount before promotions, the balance and the card
  payment agreed. The printed net of 9.5924 and VAT of 0.5276 added to
  10.1200. A second example with conflicting or incomplete evidence
  remained in manual recovery.

A level synthetic layout exposed a case where the last product price
could be mistaken for a summary amount preceding its label. The final
parser requires that amount to share the summary row. Tests also
covered shifted charges with an unchanged sum, extra prices, altered
counts, mismatched VAT classes, wrong payment and conflicting savings.
The API rejected unreviewed confirmation for omitted, single and full
line selections. Retrying successful submissions returned their drafts.

### Mi A3, Android 11

The isolated ARM64 harness supplied the same two JPEGs instead of
opening the gallery. The Mi A3 performed native recognition. The
retained SHA-256 digests matched both inputs. The Dutch review showed
two distinct €2.49 prices with separate photo highlights and neither
row selected. The French review showed the 500 g package size without
assigning a purchased quantity. Some OCR labels still contained reading
errors, including a zero in place of the first letter of a Dutch item.

The temporary API recorded two sources, two attempts, two drafts,
eleven held prices, ten unknown stock quantities, zero purchases and
zero lots. No price, quantity or purchase was approved. The test
package, USB forwarding and temporary server were removed. The phone
run used the harness prepared before the level-row correction. Both
real layouts were also replayed with the final code.

Device harness APK SHA-256 was
`059981213d9d1b359cc14990df559df62c06754c969c4fa2588563de591258e9`.

The final ordinary-entry ARM64 QA build passed with SHA-256
`03ecaaeb2c1c9994834f09465d68d1626d7a45a9a2d1ffc6a72b7fd4edad8a0c`. It was not installed.

## Unit counts and leading VAT codes, December 25

Replayed the same 798 image variants from 521 development proof
records covering 66 countries. Reserved evaluation files were excluded.
The version 14 replay preserved the previous outcomes. Only the two
larger French photos below changed. Both thumbnails continued to
require manual recovery.

| Submission | Review drafts | Manual recovery | Blocked before submission |
| --- | ---: | ---: | ---: |
| Version 14 | 14 | 757 | 27 |
| Version 15 | 16 | 755 | 27 |

- **Lidl, €2.48.** The photo showed a unit price, integer count and
  tagged charge on each row. €0.99 and €1.49 each appeared beside a
  printed count of one. Package sizes of 25 g and 500 g stayed separate
  from those counts. The two charges reconciled with the amount due,
  card payment, €2.35 net and €0.13 VAT.
- **Meal voucher, €7.61.** The printed leading 5 was a VAT class on
  four products, once in a separate box. The €1.69, €0.97, €1.46 and
  €3.49 charges matched the printed count, voucher payment and eligible
  total. The €7.21 net and €0.40 VAT matched the tax summary. The
  printed class never supplied a quantity. The app retained “Unknown
  store” and some imperfect OCR labels, including an ambiguous package
  marking. No amount was inferred from the product description.

The API rejected unreviewed confirmation for omitted, single and full
selections on the new examples. Tests covered mismatched counts,
unreconciled unit prices, a shifted charge with an unchanged total,
incorrect tax classes, missing evidence and a forged quantity marker.
The wire schema rejected the forged marker. Retrying the successful
synthetic submission returned the same draft.

### Mi A3, Android 11

Both JPEGs were supplied to the isolated harness in place of gallery
selection. The Mi A3 ran native recognition. Both retained digests
matched the selected inputs. The phone showed the six printed prices,
the two explicit counts and four unknown quantities. All six prices
remained on hold. The disposable API recorded two sources, two
attempts, two drafts and no purchases or stock lots. No row or purchase
was approved on the device. The test package and USB forwarding rule
were removed and the API stopped. These examples do not establish
accuracy on unseen receipts or verify normal camera and gallery access.

The device harness APK SHA-256 was
`41ad8a850d6335395c3d6127f5b52f64724b281291d1d216ca434ce0a940d8f9`.
The ordinary-entry ARM64 QA build passed with SHA-256
`d52d85562bd3cc1d2ed12e84d0f1ba3d76af0b8ff51deb8a08fd5785610fa8f8`. It was not installed.

## Loyalty discount excluding a promotional product, December 25

Replayed the same 798 variants of 521 development proof records
across 66 countries. Reserved evaluation files were excluded.
Version 15 reproduced all baseline records. Version 16 changed one
higher-resolution French photo. Its thumbnail stayed in manual recovery.

| Submission | Review drafts | Manual recovery | Blocked before submission |
| --- | ---: | ---: | ---: |
| Version 15 | 16 | 755 | 27 |
| Version 16 | 17 | 754 | 27 |

The photo showed €4.99, €1.25, €4.39 and €1.79. The last product had
a promotion marker and a separate unpriced note. The printed 3%
reduction of €0.32 matched the eligible €10.63. Applying it to the full
€12.42 would have given €0.37. The signed charges totaled €12.10,
matching the card payment and €11.47 net plus €0.63 VAT.

The OCR split words in the note and voucher eligibility label. One
word in the non-monetary card label extended one pixel below its
parent. Tests verified that this tolerance does not apply to a price
or a two-pixel overflow. A moved or missing note, multiple markers,
a changed eligibility amount and a balanced basket with the wrong
percentage base all failed. The API rejected unreviewed confirmation
for omitted, partial and complete selections.

### Mi A3, Android 11

The isolated harness supplied the same JPEG instead of opening the
gallery. The phone recognized the four product prices and a separate
−€0.32 discount. The source digest matched. The temporary API recorded
one draft, five held prices, four unknown purchase quantities, no
purchases and no stock lots. The store remained unknown and the OCR
labels included abbreviations and promotion marks.

On the phone, Match exposed saved products, barcode lookup and the
Open Food Facts search field. No receipt text was sent to an external
provider. The unknown-store warning was added after the device check
and tested in the rendered screen suite. Separate API tests covered
retailer matching and rejection history, barcode validation, catalog
search and exact web enrichment with controlled provider responses.
The test package, temporary API and forwarding rule were removed.

The device harness APK SHA-256 was
`5b11138b93f06cc177c8a80c28326f7d772d37b9f2f56ad7ca38a4fa93536e02`.
The ordinary-entry ARM64 QA build passed with SHA-256
`0b739307fac57c4e14eb486b8f202cc652e2f04b67f3b82a04573b80cac43b73`. It was not installed.

## Irish multibuy review, December 25

Replayed the same 798 variants of 521 development proof records
across 66 countries. Reserved evaluation files were excluded.
Version 16 reproduced the previous records. Only the larger Irish
Tesco photo changed outcome with version 17.

| Submission | Review drafts | Manual recovery | Blocked before submission |
| --- | ---: | ---: | ---: |
| Version 16 | 17 | 754 | 27 |
| Version 17 | 18 | 753 | 27 |

Visual inspection confirmed 15 product rows totaling €18.33. The
−€1.25 savings summary and its breakdown refer to the same reduction.
Counting it once gives €17.08, which also appeared as the amount to
pay, debit card payment and qualifying spend. Change was zero.
The existing read-only savings check supplied the summary evidence.
The new path additionally requires the entire product table, distinct
row geometry and matching payment evidence.

Four pairs of adjacent products showed €0.62, €0.39, €0.30 and €0.29.
OCR read the zero in the EUR-prefixed amounts as O. The original
tokens remain unchanged. The derived amounts require matching
labels and fractional digits on adjacent rows, and carry zero
confidence. No price came from a residual. One-pixel vertical label
rounding is checked only on a copy of the label box. The original
boxes remain available and monetary tokens retain strict geometry.

Tests rejected missing or shifted rows, conflicting repeats, extra
amounts, inconsistent savings, wrong payment, nonzero change and a
different qualifying spend. In a separate API test both matching
rows reused a confirmed household product for that retailer. They
kept zero confidence and unknown quantities. Confirmation without
review failed with omitted, partial and full selections.

### Mi A3, Android 11

The isolated ARM64 harness supplied the PNG to the native recognizer
in place of gallery selection. The retained digest matched the source.
The review showed Tesco, €17.08 and 16 prices left to check. The
repeated-price screen showed four groups and distinct photo highlights
for the two €0.62 rows, with neither selected. The last row was
−€1.25. The temporary database contained one source, one attempt, one
draft, 16 held lines, 15 unknown stock quantities, zero purchases and
zero stock lots. The phone test stopped before approval. The test
package, forwarding rule and temporary server were removed.

This is one development example. Other layouts, including a Monaco
receipt with an incomplete VAT code and uncertain geometry, stayed
in manual recovery. A matching sum cannot establish row ownership.

The device harness APK SHA-256 was
`a1b11089b120614e9a511b7b1726e985e972a578063bac9e6766ca5acb05061f`.
The ordinary-entry ARM64 QA build passed with SHA-256
`5e2db248a5acf2aed88cfc22ef5873d9a90973730163638238d55d91bff82953`. It was not installed.

## Repeated article counts and reconciled VAT tables, December 25

The same 798 variants of 521 development proof records from 66
countries were replayed. The reserved files were excluded. The
version 17 replay reproduced the previous records. Only the two
larger images below changed outcome.

| Submission | Review drafts | Manual recovery | Blocked before submission |
| --- | ---: | ---: | ---: |
| Version 17 | 18 | 753 | 27 |
| Version 18 | 20 | 751 | 27 |

- **Monaco, Marché U.** Both printed counts were 17. Each product
  had a unique charge under both the raw and summary-offset geometry
  checks. The sum and card payment were €48.52. Net amounts of €39.00
  and €6.15 plus taxes of €2.14 and €1.23 reconciled to class totals
  of €41.14 and €7.38. The €2.58 row had a clipped code. Its prefix
  and independently printed price agreed with the single outstanding
  group. No price digit was supplied from the group balance.
- **France, Naturalia.** Four products totaled €10.09. The amount
  before benefits, total, balance due and payment agreed, with zero
  change. The net of €9.56 and VAT of €0.53 also agreed. The last
  charge had an unclear currency suffix but visible digits for €2.15.
  Its thumbnail stayed in manual recovery.

Both uncertain rows carried zero confidence. Tests covered conflicting
VAT groups, shifted or missing charges, a balanced swap across VAT
classes, unequal payments, extra unclear suffixes and inconsistent
counts. For both examples, the API rejected confirmation before review
for omitted, partial and complete selections. The result is development
evidence for two examples and does not estimate unseen receipt accuracy.

### Mi A3, Android 11

The isolated ARM64 harness supplied the original JPEGs instead of
opening the gallery. Native recognition ran on the phone. The retained
digests matched the inputs. The first run exposed an invalid package
hint. OCR had read the yogurt label as `850G0G` and the draft showed
zero grams. A fresh run against the corrected server kept the raw
label, omitted the invalid size, retained €3.39 and still showed 200 g
for the next product. The device harness was unchanged for the rerun.
Other OCR spelling errors can remain.

The temporary API recorded two sources, two attempts, two drafts,
21 held prices and 21 unknown purchase quantities. No purchases or
stock lots were created. The phone test stopped before approval. The
temporary package and USB forwarding rule were removed and the API
stopped.

The device harness APK SHA-256 was
`56b43669991658083c713c89ad4e44eb86a2a01e61e832a59b8232730b5b322e`.
The ordinary-entry ARM64 QA build passed with SHA-256
`483a539c65d171ae45208776ee16f29ec9e0afba55ac6d8be5f0b7c4d04ab2d2`. It was not installed.

## French loyalty tables with decimal calculations, December 25

The version 18 replay matched the previous results for 798 variants of
521 development records across 66 countries. Reserved photos remained
excluded. These counts measure draft availability on development images.
They do not estimate accuracy on unseen receipts.

| Submission | Review drafts | Manual recovery | Blocked before submission |
| --- | ---: | ---: | ---: |
| Version 18 | 20 | 751 | 27 |
| Version 19 | 22 | 749 | 27 |

Two larger French photos changed outcome. Visual inspection confirmed
the product charges and the separate 3% loyalty reduction on each.

- Two calculations gave €0.88 and €3.79. The €0.14 reduction left €4.53,
  also printed as the card payment. Net €4.29 plus VAT €0.24 agreed.
  The store name stayed unknown because OCR misread the heading.
- One fixed price of €9.99 shared a recognition line with the label.
  A second product had a calculated charge of €1.75. After €0.35 off,
  both total and card payment were €11.39. Net €10.80 plus VAT €0.59
  agreed. The two printed tax amounts followed the same tilt.

Neither multiplication printed a unit. The draft keeps the raw label
including a leading zero misread in both onion names. The calculation
serves only to check a charge. An equal basket sum after swapping two
prices, an exact half-cent tie, a conflicting card amount and a displaced
tax row all failed the automated checks. The API rejected unreviewed
confirmation with omitted, single and full selections.

On a physical Mi A3, the isolated QA build substituted the file picker
with a USB fixture and ran native recognition against both photos. Both
retained image hashes matched. The review screen showed all six amounts
and four unknown product quantities. The disposable database contained
two drafts, six held lines, zero purchases and zero stock lots. Testing
stopped before approval. The test package and USB forwarding rule were
removed and the local API stopped.

The device harness APK SHA-256 was
`f597b170b52fadcc5f073ce267b1b40922aec6239fafe595f8024e502f5ff22f`.
The ordinary-entry ARM64 QA build passed with SHA-256
`f57d58b79ef25226c04e6ef4828b44cf32c61460f581b4ae2358a61955e3217e`.
It was not installed.

## International payment evidence and mixed baskets, December 25

The same 798 variants of 521 development records across 66 countries
were replayed through the API. Version 19 reproduced all previous outcome
records. Version 20 changed one manual recovery into a held review draft.
The 1,157 reserved files stayed out of this analysis.

| Submission | Review drafts | Manual recovery | Blocked before submission |
| --- | ---: | ---: | ---: |
| Version 19 | 22 | 749 | 27 |
| Version 20 | 23 | 748 | 27 |

### First visible obstacle by image variant

These diagnostic groups are mutually exclusive. They classify available
OCR evidence, not the physical cause of every recognition error. Apply
the checks in order after removing drafts. A price-like line contains
a digit, a comma or period, an optional space and two digits. Use located
lines, the preview total reader and the recovery item pairs. Compare the
sum of the suggested net charges with the printed amount in minor units.
The diagnostic never selects an item by the residual amount.

| First obstacle | v19 | v20 |
| --- | ---: | ---: |
| Empty recognition | 19 | 19 |
| Submission rejected before API intake | 8 | 8 |
| Fewer than two price-like lines | 79 | 79 |
| No usable preview total | 546 | 546 |
| Preview total but no item pairs | 88 | 87 |
| Suggested item amounts do not reconcile | 34 | 34 |
| Sum matches but independent evidence is incomplete | 2 | 2 |

The preview total gap spans 54 countries. Of the 546 variants, 174
are thumbnails. A separate text screen found 282 without a familiar
total keyword, 153 with a keyword but no standard label, 91 with one
standard label and 20 with competing labels. This language-dependent
screen cannot establish whether a total actually appeared in the photo.
The two balanced guides still require recovery. The Irish photo ends
partway through the VAT table without a matching payment. The Italian
table lacks an explicit euro marker.

### Independent checks and device results

For 28 remaining manual variants across Germany, Romania, Finland,
Spain, Switzerland, the US, France, the UK and Italy, the new comparison
found a total and a separate matching payment. Of those, 12 had no
previous preview total. All 28 pairs of source crops were inspected.
The strips are read-only and do not change the preview metric or count
as drafts. Two of these variants were thumbnails of larger examples.

On a French photo two decimal calculations gave €2.11 and €0.48.
Five fixed charges were €1.99, €3.75, €3.49, €10.99 and €1.39. The last
charge carried a promotion note. The signed 3% reduction on €22.81
was €0.68, leaving €23.52. Net €22.29 plus tax €1.23 matched the total
and card payment. The API rejected unreviewed confirmation for omitted,
single and full line selections. No replay created purchases or stock.

A physical Mi A3 ran native recognition in the isolated USB picker
harness. The French draft showed eight prices awaiting review with
seven unknown product quantities. The Swiss photo stayed in manual
recovery. The app showed the CHF warning and the original Total CHF and
Visa rows for 44.80, leaving the total and product fields empty. The
separate 49.78 euro equivalent was not selected. Both stored hashes
matched the input files. The disposable database had two attempts, one
draft and no purchases or stock lots. The harness was removed, USB
forwarding removed and the API stopped. No approval was made.

The device harness APK SHA-256 was
`c9ee97f01191d1bd6c73b9640c5c3bc179b337da50a8987a6f7427ea7dfbd1ed`.
The ordinary-entry ARM64 QA build passed with SHA-256
`43f69f523575865d9d548d8012186b29958baa76997e3cfbb268d34b54836d0d`.
It was not installed.

## Multilingual printed totals in manual recovery, December 25

Replayed all 798 development variants from 66 countries with version 20.
The 1,157 reserved files stayed outside development. The number of
manual variants with at least two price-like lines but no preview total
fell from 546 to 518. The 28 new hints covered 25 distinct development
record IDs. Three records gained hints on both a larger image and a
thumbnail. The results describe this development set only.

| Country | Previously missing | New hints | Still missing |
| --- | ---: | ---: | ---: |
| Belgium | 34 | 3 | 31 |
| France | 249 | 11 | 238 |
| Germany | 89 | 3 | 86 |
| Italy | 22 | 1 | 21 |
| Switzerland | 8 | 3 | 5 |
| United States | 27 | 7 | 20 |
| Other 60 countries | 117 | 0 | 117 |
| All | 546 | 28 | 518 |

Visual inspection of the newly detected rows confirmed the printed
amounts. The Swiss examples retained the CHF total despite a separate
euro equivalent. The Belgian headings supplied no currency. On French
receipts with a final total below the card row, the net plus tax, gross,
card and printed euro total agreed. One already reviewable variant also
gained a preview total. It is excluded from the 28 manual recoveries.

The original product pairings, review-mode totals, payment evidence for
draft reconstruction and reconstructed columns were identical before
and after the change. The API replay preserved 23 drafts, 748 manual
recoveries and 27 blocked submissions. Unreviewed confirmation stayed
blocked. No replay created purchases or stock lots.

The Mi A3 first showed the Belgian total as a single photo strip with
empty manual fields. On the US photo, a transaction reference at the
bottom ran five pixels beyond the frame. The saved submission correctly
removed its invalid bounds. This initially prevented the payment
comparison even though it worked on raw recognition output. A preview
may now skip exactly one clipped date, time and sequence reference if
the five prefix elements lie in the bottom tenth below the payment and
only the final reference number lacks a box. A missing price, unknown
row or second missing box still blocks that comparison. No box is
invented or written back. The authoritative payment check still
requires all rows to be positioned.

Rebuilding all 771 accepted submissions through mobile normalization
and comparing them with the previous reader increased preview totals
from 140 to 169, including the one draft. Review-mode totals, payment
checks and recovery product pairs stayed unchanged.

After the fix the Mi A3 displayed the separate US total and card photo
strips for $17.16 and the currency warning. The manual total, product
name and quantity stayed blank. Both the Belgian and US source hashes
matched the original photos. Neither case created a draft, purchase or
stock lot. Both tests used the USB picker substitute and a disposable
database. The temporary app, forwarding rule and test server were removed.

The initial device harness APK SHA-256 was
`258cbd73f1668763311b7766df2a1a3b26f3d1a4a434b52c98c34e05047158c9`.
The corrected harness APK SHA-256 was
`094d700b6b614ec634fd1ddd46c0fb13e6f744e916b83659fd73c588d99a6e20`.
The ordinary-entry ARM64 QA build passed with SHA-256
`8ff30d1ea87aef2477ae390ab06ebf8090de545cb17673fdca9b896340390c81`.
It was not installed.
