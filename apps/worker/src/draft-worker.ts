/**
 * @file draft-worker.ts
 * @description Draft generation worker: polls the draft_generation PGMQ queue,
 * verifies feature flag, loads job context, reserves quota, calls the
 * DraftOrchestrator, stores the draft, and handles retry/archive/skip.
 *
 * Never sends outbound WhatsApp messages. Drafts are stored for human review.
 *
 * Content privacy: source message text, prompts, business instructions,
 * draft body, provider response body, phone identifiers, authorization
 * headers, and provider credentials are NEVER logged. Only sanitized
 * metadata is logged: requestId, draftGenerationJobId, provider name,
 * model, normalized error category, latency, attempt number.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { Logger } from '@tugpt/observability';
import { DraftPgmqAdapter } from './draft-queue-adapter.js';
import { DraftOrchestrator } from '@tugpt/ai-orchestration';
import {
  selectKnowledgeEntries,
  type KnowledgeEntryRow,
} from './knowledge-selection';
import type { DraftRequest, DraftConfig, DraftResult } from '@tugpt/ai-orchestration';
import { DEFAULT_ORGANIZATION_LOCALE, normalizeOrganizationLocale } from '@tugpt/database';
import {
  classifyDispatchPhase,
  type CompletionResponse,
  type DispatchAttemptContext,
  type DispatchAttemptInfo,
  type DispatchAttemptLifecycle,
  type ProviderError,
  type ProviderErrorCategory,
} from '@tugpt/ai-providers';
import {
  mapProviderErrorToDbCode,
  type DraftErrorCode,
  type DraftSkipReason,
} from './draft-rpc-error-codes.js';
import { DraftEntitlementLifecycle } from './draft-entitlement.js';

/**
 * Queue visibility delays for failures that occur BEFORE any provider
 * dispatch claim (infrastructure errors only, G1 §5.1 point 8). A claimed
 * provider dispatch is never retried through the queue: conclusively
 * pre-submission failures get exactly one durable successor, proven
 * rejections terminate, and ambiguous outcomes become
 * submission_uncertain.
 */
const RETRY_DELAY_1 = 5;   // read_ct = 1 pre-claim failure → 5 seconds
const RETRY_DELAY_2 = 15;  // read_ct = 2 pre-claim failure → 15 seconds
// read_ct = 3 pre-claim failure → archive with DRAFT_EXHAUSTED_RETRIES

/** In-process attempts for the persistence phase after a provider result. */
const PERSISTENCE_ATTEMPTS = 3;

interface DraftExecutionDescriptor {
  attemptId: string | null;
  attemptNo: number | null;
  state: string | null;
  idempotencyKey: string | null;
  replayed: boolean;
}

interface DraftReservationResult extends DraftExecutionDescriptor {
  status: string;
  reason: string | null;
}

/** The fields of a completed dispatch that usage accounting reads. */
type UsageAccountingInput = Pick<
  DraftResult,
  'provider' | 'model' | 'providerReference' | 'usage' | 'latencyMs'
>;

/** Normalize a PostgREST RPC result that may arrive as a row or row array. */
function firstRpcRow<T>(data: unknown): T | null {
  if (Array.isArray(data)) {
    return (data[0] as T) ?? null;
  }
  return (data as T) ?? null;
}

const logger = new Logger({ service: 'draft-worker' });

export interface DraftWorkerConfig {
  pollIntervalMs: number;
  visibilityTimeoutSeconds: number;
}

/**
 * Factory function that lazily constructs the DraftOrchestrator.
 * Called only when the worker reaches the provider-generation path
 * (feature flag enabled). This allows the worker to start and poll
 * safely without any provider credentials while ai_draft_generation
 * is disabled.
 */
export type OrchestratorFactory = () => DraftOrchestrator;

/**
 * Durable dispatch lifecycle for one generation loop (G1 §5).
 *
 * The worker owns the parent execution attempt created atomically by
 * reserve_draft_usage. This hook is what the provider adapters call:
 *
 *   - `claim` is the final database write before a model HTTP dispatch.
 *     The first dispatch claims the reserve attempt; a dispatch after a
 *     proven model rejection claims a child attempt through
 *     claim_next_draft_model_submission, in one transaction.
 *   - `rejected` closes a claimed attempt only for a proven
 *     rejected_before_execution outcome.
 *   - `uncertain` marks a claimed attempt submission_uncertain through
 *     the dedicated RPC, which also settles the queue message and writes
 *     the failed-job record. The legacy reservation is left untouched.
 *   - `succeeded` only records the outcome in memory. The worker records
 *     submission success in its persistence phase, so a recording failure
 *     there can be retried in-process without losing the provider result
 *     or calling the provider again.
 */
class DraftDispatchHook implements DispatchAttemptLifecycle {
  private current: DraftExecutionDescriptor;
  private claimedCurrent = false;
  private needsNext = false;
  claimError: Error | null = null;
  claimLostToConcurrentCaller = false;
  claimReturnedUncertain = false;
  rejectedCloseFailed = false;
  uncertainCloseFailed = false;
  uncertainMarked = false;
  successAttempt: DraftExecutionDescriptor | null = null;
  successResponse: CompletionResponse | null = null;
  readonly rejectedAttempts: DraftExecutionDescriptor[] = [];

  constructor(
    private client: SupabaseClient,
    private msgId: bigint,
    initial: DraftExecutionDescriptor
  ) {
    this.current = initial;
  }

  get currentDescriptor(): DraftExecutionDescriptor {
    return this.current;
  }

  get claimedAny(): boolean {
    return this.claimedCurrent || this.successAttempt !== null;
  }

  get finalAttempt(): DraftExecutionDescriptor {
    return this.successAttempt ?? this.current;
  }

  async claim(info: DispatchAttemptInfo): Promise<DispatchAttemptContext> {
    if (this.uncertainMarked || this.successResponse) {
      return { ...info, claimed: false };
    }

    if (this.claimedCurrent && !this.needsNext) {
      // A second claim for the same dispatch must never produce a second
      // provider call.
      return { ...info, claimed: false };
    }

    try {
      if (this.needsNext || this.current.state === 'provider_rejected') {
        const predecessor = this.current;
        if (!predecessor.attemptId) return { ...info, claimed: false };
        const { data, error } = await this.client.rpc(
          'claim_next_draft_model_submission',
          {
            p_predecessor_attempt_id: predecessor.attemptId,
            p_provider: info.provider,
            p_requested_model: info.model ?? null,
            p_native_idempotency: false,
          }
        );
        if (error) throw new Error(error.code || 'CLAIM_NEXT_FAILED');
        const row = firstRpcRow<{
          status: string;
          execution_attempt_id: string;
          execution_attempt_no: number;
          execution_state: string;
          execution_idempotency_key: string;
        }>(data);
        if (!row || row.status !== 'CLAIMED') {
          if (row?.status === 'SUBMITTING') this.claimLostToConcurrentCaller = true;
          if (row?.status === 'SUBMISSION_UNCERTAIN') this.claimReturnedUncertain = true;
          return { ...info, claimed: false };
        }
        this.current = {
          attemptId: row.execution_attempt_id,
          attemptNo: row.execution_attempt_no,
          state: row.execution_state,
          idempotencyKey: row.execution_idempotency_key,
          replayed: false,
        };
        this.needsNext = false;
        this.claimedCurrent = true;
        return this.contextFor(info);
      }

      if (this.current.state !== 'ready' || !this.current.attemptId) {
        if (this.current.state === 'submitting') this.claimLostToConcurrentCaller = true;
        if (this.current.state === 'submission_uncertain') this.claimReturnedUncertain = true;
        return { ...info, claimed: false };
      }

      const { data, error } = await this.client.rpc('claim_draft_model_submission', {
        p_attempt_id: this.current.attemptId,
        p_provider: info.provider,
        p_requested_model: info.model ?? null,
        p_native_idempotency: false,
      });
      if (error) throw new Error(error.code || 'CLAIM_FAILED');
      const row = firstRpcRow<{
        status: string;
        execution_attempt_id: string;
        execution_attempt_no: number;
        execution_state: string;
        execution_idempotency_key: string;
      }>(data);
      if (!row || row.status !== 'CLAIMED') {
        if (row?.status === 'SUBMITTING') this.claimLostToConcurrentCaller = true;
        if (row?.status === 'SUBMISSION_UNCERTAIN') this.claimReturnedUncertain = true;
        return { ...info, claimed: false };
      }
      this.current = {
        attemptId: row.execution_attempt_id,
        attemptNo: row.execution_attempt_no,
        state: row.execution_state,
        idempotencyKey: row.execution_idempotency_key,
        replayed: false,
      };
      this.claimedCurrent = true;
      return this.contextFor(info);
    } catch (err) {
      this.claimError = err instanceof Error ? err : new Error(String(err));
      return { ...info, claimed: false };
    }
  }

