/**
 * @file draft-worker-g1-acceptance.test.ts
 * @description The four G1 acceptance tests from AGENT4-G1-REMEDIATION.md
 * §6.2, executed against the real DraftWorker with a stateful fake
 * database that enforces the migration 20261129000047 contract (atomic
 * reserve + attempt creation, claim single-flight, outcome recording,
 * submission-uncertain marking), as amended by migration
 * 20261129000048 (a succeeded attempt with no recorded charge may be
 * marked uncertain; a reconciled-consumed attempt may link its usage
 * event), and a fake orchestrator that behaves
 * like the real provider adapters: it claims through the dispatch hook
 * before every provider dispatch and closes the attempt with its proven
 * outcome. No live provider is called; the "provider" here is a counter.
 *
 * The database-side contract itself is proven by the pgTAP suite
 * (supabase/tests/database/draft_model_execution_attempts.test.sql);
 * these tests prove the worker honors it end to end.
 */

import { describe, it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ProviderError, type ProviderErrorCategory } from '@tugpt/ai-providers';
import { DraftWorker } from '../src/draft-worker';
import {
  createMockClient,
  MOCK_JOB_ID,
  MOCK_SOURCE_MESSAGE_ID,
  MOCK_BUSINESS_PROFILE_ID,
  MOCK_JOB_ROW,
  MOCK_SOURCE_TEXT,
  MOCK_DRAFT_CONFIG,
  MOCK_DRAFT_TEXT,
  MOCK_USAGE,
  MOCK_QUEUE_MESSAGE,
  type MockQueryConfig,
} from './fixtures/draft-fixtures';

const QUERY_CONFIG: MockQueryConfig = {
  draft_generation_jobs: { filters: { id: MOCK_JOB_ID }, data: MOCK_JOB_ROW },
  messages: { filters: { id: MOCK_SOURCE_MESSAGE_ID }, data: { body: MOCK_SOURCE_TEXT } },
  ai_draft_configs: {
    filters: { business_profile_id: MOCK_BUSINESS_PROFILE_ID },
    data: MOCK_DRAFT_CONFIG,
  },
};

// ---------------------------------------------------------------------------
// Stateful fake database enforcing the 047 contract
// ---------------------------------------------------------------------------

interface AttemptState {
  id: string;
  no: number;
  key: string;
  state: string;
  predecessorId: string | null;
  providerReference: string | null;
  usageEventId: string | null;
}

class G1FakeDb {
  reservation: 'none' | 'reserved' | 'consumed' | 'released' = 'none';
  attempts: AttemptState[] = [];
  reservedCount = 0;
  draftCount = 0;
  drafts: unknown[] = [];
  usageEvents: Array<{ id: string; requestId: string; providerReference: string }> = [];
  failedJobs = 0;
  jobStatus = 'processing';
  claimedCount = 0;
  storeCalls = 0;
  storeFailuresRemaining = 0;
  usageFailuresRemaining = 0;
  usageCommitThenFailRemaining = 0;
  completeFailuresRemaining = 0;
  visibilityCalls = 0;
  archiveCodes: string[] = [];
  queueDeleted = 0;
  /** Every RPC name, in call order — for settle-before-release ordering assertions. */
  ops: string[] = [];
  private seq = 0;

  private newAttempt(predecessorId: string | null = null): AttemptState {
    const no = this.attempts.length + 1;
    const attempt: AttemptState = {
      id: `attempt-${no}`,
      no,
      key: `draft-model:${MOCK_JOB_ID}:${no}`,
      state: 'ready',
      predecessorId,
      providerReference: null,
      usageEventId: null,
    };
    this.attempts.push(attempt);
    return attempt;
  }

  private descriptor(a: AttemptState, status: string) {
    return {
      data: {
        status,
        reason: null,
        execution_attempt_id: a.id,
        execution_attempt_no: a.no,
        execution_state: a.state,
        execution_idempotency_key: a.key,
        execution_replayed: status === 'ALREADY_RESERVED',
      },
      error: null,
    };
  }

  private claimRow(a: AttemptState, status: string) {
    return {
      data: {
        status,
        execution_attempt_id: a.id,
        execution_attempt_no: a.no,
        execution_state: a.state,
        execution_idempotency_key: a.key,
      },
      error: null,
    };
  }

  private byId(id: string): AttemptState {
    const a = this.attempts.find((x) => x.id === id);
    if (!a) throw new Error(`unknown attempt ${id}`);
    return a;
  }

  private stateError() {
    return { data: null, error: { code: 'P3B18', message: 'EXECUTION_STATE_ERROR' } };
  }

