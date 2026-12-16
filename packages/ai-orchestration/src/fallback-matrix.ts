/**
 * @file fallback-matrix.ts
 * @description Fallback decision matrix for provider errors.
 *
 * Two rules live here:
 *
 *   - `shouldFallback(category)` — the LEGACY category-only matrix. It
 *     predates G1 and is retained for callers that classify by category
 *     alone. The DraftOrchestrator no longer uses it for a configured
 *     fallback chain, because every category it allows (NETWORK_FAILURE,
 *     TIMEOUT, HTTP_408, HTTP_429, HTTP_5XX) is ambiguous after dispatch:
 *     the provider may already have executed and billed the request.
 *
 *   - `shouldFallbackForError(error)` — the G1 rule the orchestrator
 *     uses. A second provider may be dispatched only when the first
 *     dispatch is PROVEN not to have executed, i.e. its dispatch phase
 *     is `not_dispatched` or `rejected_before_execution`. An
 *     `ambiguous_after_dispatch` error prohibits fallback regardless of
 *     category: the attempt is submission_uncertain, automation stops,
 *     and a fresh dispatch requires fresh authorization (see
 *     AGENT4-G1-REMEDIATION.md §5.3).
 */

import type { ProviderError, ProviderErrorCategory } from '@tugpt/ai-providers';
import type { FallbackDecision } from './types';

/**
 * Determine whether a provider error category is eligible for fallback.
 *
 * LEGACY category-only rule. Prefer `shouldFallbackForError` wherever a
 * ProviderError (with its dispatch phase) is available.
 *
 * Fallback ALLOWED:
 *   NETWORK_FAILURE, TIMEOUT, HTTP_408, HTTP_429, HTTP_5XX
 *
 * Fallback PROHIBITED:
 *   HTTP_400, HTTP_401, HTTP_403, HTTP_404, HTTP_422,
 *   INVALID_CONFIGURATION, INVALID_REQUEST, MALFORMED_PROVIDER_RESPONSE,
 *   EMPTY_OUTPUT, OUTPUT_TOO_LONG, UNKNOWN_FAILURE
 */
export function shouldFallback(category: ProviderErrorCategory): FallbackDecision {
  switch (category) {
    case 'NETWORK_FAILURE':
    case 'TIMEOUT':
    case 'HTTP_408':
    case 'HTTP_429':
    case 'HTTP_5XX':
      return 'FALLBACK_ALLOWED';
    default:
      return 'FALLBACK_PROHIBITED';
  }
}

/**
 * G1 fallback rule: fallback is allowed only when the failed dispatch
 * provably did not execute (dispatch phase `not_dispatched` or
 * `rejected_before_execution`). Ambiguous outcomes never fall back.
 */
export function shouldFallbackForError(error: ProviderError): FallbackDecision {
  return error.dispatchPhase === 'ambiguous_after_dispatch'
    ? 'FALLBACK_PROHIBITED'
    : 'FALLBACK_ALLOWED';
}