  async rejected(context: DispatchAttemptContext, error: ProviderError): Promise<void> {
    const attemptId = context.executionAttemptId ?? this.current.attemptId;
    if (!attemptId) {
      this.rejectedCloseFailed = true;
      throw new Error('Missing execution attempt for provider rejection');
    }
    const classification =
      error.category === 'HTTP_429'
        ? 'model_rate_limit'
        : error.category === 'HTTP_400'
          ? 'definitive_rejection'
          : 'definitive_rejection';
    const { error: rpcError } = await this.client.rpc(
      'record_draft_model_provider_rejection',
      {
        p_attempt_id: attemptId,
        p_error_category: error.category,
        p_provider_error_detail: error.providerDetail ?? null,
        p_evidence_classification: classification,
      }
    );
    if (rpcError) {
      this.rejectedCloseFailed = true;
      throw new Error(rpcError.code || 'REJECTION_RECORD_FAILED');
    }
    const closed: DraftExecutionDescriptor = {
      ...this.current,
      attemptId,
      state: 'provider_rejected',
    };
    this.rejectedAttempts.push(closed);
    if (attemptId === this.current.attemptId) {
      this.current = closed;
      this.claimedCurrent = false;
      this.needsNext = true;
    }
  }

  async uncertain(context: DispatchAttemptContext, error: ProviderError): Promise<void> {
    const attemptId = context.executionAttemptId ?? this.current.attemptId;
    if (!attemptId) {
      this.uncertainCloseFailed = true;
      throw new Error('Missing execution attempt for uncertain outcome');
    }
    const marked = await this.markUncertain(attemptId, error.category, error.providerDetail);
    if (!marked) {
      this.uncertainCloseFailed = true;
      throw new Error('UNCERTAIN_MARK_FAILED');
    }
  }

  async markUncertain(
    attemptId: string,
    errorCategory: ProviderErrorCategory,
    providerDetail?: string
  ): Promise<boolean> {
    const { data, error } = await this.client.rpc(
      'mark_draft_model_submission_uncertain',
      {
        p_msg_id: this.msgId.toString(),
        p_attempt_id: attemptId,
        p_error_category: errorCategory,
        p_provider_reference: null,
        p_provider_error_detail: providerDetail ?? null,
      }
    );
    if (error) return false;
    const row = firstRpcRow<{ marked: boolean; already_marked: boolean }>(data);
    // Mocked RPCs in older fixtures return no row; an absent error is the
    // success signal there. Real RPCs return the row.
    if (row && !row.marked && !row.already_marked) return false;
    this.uncertainMarked = true;
    if (attemptId === this.current.attemptId) {
      this.current = { ...this.current, state: 'submission_uncertain' };
      this.claimedCurrent = false;
    }
    return true;
  }

  async succeeded(
    context: DispatchAttemptContext,
    response: CompletionResponse
  ): Promise<void> {
    const attemptId = context.executionAttemptId ?? this.current.attemptId;
    this.successAttempt = {
      ...this.current,
      attemptId,
      state: 'succeeded',
      idempotencyKey: context.idempotencyKey ?? this.current.idempotencyKey,
    };
    this.successResponse = response;
  }

  private contextFor(info: DispatchAttemptInfo): DispatchAttemptContext {
    return {
      ...info,
      ...(this.current.attemptId ? { executionAttemptId: this.current.attemptId } : {}),
      ...(this.current.idempotencyKey ? { idempotencyKey: this.current.idempotencyKey } : {}),
      claimed: true,
    };
  }
}

export class DraftWorker {
  private client: SupabaseClient;
  private queue: DraftPgmqAdapter;
  private orchestratorOrFactory: DraftOrchestrator | OrchestratorFactory;
  private orchestratorInstance: DraftOrchestrator | null = null;
  private entitlementLifecycle: DraftEntitlementLifecycle | null = null;
  private pollIntervalMs: number;
  private visibilityTimeoutSeconds: number;

  constructor(
    client: SupabaseClient,
    orchestratorOrFactory: DraftOrchestrator | OrchestratorFactory,
    config: DraftWorkerConfig
  ) {
    this.client = client;
    this.queue = new DraftPgmqAdapter(client);
    this.orchestratorOrFactory = orchestratorOrFactory;
    this.pollIntervalMs = config.pollIntervalMs;
    this.visibilityTimeoutSeconds = config.visibilityTimeoutSeconds;
  }

  /**
   * Lazily construct or return the orchestrator.
   * If a factory was provided, it is called on first access.
   * If the factory throws (missing provider configuration), the
   * caller must catch and archive the job with DRAFT_PROVIDER_CONFIG_ERROR.
   */
  private getOrchestrator(): DraftOrchestrator {
    if (this.orchestratorInstance) {
      return this.orchestratorInstance;
    }
    if (typeof this.orchestratorOrFactory === 'function') {
      this.orchestratorInstance = this.orchestratorOrFactory();
    } else {
      this.orchestratorInstance = this.orchestratorOrFactory;
    }
    return this.orchestratorInstance;
  }

  /**
   * Lazily construct the unified-accounting shadow lifecycle
   * (draft-entitlement.ts). It is consulted only by the Step 5
   * authority seam switch, and only for jobs that carry no existing
   * authority yet, so workers that never see a cutover organization
   * never build it.
   */
  private getEntitlementLifecycle(): DraftEntitlementLifecycle {
    if (!this.entitlementLifecycle) {
      this.entitlementLifecycle = new DraftEntitlementLifecycle({
        rpc: async (fn: string, args: Record<string, unknown>) => {
          const { data, error } = await this.client.rpc(fn, args);
          return { data, error };
        },
      });
    }
    return this.entitlementLifecycle;
  }

  /**
   * Main poll loop. Runs until the abort signal fires.
   */
  async run(signal: AbortSignal): Promise<void> {
    logger.info('Draft worker started', {});

    while (!signal.aborted) {
      try {
        await this.pollOnce();
      } catch (err) {
        logger.error('Draft worker poll error', err as Error, {});
      }

      await this.sleep(this.pollIntervalMs, signal);
    }

    logger.info('Draft worker shutting down', {});
  }

  /**
   * Process one batch of queue messages.
   */
  private async pollOnce(): Promise<void> {
    const jobs = await this.queue.readJobs(1, this.visibilityTimeoutSeconds);

    if (jobs.length === 0) {
      return;
    }

    for (const job of jobs) {
      await this.processJob(job);
    }
  }

