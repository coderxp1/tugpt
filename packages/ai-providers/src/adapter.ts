/**
 * @file adapter.ts
 * @description Unified AI Provider Adapter Contract for TuGPT.
 *
 * STATUS: Provisional (see docs/adr/ADR-006-provider-adapter-architecture.md).
 * This interface currently exposes only `generateCompletion` and covers
 * synchronous chat completion alone. It intentionally does NOT yet define
 * streaming, structured output, tool calls, embeddings, image/video
 * generation, speech-to-text/text-to-speech, cancellation, retry policy, or
 * usage/cost reporting. Those capabilities require a dedicated
 * capability-based architecture review before this contract is expanded.
 *
 * Do not describe this contract as frozen or final. Any expansion should be
 * tracked against ADR-006 and requires that review, not an ad-hoc addition.
 */

import type { ProviderError } from './errors';

export interface ChatMessage {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string;
}

/**
 * G1 dispatch lifecycle hook (AGENT4-G1-REMEDIATION.md §5.2-5.3).
 *
 * A durable, attempt-aware caller (the draft worker, via the parent
 * execution-attempt RPCs) supplies this hook so that EVERY provider
 * dispatch is claimed durably before the HTTP call and closed with its
 * proven outcome afterwards. Adapters that support the hook invoke it
 * exactly once per dispatch:
 *
 *   1. `claim(info)` is awaited BEFORE the HTTP call. It creates/replays
 *      the child execution attempt for this one dispatch (provider +
 *      model) and claims it. If it resolves with `claimed: false`, or
 *      throws, the adapter MUST NOT dispatch.
 *   2. Exactly one closing callback follows:
 *      - `succeeded(context, response)` — the provider returned a result;
 *        `response.id` is the provider reference.
 *      - `rejected(context, error)` — only when
 *        `error.dispatchPhase === 'rejected_before_execution'`, i.e. the
 *        provider proved this dispatch did not execute. This is the only
 *        closing outcome after which automation (rotation, fallback, a
 *        pre-dispatch successor) may dispatch again, as a NEW attempt.
 *      - `uncertain(context, error)` — for
 *        `ambiguous_after_dispatch` errors. Automation must stop; the
 *        attempt becomes submission_uncertain and is never retried.
 *
 * `rejected`/`uncertain` callback failures never mask the provider
 * error: adapters swallow them and rethrow the provider error.
 * `succeeded` callback failures propagate as-is (they are the caller's
 * own durable-recording failure, distinct from a provider failure).
 */
export interface DispatchAttemptInfo {
  readonly provider: string;
  /** The model this one dispatch will use, when the adapter knows it. */
  readonly model?: string;
  /** The caller's outer execution attempt, when one exists. */
  readonly parentExecutionAttemptId?: string;
  /** The caller's outer idempotency key, when one exists. */
  readonly parentIdempotencyKey?: string;
}

/** What `claim` hands back: the durable identity of this one dispatch. */
export interface DispatchAttemptContext extends DispatchAttemptInfo {
  /** Durable execution-attempt ID for THIS dispatch (child attempt). */
  readonly executionAttemptId?: string;
  /** Deterministic idempotency key for THIS dispatch. */
  readonly idempotencyKey?: string;
  /**
   * Set to `false` by the hook to refuse the dispatch (e.g. the durable
   * claim was lost to a concurrent caller). Any other value, including
   * undefined, means the claim was granted.
   */
  readonly claimed?: boolean;
}

export interface DispatchAttemptLifecycle {
  claim(info: DispatchAttemptInfo): Promise<DispatchAttemptContext>;
  rejected(context: DispatchAttemptContext, error: ProviderError): Promise<void>;
  uncertain(context: DispatchAttemptContext, error: ProviderError): Promise<void>;
  succeeded(context: DispatchAttemptContext, response: CompletionResponse): Promise<void>;
}

export interface CompletionOptions {
  readonly model?: string;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly organizationId?: string;
  readonly requestId?: string;
  /**
   * G1: durable execution-attempt ID for this call, when the caller has
   * one. For a multi-dispatch adapter (Langdock rotation) this is the
   * PARENT attempt; each model dispatch claims its own child attempt
   * through `onDispatchAttempt` and receives its own ID/key.
   */
  readonly executionAttemptId?: string;
  /**
   * G1: deterministic idempotency key for this call. Sent to the provider
   * only where a verified provider contract honors it (none is verified
   * for Langdock chat completions today; the durable claim is the
   * protection — see §5.2 point 4 of the G1 remediation).
   */
  readonly idempotencyKey?: string;
  /**
   * G1: durable dispatch lifecycle hook, invoked per dispatch by
   * adapters that support it (LangdockAdapter, RotatingLangdockAdapter).
   * See DispatchAttemptLifecycle. When absent, the call is legacy /
   * untracked: rotation may still rotate internally, but no durable
   * per-dispatch attempt exists, so G1 callers must not treat the call
   * as attempt-aware.
   */
  readonly onDispatchAttempt?: DispatchAttemptLifecycle;
  /**
   * Optional AbortSignal for cancellation. When the signal aborts, the
   * underlying fetch() call is terminated and the adapter throws a
   * ProviderError with category 'TIMEOUT'. This is a real abort, not a
   * Promise.race() wrapper — the HTTP request is genuinely cancelled.
   */
  readonly signal?: AbortSignal;
}

export interface CompletionResponse {
  readonly id: string;
  readonly provider: string;
  readonly model: string;
  readonly text: string;
  readonly usage: {
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly totalTokens: number;
  };
  readonly latencyMs: number;
}

export interface AIProviderAdapter {
  readonly providerName: string;
  
  /**
   * Generates a text completion based on standard ChatMessages.
   * The sole capability currently implemented (see ADR-006). Live production
   * calls to external providers remain disabled until Phase 3 authorization.
   *
   * When options.signal is provided and aborted, the underlying fetch() is
   * cancelled and a ProviderError with category 'TIMEOUT' is thrown.
   */
  generateCompletion(
    messages: readonly ChatMessage[],
    options?: CompletionOptions
  ): Promise<CompletionResponse>;
}