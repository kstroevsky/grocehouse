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
  line_amount_edits: number | string;
  printed_total_edits: number | string;
  confirmation_actions: number | string;
  partial_confirmation_actions: number | string;
  final_confirmation_actions: number | string;
  recovery_photos: number | string;
  barcode_scans: number | string;
  external_searches: number | string;
  tracked_interventions: number | string;
  median_tracked_interventions_per_receipt: number | string | null;
  review_control_presses: number | string;
  median_review_control_presses_per_receipt: number | string | null;
  review_text_entry_chars: number | string;
  manual_query_chars: number | string;
  completed_reviews: number | string;
  average_review_duration_ms: number | string | null;
  average_intake_to_review_ready_ms: number | string | null;
  average_intake_to_confirmation_ms: number | string | null;
}

interface ReceiptRetryMetricsRow extends Record<string, unknown> {
  retry_actions: number | string;
  queued_retry_actions: number | string;
  recovery_photo_detection_retry_actions: number | string;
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
    lineAmountEdits: Number(row?.line_amount_edits ?? 0),
    printedTotalEdits: Number(row?.printed_total_edits ?? 0),
    confirmationActions: Number(row?.confirmation_actions ?? 0),
    partialConfirmationActions: Number(row?.partial_confirmation_actions ?? 0),
    finalConfirmationActions: Number(row?.final_confirmation_actions ?? 0),
    recoveryPhotos: Number(row?.recovery_photos ?? 0),
    barcodeScans: Number(row?.barcode_scans ?? 0),
    externalSearches: Number(row?.external_searches ?? 0),
    trackedInterventions: Number(row?.tracked_interventions ?? 0),
    medianTrackedInterventionsPerReceipt:
      row?.median_tracked_interventions_per_receipt === null
      || row?.median_tracked_interventions_per_receipt === undefined
        ? null
        : Number(row.median_tracked_interventions_per_receipt),
    reviewControlPresses: Number(row?.review_control_presses ?? 0),
    medianReviewControlPressesPerReceipt:
      row?.median_review_control_presses_per_receipt === null
      || row?.median_review_control_presses_per_receipt === undefined
        ? null
        : Number(row.median_review_control_presses_per_receipt),
    reviewTextEntryCharacters: Number(row?.review_text_entry_chars ?? 0),
    manualQueryCharacters: Number(row?.manual_query_chars ?? 0),
    completedReviews: Number(row?.completed_reviews ?? 0),
    averageReviewDurationMs: row?.average_review_duration_ms === null || row?.average_review_duration_ms === undefined
      ? null
      : Number(row.average_review_duration_ms),
    averageIntakeToReviewReadyMs:
      row?.average_intake_to_review_ready_ms === null || row?.average_intake_to_review_ready_ms === undefined
        ? null
        : Number(row.average_intake_to_review_ready_ms),
    averageIntakeToConfirmationMs:
      row?.average_intake_to_confirmation_ms === null || row?.average_intake_to_confirmation_ms === undefined
        ? null
        : Number(row.average_intake_to_confirmation_ms),
  };
}