  /**
   * Process a single draft generation job.
   */
  private async processJob(job: {
    msgId: bigint;
    readCt: number;
    payload: Record<string, unknown>;
  }): Promise<void> {
    const { msgId, readCt, payload } = job;

    // Extract metadata-only fields from payload
    const draftGenerationJobId = payload.draftGenerationJobId as string;
    const requestId = (payload.requestId as string | null) ?? undefined;

    if (!draftGenerationJobId) {
      // Malformed queue payload: archive immediately
      logger.error('Malformed queue payload: missing draftGenerationJobId', undefined, {
        queueMessageId: msgId.toString(),
      });
      await this.archiveFailed(msgId, draftGenerationJobId, 'DRAFT_INVALID_REQUEST');
      return;
    }

    // Log only sanitized metadata
    logger.info('Processing draft job', {
      draftGenerationJobId,
      requestId,
      attempt: readCt,
    });

    try {
      // Step 1: Load job row from database
      const jobRow = await this.loadJob(draftGenerationJobId);
      if (!jobRow) {
        logger.error('Draft job not found in database', undefined, {
          draftGenerationJobId,
        });
        await this.archiveFailed(msgId, draftGenerationJobId, 'DRAFT_INVALID_REQUEST');
        return;
      }

      // Step 2: Verify feature flag
      const flagEnabled = await this.checkFeatureFlag(jobRow.organization_id);
      if (!flagEnabled) {
        logger.info('Feature flag disabled, skipping draft job', {
          draftGenerationJobId,
          requestId,
        });
        await this.skipJob(draftGenerationJobId, msgId, 'FEATURE_DISABLED');
        return;
      }

      // Step 2b: Lazily construct orchestrator (only when feature is enabled).
      // If provider configuration is missing, the factory throws and we
      // archive through the approved config-error path.
      // Credential values are never logged.
      let orchestrator: DraftOrchestrator;
      try {
        orchestrator = this.getOrchestrator();
      } catch {
        logger.info('Provider configuration error, archiving draft job', {
          draftGenerationJobId,
          requestId,
        });
        await this.archiveFailed(msgId, draftGenerationJobId, 'DRAFT_PROVIDER_CONFIG_ERROR');
        return;
      }

      // Step 3: Load source message
      const sourceText = await this.loadSourceMessage(jobRow.source_message_id, jobRow.organization_id);
      if (!sourceText) {
        logger.error('Source message not found', undefined, {
          draftGenerationJobId,
        });
        await this.archiveFailed(msgId, draftGenerationJobId, 'DRAFT_INVALID_REQUEST');
        return;
      }

      // Step 4: Load ai_draft_config
      const baseConfig = await this.loadDraftConfig(jobRow.business_profile_id, jobRow.organization_id);
      if (!baseConfig) {
        logger.error('Draft config not found', undefined, {
          draftGenerationJobId,
        });
        await this.archiveFailed(msgId, draftGenerationJobId, 'DRAFT_INVALID_CONFIG');
        return;
      }

      // Step 4b (FAQ v1): select this organization's knowledge
      // entries relevant to the customer's message. Never fails the
      // draft: no entries (or a read error) leaves the config
      // exactly as it was before FAQ existed.
      const knowledgeEntries = await this.loadKnowledgeEntries(
        jobRow.organization_id,
        sourceText
      );
      const config: DraftConfig =
        knowledgeEntries.length > 0
          ? { ...baseConfig, knowledgeEntries }
          : baseConfig;

      // Step 5: Reserve quota, through the authority seam switch
      // (design §1.2.1/§1.2.2; migration 20261129000054). A job's
      // accounting authority -- legacy hold or 041 reservation -- is
      // decided by pre-checking what the job already carries, never
      // by minting first: a pre-cutover job drains under the legacy
      // seam, a linked job executes under its 041 reservation, and
      // only a job with no authority yet consults the per-org
      // cutover flag. The decided authority is threaded through the
      // generation loop so the pre-submission successor is created
      // by the same authority that created attempt 1.
      const step5 = await this.reserveAuthority(draftGenerationJobId, jobRow, null);
      let authority = step5.authority;
      const reservation = step5.result;
      if (reservation.status === 'DENIED') {
        logger.info('Quota denied, skipping draft job', {
          draftGenerationJobId,
          requestId,
          reason: reservation.reason,
        });
        // Quota denial is an entitlement outcome, not a provider failure.
        // Terminate through the skip/denial path.
        await this.skipJob(draftGenerationJobId, msgId, 'QUOTA_DENIED');
        return;
      }

      // reserve_draft_usage has five outcomes, and two of them mean this job
      // is already finished:
      //
      //   ALREADY_CONSUMED     store_draft ran; a draft exists for this job.
      //   RESERVATION_RELEASED the job was archived; it is dead-lettered.
      //
      // Either way the queue message is stale — it outlived the job. That
      // happens when store_draft succeeds and queue.deleteJob does not: a
      // dropped connection does it, and so does SIGKILL at the end of
      // stop_grace_period, which is what this worker gets on a deploy while a
      // job is in flight.
      //
      // Falling through here used to be unbounded. The provider was called
      // again (real spend), store_draft then raised P3B10, the catch archived
      // it, the archive raised P3B12 because the job was already completed,
      // the DRAFT_INTERNAL_ERROR fallback raised P3B12 as well — the status
      // check sits above the error-code allowlist — and the message was left
      // on the queue to be redelivered and do it all again. One provider call
      // per lap, forever.
      //
      // ALREADY_RESERVED deliberately does NOT terminate here: under G1
      // the execution descriptor returned with it decides what may happen
      // next. A ready attempt may be claimed and dispatched; a submitting
      // attempt is recovered as submission_uncertain; a submission_
      // uncertain attempt is never redispatched. Those branches follow.
      if (reservation.status === 'ALREADY_CONSUMED') {
        // G1 finding A2: store_draft consumed the hold, but a crash may
        // have intervened before the usage event was linked to the
        // attempt — or before it was recorded at all. Repair the link
        // from the durable event, found by the attempt's idempotency
        // key, before discarding the message. If no event exists the
        // accounting is NOT settled: the message stays queued as the
        // reconciliation signal rather than being discarded as though
        // the provider charge had been recorded.
        const recovery = await this.recoverUsageLink(
          jobRow.organization_id,
          draftGenerationJobId,
          reservation
        );
        if (recovery === 'missing') {
          // Migration 048: a succeeded attempt with no usage event can
          // enter the uncertainty/resolution flow, so the operator —
          // not this queue message — becomes the reconciliation path.
          // The database refuses the mark when an event is discoverable
          // but unlinkable; then the message stays queued as before.
          const marked = await this.markRecoveredAttemptUncertain(
            msgId,
            reservation,
            draftGenerationJobId,
            requestId
          );
          if (!marked) {
            logger.error(
              'Draft job consumed but no usage event exists for its attempt; leaving the queue message for reconciliation',
              undefined,
              {
                draftGenerationJobId,
                requestId,
                executionAttemptId: reservation.attemptId,
                attempt: readCt,
              }
            );
          }
          return;
        }
        logger.info('Draft job already terminal; discarding stale queue message', {
          draftGenerationJobId,
          requestId,
          reservationStatus: reservation.status,
          attempt: readCt,
        });
        await this.queue.deleteJob(msgId);
        return;
      }

      if (reservation.status === 'RESERVATION_RELEASED') {
        logger.info('Draft job already terminal; discarding stale queue message', {
          draftGenerationJobId,
          requestId,
          reservationStatus: reservation.status,
          attempt: readCt,
        });
        await this.queue.deleteJob(msgId);
        return;
      }

      if (reservation.status === 'PRE_SUBMISSION_RETRY_EXHAUSTED') {
        logger.info('Draft pre-submission retries exhausted', {
          draftGenerationJobId,
          requestId,
          attempt: readCt,
        });
        await this.archiveFailed(msgId, draftGenerationJobId, 'DRAFT_EXHAUSTED_RETRIES');
        return;
      }

      // G1 recovery states returned by the reserve replay. None of these
      // may call the provider again for this job.
      if (reservation.state === 'submission_uncertain') {
        logger.info('Draft job already submission_uncertain; not calling provider', {
          draftGenerationJobId,
          requestId,
          executionAttemptId: reservation.attemptId,
        });
        return;
      }

      if (reservation.state === 'submitting' && reservation.attemptId) {
        // A previous delivery claimed this attempt and no outcome was
        // recorded: the worker crashed, or its visibility lease expired,
        // after the claim. The dispatch may have been accepted, so the
        // recovery action is to mark it uncertain, never to redispatch.
        const recoveryHook = new DraftDispatchHook(this.client, msgId, reservation);
        await recoveryHook.markUncertain(
          reservation.attemptId,
          'UNKNOWN_FAILURE',
          'Claimed attempt recovered without a recorded outcome'
        );
        return;
      }

      if (reservation.state === 'succeeded') {
        // Submission success was recorded but the provider result lived
        // only in the crashed process. There is no draft text to store
        // and redispatch is prohibited. G1 finding A2: before leaving
        // the attempt for operator reconciliation, repair the usage
        // link when the crashed process did record the event — it is
        // found by the attempt's idempotency key, and linking it is
        // replay-safe. If no event exists, the accounting is not
        // settled and the message stays queued as the reconciliation
        // signal; if the link is repaired, the stale message is
        // discarded so the job is not redelivered forever.
        const recovery = await this.recoverUsageLink(
          jobRow.organization_id,
          draftGenerationJobId,
          reservation
        );
        if (recovery === 'linked') {
          logger.error(
            'Draft attempt succeeded but its result is unavailable after recovery; usage event linked, discarding stale queue message',
            undefined,
            {
              draftGenerationJobId,
              requestId,
              executionAttemptId: reservation.attemptId,
            }
          );
          await this.queue.deleteJob(msgId);
          return;
        }
        if (recovery === 'missing') {
          // Migration 048: no usage event exists for this succeeded
          // attempt, so it can enter the uncertainty/resolution flow.
          // Marking it hands the job to an operator, who resolves it
          // from provider evidence; a reconciled-consumed resolution
          // can then be recorded under the attempt key and linked
          // through the widened completion gate. The database refuses
          // the mark when an event is discoverable but unlinkable —
          // that charge must be linked, never orphaned — and in that
          // case the message stays queued as the signal, as before.
          const marked = await this.markRecoveredAttemptUncertain(
            msgId,
            reservation,
            draftGenerationJobId,
            requestId
          );
          if (marked) {
            return;
          }
        }
        logger.error(
          'Draft attempt succeeded but its result is unavailable after recovery',
          undefined,
          {
            draftGenerationJobId,
            requestId,
            executionAttemptId: reservation.attemptId,
          }
        );
        return;
      }

      // Step 6: Generation loop. The loop exists for exactly one reason:
      // a conclusively pre-submission failure (phase not_dispatched, no
      // claim was made) closes the ready attempt as not_submitted and the
      // reserve creates exactly one successor. Every other outcome is
      // terminal for this delivery.
      let descriptor: DraftExecutionDescriptor = reservation;
      for (let generationRound = 0; generationRound < 4; generationRound++) {
        const hook = new DraftDispatchHook(this.client, msgId, descriptor);
        const draftRequest: DraftRequest = {
          sourceMessageText: sourceText,
          config,
          organizationId: jobRow.organization_id,
          requestId: requestId || draftGenerationJobId,
          ...(descriptor.attemptId ? { executionAttemptId: descriptor.attemptId } : {}),
          ...(descriptor.idempotencyKey ? { idempotencyKey: descriptor.idempotencyKey } : {}),
          onDispatchAttempt: hook,
        };

        const result = await orchestrator.generateDraft(draftRequest);

        if (result.success) {
          // Step 7: Persistence phase. The provider result now exists in
          // memory; only durable recording, storage, usage accounting,
          // attempt completion, and queue deletion may be retried, and
          // only in this process. generateDraft is never called again
          // for this attempt.
          await this.persistDraftResult(
            msgId,
            draftGenerationJobId,
            jobRow,
            result.result,
            hook.successAttempt ?? hook.finalAttempt
          );

          logger.info('Draft generated successfully', {
            draftGenerationJobId,
            requestId,
            provider: result.result.provider,
            model: result.result.model,
            latencyMs: result.result.latencyMs,
            attempt: readCt,
          });
          return;
        }

        const error = result.error;
        const phase =
          error.dispatchPhase ??
          classifyDispatchPhase(error.category, error.httpStatus);

        logger.info('Provider failure', {
          draftGenerationJobId,
          requestId,
          attempt: readCt,
          errorCategory: error.category,
          dispatchPhase: phase,
          providerDetail: error.providerDetail,
        });

        if (hook.claimLostToConcurrentCaller) {
          // Another invocation holds the claim and owns this queue
          // message's outcome. This invocation must not mark, archive,
          // or requeue anything.
          logger.info('Draft claim held by a concurrent invocation; standing down', {
            draftGenerationJobId,
            requestId,
          });
          return;
        }

        if (hook.claimReturnedUncertain || hook.uncertainMarked) {
          return;
        }

        if (hook.claimError) {
          // The claim RPC itself failed before any dispatch. This is a
          // pre-claim infrastructure failure, the only provider-path
          // failure that may use the queue retry policy.
          if (readCt < 3) {
            const delay = readCt === 1 ? RETRY_DELAY_1 : RETRY_DELAY_2;
            await this.queue.setVisibility(msgId, delay);
          } else {
            await this.archiveFailed(msgId, draftGenerationJobId, 'DRAFT_INTERNAL_ERROR');
          }
          return;
        }

        if (phase === 'not_dispatched' && !hook.claimedAny) {
          // Conclusively pre-submission: nothing was dispatched. Close
          // the ready attempt and let the reserve create the one
          // permitted successor.
          const attemptId = descriptor.attemptId;
          if (!attemptId) {
            await this.archiveFailed(
              msgId,
              draftGenerationJobId,
              mapProviderErrorToDbCode(error.category),
              error.providerDetail
            );
            return;
          }
          const recorded = await this.recordPreSubmissionFailure(
            attemptId,
            error.category,
            error.providerDetail
          );
          if (!recorded) {
            await this.archiveFailed(msgId, draftGenerationJobId, 'DRAFT_INTERNAL_ERROR');
            return;
          }
          const nextStep = await this.reserveAuthority(
            draftGenerationJobId,
            jobRow,
            authority
          );
          authority = nextStep.authority;
          const next = nextStep.result;
          if (
            next.status === 'PRE_SUBMISSION_RETRY_EXHAUSTED' ||
            !next.attemptId ||
            next.attemptId === attemptId
          ) {
            await this.archiveFailed(
              msgId,
              draftGenerationJobId,
              mapProviderErrorToDbCode(error.category),
              error.providerDetail
            );
            return;
          }
          descriptor = next;
          continue;
        }

        if (phase === 'ambiguous_after_dispatch') {
          // The provider may have accepted and billed this dispatch.
          // No visibility retry, no archive-and-release, no second call:
          // mark the claimed attempt uncertain and stop. The mark RPC
          // settles the queue message itself.
          if (hook.successAttempt) {
            // The dispatch succeeded and was tracked; the failure is in
            // output validation (empty / over-long), which has its own
            // terminal codes and is not an uncertain submission. G1
            // finding A3: the provider DID execute and may have billed,
            // so settle the accounting first — record submission
            // success, record the usage event under the attempt's key,
            // link it, closing the attempt accurately — and only then
            // archive. Archiving first (the old behavior) released the
            // reservation as though no provider execution had occurred
            // and left the attempt in `submitting` with no actuals
            // event at all.
            const settled = await this.settleOutputRejectionAccounting(
              jobRow,
              draftGenerationJobId,
              hook,
              error
            );
            if (!settled) {
              // Do not archive: that would release the hold on an
              // unsettled accounting question. The message stays
              // queued; redelivery recovery looks the usage event up
              // by the attempt key and links it.
              logger.error(
                'Output-rejection accounting could not be settled; leaving the job for recovery',
                undefined,
                {
                  draftGenerationJobId,
                  requestId,
                  executionAttemptId: hook.successAttempt.attemptId,
                  errorCategory: error.category,
                }
              );
              return;
            }
            await this.archiveFailed(
              msgId,
              draftGenerationJobId,
              mapProviderErrorToDbCode(error.category),
              error.providerDetail
            );
            return;
          }
          const attemptId = hook.finalAttempt.attemptId ?? descriptor.attemptId;
          if (attemptId) {
            await hook.markUncertain(attemptId, error.category, error.providerDetail);
          }
          return;
        }

        // rejected_before_execution (or a not_dispatched failure raised
        // after a claim, which cannot be rewritten as not_submitted):
        // the dispatch provably did not execute. The hook has closed the
        // claimed attempt as provider_rejected where one was claimed;
        // terminate the job through the archive path, which releases the
        // legacy reservation.
        if (hook.rejectedCloseFailed && hook.finalAttempt.attemptId) {
          // The rejection is proven but could not be recorded; preserve
          // the reservation and the evidence instead of releasing.
          await hook.markUncertain(
            hook.finalAttempt.attemptId,
            error.category,
            error.providerDetail
          );
          return;
        }
        await this.archiveFailed(
          msgId,
          draftGenerationJobId,
          mapProviderErrorToDbCode(error.category),
          error.providerDetail
        );
        return;
      }

      // The generation loop is bounded; reaching here means repeated
      // pre-submission successors beyond the database policy.
      await this.archiveFailed(msgId, draftGenerationJobId, 'DRAFT_INTERNAL_ERROR');
    } catch (err) {
      // Unexpected error outside the provider phase: no claim was made
      // by this path, so the pre-claim queue policy still applies.
      logger.error('Draft job processing error', err as Error, {
        draftGenerationJobId,
        requestId,
        attempt: readCt,
      });

      if (readCt < 3) {
        const delay = readCt === 1 ? RETRY_DELAY_1 : RETRY_DELAY_2;
        await this.queue.setVisibility(msgId, delay);
      } else {
        await this.archiveFailed(msgId, draftGenerationJobId, 'DRAFT_EXHAUSTED_RETRIES');
      }
    }
  }