  rpc = async (name: string, params: Record<string, unknown>): Promise<{ data: unknown; error: unknown }> => {
    this.ops.push(name);
    switch (name) {
      case 'is_feature_enabled':
        // Per-key, as production: the draft flag is on; the
        // unified-accounting cutover flag (read by the Step 5 seam
        // switch since migration 20261129000054) is not, so these
        // jobs keep the legacy authority this suite exercises.
        return { data: params.p_flag_key === 'ai_draft_generation', error: null };

      case 'reserve_draft_usage': {
        if (this.reservation === 'consumed') {
          return this.descriptor(this.attempts[this.attempts.length - 1], 'ALREADY_CONSUMED');
        }
        if (this.reservation === 'released') {
          return this.descriptor(this.attempts[this.attempts.length - 1], 'RESERVATION_RELEASED');
        }
        if (this.reservation === 'none') {
          this.reservation = 'reserved';
          this.reservedCount = 1;
          return this.descriptor(this.newAttempt(), 'NEWLY_RESERVED');
        }
        const active = [...this.attempts]
          .reverse()
          .find((a) => ['ready', 'submitting', 'submission_uncertain'].includes(a.state));
        if (active) return this.descriptor(active, 'ALREADY_RESERVED');
        const latest = this.attempts[this.attempts.length - 1];
        if (latest.state === 'not_submitted') {
          const failures = this.attempts.filter((a) => a.state === 'not_submitted').length;
          if (failures <= 1) {
            return this.descriptor(this.newAttempt(latest.id), 'ALREADY_RESERVED');
          }
          return {
            data: {
              status: 'PRE_SUBMISSION_RETRY_EXHAUSTED',
              reason: 'PRE_SUBMISSION_RETRY_EXHAUSTED',
              execution_attempt_id: latest.id,
              execution_attempt_no: latest.no,
              execution_state: latest.state,
              execution_idempotency_key: latest.key,
              execution_replayed: true,
            },
            error: null,
          };
        }
        return this.descriptor(latest, 'ALREADY_RESERVED');
      }

      case 'claim_draft_model_submission': {
        const a = this.byId(params.p_attempt_id as string);
        if (a.state !== 'ready') return this.claimRow(a, a.state.toUpperCase());
        if (this.reservation !== 'reserved') return this.stateError();
        a.state = 'submitting';
        this.claimedCount++;
        return this.claimRow(a, 'CLAIMED');
      }

      case 'claim_next_draft_model_submission': {
        const predecessor = this.byId(params.p_predecessor_attempt_id as string);
        if (predecessor.state !== 'provider_rejected') return this.stateError();
        let child = this.attempts.find((a) => a.predecessorId === predecessor.id);
        if (!child) child = this.newAttempt(predecessor.id);
        if (child.state !== 'ready') return this.claimRow(child, child.state.toUpperCase());
        child.state = 'submitting';
        this.claimedCount++;
        return this.claimRow(child, 'CLAIMED');
      }

      case 'record_draft_model_pre_submission_failure': {
        const a = this.byId(params.p_attempt_id as string);
        if (a.state !== 'ready' || params.p_dispatch_phase_evidence !== 'not_dispatched') {
          return this.stateError();
        }
        a.state = 'not_submitted';
        return { data: { status: 'RECORDED', execution_attempt_id: a.id, execution_state: a.state }, error: null };
      }

      case 'record_draft_model_provider_rejection': {
        const a = this.byId(params.p_attempt_id as string);
        if (a.state !== 'submitting') return this.stateError();
        a.state = 'provider_rejected';
        return { data: { status: 'RECORDED', execution_attempt_id: a.id, execution_state: a.state }, error: null };
      }

      case 'record_draft_model_submission_success': {
        const a = this.byId(params.p_attempt_id as string);
        if (a.state === 'succeeded' && a.providerReference === params.p_provider_reference) {
          return { data: { status: 'REPLAYED', execution_attempt_id: a.id, execution_state: a.state }, error: null };
        }
        if (a.state !== 'submitting') return this.stateError();
        a.state = 'succeeded';
        a.providerReference = params.p_provider_reference as string;
        return { data: { status: 'RECORDED', execution_attempt_id: a.id, execution_state: a.state }, error: null };
      }

      case 'mark_draft_model_submission_uncertain': {
        const a = this.byId(params.p_attempt_id as string);
        if (a.state === 'submission_uncertain' && this.failedJobs > 0) {
          return { data: [{ marked: false, already_marked: true }], error: null };
        }
        // Migration 048 gate: a succeeded attempt is accepted only when
        // it has no linked event and no event is discoverable under its
        // durable key; a recorded charge still raises the state error.
        if (a.state === 'succeeded') {
          const discoverable = this.usageEvents.some((e) => e.requestId === a.key);
          if (a.usageEventId !== null || discoverable) return this.stateError();
        } else if (a.state !== 'submitting') {
          return this.stateError();
        }
        a.state = 'submission_uncertain';
        this.jobStatus = 'submission_uncertain';
        this.failedJobs++;
        return { data: [{ marked: true, already_marked: false }], error: null };
      }

      case 'record_provider_usage': {
        if (this.usageFailuresRemaining > 0) {
          this.usageFailuresRemaining--;
          return { data: null, error: { code: 'P3G99', message: 'usage recorder failure' } };
        }
        const id = `usage-${++this.seq}`;
        this.usageEvents.push({
          id,
          requestId: params.p_request_id as string,
          providerReference: params.p_provider_reference as string,
        });
        if (this.usageCommitThenFailRemaining > 0) {
          // The event committed; only the response was lost. The caller
          // sees an error for a row that exists — the A2 adoption case.
          this.usageCommitThenFailRemaining--;
          return { data: null, error: { code: 'P3G98', message: 'response lost after commit' } };
        }
        return { data: id, error: null };
      }

      case 'complete_draft_model_execution': {
        if (this.completeFailuresRemaining > 0) {
          this.completeFailuresRemaining--;
          return { data: null, error: { code: 'P3B18', message: 'one-time link failure' } };
        }
        const a = this.byId(params.p_attempt_id as string);
        const event = this.usageEvents.find((e) => e.id === params.p_provider_usage_event_id);
        // Migration 048 gate: 'reconciled_consumed' links alongside
        // 'succeeded'; every other state still raises.
        if (
          (a.state !== 'succeeded' && a.state !== 'reconciled_consumed') ||
          !event ||
          event.requestId !== a.key
        ) {
          return this.stateError();
        }
        a.usageEventId = event.id;
        return { data: { status: 'COMPLETED', execution_attempt_id: a.id, execution_state: a.state }, error: null };
      }

      case 'store_draft': {
        this.storeCalls++;
        if (this.storeFailuresRemaining > 0) {
          this.storeFailuresRemaining--;
          return { data: null, error: { code: 'XX000', message: 'one-time store failure' } };
        }
        if (this.reservation !== 'reserved') {
          return { data: null, error: { code: 'P3B10', message: 'INVALID_DRAFT_JOB_STATE' } };
        }
        this.drafts.push(params);
        this.reservation = 'consumed';
        this.reservedCount = 0;
        this.draftCount = 1;
        this.jobStatus = 'completed';
        return { data: MOCK_JOB_ID, error: null };
      }

      case 'delete_draft_generation_job':
        this.queueDeleted++;
        return { data: true, error: null };

      case 'set_draft_generation_visibility':
        this.visibilityCalls++;
        return { data: true, error: null };

      case 'archive_draft_failed_job': {
        this.archiveCodes.push(params.p_error_code as string);
        if (this.reservation === 'reserved') {
          this.reservation = 'released';
          this.reservedCount = 0;
        }
        this.jobStatus = 'dead_lettered';
        return { data: { archived: true, already_archived: false }, error: null };
      }

      case 'skip_draft_job':
        return { data: true, error: null };

      default:
        return { data: null, error: null };
    }
  };
}

