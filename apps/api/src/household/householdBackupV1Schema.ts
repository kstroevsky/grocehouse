// Format-v1 is immutable. Add a new format and migration adapter for breaking schema changes.
export const HOUSEHOLD_BACKUP_V1_TABLE_SCHEMAS = {
  "households": {
    columns: ["id","display_name","created_at"],
    primaryKey: ["id"],
  },
  "members": {
    columns: ["id","display_name","created_at"],
    primaryKey: ["id"],
  },
  "household_memberships": {
    columns: ["household_id","member_id","joined_at"],
    primaryKey: ["household_id","member_id"],
  },
  "products": {
    columns: ["id","kind","display_name","barcode","current_metadata","created_at","owner_household_id"],
    primaryKey: ["id"],
  },
  "enrichment_fields": {
    columns: ["id","product_id","field_name","value_json","provider","provider_record_id","fetched_at","confidence","user_override"],
    primaryKey: ["id"],
  },
  "receipt_sources": {
    columns: ["id","kind","original_name","sha256","retention_state","created_at","household_id","media_storage_key","media_content_type","media_size_bytes"],
    primaryKey: ["id"],
  },
  "receipt_drafts": {
    columns: ["id","source_id","store_name","purchased_at","currency","printed_total_minor","parser_provider","parser_version","review_revision","status","product_match_revision","product_matches_reviewed_revision","duplicate_review_state","duplicate_match_draft_id","duplicate_match_reason","household_id"],
    primaryKey: ["id"],
  },
  "receipt_line_candidates": {
    columns: ["id","draft_id","sequence","raw_text","role","paid_minor","currency","acquisition_quantity","acquisition_unit","package_quantity","package_unit","explicit_count","product_id","price_basis_json","confidence","source_region","product_resolution","confirmation_state","confirmed_operation_id"],
    primaryKey: ["id"],
  },
  "operation_intents": {
    columns: ["id","kind","payload_hash","state","result_json","original_event_at","created_at","updated_at","household_id","client_operation_id"],
    primaryKey: ["id"],
  },
  "purchases": {
    columns: ["id","operation_id","receipt_draft_id","store_name","purchased_at","currency","printed_total_minor","created_at","household_id"],
    primaryKey: ["id"],
  },
  "purchase_lines": {
    columns: ["id","purchase_id","source_candidate_id","sequence","raw_text","role","paid_minor","currency","product_id","acquisition_quantity","acquisition_unit","package_quantity","package_unit","price_basis_json"],
    primaryKey: ["id"],
  },
  "price_observations": {
    columns: ["id","purchase_line_id","product_id","store_name","observed_at","paid_minor","currency","basis_json","source_kind","household_id"],
    primaryKey: ["id"],
  },
  "stock_lots": {
    columns: ["id","product_id","purchase_line_id","acquired_quantity","remaining_quantity","normalized_unit","location","created_at","household_id"],
    primaryKey: ["id"],
  },
  "stock_movements": {
    columns: ["id","operation_id","kind","lot_id","purchase_line_id","quantity","normalized_unit","occurred_at","reverses_movement_id","metadata","household_id"],
    primaryKey: ["id"],
  },
  "product_aliases": {
    columns: ["id","household_scope","store_name","raw_label","product_id","confirmed_at","rejected_product_ids","normalized_store_name","normalized_label","package_signature","package_quantity","package_unit","household_id"],
    primaryKey: ["id"],
  },
  "product_alias_rejections": {
    columns: ["id","household_scope","store_name","normalized_store_name","raw_label","normalized_label","product_id","rejected_at","package_signature","package_quantity","package_unit","source_draft_id","source_line_id","household_id"],
    primaryKey: ["id"],
  },
  "matching_session_metrics": {
    columns: ["receipt_draft_id","retailer_scope","eligible_stock_line_count","repeat_alias_eligible_count","repeat_alias_hit_count","wrong_preselection_count","correction_count","barcode_scan_count","external_search_count","manual_query_chars","review_started_at","review_completed_at","review_duration_ms","created_at","automatic_preselection_count","household_id"],
    primaryKey: ["receipt_draft_id"],
  },
  "receipt_import_identities": {
    columns: ["draft_id","source_sha256","fiscal_identity_key","retailer_identity_key","content_fingerprint","created_at","household_id"],
    primaryKey: ["draft_id"],
  },
  "receipt_intakes": {
    columns: ["id","household_id","client_intake_id","source_id","draft_id","created_by_member_id","state","attempt_count","last_error","processing_owner","processing_started_at","created_at","updated_at","completed_at"],
    primaryKey: ["id"],
  },
  "receipt_extraction_attempts": {
    columns: ["id","household_id","intake_id","attempt_number","triggered_by_member_id","state","provider","provider_model","parser_version","result_json","error_text","started_at","completed_at","integrity_checks_json"],
    primaryKey: ["id"],
  },
  "receipt_recovery_photos": {
    columns: ["id","household_id","receipt_draft_id","client_photo_id","media_storage_key","original_name","content_type","size_bytes","sha256","created_by_member_id","created_at"],
    primaryKey: ["id"],
  },
  "receipt_recovery_candidates": {
    columns: ["id","recovery_photo_id","client_candidate_id","provider","provider_version","label","brand","barcode","pack_quantity","pack_unit","product_id","source_region","confidence","payload_hash","state","created_at"],
    primaryKey: ["id"],
  },
  "receipt_recovery_assignments": {
    columns: ["id","client_assignment_id","recovery_candidate_id","receipt_line_id","product_id","payload_hash","state","confirmed_by_member_id","confirmed_at","superseded_at"],
    primaryKey: ["id"],
  },
  "product_conversion_edges": {
    columns: ["household_id","product_id","id","from_unit","to_unit","factor","status","provenance_kind","provenance_reference","provenance_note","created_at","updated_at"],
    primaryKey: ["household_id","product_id","id"],
  },
  "product_unit_preferences": {
    columns: ["household_id","product_id","preferred_use_unit","preferred_shopping_unit","updated_at"],
    primaryKey: ["household_id","product_id"],
  },
  "stocktake_sessions": {
    columns: ["id","household_id","client_session_id","location_scope","state","created_by_member_id","created_at","updated_at","applied_by_member_id","applied_at","apply_operation_id"],
    primaryKey: ["id"],
  },
  "stocktake_items": {
    columns: ["id","session_id","lot_id","product_id","expected_quantity","normalized_unit","location","state","counted_quantity","reviewed_by_member_id","reviewed_at"],
    primaryKey: ["id"],
  },
  "stock_lot_events": {
    columns: ["id","household_id","lot_id","operation_id","kind","occurred_at","created_by_member_id","metadata","created_at"],
    primaryKey: ["id"],
  },
  "stock_lot_evidence": {
    columns: ["id","household_id","lot_id","operation_id","kind","source_kind","value_json","observed_at","recorded_by_member_id","created_at"],
    primaryKey: ["id"],
  },
  "recipe_versions": {
    columns: ["household_id","id","version","name","servings","created_at"],
    primaryKey: ["household_id","id","version"],
  },
  "recipe_ingredients": {
    columns: ["household_id","recipe_id","recipe_version","id","position","kind","product_id","quantity","unit","subrecipe_id","subrecipe_version","subrecipe_servings"],
    primaryKey: ["household_id","recipe_id","recipe_version","id"],
  },
  "recipe_substitutions": {
    columns: ["household_id","recipe_id","recipe_version","ingredient_id","id","position","product_id","quantity","unit","status","provenance_kind","provenance_reference","provenance_note"],
    primaryKey: ["household_id","recipe_id","recipe_version","ingredient_id","id"],
  },
  "recipe_preparations": {
    columns: ["id","household_id","operation_id","recipe_id","recipe_version","servings","status","overrides_json","output_product_id","output_lot_id","output_movement_id","output_quantity","output_unit","prepared_at","prepared_by_member_id","created_at"],
    primaryKey: ["id"],
  },
  "recipe_preparation_inputs": {
    columns: ["preparation_id","position","ingredient_path","lot_id","movement_id","expected_remaining","quantity","unit","converted_quantity","converted_unit","conversion_status","conversion_path"],
    primaryKey: ["preparation_id","position"],
  },
  "recipe_preparation_evidence": {
    columns: ["preparation_id","cost_status","cost_known_minor","cost_total_minor","cost_currency","cost_json","nutrition_status","nutrition_json","created_at"],
    primaryKey: ["preparation_id"],
  },
  "recipe_meals": {
    columns: ["id","household_id","operation_id","preparation_id","lot_id","movement_id","quantity","unit","eaten_at","member_id","recorded_by_member_id","reversal_movement_id","created_at"],
    primaryKey: ["id"],
  },
  "recipe_preparation_closures": {
    columns: ["id","household_id","operation_id","preparation_id","lot_id","movement_id","discarded_quantity","unit","closed_at","closed_by_member_id","reversal_movement_id","created_at"],
    primaryKey: ["id"],
  },
  "shopping_intents": {
    columns: ["id","household_id","create_operation_id","product_id","origin_kind","origin_json","quantity","unit","quantity_status","state","resolution","created_by_member_id","resolved_by_member_id","resolve_operation_id","created_at","updated_at","resolved_at","source_movement_id"],
    primaryKey: ["id"],
  },
  "shopping_minimum_rules": {
    columns: ["household_id","product_id","minimum_quantity","unit","target_quantity","created_by_member_id","updated_by_member_id","updated_operation_id","created_at","updated_at"],
    primaryKey: ["household_id","product_id"],
  },
} as const;

export type HouseholdBackupTable = keyof typeof HOUSEHOLD_BACKUP_V1_TABLE_SCHEMAS;
export const HOUSEHOLD_BACKUP_TABLES = Object.freeze(Object.keys(HOUSEHOLD_BACKUP_V1_TABLE_SCHEMAS)) as readonly HouseholdBackupTable[];