  /**
   * Persistence phase for a completed provider call (G1 §5.1 point 9).
   *
   * Stages run in order and each completed stage is remembered, so a
   * retry resumes at the failed stage instead of repeating earlier work:
   * record submission success, store the draft, record usage under the
   * attempt's durable idempotency key, link the usage event to the
   * attempt, delete the queue message. The provider is never called
   * from here. A usage stage that produces no event is a failed stage
   * (G1 finding A2), never a settled one, and its retry adopts an
   * already-committed event by key instead of recording a duplicate.
   */
  private async persistDraftResult(
    msgId: bigint,
    draftGenerationJobId: string,
    jobRow: {
      organization_id: string;
      conversation_id: string;
      source_message_id: string;
      business_profile_id: string;
    },
    result: DraftResult,
    attempt: DraftExecutionDescriptor
  ): Promise<void> {
    let successRecorded = attempt.attemptId === null;
    let stored = false;
    let usageEventId: string | null = null;
    let usageSettled = false;
    let usageAttempted = false;
    let executionCompleted = attempt.attemptId === null;
    let lastError: Error | null = null;

    for (let round = 0; round < PERSISTENCE_ATTEMPTS; round++) {
      try {
        if (!successRecorded && attempt.attemptId) {
          await this.recordSubmissionSuccess(attempt.attemptId, result.providerReference);
          successRecorded = true;
        }

        if (!stored) {
          await this.storeDraft(
            draftGenerationJobId,
            jobRow.business_profile_id,
            jobRow.conversation_id,
            jobRow.source_message_id,
            result.text,
            result.provider,
            result.model
          );
          stored = true;
        }

        if (!usageSettled) {
          // G1 finding A2: a null from the usage stage is a FAILED
          // stage, not a settled one — the job must not finish with
          // the quota consumed and no usage event. The recorder can
          // also have committed while this process saw an error (a
          // dropped response after commit), so a retry looks the event
          // up by the attempt's durable key first and adopts it instead
          // of recording a second event.
          usageEventId = await this.ensureUsageEvent(
            jobRow.organization_id,
            draftGenerationJobId,
            jobRow.source_message_id,
            attempt.idempotencyKey ?? draftGenerationJobId,
            result,
            usageAttempted
          );
          usageAttempted = true;
          if (!usageEventId) {
            throw new Error('record_provider_usage did not produce a usage event');
          }
          usageSettled = true;
        }

        if (!executionCompleted && attempt.attemptId && usageEventId) {
          await this.completeExecution(attempt.attemptId, usageEventId);
          executionCompleted = true;
        }

        await this.queue.deleteJob(msgId);
        return;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        logger.error('Draft persistence step failed; retrying local steps only', lastError, {
          draftGenerationJobId,
          executionAttemptId: attempt.attemptId,
          persistenceRound: round + 1,
        });
      }
    }

    // Local retries are exhausted. The queue message is left for its
    // natural visibility expiry; the recorded attempt state prevents any
    // redelivery from calling the provider again.
    logger.error('Draft persistence exhausted local retries', lastError ?? undefined, {
      draftGenerationJobId,
      executionAttemptId: attempt.attemptId,
    });
  }

