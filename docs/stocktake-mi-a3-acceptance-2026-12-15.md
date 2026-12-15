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