function makeClient(db: G1FakeDb): SupabaseClient {
  const base = createMockClient({}, QUERY_CONFIG) as unknown as {
    from: (table: string) => unknown;
  };
  const from = (table: string): unknown => {
    if (table !== 'provider_usage_events') {
      return base.from(table);
    }
    // The A2 recovery lookup: find the event recorded under an
    // attempt's durable idempotency key (the request_id filter is the
    // discriminating one in this fake).
    const filters: Record<string, string> = {};
    const builder = {
      select: () => builder,
      eq: (col: string, val: string) => {
        filters[col] = val;
        return builder;
      },
      limit: (_n: number) => {
        const match = db.usageEvents.find((e) => e.requestId === filters.request_id);
        return Promise.resolve({ data: match ? [{ id: match.id }] : [], error: null });
      },
    };
    return builder;
  };
  return {
    rpc: vi.fn(db.rpc),
    from: vi.fn(from),
  } as unknown as SupabaseClient;
}

// ---------------------------------------------------------------------------
// Fake orchestrator that behaves like the real adapters
// ---------------------------------------------------------------------------

type Step =
  | { kind: 'local-failure'; category: ProviderErrorCategory }
  | { kind: 'success'; delayMs?: number }
  | { kind: 'ambiguous'; category: ProviderErrorCategory }
  | { kind: 'rejected'; httpStatus: number }
  | { kind: 'output-rejected'; category: 'EMPTY_OUTPUT' | 'OUTPUT_TOO_LONG' };

class FakeOrchestrator {
  generateCalls = 0;
  dispatches = 0;

  constructor(private steps: Step[]) {}