  private async recordSubmissionSuccess(
    attemptId: string,
    providerReference: string
  ): Promise<void> {
    const { data, error } = await this.client.rpc(
      'record_draft_model_submission_success',
      {
        p_attempt_id: attemptId,
        p_provider_reference: providerReference,
      }
    );
    if (error) {
      throw new Error(`record_draft_model_submission_success failed: ${error.code || 'UNKNOWN'}`);
    }
    const row = firstRpcRow<{ status: string }>(data);
    if (row && row.status !== 'RECORDED' && row.status !== 'REPLAYED') {
      throw new Error(`record_draft_model_submission_success returned ${row.status}`);
    }
  }

  private async recordPreSubmissionFailure(
    attemptId: string,
    errorCategory: ProviderErrorCategory,
    providerDetail?: string
  ): Promise<boolean> {
    const { error } = await this.client.rpc(
      'record_draft_model_pre_submission_failure',
      {
        p_attempt_id: attemptId,
        p_error_category: errorCategory,
        p_provider_error_detail: providerDetail ?? null,
        p_dispatch_phase_evidence: 'not_dispatched',
      }
    );
    return !error;
  }

  private async completeExecution(attemptId: string, usageEventId: string): Promise<void> {
    const { error } = await this.client.rpc('complete_draft_model_execution', {
      p_attempt_id: attemptId,
      p_provider_usage_event_id: usageEventId,
    });
    if (error) {
      throw new Error(`complete_draft_model_execution failed: ${error.code || 'UNKNOWN'}`);
    }
  }

  /**
   * Find the usage event recorded under an attempt's durable
   * idempotency key (G1 finding A2 recovery). The completion RPC
   * validates exactly this identity — same organization, same draft
   * job, request_id equal to the attempt key — so an event found here
   * is precisely the event that may be linked to the attempt.
   *
   * A failed lookup degrades to "not found". Every caller treats "not
   * found" as the conservative outcome (do not settle, do not
   * discard), so a lookup error can never manufacture settled
   * accounting.
   */
  private async findUsageEventId(
    organizationId: string,
    draftGenerationJobId: string,
    idempotencyKey: string
  ): Promise<string | null> {
    try {
      const { data, error } = await this.client
        .from('provider_usage_events')
        .select('id')
        .eq('organization_id', organizationId)
        .eq('draft_generation_job_id', draftGenerationJobId)
        .eq('request_id', idempotencyKey)
        .limit(1);
      if (error || !data || data.length === 0) {
        return null;
      }
      const id = (data[0] as { id?: unknown }).id;
      return typeof id === 'string' ? id : null;
    } catch {
      return null;
    }
  }

  /**
   * Produce the usage event ID for a completed dispatch. With
   * `lookupFirst` (a retry after an earlier recording attempt), an
   * event the recorder already committed — whose response this process
   * never saw — is adopted instead of recorded a second time.
   */
  private async ensureUsageEvent(
    organizationId: string,
    draftGenerationJobId: string,
    sourceMessageId: string,
    requestKey: string,
    result: UsageAccountingInput,
    lookupFirst: boolean
  ): Promise<string | null> {
    if (lookupFirst) {
      const existing = await this.findUsageEventId(
        organizationId,
        draftGenerationJobId,
        requestKey
      );
      if (existing) {
        return existing;
      }
    }
    return this.recordUsage(
      organizationId,
      draftGenerationJobId,
      sourceMessageId,
      requestKey,
      result
    );
  }