export async function matchingMetricsSummary(db: DatabaseSession, householdId: string) {
  const result = await db.query<MatchingMetricsRow>(
    `WITH receipt_actions AS (
       SELECT CASE
                WHEN kind IN ('confirm_purchase','receipt_retry_action','receipt_review_control_press') THEN result_json->>'receiptDraftId'
                ELSE result_json->'draft'->>'id'
              END AS receipt_draft_id,
              kind,
              result_json
         FROM operation_intents
        WHERE household_id=$1
          AND state='committed'
          AND kind IN (
            'receipt_duplicate_review',
            'receipt_price_check',
            'receipt_line_amount',
            'receipt_line_quantity',
            'receipt_printed_total',
            'receipt_product_resolution',
            'receipt_external_product_choose',
            'receipt_recovery_assignment',
            'receipt_recovery_rejection',
            'confirm_purchase',
            'receipt_retry_action',
            'receipt_review_control_press'
          )
     ), action_counts AS (
       SELECT receipt_draft_id,
              count(*) FILTER (WHERE kind='receipt_line_amount')::int AS line_amount_edits,
              count(*) FILTER (WHERE kind='receipt_printed_total')::int AS printed_total_edits,
              count(*) FILTER (WHERE kind='confirm_purchase')::int AS confirmation_actions,
              count(*) FILTER (
                WHERE kind='confirm_purchase' AND result_json->>'fullyConfirmed'='false'
              )::int AS partial_confirmation_actions,
              count(*) FILTER (
                WHERE kind='confirm_purchase' AND result_json->>'fullyConfirmed' IS DISTINCT FROM 'false'
              )::int AS final_confirmation_actions,
              count(*) FILTER (WHERE kind='receipt_review_control_press')::int AS review_control_presses,
              coalesce(sum(
                CASE
                  WHEN kind IN ('receipt_line_amount','receipt_printed_total')
                    THEN coalesce((result_json->>'textEntryCharacters')::int,0)
                  ELSE 0
                END
              ),0)::int AS review_text_entry_chars,
              count(*) FILTER (
                WHERE kind IN (
                  'receipt_duplicate_review',
                  'receipt_price_check',
                  'receipt_line_amount',
                  'receipt_line_quantity',
                  'receipt_printed_total',
                  'receipt_product_resolution',
                  'receipt_external_product_choose',
                  'receipt_recovery_assignment',
                  'receipt_recovery_rejection',
                  'confirm_purchase'
                )
                OR (kind='receipt_retry_action' AND result_json->>'action'='recovery_photo_detection')
              )::int AS operation_interventions
         FROM receipt_actions
        WHERE receipt_draft_id IS NOT NULL
        GROUP BY receipt_draft_id
     ), recovery_photos AS (
       SELECT receipt_draft_id, count(*)::int AS recovery_photos
         FROM receipt_recovery_photos
        WHERE household_id=$1
        GROUP BY receipt_draft_id
     ), ranked AS (
       SELECT metrics.*,
              coalesce(action_counts.line_amount_edits,0)::int AS line_amount_edits,
              coalesce(action_counts.printed_total_edits,0)::int AS printed_total_edits,
              coalesce(action_counts.confirmation_actions,0)::int AS confirmation_actions,
              coalesce(action_counts.partial_confirmation_actions,0)::int AS partial_confirmation_actions,
              coalesce(action_counts.final_confirmation_actions,0)::int AS final_confirmation_actions,
              coalesce(action_counts.review_control_presses,0)::int AS review_control_presses,
              coalesce(action_counts.review_text_entry_chars,0)::int AS review_text_entry_chars,
              coalesce(recovery_photos.recovery_photos,0)::int AS recovery_photos,
              (
                coalesce(action_counts.operation_interventions,0)
                + coalesce(recovery_photos.recovery_photos,0)
                + metrics.barcode_scan_count
                + metrics.external_search_count
              )::int AS tracked_interventions,
              CASE
                WHEN intake.completed_at IS NULL THEN NULL
                ELSE extract(epoch FROM (intake.completed_at - intake.created_at)) * 1000
              END AS intake_to_review_ready_ms,
              CASE
                WHEN intake.created_at IS NULL OR metrics.review_completed_at IS NULL THEN NULL
                ELSE extract(epoch FROM (metrics.review_completed_at - intake.created_at)) * 1000
              END AS intake_to_confirmation_ms,
              row_number() OVER (
                PARTITION BY retailer_scope
                ORDER BY metrics.created_at, metrics.receipt_draft_id
              ) AS retailer_visit_index
         FROM matching_session_metrics metrics
         LEFT JOIN action_counts ON action_counts.receipt_draft_id=metrics.receipt_draft_id
         LEFT JOIN recovery_photos ON recovery_photos.receipt_draft_id=metrics.receipt_draft_id
         LEFT JOIN receipt_intakes intake
           ON intake.household_id=metrics.household_id
          AND intake.draft_id=metrics.receipt_draft_id
          AND intake.state='completed'
        WHERE metrics.household_id=$1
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
            coalesce(sum(line_amount_edits),0)::int AS line_amount_edits,
            coalesce(sum(printed_total_edits),0)::int AS printed_total_edits,
            coalesce(sum(confirmation_actions),0)::int AS confirmation_actions,
            coalesce(sum(partial_confirmation_actions),0)::int AS partial_confirmation_actions,
            coalesce(sum(final_confirmation_actions),0)::int AS final_confirmation_actions,
            coalesce(sum(recovery_photos),0)::int AS recovery_photos,
            coalesce(sum(barcode_scan_count),0)::int AS barcode_scans,
            coalesce(sum(external_search_count),0)::int AS external_searches,
            coalesce(sum(tracked_interventions),0)::int AS tracked_interventions,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY tracked_interventions) AS median_tracked_interventions_per_receipt,
            coalesce(sum(review_control_presses),0)::int AS review_control_presses,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY review_control_presses) AS median_review_control_presses_per_receipt,
            coalesce(sum(review_text_entry_chars),0)::int AS review_text_entry_chars,
            coalesce(sum(manual_query_chars),0)::int AS manual_query_chars,
            count(review_completed_at)::int AS completed_reviews,
            avg(review_duration_ms) FILTER (WHERE review_duration_ms IS NOT NULL) AS average_review_duration_ms,
            avg(intake_to_review_ready_ms) FILTER (WHERE intake_to_review_ready_ms IS NOT NULL) AS average_intake_to_review_ready_ms,
            avg(intake_to_confirmation_ms) FILTER (WHERE intake_to_confirmation_ms IS NOT NULL) AS average_intake_to_confirmation_ms
       FROM cohort_rows
      GROUP BY cohort`,
    [householdId],
  );
  const retryResult = await db.query<ReceiptRetryMetricsRow>(
    `SELECT count(*)::int AS retry_actions,
            count(*) FILTER (WHERE result_json->>'action'='queued_changes')::int AS queued_retry_actions,
            count(*) FILTER (WHERE result_json->>'action'='recovery_photo_detection')::int AS recovery_photo_detection_retry_actions
       FROM operation_intents
      WHERE household_id=$1
        AND state='committed'
        AND kind='receipt_retry_action'`,
    [householdId],
  );
  const rows = new Map(result.rows.map((row) => [row.cohort, row]));
  const overall = summarizeMatchingMetrics(rows.get("all"));
  const retryMetrics = retryResult.rows[0];
  return {
    ...overall,
    retryActions: Number(retryMetrics?.retry_actions ?? 0),
    queuedReceiptRetryActions: Number(retryMetrics?.queued_retry_actions ?? 0),
    recoveryPhotoDetectionRetryActions: Number(retryMetrics?.recovery_photo_detection_retry_actions ?? 0),
    retailerCohorts: {
      first: summarizeMatchingMetrics(rows.get("first")),
      repeat: summarizeMatchingMetrics(rows.get("repeat")),
    },
  };
}