  async generateDraft(req: {
    onDispatchAttempt: {
      claim: (info: { provider: string; model?: string }) => Promise<{ claimed?: boolean }>;
      rejected: (ctx: unknown, err: ProviderError) => Promise<void>;
      uncertain: (ctx: unknown, err: ProviderError) => Promise<void>;
      succeeded: (ctx: unknown, response: unknown) => Promise<void>;
    };
    executionAttemptId?: string;
    idempotencyKey?: string;
  }) {
    this.generateCalls++;
    const step = this.steps[this.generateCalls - 1] ?? { kind: 'success' as const };

    if (step.kind === 'local-failure') {
      // Local validation failed before any claim or dispatch.
      return { success: false as const, error: new ProviderError('langdock', step.category) };
    }

    const hook = req.onDispatchAttempt;
    const ctx = await hook.claim({ provider: 'langdock', model: 'gpt-5-mini' });
    if (ctx.claimed === false) {
      return {
        success: false as const,
        error: new ProviderError(
          'langdock',
          'INVALID_CONFIGURATION',
          undefined,
          'Dispatch claim was not granted; the provider was not called.',
          'not_dispatched'
        ),
      };
    }

    // The provider dispatch happens only here, after a granted claim.
    this.dispatches++;

    if (step.kind === 'success' && step.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, step.delayMs));
    }

    if (step.kind === 'ambiguous') {
      const err = new ProviderError('langdock', step.category);
      await hook.uncertain(ctx, err);
      return { success: false as const, error: err };
    }

    if (step.kind === 'rejected') {
      const err = ProviderError.fromHttpStatus('langdock', step.httpStatus);
      await hook.rejected(ctx, err);
      return { success: false as const, error: err };
    }

    const response = {
      id: `provider-ref-${this.dispatches}`,
      provider: 'langdock',
      model: 'gpt-5-mini',
      text: MOCK_DRAFT_TEXT,
      usage: MOCK_USAGE,
      latencyMs: 5,
    };
    await hook.succeeded(ctx, response);

    if (step.kind === 'output-rejected') {
      // The dispatch completed and was tracked as a success; the
      // orchestrator's output validation then rejected the response.
      // Like the real orchestrator (G1 finding A3), the error carries
      // the completed dispatch's identity and usage.
      const err = new ProviderError('langdock', step.category).withCompletedDispatch({
        providerReference: response.id,
        model: response.model,
        usage: response.usage,
        latencyMs: response.latencyMs,
      });
      return { success: false as const, error: err };
    }

    return {
      success: true as const,
      result: {
        text: MOCK_DRAFT_TEXT,
        provider: 'langdock',
        model: 'gpt-5-mini',
        latencyMs: 5,
        providerReference: response.id,
        usage: MOCK_USAGE,
      },
    };
  }
}

function makeWorker(client: SupabaseClient, orchestrator: FakeOrchestrator): DraftWorker {
  return new DraftWorker(
    client,
    orchestrator as unknown as { generateDraft: (req: unknown) => Promise<unknown> },
    { pollIntervalMs: 100, visibilityTimeoutSeconds: 30 }
  );
}

function process(worker: DraftWorker, readCt = 1): Promise<void> {
  const msg = { ...MOCK_QUEUE_MESSAGE, readCt };
  return (worker as unknown as { processJob: (j: unknown) => Promise<void> }).processJob(msg);
}

// ---------------------------------------------------------------------------
// §6.2 test 1: crash before submission
// ---------------------------------------------------------------------------

describe('G1 acceptance: crash before submission', () => {
  it('provider is called exactly once when a second process resumes a ready attempt', async () => {
    const db = new G1FakeDb();
    const client = makeClient(db);

    // First process: reserves (attempt 1 created atomically), then stops
    // while the attempt is still ready. No claim, no provider call.
    const first = (await client.rpc('reserve_draft_usage', {
      p_draft_generation_job_id: MOCK_JOB_ID,
    })) as { data: { status: string } };
    expect(first.data.status).toBe('NEWLY_RESERVED');
    expect(db.attempts).toHaveLength(1);
    expect(db.attempts[0].state).toBe('ready');
    expect(db.reservedCount).toBe(1);

    // Second process: same queue message, resumes the same attempt.
    const orchestrator = new FakeOrchestrator([{ kind: 'success' }]);
    await process(makeWorker(client, orchestrator));

    expect(orchestrator.dispatches).toBe(1);
    expect(db.attempts[0].state).toBe('succeeded');
    expect(db.drafts).toHaveLength(1);
    expect(db.draftCount).toBe(1);
    expect(db.reservedCount).toBe(0);
    expect(db.usageEvents).toHaveLength(1);
    expect(db.attempts[0].usageEventId).toBe(db.usageEvents[0].id);
  });
});

// ---------------------------------------------------------------------------
// §6.2 test 2: crash after submission before acknowledgement
// ---------------------------------------------------------------------------