  /**
   * Redelivery recovery for a finished dispatch (G1 finding A2): if
   * the attempt's usage event exists but was never linked — the
   * process died after recording it, or the link call itself failed —
   * complete the link now. Linking is replay-safe: completing with the
   * already-linked event returns REPLAYED.
   *
   * Returns 'not-applicable' when the reserve result carries no
   * execution descriptor (pre-G1 jobs), 'linked' when the attempt is
   * linked afterwards, and 'missing' when no event exists or the link
   * could not be completed — the caller must not treat the accounting
   * as settled in that case.
   */
  private async recoverUsageLink(
    organizationId: string,
    draftGenerationJobId: string,
    attempt: DraftExecutionDescriptor
  ): Promise<'linked' | 'missing' | 'not-applicable'> {
    if (!attempt.attemptId || !attempt.idempotencyKey) {
      return 'not-applicable';
    }
    const eventId = await this.findUsageEventId(
      organizationId,
      draftGenerationJobId,
      attempt.idempotencyKey
    );
    if (!eventId) {
      return 'missing';
    }
    try {
      await this.completeExecution(attempt.attemptId, eventId);
      return 'linked';
    } catch (err) {
      logger.error('Usage link recovery failed', err as Error, {
        draftGenerationJobId,
        executionAttemptId: attempt.attemptId,
      });
      return 'missing';
    }
  }

  /**
   * Migration 048 recovery for a succeeded attempt whose usage event
   * does not exist: move it into the submission-uncertain operator
   * flow via mark_draft_model_submission_uncertain, whose widened gate
   * accepts a `succeeded` attempt only when it has no linked event and
   * no event is discoverable under its durable key (checked in the
   * database, under row locks). The RPC settles the queue message
   * itself (archive + failed-job record) and leaves the legacy
   * reservation exactly as it found it, so a later evidence-backed
   * resolution — not automation — decides consumption or release.
   *
   * Returns false when the descriptor carries no attempt or the RPC
   * refused (a discoverable-but-unlinkable event, or any other state):
   * the caller then keeps the queue message as the reconciliation
   * signal, which is the pre-048 behavior.
   */
  private async markRecoveredAttemptUncertain(
    msgId: bigint,
    attempt: DraftExecutionDescriptor,
    draftGenerationJobId: string,
    requestId: string | undefined
  ): Promise<boolean> {
    if (!attempt.attemptId) {
      return false;
    }
    const hook = new DraftDispatchHook(this.client, msgId, attempt);
    const marked = await hook.markUncertain(
      attempt.attemptId,
      'UNKNOWN_FAILURE',
      'Succeeded attempt recovered with no usage event'
    );
    if (marked) {
      logger.error(
        'Draft attempt has no usage event; marked submission_uncertain for operator resolution',
        undefined,
        {
          draftGenerationJobId,
          requestId,
          executionAttemptId: attempt.attemptId,
        }
      );
    }
    return marked;
  }

  /**
   * Settle the accounting for a completed dispatch whose output was
   * rejected by validation (G1 finding A3): record submission success
   * under the provider reference the dispatch returned, record the
   * usage event under the attempt's durable key, and link the two,
   * closing the attempt as `succeeded`. Only after this returns true
   * may the caller archive the job; archiving releases the legacy
   * reservation, and releasing it before the actuals exist would
   * record the job as though no provider execution had occurred.
   *
   * The dispatch identity comes from the error's completedDispatch
   * payload; the dispatch hook's remembered response is the fallback
   * for an error constructed without one. Stages retry in-process like
   * the persistence phase, lookup-first on usage retries, and the
   * provider is never called from here.
   */
  private async settleOutputRejectionAccounting(
    jobRow: { organization_id: string; source_message_id: string },
    draftGenerationJobId: string,
    hook: DraftDispatchHook,
    error: ProviderError
  ): Promise<boolean> {
    const attempt = hook.successAttempt;
    if (!attempt?.attemptId) {
      return false;
    }
    const response = hook.successResponse;
    const dispatch =
      error.completedDispatch ??
      (response
        ? {
            providerReference: response.id,
            model: response.model,
            usage: response.usage,
            latencyMs: response.latencyMs,
          }
        : undefined);
    if (!dispatch) {
      return false;
    }

    const accounting: UsageAccountingInput = {
      provider: error.provider,
      model: dispatch.model,
      providerReference: dispatch.providerReference,
      usage: dispatch.usage,
      latencyMs: dispatch.latencyMs,
    };
    const requestKey = attempt.idempotencyKey ?? draftGenerationJobId;

    let successRecorded = false;
    let usageEventId: string | null = null;
    let usageAttempted = false;

    for (let round = 0; round < PERSISTENCE_ATTEMPTS; round++) {
      try {
        if (!successRecorded) {
          await this.recordSubmissionSuccess(attempt.attemptId, dispatch.providerReference);
          successRecorded = true;
        }

        if (!usageEventId) {
          usageEventId = await this.ensureUsageEvent(
            jobRow.organization_id,
            draftGenerationJobId,
            jobRow.source_message_id,
            requestKey,
            accounting,
            usageAttempted
          );
          usageAttempted = true;
          if (!usageEventId) {
            throw new Error('record_provider_usage did not produce a usage event');
          }
        }

        await this.completeExecution(attempt.attemptId, usageEventId);
        return true;
      } catch (err) {
        logger.error(
          'Output-rejection accounting step failed; retrying local steps only',
          err as Error,
          {
            draftGenerationJobId,
            executionAttemptId: attempt.attemptId,
            persistenceRound: round + 1,
          }
        );
      }
    }
    return false;
  }

  // --- Database helper methods ---

  private async loadJob(jobId: string): Promise<{
    organization_id: string;
    conversation_id: string;
    source_message_id: string;
    business_profile_id: string;
    entitlement_reservation_id: string | null;
  } | null> {
    const { data, error } = await this.client
      .from('draft_generation_jobs')
      .select('organization_id, conversation_id, source_message_id, business_profile_id, entitlement_reservation_id')
      .eq('id', jobId)
      .single();

    if (error || !data) {
      return null;
    }
    return data;
  }

  private async checkFeatureFlag(organizationId: string): Promise<boolean> {
    const { data, error } = await this.client.rpc('is_feature_enabled', {
      p_organization_id: organizationId,
      p_flag_key: 'ai_draft_generation',
    });

    if (error || data === null) {
      return false;
    }
    return data as boolean;
  }

  private async loadSourceMessage(messageId: string, organizationId: string): Promise<string | null> {
    const { data, error } = await this.client
      .from('messages')
      .select('body')
      .eq('id', messageId)
      .eq('organization_id', organizationId)
      .single();

    if (error || !data) {
      return null;
    }
    return data.body;
  }

  /**
   * FAQ v1: the organization's enabled knowledge entries relevant
   * to this message (knowledge-selection.ts does the scoring; this
   * method only reads). Runs under the worker's service-role
   * client; the organization comes from the job row, never from
   * message content. Any failure returns [] — a knowledge outage
   * degrades drafts to their pre-FAQ behavior, never to an error.
   */
  private async loadKnowledgeEntries(
    organizationId: string,
    sourceText: string
  ): Promise<KnowledgeEntryRow[]> {
    try {
      const { data, error } = await this.client
        .from('knowledge_entries')
        .select('question, answer')
        .eq('organization_id', organizationId)
        .eq('enabled', true)
        .limit(200);

      if (error || !data) {
        return [];
      }
      return selectKnowledgeEntries(
        data as KnowledgeEntryRow[],
        sourceText
      );
    } catch {
      return [];
    }
  }

