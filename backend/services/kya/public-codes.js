// backend/services/kya/public-codes.js — the codes an open route may show, defined once: KYA's own. A database, driver or Node
// code (23505, ECONNREFUSED, TypeError) describes the infrastructure, so it is `dependency_error` there and only in the log.
// A new code that is raised but not listed here fails a test (api.test.js).
import { isKnownCode } from '../../agents/core/agent-identity/reason-codes.js';

/** Why a component is off: a plain reason, or one that carries a cause as `<reason>:<code>`. */
const REASONS = Object.freeze([
  'hash_key_missing', 'hash_key_invalid', 'migration_030_missing', 'core_off', 'disabled_by_env', 'kafka_unavailable', 'stopped', 'not_started', 'kya_unavailable',
  'db_probe_failed', 'start_failed', 'config_invalid', 'migration_031_missing', 'verification_off', 'monitor_off', 'migration_032_missing',
  'graph_backend_not_neo4j', 'graph_module_unavailable', 'migration_033_missing', 'liability_off', 'dispute_reader_missing'
]);
export const KYA_CODES = Object.freeze([
  ...REASONS, 'origin', 'dependency_error',
  // boot and composition
  'ingress_config_invalid', 'services_module_invalid', 'kyb_data_not_synthetic', 'rate_limits_invalid', 'kya_boot_timeout', 'stop_timeout', 'rollup_timeout',
  // stores and waits
  'kya_store_timeout', 'kya_log_timeout', 'kya_timeout_invalid', 'kya_table_unknown', 'kya_query_invalid', 'kya_row_value_invalid', 'field_invalid', 'kya_row_id_missing', 'kya_row_missing', 'kya_row_run_tags_missing',
  // Redis
  'claim_invalid', 'redis_unavailable', 'redis_timeout', 'redis_unexpected_reply', 'redis_error', 'rate_hit_invalid',
  // applications
  'application_rate_limited', 'applications_full', 'pending_cap_invalid', 'pending_count_unavailable',
  // verifier and mandates
  'route_unknown', 'clock_invalid', 'verdict_incomplete', 'action_result_invalid', 'recheck_invalid', 'request_id_invalid', 'id_seed_invalid', 'id_prefix_invalid',
  'reason_code_unknown', 'codes_not_array', 'component_value_invalid', 'hash_kind_unknown', 'hash_value_invalid', 'principal_invalid', 'reason_invalid',
  // action selection and executor
  'kya_actions_config_invalid', 'verification_invalid', 'operator_failures_invalid', 'decide_input_invalid', 'policy_unknown', 'decide_timeout', 'action_write_pending',
  // verification and settlement
  'reservation_missing', 'verification_timeout', 'verification_pending', 'settlement_timeout', 'publish_timeout', 'announce_timeout',
  // page scan and hijack signals
  'scan_unavailable', 'scan_result_invalid', 'hijack_config_invalid',
  // page classifier (the safety lab's own codes and those of its client)
  'no_model', 'model_mismatch', 'model_unavailable', 'page_score_busy', 'page_score_timeout', 'admission_refused', 'invalid_input', 'added_token_in_data', 'too_many_tokens', 'non_finite', 'shutting_down', 'unreachable', 'invalid_response', 'circuit_open',
  // behaviour and reputation
  'purchase_invalid', 'observer_timeout', 'observer_overloaded', 'observer_expired', 'behaviour_rows_pending', 'counters_unavailable', 'counter_capped', 'facts_unavailable', 'principal_missing', 'event_out_of_time', 'stream_catching_up', 'waiting_for_traffic', 'observer_stuck', 'skipped_no_budget', 'run_before_k3',
  'counts_invalid', 'facts_invalid', 'overloaded', 'timeout', 'ts_invalid', 'behaviour_config_invalid', 'reputation_config_invalid', 'reputation_code_unknown',
  // the model
  'triton_url_missing', 'triton_url_invalid', 'model_meta_missing', 'model_meta_unreadable', 'model_meta_invalid', 'model_onnx_unreadable', 'model_sha_mismatch', 'model_error', 'no_time_left', 'features_incomplete', 'model_places_taken', 'request_abandoned', 'bad_input', 'bad_output', 'breaker_open', 'network',
  // farms and their graph
  'farm_config_invalid', 'graph_row_invalid', 'graph_delete_incomplete', 'graph_nodes_left', 'neo4j_unavailable', 'neo4j_timeout', 'neo4j_error',
  // reserve postings
  'posting_invalid', 'posting_conflict', 'reserve_unreadable', 'managed_type', 'entry_id_invalid',
  // liability cases
  'liability_not_found', 'version_conflict', 'reviewer_required', 'invalid_reason', 'invalid_party', 'not_proposed', 'operator_unknown', 'dispute_not_found', 'proposal_changed', 'override_reason_required', 'second_reviewer_required',
  'not_recoverable', 'simulated_mismatch', 'no_settled_loss', 'inputs_changed', 'reserve_insufficient', 'recovery_amount_changed', 'recovery_posting_unexpected', 'earlier_recovery_posted', 'recovery_posting_missing', 'recovery_half_posted', 'reversal_half_posted', 'recovery_basis_gone', 'reserve_negative', 'reserve_key_mismatch', 'liability_review_invalid',
  'not_reversible', 'not_reopenable', 'recovery_in_progress', 'amount_invalid', 'deposit_ref_invalid', 'operator_not_active', 'liability_sweep_pending', 'hasher_missing',
  // events
  'event_invalid', 'event_key_unknown', 'event_identity_invalid', 'registry_event_type_unknown',
  // API
  'kya_error', 'overview_unavailable', 'overview_timeout', 'operator_not_found', 'verification_not_found'
]);
const KNOWN = new Set(KYA_CODES);

/** A failure code: ours (also a reason code of the verdict catalogue), or `dependency_error`. */
export const publicCode = (code) => (typeof code === 'string' && (KNOWN.has(code) || isKnownCode(code)) ? code : 'dependency_error');

/** An off reason: KYA's part of it, with the cause only when that is KYA's own too (`config_invalid:origin`). */
export function publicReason(reason) {
  if (typeof reason !== 'string') return 'dependency_error';
  const at = reason.indexOf(':');
  const head = publicCode(at < 0 ? reason : reason.slice(0, at));
  const cause = at < 0 ? '' : reason.slice(at + 1);
  return head !== 'dependency_error' && KNOWN.has(cause) ? `${head}:${cause}` : head;
}
