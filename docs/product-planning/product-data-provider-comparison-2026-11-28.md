# Product data provider comparison — 2026-11-28

> Historical comparison. The [current product identity rules](../API_AND_SYNC.md#product-identity-and-public-source-checks) supersede the November cache names and web persistence behavior. Web discovery now returns unverified references only.


This checkpoint compares the current Grocehouse product-data routes against exact household products and records the field provenance, cache, conflict, and storage rules that follow from the evidence. It is a bounded engineering benchmark. It does not establish corpus-wide provider coverage.

## Current provider roles

| Provider | Current Grocehouse role | Bounded result | Integration decision |
|---|---|---|---|
| Open Food Facts | Structured packaged-product lookup by exact GTIN and receipt-line search candidate source | All four benchmark GTINs resolved to the expected product. Exact lookup took 0.146–0.259 s in this run. | Keep as the current primary structured packaged-product source. Search candidates still require exact barcode revalidation before product identity is accepted. |
| USDA FoodData Central | Generic-food nutrition search and manually selected mapping | The four European packaged GTINs returned zero Branded Foods hits with `DEMO_KEY`. The requests completed in about 0.85–1.30 s. | Keep the current production route limited to generic foods. Branded Foods can provide optional historical or reformulation evidence where coverage exists, but this benchmark does not support routing European packaged-product identity through USDA. |
| Keenable | Web discovery and page fetch | Exact-GTIN search took 0.294–0.334 s. Fresh fetch of the selected result pages took 2.499–7.742 s. Search found useful exact pages, but one result set also contained unrelated or nearby products. | Use as a discovery and fetch fallback for manufacturer, retailer, or other source pages. Ranking alone is insufficient product-identity evidence. Do not make Keenable an identity authority. |

## Exact-product benchmark

| GTIN | Product | Open Food Facts | USDA Branded Foods with `DEMO_KEY` | Keenable keyless search | Keenable fresh fetch |
|---|---|---:|---|---:|---:|
| `5410126262025` | LOTUS SUZY Luikse wafels super, 6×90 g | Exact match, 0.259 s | 0 hits | 0.334 s, barcode.report ranked first | 4.671 s |
| `3017620422003` | Nutella, 400 g | Exact match, 0.146 s | 0 hits | 0.312 s, exact Open Food Facts page ranked first | 6.397 s |
| `5449000000996` | Coca-Cola, 330 ml | Exact match, 0.164 s | 0 hits | 0.302 s, exact Open Food Facts page ranked first | 7.742 s |
| `8711327624511` | Lipton Green ice tea strawberry, 1.5 l | Exact match, 0.154 s | 0 hits | 0.294 s, exact-GTIN broker page ranked first alongside weaker results | 2.499 s |

The Open Food Facts results included variant and pack evidence together with ingredients and nutriments for these products. The current mapper also preserves `countries_tags` as `market_tags` and records the provider modification timestamp when supplied.

The USDA result is intentionally narrow. It used only four European GTINs and the public `DEMO_KEY`. FoodData Central supports Branded Foods GTIN/UPC records, market-country and ingredient fields, dates, and updated versions. Those capabilities remain useful as optional evidence where coverage exists.

The Keenable run used the public keyless endpoints. Search returned ranked metadata and fetch returned page content. Fetch latency was materially higher than the structured Open Food Facts exact lookup in this sample. Keenable vendor latency claims are not Grocehouse measurements.

## Implementation checkpoint — 2026-11-29

Grocehouse now has a bounded on-demand Keenable fallback for packaged products with a verified barcode. The API searches by normalized GTIN, fetches at most three HTTP(S) candidate pages, and accepts a page only when the fetched content itself contains the exact normalized GTIN. Accepted pages contribute only directly labeled, size-bounded product facts. The current extractor covers product name, brand, package quantity/count, ingredients, allergens, and a limited per-100-g nutrition subset.

Persisted rows keep `keenable` as the provider, the original page URL as provider record identity and source URL, the fetch timestamp, and the search result source date when available. Fetched page bodies are not retained. Multiple exact pages remain separate provider records so existing effective-value conflict handling can surface material disagreement. Provider/search failures map to a controlled refresh failure, and malformed result shapes or duplicate fetched URLs do not create durable facts.

Production search-provider selection, third-party content-retention policy, and broader exact-product coverage gates remain open below.

## Provenance and effective values

Grocehouse stores enrichment by `(product_id, field_name, provider, provider_record_id)`. Separate providers can therefore coexist for the same field. Refreshing the same provider record updates its value and fetch time while a user override remains protected.

The field-level contract for this stage is the following.

- A user override has highest precedence.
- Exact packaged-product identity requires exact normalized GTIN evidence. A web-search rank cannot establish identity.
- Provider facts retain provider name, provider record identity, fetch time, and provider-specific source timestamps where available.
- Open Food Facts market tags are retained with the product evidence so market mismatches can be reviewed instead of being lost during mapping.
- Keenable-derived facts must retain the original page URL and source date when available. They enter as source-backed proposals and require source validation before durable use.
- Conflicting identity-critical fields and materially conflicting nutrition, ingredient, or shelf-life facts require review or an explicit provider-selection rule before downstream use.

Operational shelf-life and nutrition readers now use one effective-value rule. A user override wins. Matching non-user provider values remain usable, with the newest agreeing row supplying the displayed provenance. Materially conflicting non-user values produce no operational enrichment value, so pantry expiry, available-nutrition statistics, and preparation evidence stay incomplete until review resolves the conflict. The underlying provider rows and their provenance remain stored.

## Cache freshness

| Route | Positive cache | Negative cache | Notes |
|---|---:|---:|---|
| Open Food Facts exact GTIN lookup | 30 days | 6 hours | Transient provider failures are not negative-cached. |
| Open Food Facts receipt-line search | 24 hours | 6 hours | Search cache uses `openfoodfacts_search_v2`. Empty results receive the shorter TTL. |
| USDA generic-food search | 7 days | 24 hours | Empty results receive the shorter TTL. |
| USDA mapped food detail | 7 days | N/A | Current route maps a selected generic-food record. |

The route-level tests assert the positive and negative search TTLs so the freshness policy is enforced by executable checks.

## Terms, limits, and storage constraints

Open Food Facts documents a 15 requests/min/IP product-read limit and a 10 requests/min/IP search limit. Database reuse is under ODbL, individual database contents use the Database Contents License, and images use CC BY-SA. The project must preserve required attribution and license obligations. Open Food Facts also warns that community data has no guarantee of correctness or completeness. The current Grocehouse database stores Open Food Facts enrichment alongside user, label, and other-provider evidence. The resulting data-mixing and persistence design needs a specific legal and integration review before public or production-scale reuse.

USDA FoodData Central data is public domain and offered under CC0, with USDA requesting source attribution. The normal API default is 1,000 requests/hour/IP. `DEMO_KEY` is limited to 30 requests/hour and 50 requests/day. Branded Foods is updated monthly through the API and can expose successive GTIN records for updated products.

Keenable terms allow API Output for internal business purposes and restrict standalone resale, sublicensing, or repackaging into exported or API formats except where expressly permitted. Third-party material retains its own rights and terms. Fetched web content therefore does not carry a blanket right for arbitrary durable storage or redistribution. The public pricing page observed on 2026-11-28 advertised 100,000 free requests/month, then $4 per 1,000 requests on the agent-builder tier, dedicated capacity from $1 per 1,000 requests at 100+ RPS, and enterprise options including zero-data-retention and on-premises deployment.

## Production gates still open

- Expand the exact-product benchmark beyond four products before selecting a production search provider on coverage, accuracy, latency, and cost.
- Measure German household-product coverage and correction burden on development data, then reserve held-out products and receipts for acceptance.
- Extend the effective-value policy when ingredient, market, or package facts become operational inputs. Nutrition and shelf-life conflicts are now guarded in pantry, statistics, and preparation evidence.
- Define source validation and third-party content retention rules before persisting Keenable-discovered page facts at scale.
- Resolve the Open Food Facts ODbL persistence and mixed-database design as a production integration gate.

## Sources checked for this checkpoint

- [Open Food Facts API documentation](https://openfoodfacts.github.io/openfoodfacts-server/api/)
- [USDA FoodData Central API guide](https://fdc.nal.usda.gov/api-guide/)
- [Keenable documentation](https://docs.keenable.ai/)
- [Keenable terms](https://keenable.ai/terms)
- [Keenable pricing](https://keenable.ai/pricing)