  private async loadDraftConfig(businessProfileId: string, organizationId: string): Promise<DraftConfig | null> {
    const { data, error } = await this.client
      .from('ai_draft_configs')
      .select('business_instructions, personality, response_rules, tone, max_draft_length')
      .eq('business_profile_id', businessProfileId)
      .eq('organization_id', organizationId)
      .single();

    if (error || !data) {
      return null;
    }
    return {
      businessInstructions: data.business_instructions,
      personality: data.personality,
      responseRules: data.response_rules,
      tone: data.tone,
      maxDraftLength: data.max_draft_length,
      locale: await this.loadOrganizationLocale(organizationId),
    };
  }

  /**
   * The organization's dashboard language, which is also its prompt language.
   *
   * A second query rather than a join. `ai_draft_configs` has no foreign key to
   * `organizations` that PostgREST would embed, and one more round trip on a
   * path that is about to spend seconds inside a provider call is not worth
   * arranging one for.
   *
   * Never throws, and never returns null. A draft is not worth failing over a
   * language lookup: Spanish is the product default and a complete, correct
   * prompt for every organization that exists. The cost of guessing wrong is a
   * prompt in the wrong language, which the guardrail's "reply in the
   * customer's language" rule largely absorbs; the cost of throwing is a
   * dead-lettered job.
   */
  private async loadOrganizationLocale(organizationId: string): Promise<string> {
    const { data, error } = await this.client
      .from('organizations')
      .select('locale')
      .eq('id', organizationId)
      .single();

    if (error || !data) {
      return DEFAULT_ORGANIZATION_LOCALE;
    }
    return normalizeOrganizationLocale(data.locale);
  }

  private async reserveQuota(jobId: string): Promise<DraftReservationResult> {
    const { data, error } = await this.client.rpc('reserve_draft_usage', {
      p_draft_generation_job_id: jobId,
    });

    if (error) {
      return {
        status: 'DENIED',
        reason: 'RPC_ERROR',
        attemptId: null,
        attemptNo: null,
        state: null,
        idempotencyKey: null,
        replayed: false,
      };
    }

    const result = firstRpcRow<{
      status: string;
      reason: string | null;
      execution_attempt_id?: string | null;
      execution_attempt_no?: number | null;
      execution_state?: string | null;
      execution_idempotency_key?: string | null;
      execution_replayed?: boolean;
    }>(data);

    return {
      status: result?.status ?? 'DENIED',
      reason: result?.reason ?? null,
      attemptId: result?.execution_attempt_id ?? null,
      attemptNo: result?.execution_attempt_no ?? null,
      state: result?.execution_state ?? null,
      idempotencyKey: result?.execution_idempotency_key ?? null,
      replayed: result?.execution_replayed ?? false,
    };
  }

  /**
   * The Step 5 authority seam switch (UNIFIED-ACCOUNTING-CUTOVER-
   * DESIGN.md §1.2.1 and §1.2.2; migration 20261129000054).
   *
   * The pre-check of existing authority runs BEFORE any reserving,
   * and only while the authority is still unknown (the first call
   * in a processJob run; the generation loop's successor call
   * passes the authority Step 5 decided):
   *
   *   - the job carries a 041 link (loadJob read it) -> the
   *     entitlement authority: begin_draft_entitlement_execution
   *     creates/replays attempts under the job's one reservation.
   *     The legacy seam is never called for a linked job -- the
   *     database denies it there by construction (migration 053).
   *   - a legacy hold row exists for the job (any state) -> the
   *     legacy authority: this is a pre-cutover job and it drains
   *     under the legacy seam (§1.2.1), however the flag is set.
   *   - neither -> the per-organization cutover flag decides. Off
   *     (or missing, or unreadable): the legacy seam, untouched.
   *     On: the shadow lifecycle reserves the job's 041 hold and
   *     links it, then the entitlement begin runs. A shadow denial
   *     is soak data, never a stop (enforcement stays disabled):
   *     the job falls back to the legacy seam. The lifecycle's
   *     legacy_authority result -- a live legacy hold surfacing
   *     between the pre-check and the reserve -- drains the same
   *     way; it is the backstop, not the expected path.
   *
   * A failed pre-check read throws: guessing an authority could
   * mint the wrong one, so the caller's pre-claim queue policy
   * (visibility retry, then archive) owns the failure instead.
   * Lifecycle reserve/link failures throw for the same reason.
   */
  private async reserveAuthority(
    jobId: string,
    jobRow: {
      organization_id: string;
      entitlement_reservation_id: string | null;
    },
    knownAuthority: 'legacy' | 'entitlement' | null
  ): Promise<{
    result: DraftReservationResult;
    authority: 'legacy' | 'entitlement';
  }> {
    let authority = knownAuthority;

    if (!authority) {
      if (jobRow.entitlement_reservation_id) {
        authority = 'entitlement';
      } else {
        const { data, error } = await this.client
          .from('draft_usage_reservations')
          .select('draft_generation_job_id')
          .eq('draft_generation_job_id', jobId)
          .maybeSingle();
        if (error) {
          throw new Error(
            `draft authority pre-check failed: ${error.message}`
          );
        }
        if (data) {
          authority = 'legacy';
        }
      }
    }

    if (authority === 'entitlement') {
      return {
        result: await this.beginEntitlementExecution(
          jobId,
          jobRow.organization_id
        ),
        authority,
      };
    }
    if (authority === 'legacy') {
      return { result: await this.reserveQuota(jobId), authority };
    }

    const lifecycle = this.getEntitlementLifecycle();
    if (!(await lifecycle.isCutoverEnabled(jobRow.organization_id))) {
      return { result: await this.reserveQuota(jobId), authority: 'legacy' };
    }

    const shadow = await lifecycle.reserveShadow(jobRow.organization_id, jobId);
    if (shadow.kind === 'reserved') {
      return {
        result: await this.beginEntitlementExecution(
          jobId,
          jobRow.organization_id
        ),
        authority: 'entitlement',
      };
    }
    // 'shadow_denied' (suppressed: enforcement is disabled) and
    // 'legacy_authority' (the drain backstop) both continue under
    // the legacy seam.
    return { result: await this.reserveQuota(jobId), authority: 'legacy' };
  }

  /**
   * The entitlement authority's begin: creates or replays the G1
   * attempt under the job's 041 reservation and maps the result
   * onto the same DraftReservationResult shape the legacy seam
   * returns, so every downstream branch (terminal discards,
   * recovery states, the generation loop) is authority-blind.
   *
   * Two results are resolved here rather than surfaced:
   *   RESERVATION_EXPIRED -- the hold lapsed before execution
   *     began. It is revived through reserve_entitlement's
   *     idempotent replay (the lifecycle's reserve) and begin is
   *     retried once; a hold still expired after revival is a
   *     DENIED with reason ENTITLEMENT_RESERVATION_EXPIRED, never
   *     a loop.
   *   DENIED / DRAFT_ON_LEGACY_AUTHORITY -- the database says the
   *     job carries no link (the pre-check read a link the row no
   *     longer reports, or the successor call's authority was
   *     threaded from a stale read): route to the legacy seam,
   *     which is the authority the database records for the job.
   */
  private async beginEntitlementExecution(
    jobId: string,
    organizationId: string
  ): Promise<DraftReservationResult> {
    let result = await this.callBeginDraftEntitlementExecution(jobId);

    if (result.status === 'RESERVATION_EXPIRED') {
      const lifecycle = this.getEntitlementLifecycle();
      const shadow = await lifecycle.reserveShadow(organizationId, jobId);
      if (shadow.kind === 'reserved') {
        result = await this.callBeginDraftEntitlementExecution(jobId);
      }
      if (result.status === 'RESERVATION_EXPIRED') {
        return {
          ...result,
          status: 'DENIED',
          reason: 'ENTITLEMENT_RESERVATION_EXPIRED',
        };
      }
    }

    if (result.status === 'DENIED' && result.reason === 'DRAFT_ON_LEGACY_AUTHORITY') {
      return this.reserveQuota(jobId);
    }
    return result;
  }

