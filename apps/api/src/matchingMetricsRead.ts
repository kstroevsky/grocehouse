import type { DatabaseSession } from "./db/client.js";

interface MatchingMetricsRow extends Record<string, unknown> {
  cohort: string;
  sessions: number | string;
  eligible_stock_lines: number | string;
  repeat_alias_eligible: number | string;
  repeat_alias_hits: number | string;
  automatic_preselections: number | string;
  wrong_preselections: number | string;
  corrections: number | string;
  barcode_scans: number | string;
  external_searches: number | string;
  manual_query_chars: number | string;
  completed_reviews: number | string;
  average_review_duration_ms: number | string | null;
}

function summarizeMatchingMetrics(row: MatchingMetricsRow | undefined) {
  const eligible = Number(row?.repeat_alias_eligible ?? 0);
  const automaticPreselections = Number(row?.automatic_preselections ?? 0);
  const wrongPreselections = Number(row?.wrong_preselections ?? 0);
  return {
    sessions: Number(row?.sessions ?? 0),
    eligibleStockLines: Number(row?.eligible_stock_lines ?? 0),
    repeatAliasEligible: eligible,
    repeatAliasHits: Number(row?.repeat_alias_hits ?? 0),
    repeatAliasHitRate: eligible > 0 ? Number(row?.repeat_alias_hits ?? 0) / eligible : null,
    automaticPreselections,
    wrongPreselections,
    falsePreselectionRate: automaticPreselections > 0 ? wrongPreselections / automaticPreselections : null,
    corrections: Number(row?.corrections ?? 0),
    barcodeScans: Number(row?.barcode_scans ?? 0),
    externalSearches: Number(row?.external_searches ?? 0),
    manualQueryCharacters: Number(row?.manual_query_chars ?? 0),
    completedReviews: Number(row?.completed_reviews ?? 0),
    averageReviewDurationMs: row?.average_review_duration_ms === null || row?.average_review_duration_ms === undefined
      ? null
      : Number(row.average_review_duration_ms),
  };
}

export async function matchingMetricsSummary(db: DatabaseSession, householdId: string) {
  const result = await db.query<MatchingMetricsRow>(
    `WITH ranked AS (
       SELECT metrics.*,
              row_number() OVER (
                PARTITION BY retailer_scope
                ORDER BY created_at, receipt_draft_id
              ) AS retailer_visit_index
         FROM matching_session_metrics metrics
        WHERE household_id=$1
     ), cohort_rows AS (
       SELECT 'all'::text AS cohort, ranked.* FROM ranked
       UNION ALL
       SELECT CASE WHEN retailer_visit_index=1 THEN 'first' ELSE 'repeat' END AS cohort, ranked.* FROM ranked
     )
     SELECT cohort,
            count(*)::int AS sessions,
            coalesce(sum(eligible_stock_line_count),0)::int AS eligible_stock_lines,
            coalesce(sum(repeat_alias_eligible_count),0)::int AS repeat_alias_eligible,
            coalesce(sum(repeat_alias_hit_count),0)::int AS repeat_alias_hits,
            coalesce(sum(automatic_preselection_count),0)::int AS automatic_preselections,
            coalesce(sum(wrong_preselection_count),0)::int AS wrong_preselections,
            coalesce(sum(correction_count),0)::int AS corrections,
            coalesce(sum(barcode_scan_count),0)::int AS barcode_scans,
            coalesce(sum(external_search_count),0)::int AS external_searches,
            coalesce(sum(manual_query_chars),0)::int AS manual_query_chars,
            count(review_completed_at)::int AS completed_reviews,
            avg(review_duration_ms) FILTER (WHERE review_duration_ms IS NOT NULL) AS average_review_duration_ms
       FROM cohort_rows
      GROUP BY cohort`,
    [householdId],
  );
  const rows = new Map(result.rows.map((row) => [row.cohort, row]));
  const overall = summarizeMatchingMetrics(rows.get("all"));
  return {
    ...overall,
    retailerCohorts: {
      first: summarizeMatchingMetrics(rows.get("first")),
      repeat: summarizeMatchingMetrics(rows.get("repeat")),
    },
  };
}