describe('G1 acceptance: crash after submission before acknowledgement', () => {
  it('marks the attempt uncertain and never calls the provider again on recovery', async () => {
    const db = new G1FakeDb();
    const client = makeClient(db);

    // First delivery: claim commits, the provider accepts the call, then
    // the acknowledgement is lost (TIMEOUT after dispatch).
    const first = new FakeOrchestrator([{ kind: 'ambiguous', category: 'TIMEOUT' }]);
    await process(makeWorker(client, first));

    expect(first.dispatches).toBe(1);
    expect(db.attempts[0].state).toBe('submission_uncertain');
    expect(db.jobStatus).toBe('submission_uncertain');
    expect(db.failedJobs).toBe(1);
    // The legacy reservation is preserved, neither consumed nor released.
    expect(db.reservation).toBe('reserved');
    expect(db.reservedCount).toBe(1);
    expect(db.visibilityCalls).toBe(0);
    expect(db.archiveCodes).toEqual([]);

    // Recovery delivery: the reserve replay returns the uncertain
    // attempt; the worker must not generate at all.
    const second = new FakeOrchestrator([{ kind: 'success' }]);
    await process(makeWorker(client, second), 2);

    expect(second.generateCalls).toBe(0);
    expect(first.dispatches + second.dispatches).toBe(1);
    expect(db.drafts).toHaveLength(0);
  });

  it('recovers a claimed attempt with no recorded outcome as uncertain, with zero dispatches', async () => {
    const db = new G1FakeDb();
    const client = makeClient(db);

    // A worker reserved and claimed, then died before any outcome.
    await client.rpc('reserve_draft_usage', { p_draft_generation_job_id: MOCK_JOB_ID });
    const claim = (await client.rpc('claim_draft_model_submission', {
      p_attempt_id: db.attempts[0].id,
      p_provider: 'langdock',
      p_requested_model: 'gpt-5-mini',
      p_native_idempotency: false,
    })) as { data: { status: string } };
    expect(claim.data.status).toBe('CLAIMED');
    expect(db.attempts[0].state).toBe('submitting');

    const orchestrator = new FakeOrchestrator([{ kind: 'success' }]);
    await process(makeWorker(client, orchestrator), 2);

    expect(orchestrator.generateCalls).toBe(0);
    expect(orchestrator.dispatches).toBe(0);
    expect(db.attempts[0].state).toBe('submission_uncertain');
    expect(db.failedJobs).toBe(1);
    expect(db.reservation).toBe('reserved');
  });
});

// ---------------------------------------------------------------------------
// §6.2 test 3: conclusive pre-submission failure, exactly one successor
// ---------------------------------------------------------------------------

describe('G1 acceptance: conclusive pre-submission failure', () => {
  it('creates exactly one successor and dispatches only for the successor', async () => {
    const db = new G1FakeDb();
    const client = makeClient(db);
    const orchestrator = new FakeOrchestrator([
      { kind: 'local-failure', category: 'INVALID_REQUEST' },
      { kind: 'success' },
    ]);

    await process(makeWorker(client, orchestrator));

    expect(orchestrator.generateCalls).toBe(2);
    // The provider endpoint was dispatched only for the successor.
    expect(orchestrator.dispatches).toBe(1);
    expect(db.attempts).toHaveLength(2);
    expect(db.attempts[0].state).toBe('not_submitted');
    expect(db.attempts[1].state).toBe('succeeded');
    expect(db.attempts[1].predecessorId).toBe(db.attempts[0].id);
    // Quota was reserved once and consumed once, by the one legacy hold.
    expect(db.drafts).toHaveLength(1);
    expect(db.draftCount).toBe(1);
    expect(db.reservedCount).toBe(0);
    // The usage event carries the successor attempt's durable key.
    expect(db.usageEvents[0].requestId).toBe(db.attempts[1].key);
    expect(db.attempts[1].usageEventId).toBe(db.usageEvents[0].id);
  });
});

// ---------------------------------------------------------------------------
// §6.2 test 4: concurrent attempts are single-flight
// ---------------------------------------------------------------------------