  private async callBeginDraftEntitlementExecution(
    jobId: string
  ): Promise<DraftReservationResult> {
    const { data, error } = await this.client.rpc(
      'begin_draft_entitlement_execution',
      {
        p_draft_generation_job_id: jobId,
      }
    );

    if (error) {
      return {
        status: 'DENIED',
        reason: 'RPC_ERROR',
        attemptId: null,
        attemptNo: null,
        state: null,
        idempotencyKey: null,
        replayed: false,
      };
    }

    const result = firstRpcRow<{
      status: string;
      reason: string | null;
      execution_attempt_id?: string | null;
      execution_attempt_no?: number | null;
      execution_state?: string | null;
      execution_idempotency_key?: string | null;
      execution_replayed?: boolean;
    }>(data);

    return {
      status: result?.status ?? 'DENIED',
      reason: result?.reason ?? null,
      attemptId: result?.execution_attempt_id ?? null,
      attemptNo: result?.execution_attempt_no ?? null,
      state: result?.execution_state ?? null,
      idempotencyKey: result?.execution_idempotency_key ?? null,
      replayed: result?.execution_replayed ?? false,
    };
  }

  /**
   * Records one provider call against the organization's cost meter.
   *
   * Deliberately does not throw: a failure is logged at error level WITH
   * THE QUANTITIES, so the number is recoverable from the logs rather
   * than simply gone, and the null return tells the caller the stage
   * failed. The caller owns that consequence (G1 finding A2): in the
   * persistence phase a null is a failed stage that is retried —
   * lookup-first, so an event this RPC committed before a dropped
   * response is adopted rather than duplicated — and on redelivery the
   * recovery path looks the event up by the attempt's idempotency key
   * and links it. A job no longer finishes with the quota consumed and
   * the usage silently missing.
   */
  private async recordUsage(
    organizationId: string,
    draftGenerationJobId: string,
    sourceMessageId: string,
    requestId: string | undefined,
    result: UsageAccountingInput
  ): Promise<string | null> {
    // Inside the try, not above it. Reading result.usage is itself a place this
    // can throw — a provider returning a response without a usage block would
    // otherwise take down a draft job that had already succeeded, which is the
    // exact outcome this method exists to avoid. Found by the lifecycle test,
    // whose fixture had no usage block.
    try {
      const quantities = {
        input_tokens: result.usage.promptTokens,
        output_tokens: result.usage.completionTokens,
      };

      const { data, error } = await this.client.rpc('record_provider_usage', {
        p_organization_id: organizationId,
        p_modality: 'text',
        p_provider: result.provider,
        p_model: result.model,
        p_quantities: quantities,
        p_provider_reference: result.providerReference,
        p_request_id: requestId ?? draftGenerationJobId,
        p_draft_generation_job_id: draftGenerationJobId,
        p_message_id: sourceMessageId,
        p_metadata: { latency_ms: result.latencyMs },
      });

      if (error) {
        throw new Error(error.message);
      }
      // The usage event ID, so the caller can link the event to the
      // durable execution attempt (complete_draft_model_execution).
      return typeof data === 'string' ? data : null;
    } catch (err) {
      logger.error(
        'Failed to record provider usage; the draft is unaffected',
        err instanceof Error ? err : new Error(String(err)),
        {
          draftGenerationJobId,
          requestId,
          provider: result.provider,
          model: result.model,
          // The quantities are logged so the cost is reconstructible by hand.
          // A row we could not write is recoverable; a number we never printed
          // is not.
          promptTokens: result.usage.promptTokens,
          completionTokens: result.usage.completionTokens,
        }
      );
      return null;
    }
  }

  private async storeDraft(
    jobId: string,
    businessProfileId: string,
    conversationId: string,
    sourceMessageId: string,
    body: string,
    provider: string,
    model: string
  ): Promise<void> {
    const { error } = await this.client.rpc('store_draft', {
      p_draft_generation_job_id: jobId,
      p_business_profile_id: businessProfileId,
      p_conversation_id: conversationId,
      p_source_message_id: sourceMessageId,
      p_body: body,
      p_provider: provider,
      p_model: model,
    });

    if (error) {
      throw new Error(`store_draft RPC failed: ${error.code || 'UNKNOWN'}`);
    }
  }

  /**
   * Archive (dead-letter) a job, terminating it.
   *
   * A failed archive must never be swallowed. Before 2026-08-19 it was: the
   * RPC's own error-code allowlist was narrower than the set the worker
   * produced, so every terminal archive was rejected with P3B15, logged, and
   * dropped. The queue message was then neither archived nor deleted, so it
   * was redelivered until read_ct exceeded the limit and the read-side path
   * dead-lettered it as DRAFT_EXHAUSTED_RETRIES — which is how a Langdock 400
   * came to look like three exhausted retries with no provider error recorded.
   *
   * The allowlists are aligned again (migration 20260819000001), but a silent
   * swallow is the wrong behaviour regardless of which codes are legal. If the
   * archive is rejected we retry once with DRAFT_INTERNAL_ERROR — permanently
   * in the RPC's allowlist — so the job always reaches a terminal state
   * instead of looping. Any drift shows up as a loud log, not an invisible
   * retry storm.
   */
  private async archiveFailed(
    msgId: bigint,
    jobId: string,
    errorCode: DraftErrorCode,
    providerDetail?: string
  ): Promise<void> {
    const { error } = await this.client.rpc('archive_draft_failed_job', {
      p_msg_id: msgId.toString(),
      p_draft_generation_job_id: jobId,
      p_error_code: errorCode,
      p_provider_error_detail: providerDetail ?? null,
    });

    if (!error) {
      return;
    }

    logger.error('Failed to archive draft job', new Error(error.code || 'UNKNOWN'), {
      draftGenerationJobId: jobId,
      queueMessageId: msgId.toString(),
      attemptedErrorCode: errorCode,
    });

    // P3B12 says the job is already completed or skipped. There is nothing to
    // archive, and the DRAFT_INTERNAL_ERROR fallback cannot help: the RPC
    // checks the job status before it checks the error code, so the retry
    // raises P3B12 too. What is left is a stale queue message, and leaving it
    // queued means it is redelivered indefinitely — which is the loop this
    // whole path exists to prevent. Delete it.
    if (error.code === 'P3B12') {
      logger.info('Archive refused: job already terminal. Discarding stale queue message', {
        draftGenerationJobId: jobId,
        queueMessageId: msgId.toString(),
        attemptedErrorCode: errorCode,
      });
      await this.queue.deleteJob(msgId);
      return;
    }

    if (errorCode === 'DRAFT_INTERNAL_ERROR') {
      // The guaranteed-accepted code was itself rejected. Nothing further to
      // try; leaving the message queued is preferable to losing it silently.
      logger.error('Archive fallback also failed; job left on the queue', undefined, {
        draftGenerationJobId: jobId,
        queueMessageId: msgId.toString(),
      });
      return;
    }

    const { error: fallbackError } = await this.client.rpc('archive_draft_failed_job', {
      p_msg_id: msgId.toString(),
      p_draft_generation_job_id: jobId,
      p_error_code: 'DRAFT_INTERNAL_ERROR',
      p_provider_error_detail: providerDetail ?? `archive rejected for ${errorCode}`,
    });

    if (fallbackError) {
      logger.error('Archive fallback also failed; job left on the queue', new Error(fallbackError.code || 'UNKNOWN'), {
        draftGenerationJobId: jobId,
        queueMessageId: msgId.toString(),
      });
    } else {
      logger.info('Archived via DRAFT_INTERNAL_ERROR fallback after archive rejection', {
        draftGenerationJobId: jobId,
        attemptedErrorCode: errorCode,
      });
    }
  }

  private async skipJob(jobId: string, msgId: bigint, reason: DraftSkipReason): Promise<void> {
    const { error } = await this.client.rpc('skip_draft_job', {
      p_draft_generation_job_id: jobId,
      p_msg_id: msgId.toString(),
      p_skip_reason: reason,
    });

    if (error) {
      logger.error('Failed to skip draft job', new Error(error.code || 'UNKNOWN'), {
        draftGenerationJobId: jobId,
      });
    }
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
  }
}
