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