describe('G1 acceptance: concurrent attempts', () => {
  it('produces one claim, one provider call, one draft, and one linked usage event', async () => {
    const db = new G1FakeDb();
    const client = makeClient(db);
    const orchestrator = new FakeOrchestrator([{ kind: 'success', delayMs: 60 }]);

    const workerA = makeWorker(client, orchestrator);
    const workerB = makeWorker(client, orchestrator);
    await Promise.all([process(workerA), process(workerB)]);

    expect(db.claimedCount).toBe(1);
    expect(orchestrator.dispatches).toBe(1);
    expect(db.drafts).toHaveLength(1);
    expect(db.usageEvents).toHaveLength(1);
    expect(db.attempts).toHaveLength(1);
    expect(db.attempts[0].usageEventId).toBe(db.usageEvents[0].id);
    expect(db.draftCount).toBe(1);
    expect(db.reservedCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// §6.3 additional worker tests
// ---------------------------------------------------------------------------

describe('G1 acceptance: persistence phase separation', () => {
  it('retries a one-time store_draft failure without calling the provider again', async () => {
    const db = new G1FakeDb();
    db.storeFailuresRemaining = 1;
    const client = makeClient(db);
    const orchestrator = new FakeOrchestrator([{ kind: 'success' }]);

    await process(makeWorker(client, orchestrator));

    expect(orchestrator.generateCalls).toBe(1);
    expect(orchestrator.dispatches).toBe(1);
    expect(db.storeCalls).toBe(2);
    expect(db.drafts).toHaveLength(1);
    expect(db.attempts[0].state).toBe('succeeded');
  });
});

describe('G1 acceptance: ambiguous categories are never retried', () => {
  const ambiguous: ProviderErrorCategory[] = [
    'NETWORK_FAILURE',
    'TIMEOUT',
    'HTTP_408',
    'HTTP_5XX',
    'MALFORMED_PROVIDER_RESPONSE',
    'UNKNOWN_FAILURE',
  ];

  for (const category of ambiguous) {
    it(`${category}: no visibility retry, no archive, attempt uncertain`, async () => {
      const db = new G1FakeDb();
      const client = makeClient(db);
      const orchestrator = new FakeOrchestrator([{ kind: 'ambiguous', category }]);

      await process(makeWorker(client, orchestrator));

      expect(orchestrator.generateCalls).toBe(1);
      expect(orchestrator.dispatches).toBe(1);
      expect(db.attempts[0].state).toBe('submission_uncertain');
      expect(db.visibilityCalls).toBe(0);
      expect(db.archiveCodes).toEqual([]);
      expect(db.reservation).toBe('reserved');
    });
  }
});

describe('G1 acceptance: proven provider rejection terminates the job', () => {
  it('HTTP 401 closes the attempt as provider_rejected and archives with the auth code', async () => {
    const db = new G1FakeDb();
    const client = makeClient(db);
    const orchestrator = new FakeOrchestrator([{ kind: 'rejected', httpStatus: 401 }]);

    await process(makeWorker(client, orchestrator));

    expect(orchestrator.dispatches).toBe(1);
    expect(db.attempts[0].state).toBe('provider_rejected');
    expect(db.archiveCodes).toEqual(['DRAFT_PROVIDER_AUTH_ERROR']);
    expect(db.reservation).toBe('released');
    expect(db.visibilityCalls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Agent 1 findings A2/A3: the actuals linkage must be crash-recoverable,
// and a completed dispatch rejected by output validation must settle its
// accounting before the job is terminated.
// ---------------------------------------------------------------------------

/** Drive the fake DB to a claimed attempt, as a first worker process did. */
async function seedClaimedAttempt(db: G1FakeDb, client: SupabaseClient): Promise<void> {
  await client.rpc('reserve_draft_usage', { p_draft_generation_job_id: MOCK_JOB_ID });
  const claim = (await client.rpc('claim_draft_model_submission', {
    p_attempt_id: db.attempts[0].id,
    p_provider: 'langdock',
    p_requested_model: 'gpt-5-mini',
    p_native_idempotency: false,
  })) as { data: { status: string } };
  expect(claim.data.status).toBe('CLAIMED');
}

async function seedRecordedSuccess(db: G1FakeDb, client: SupabaseClient): Promise<void> {
  await seedClaimedAttempt(db, client);
  await client.rpc('record_draft_model_submission_success', {
    p_attempt_id: db.attempts[0].id,
    p_provider_reference: 'provider-ref-1',
  });
  expect(db.attempts[0].state).toBe('succeeded');
}

const STORE_PARAMS = {
  p_draft_generation_job_id: MOCK_JOB_ID,
  p_business_profile_id: MOCK_BUSINESS_PROFILE_ID,
  p_conversation_id: '770e8400-e29b-41d4-a716-446655440000',
  p_source_message_id: MOCK_SOURCE_MESSAGE_ID,
  p_body: MOCK_DRAFT_TEXT,
  p_provider: 'langdock',
  p_model: 'gpt-5-mini',
};

describe('G1 finding A2: crash after store_draft, before usage recording', () => {
  it('hands the unrecorded charge to the operator flow instead of discarding the message', async () => {
    const db = new G1FakeDb();
    const client = makeClient(db);

    // First process: success recorded, draft stored (hold consumed),
    // then it died before recording usage. No event exists anywhere.
    await seedRecordedSuccess(db, client);
    await client.rpc('store_draft', STORE_PARAMS);
    expect(db.reservation).toBe('consumed');
    expect(db.usageEvents).toHaveLength(0);

    const orchestrator = new FakeOrchestrator([{ kind: 'success' }]);
    await process(makeWorker(client, orchestrator), 2);

    // No redispatch, and the stale message is NOT discarded by the
    // worker: discarding it would settle a job whose provider charge
    // was never recorded. Changed expectation (migration 048): before
    // 048 the message itself was the only reconciliation signal,
    // because a succeeded attempt could not enter the uncertainty
    // flow. Now the worker marks the attempt submission_uncertain —
    // the mark RPC settles the queue message and writes the
    // failed-job record — and an operator resolves the charge from
    // provider evidence. The consumed hold is left exactly as the
    // resolution finds it; nothing is consumed or released twice.
    expect(orchestrator.generateCalls).toBe(0);
    expect(db.queueDeleted).toBe(0);
    expect(db.attempts[0].usageEventId).toBeNull();
    expect(db.attempts[0].state).toBe('submission_uncertain');
    expect(db.jobStatus).toBe('submission_uncertain');
    expect(db.failedJobs).toBe(1);
    expect(db.reservation).toBe('consumed');
  });
});

describe('G1 finding A2: crash after usage recording, before linking', () => {
  it('redelivery finds the event by the attempt key, links it exactly once, and discards the message', async () => {
    const db = new G1FakeDb();
    const client = makeClient(db);

    // First process: success recorded, draft stored, usage recorded —
    // then it died before complete_draft_model_execution.
    await seedRecordedSuccess(db, client);
    await client.rpc('store_draft', STORE_PARAMS);
    await client.rpc('record_provider_usage', {
      p_organization_id: '660e8400-e29b-41d4-a716-446655440000',
      p_modality: 'text',
      p_provider: 'langdock',
      p_model: 'gpt-5-mini',
      p_quantities: { input_tokens: 1200, output_tokens: 340 },
      p_provider_reference: 'provider-ref-1',
      p_request_id: db.attempts[0].key,
      p_draft_generation_job_id: MOCK_JOB_ID,
      p_message_id: MOCK_SOURCE_MESSAGE_ID,
      p_metadata: { latency_ms: 5 },
    });
    expect(db.usageEvents).toHaveLength(1);
    expect(db.attempts[0].usageEventId).toBeNull();

    const orchestrator = new FakeOrchestrator([{ kind: 'success' }]);
    await process(makeWorker(client, orchestrator), 2);

    expect(orchestrator.generateCalls).toBe(0);
    // The pre-existing event was linked — not re-recorded, not duplicated.
    expect(db.usageEvents).toHaveLength(1);
    expect(db.attempts[0].usageEventId).toBe(db.usageEvents[0].id);
    expect(db.queueDeleted).toBe(1);
  });
});

describe('G1 finding A2: crash after submission success, before store_draft', () => {
  it('marks the succeeded attempt uncertain for operator resolution; no redispatch, hold preserved', async () => {
    const db = new G1FakeDb();
    const client = makeClient(db);

    // First process: success recorded, then it died. The hold is still
    // reserved, no draft exists, and the result text is gone — the
    // usage event can never be reconstructed from data, so nothing may
    // be treated as settled.
    await seedRecordedSuccess(db, client);
    expect(db.reservation).toBe('reserved');

    const orchestrator = new FakeOrchestrator([{ kind: 'success' }]);
    await process(makeWorker(client, orchestrator), 2);

    // Changed expectation (migration 048): before 048 the attempt and
    // the queue message were simply left in place, because no database
    // path could move a succeeded attempt into the resolution flow.
    // Now the worker marks it submission_uncertain (the RPC settles
    // the queue message itself, hence no worker-side delete) and the
    // operator resolves it from provider evidence. The guarantees that
    // do not change: no redispatch, the hold is neither consumed nor
    // released by the marking, and no usage event is fabricated.
    expect(orchestrator.generateCalls).toBe(0);
    expect(db.queueDeleted).toBe(0);
    expect(db.reservation).toBe('reserved');
    expect(db.attempts[0].usageEventId).toBeNull();
    expect(db.attempts[0].state).toBe('submission_uncertain');
    expect(db.jobStatus).toBe('submission_uncertain');
    expect(db.failedJobs).toBe(1);
  });

  it('does not mark a succeeded attempt uncertain when its event exists but the link failed', async () => {
    const db = new G1FakeDb();
    const client = makeClient(db);

    // First process: success recorded and usage recorded, then it died
    // before linking. The charge IS recorded; migration 048's gate
    // refuses to mark such an attempt uncertain (that would orphan the
    // recorded charge), so when the one-time link failure makes the
    // recovery report the event as unlinked, the worker must leave the
    // attempt succeeded and the message queued for a later redelivery
    // to repair the link.
    await seedRecordedSuccess(db, client);
    await client.rpc('record_provider_usage', {
      p_organization_id: '660e8400-e29b-41d4-a716-446655440000',
      p_modality: 'text',
      p_provider: 'langdock',
      p_model: 'gpt-5-mini',
      p_quantities: { input_tokens: 1200, output_tokens: 340 },
      p_provider_reference: 'provider-ref-1',
      p_request_id: db.attempts[0].key,
      p_draft_generation_job_id: MOCK_JOB_ID,
      p_message_id: MOCK_SOURCE_MESSAGE_ID,
      p_metadata: { latency_ms: 5 },
    });
    expect(db.usageEvents).toHaveLength(1);
    db.completeFailuresRemaining = 1;

    const orchestrator = new FakeOrchestrator([{ kind: 'success' }]);
    await process(makeWorker(client, orchestrator), 2);

    expect(orchestrator.generateCalls).toBe(0);
    expect(db.attempts[0].state).toBe('succeeded');
    expect(db.attempts[0].usageEventId).toBeNull();
    expect(db.failedJobs).toBe(0);
    expect(db.queueDeleted).toBe(0);
    expect(db.reservation).toBe('reserved');
  });
});

describe('G1 finding A2: in-process persistence failures after provider success', () => {
  it('retries a one-time usage-link failure without calling the provider or recording twice', async () => {
    const db = new G1FakeDb();
    db.completeFailuresRemaining = 1;
    const client = makeClient(db);
    const orchestrator = new FakeOrchestrator([{ kind: 'success' }]);

    await process(makeWorker(client, orchestrator));

    expect(orchestrator.generateCalls).toBe(1);
    expect(orchestrator.dispatches).toBe(1);
    expect(db.usageEvents).toHaveLength(1);
    expect(db.attempts[0].usageEventId).toBe(db.usageEvents[0].id);
    expect(db.queueDeleted).toBe(1);
  });

  it('retries a one-time usage-recording failure: the job no longer finishes with usage silently missing', async () => {
    const db = new G1FakeDb();
    db.usageFailuresRemaining = 1;
    const client = makeClient(db);
    const orchestrator = new FakeOrchestrator([{ kind: 'success' }]);

    await process(makeWorker(client, orchestrator));

    expect(orchestrator.dispatches).toBe(1);
    expect(db.drafts).toHaveLength(1);
    expect(db.usageEvents).toHaveLength(1);
    expect(db.attempts[0].usageEventId).toBe(db.usageEvents[0].id);
    expect(db.queueDeleted).toBe(1);
  });

  it('adopts the committed event when the recorder response was lost, instead of recording a duplicate', async () => {
    const db = new G1FakeDb();
    db.usageCommitThenFailRemaining = 1;
    const client = makeClient(db);
    const orchestrator = new FakeOrchestrator([{ kind: 'success' }]);

    await process(makeWorker(client, orchestrator));

    expect(orchestrator.dispatches).toBe(1);
    // Exactly one event exists, and it is the one the attempt links to.
    expect(db.usageEvents).toHaveLength(1);
    expect(db.attempts[0].usageEventId).toBe(db.usageEvents[0].id);
    expect(db.queueDeleted).toBe(1);
  });
});

describe('G1 finding A3: output-validation rejection settles accounting before archiving', () => {
  it('EMPTY_OUTPUT: usage recorded and linked under the attempt key, attempt closed as succeeded, then archived', async () => {
    const db = new G1FakeDb();
    const client = makeClient(db);
    const orchestrator = new FakeOrchestrator([
      { kind: 'output-rejected', category: 'EMPTY_OUTPUT' },
    ]);

    await process(makeWorker(client, orchestrator));

    expect(orchestrator.dispatches).toBe(1);
    // The attempt is closed accurately — not left in `submitting`.
    expect(db.attempts[0].state).toBe('succeeded');
    expect(db.attempts[0].providerReference).toBe('provider-ref-1');
    // The provider's usage is on the actuals ledger, under the
    // attempt's deterministic key, and linked to the attempt.
    expect(db.usageEvents).toHaveLength(1);
    expect(db.usageEvents[0].requestId).toBe(db.attempts[0].key);
    expect(db.usageEvents[0].providerReference).toBe('provider-ref-1');
    expect(db.attempts[0].usageEventId).toBe(db.usageEvents[0].id);
    // Terminal handling happened only after the accounting settled.
    expect(db.archiveCodes).toEqual(['DRAFT_PROVIDER_EMPTY_OUTPUT']);
    expect(db.reservation).toBe('released');
    expect(db.ops.indexOf('record_provider_usage')).toBeGreaterThanOrEqual(0);
    expect(db.ops.indexOf('record_provider_usage')).toBeLessThan(
      db.ops.indexOf('archive_draft_failed_job')
    );
    expect(db.ops.indexOf('complete_draft_model_execution')).toBeLessThan(
      db.ops.indexOf('archive_draft_failed_job')
    );
    expect(db.drafts).toHaveLength(0);
  });

  it('OUTPUT_TOO_LONG: same settlement, archived with the too-long code', async () => {
    const db = new G1FakeDb();
    const client = makeClient(db);
    const orchestrator = new FakeOrchestrator([
      { kind: 'output-rejected', category: 'OUTPUT_TOO_LONG' },
    ]);

    await process(makeWorker(client, orchestrator));

    expect(orchestrator.dispatches).toBe(1);
    expect(db.attempts[0].state).toBe('succeeded');
    expect(db.usageEvents).toHaveLength(1);
    expect(db.usageEvents[0].requestId).toBe(db.attempts[0].key);
    expect(db.attempts[0].usageEventId).toBe(db.usageEvents[0].id);
    expect(db.archiveCodes).toEqual(['DRAFT_PROVIDER_OUTPUT_TOO_LONG']);
    expect(db.reservation).toBe('released');
  });

  it('a usage recorder that keeps failing blocks the archive: the hold is not released on an unsettled accounting question', async () => {
    const db = new G1FakeDb();
    db.usageFailuresRemaining = 99;
    const client = makeClient(db);
    const orchestrator = new FakeOrchestrator([
      { kind: 'output-rejected', category: 'EMPTY_OUTPUT' },
    ]);

    await process(makeWorker(client, orchestrator));

    expect(orchestrator.dispatches).toBe(1);
    expect(db.usageEvents).toHaveLength(0);
    // No archive, no release, no queue deletion. The attempt's success
    // was recorded (stage one of the settlement), so the dispatch is
    // visibly executed-but-unlinked rather than silently dropped.
    expect(db.archiveCodes).toEqual([]);
    expect(db.reservation).toBe('reserved');
    expect(db.queueDeleted).toBe(0);
    expect(db.attempts[0].state).toBe('succeeded');
    expect(db.attempts[0].usageEventId).toBeNull();
  });
});
