# Mi A3 stocktake acceptance — 15 December 2026

Test target was the physical Xiaomi Mi A3 (`08782d7d0baf`), using the isolated
`com.kstroevsky.groceries.stocktakephotoqa` installation and the loopback API
on port 4310. The installed app's existing data was preserved throughout.
The seven inventory lots were QA fixtures.

## Applied sessions and inventory evidence

| Session | Review | Result |
| --- | --- | --- |
| `stocktake-1797303390791-ok8xef` | Three changed counts, two skipped items | Persisted as applied with correction movements for AEPFEL, MANGOS and TANTE F. PLUND. Exact before/after snapshots for this session were unavailable. |
| `stocktake-1797317291322-syb0kx` | Seven counted quantities matched expectations | Persisted as applied. Seven pantry lots and 13 movements remained unchanged, with zero new correction movements. |
| `stocktake-1797319311789-74vqpk` | COCA-COLA 6X1,25L counted 2 → 1, FLEISCH KG ERM. confirmed at 1, five items skipped | Persisted as applied. The pantry changed only for COCA-COLA (2 → 1). Movement count changed from 13 to 14, with exactly one new correction movement. Skipped items retained their quantities. |

The mixed session was applied using the visible Mi A3 review buttons. The app
reported “Stocktake applied with 1 correction.” Its History view displayed
`correction · COCA-COLA 6X1,25L` and `1×`. The backend returned no open
stocktake afterward. Retrying the identical apply operation ID
`stocktake-apply:stocktake-1797319311789-74vqpk` returned HTTP 200 with the
original result. Movement count remained 14, with COCA-COLA at 1 and AEPFEL
at 2. This verifies same-operation retry behavior on the QA backend.

## Updated mobile build

The isolated Android release APK was built with the
`.stocktakephotoqa` application ID suffix and loopback-only QA cleartext
setting. It installed successfully on the Mi A3 using `adb install -r`,
preserving the original installation date and stocktake data. After restart,
the corrected COCA-COLA quantity remained 1 and AEPFEL remained 2.

The updated UI explains why photo analysis is disabled before any photos have
been added. In a separate device session (`stocktake-1797320090878-4pdlcl`),
skipping AEPFEL, selecting “Revise AEPFEL review”, and returning to the earlier
review scrolled the revision card into view. The card showed the previous
skipped state. Cancelling revision preserved the skipped state. This QA session
was then cancelled, leaving no open session and no new stock movements.

## Checks and remaining acceptance

- Mobile and API TypeScript checks passed.
- Focused mobile stocktake component suites passed, 80 tests total.
- Focused stocktake API tests completed with 15 passed and 4 skipped.
- Repository dependency-boundary check passed.
- Android QA `assembleRelease` succeeded on the isolated app ID.

**Remaining limitation.** `POST /stocktakes/:sessionId/analyze-photos` returned
HTTP 503 with “Stocktake photo analysis is not configured” on the local API.
This run establishes manual counts, skipped-item preservation, revision UI,
correction accounting, history visibility and replay safety. It does not
establish real multi-view photo recognition on the physical phone. That needs
a configured analyzer and representative real photo inputs.

## Later photo-evidence review increment

Photo-analysis proposals can now open each retained source view directly from
their evidence list. Extracted label facts also link to their exact source
photo. Missing or stale observation IDs do not display broken preview actions.
The preview uses the existing authenticated media request and does not change
stocktake counts or apply corrections.

The five focused photo-review component tests passed, including separate
overview/perspective images, label evidence, missing-image references and
no-count-mutation assertions. The full mobile UI suite passed 295 tests and
the mobile typecheck passed. The `.stocktakephotoqa` release APK built with
cleartext enabled only for the loopback QA variant (`BUILD SUCCESSFUL`, 210
tasks) and SHA-256
`817cf2f8db35ba60079ed723bc25ccf300b731d04a642bd52d69488512a4343e`.

The APK was installed on the Mi A3 with `adb install -r`, preserving the QA
package's data. The updated app launched against the original local QA API on
port 4310. A new whole-pantry stocktake opened with four lots, displayed the
disabled photo-analysis explanation before image capture, and was cancelled.
The app confirmed “Stocktake cancelled. Pantry was unchanged.” The existing
Mi A3 `tcp:4310` reverse mapping to host port 4313 was restored afterward.
Because this local API has no configured photo analyzer, the new proposal and
label-fact preview buttons were verified in the component suite only. Their
physical use with real multi-view analysis remains **not run**.

### Matched-lot review navigation

Photo proposals for another stocktake lot now offer “Review matched lot” to
focus an unchecked lot or reopen a counted/skipped lot for revision. Switching
to an unchecked lot clears its prior unsaved input. Observed photo quantities
still require explicit Save count or Save revised count. The proposal's match
label now identifies a stocktake lot without implying it is the active lot.

The seven focused photo-review tests and the full 297-test mobile UI suite
passed, along with mobile TypeScript validation. The updated Mi A3 QA release
APK built successfully (210 Gradle tasks), SHA-256
`8bc26ff50c4bcd1761a5b0c01f6d87c8909fe7b5f1a3c05bce0cbee5d10bf242`.
It was installed with `adb install -r`, and Kitchen reopened showing the
existing four-lot pantry and the stocktake entry point. The Mi A3 reverse
mapping was restored to host port 4313 afterward. Since the local API still
lacks a configured image analyzer, navigation from a live recognized proposal
remains **not run** on the phone.
