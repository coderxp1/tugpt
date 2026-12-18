/**
 * @file draft-worker-cutover.test.ts
 * @description The Step 5 authority seam switch (UNIFIED-ACCOUNTING-
 * CUTOVER-DESIGN.md §1.2.1/§1.2.2; migration 20261129000054).
 *
 * The worker decides a job's accounting authority by PRE-CHECKING
 * what the job already carries, never by minting first:
 *
 *   - a job linked to a 041 reservation executes through
 *     begin_draft_entitlement_execution and never touches the
 *     legacy seam (the database denies linked jobs there anyway);
 *   - a job with an existing legacy hold drains under the legacy
 *     seam even when its organization's cutover flag is on;
 *   - a job with no authority yet consults the per-organization
 *     'draft_entitlement_cutover' flag: off -> legacy seam; on ->
 *     the shadow lifecycle reserves + links, then begin runs;
 *   - a 041 denial in shadow mode is suppressed (enforcement stays
 *     disabled): the job falls back to the legacy seam;
 *   - a lapsed 041 hold reported by begin is revived through the
 *     lifecycle's idempotent reserve and begin is retried once; a
 *     hold still expired after revival is a quota denial, not a
 *     loop and not a legacy mint;
 *   - the pre-submission successor is created by the SAME authority
 *     that created attempt 1 (the authority is threaded through
 *     processJob);
 *   - a failed pre-check read guesses nothing: the job takes the
 *     pre-claim queue retry, with no reserve of either kind.
 */

import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { DraftWorker } from '../src/draft-worker';
import {
  createMockClient,
  createMockOrchestrator,
  MOCK_BUSINESS_PROFILE_ID,
  MOCK_DRAFT_CONFIG,
  MOCK_DRAFT_TEXT,
  MOCK_JOB_ID,
  MOCK_JOB_ROW,
  MOCK_MODEL,
  MOCK_PROVIDER,
  MOCK_PROVIDER_REFERENCE,
  MOCK_QUEUE_MESSAGE,
  MOCK_SOURCE_MESSAGE_ID,
  MOCK_SOURCE_TEXT,
  MOCK_USAGE,
  type MockQueryConfig,
  type MockRpcConfig,
} from './fixtures/draft-fixtures';

const RESERVATION_ID = 'dd0e8400-e29b-41d4-a716-446655440000';
const ATTEMPT_1_ID = 'aa0e8400-e29b-41d4-a716-446655440001';
const ATTEMPT_2_ID = 'aa0e8400-e29b-41d4-a716-446655440002';

const LINKED_JOB_ROW = {
  ...MOCK_JOB_ROW,
  entitlement_reservation_id: RESERVATION_ID,
};

function beginDescriptor(attemptId: string, attemptNo: number) {
  return {
    status: 'NEWLY_RESERVED',
    reason: null,
    execution_attempt_id: attemptId,
    execution_attempt_no: attemptNo,
    execution_state: 'ready',
    execution_idempotency_key: `draft-model:${MOCK_JOB_ID}:${attemptNo}`,
    execution_replayed: false,
  };
}

/** Flag reader that answers per key, as production does. */
function flags(draft: boolean, cutover: boolean) {
  return (params: Record<string, unknown>) => ({
    data: params.p_flag_key === 'draft_entitlement_cutover' ? cutover : draft,
    error: null,
  });
}

function baseQuery(jobRow: Record<string, unknown>): MockQueryConfig {
  return {
    draft_generation_jobs: {
      filters: { id: MOCK_JOB_ID },
      data: jobRow,
    },
    messages: {
      filters: { id: MOCK_SOURCE_MESSAGE_ID },
      data: { body: MOCK_SOURCE_TEXT },
    },
    ai_draft_configs: {
      filters: { business_profile_id: MOCK_BUSINESS_PROFILE_ID },
      data: MOCK_DRAFT_CONFIG,
    },
  };
}

function baseRpc(overrides: MockRpcConfig): MockRpcConfig {
  return {
    is_feature_enabled: flags(true, false),
    store_draft: { data: MOCK_JOB_ID, error: null },
    record_provider_usage: { data: 'usage-event-id', error: null },
    delete_draft_generation_job: { data: true, error: null },
    skip_draft_job: { data: true, error: null },
    set_draft_generation_visibility: { data: true, error: null },
    ...overrides,
  };
}

function makeWorker(client: SupabaseClient, orchestrator: unknown) {
  const worker = new DraftWorker(
    client,
    orchestrator as { generateDraft: (req: unknown) => Promise<unknown> },
    { pollIntervalMs: 100, visibilityTimeoutSeconds: 30 }
  );
  return (job: unknown) =>
    (
      worker as unknown as {
        processJob: (job: unknown) => Promise<void>;
      }
    ).processJob(job);
}

function rpcNames(client: SupabaseClient): string[] {
  return (
    client as unknown as { rpc: { mock: { calls: unknown[][] } } }
  ).rpc.mock.calls.map((c) => c[0] as string);
}

describe('DraftWorker Step 5 authority seam switch', () => {
  it('executes a linked job through begin only: no legacy reserve, no new 041 reserve', async () => {
    const client = createMockClient(
      baseRpc({
        begin_draft_entitlement_execution: {
          data: beginDescriptor(ATTEMPT_1_ID, 1),
          error: null,
        },
      }),
      baseQuery(LINKED_JOB_ROW)
    );
    const orchestrator = createMockOrchestrator('success');
    const processJob = makeWorker(client, orchestrator);

    await processJob(MOCK_QUEUE_MESSAGE);

    const names = rpcNames(client);
    expect(names).toContain('begin_draft_entitlement_execution');
    expect(names).not.toContain('reserve_draft_usage');
    expect(names).not.toContain('reserve_entitlement');
    expect(names).not.toContain('link_draft_entitlement_reservation');
    expect(names).toContain('store_draft');
    expect(orchestrator.generateDraft).toHaveBeenCalledOnce();
  });

  it('drains a pre-cutover job under the legacy seam even with the cutover flag on', async () => {
    const query = baseQuery(MOCK_JOB_ROW);
    query.draft_usage_reservations = {
      filters: { draft_generation_job_id: MOCK_JOB_ID },
      data: { draft_generation_job_id: MOCK_JOB_ID },
    };
    const client = createMockClient(
      baseRpc({
        is_feature_enabled: flags(true, true),
        reserve_draft_usage: {
          data: { status: 'NEWLY_RESERVED', reason: null },
          error: null,
        },
      }),
      query
    );
    const orchestrator = createMockOrchestrator('success');
    const processJob = makeWorker(client, orchestrator);

    await processJob(MOCK_QUEUE_MESSAGE);

    const names = rpcNames(client);
    expect(names).toContain('reserve_draft_usage');
    expect(names).not.toContain('begin_draft_entitlement_execution');
    expect(names).not.toContain('reserve_entitlement');
    expect(names).toContain('store_draft');
  });

  it('uses the legacy seam for a job with no authority when the cutover flag is off', async () => {
    const client = createMockClient(
      baseRpc({
        is_feature_enabled: flags(true, false),
        reserve_draft_usage: {
          data: { status: 'NEWLY_RESERVED', reason: null },
          error: null,
        },
      }),
      baseQuery(MOCK_JOB_ROW)
    );
    const orchestrator = createMockOrchestrator('success');
    const processJob = makeWorker(client, orchestrator);

    await processJob(MOCK_QUEUE_MESSAGE);

    const names = rpcNames(client);
    expect(names).toContain('reserve_draft_usage');
    expect(names).not.toContain('reserve_entitlement');
    expect(names).not.toContain('begin_draft_entitlement_execution');
  });

  it('reserves, links, then begins for a job with no authority when the cutover flag is on', async () => {
    const client = createMockClient(
      baseRpc({
        is_feature_enabled: flags(true, true),
        reserve_entitlement: {
          data: {
            reserved: true,
            reservation_id: RESERVATION_ID,
            replayed: false,
            denial_reason: null,
          },
          error: null,
        },
        link_draft_entitlement_reservation: {
          data: [{ reservation_id: RESERVATION_ID, linked: true, replayed: false }],
          error: null,
        },
        begin_draft_entitlement_execution: {
          data: beginDescriptor(ATTEMPT_1_ID, 1),
          error: null,
        },
      }),
      baseQuery(MOCK_JOB_ROW)
    );
    const orchestrator = createMockOrchestrator('success');
    const processJob = makeWorker(client, orchestrator);

    await processJob(MOCK_QUEUE_MESSAGE);

    const names = rpcNames(client);
    expect(names).not.toContain('reserve_draft_usage');
    expect(names.indexOf('reserve_entitlement')).toBeGreaterThanOrEqual(0);
    expect(names.indexOf('reserve_entitlement')).toBeLessThan(
      names.indexOf('link_draft_entitlement_reservation')
    );
    expect(names.indexOf('link_draft_entitlement_reservation')).toBeLessThan(
      names.indexOf('begin_draft_entitlement_execution')
    );
    expect(names).toContain('store_draft');
    expect(orchestrator.generateDraft).toHaveBeenCalledOnce();
  });

  it('falls back to the legacy seam when the 041 reserve is denied in shadow mode', async () => {
    const client = createMockClient(
      baseRpc({
        is_feature_enabled: flags(true, true),
        reserve_entitlement: {
          data: {
            reserved: false,
            reservation_id: null,
            replayed: false,
            denial_reason: 'exceeded',
          },
          error: null,
        },
        reserve_draft_usage: {
          data: { status: 'NEWLY_RESERVED', reason: null },
          error: null,
        },
      }),
      baseQuery(MOCK_JOB_ROW)
    );
    const orchestrator = createMockOrchestrator('success');
    const processJob = makeWorker(client, orchestrator);

    await processJob(MOCK_QUEUE_MESSAGE);

    const names = rpcNames(client);
    expect(names).toContain('reserve_entitlement');
    expect(names).toContain('reserve_draft_usage');
    expect(names).not.toContain('begin_draft_entitlement_execution');
    // The denial never stopped the job: it generated and stored.
    expect(orchestrator.generateDraft).toHaveBeenCalledOnce();
    expect(names).toContain('store_draft');
  });

  it('revives a lapsed hold and begins again when begin reports RESERVATION_EXPIRED', async () => {
    let beginCalls = 0;
    const client = createMockClient(
      baseRpc({
        begin_draft_entitlement_execution: () => {
          beginCalls++;
          return beginCalls === 1
            ? {
                data: {
                  status: 'RESERVATION_EXPIRED',
                  reason: 'ENTITLEMENT_RESERVATION_EXPIRED',
                  execution_attempt_id: ATTEMPT_1_ID,
                  execution_attempt_no: 1,
                  execution_state: 'ready',
                  execution_idempotency_key: `draft-model:${MOCK_JOB_ID}:1`,
                  execution_replayed: true,
                },
                error: null,
              }
            : { data: beginDescriptor(ATTEMPT_1_ID, 1), error: null };
        },
        reserve_entitlement: {
          data: {
            reserved: true,
            reservation_id: RESERVATION_ID,
            replayed: true,
            denial_reason: null,
          },
          error: null,
        },
        link_draft_entitlement_reservation: {
          data: [{ reservation_id: RESERVATION_ID, linked: false, replayed: true }],
          error: null,
        },
      }),
      baseQuery(LINKED_JOB_ROW)
    );
    const orchestrator = createMockOrchestrator('success');
    const processJob = makeWorker(client, orchestrator);

    await processJob(MOCK_QUEUE_MESSAGE);

    const names = rpcNames(client);
    expect(beginCalls).toBe(2);
    expect(names.filter((n) => n === 'reserve_entitlement')).toHaveLength(1);
    expect(names).not.toContain('reserve_draft_usage');
    expect(names).toContain('store_draft');
    expect(orchestrator.generateDraft).toHaveBeenCalledOnce();
  });

  it('turns a still-expired hold into a quota denial instead of looping or minting legacy', async () => {
    const client = createMockClient(
      baseRpc({
        begin_draft_entitlement_execution: {
          data: {
            status: 'RESERVATION_EXPIRED',
            reason: 'ENTITLEMENT_RESERVATION_EXPIRED',
            execution_attempt_id: ATTEMPT_1_ID,
            execution_attempt_no: 1,
            execution_state: 'ready',
            execution_idempotency_key: `draft-model:${MOCK_JOB_ID}:1`,
            execution_replayed: true,
          },
          error: null,
        },
        reserve_entitlement: {
          data: {
            reserved: true,
            reservation_id: RESERVATION_ID,
            replayed: true,
            denial_reason: null,
          },
          error: null,
        },
        link_draft_entitlement_reservation: {
          data: [{ reservation_id: RESERVATION_ID, linked: false, replayed: true }],
          error: null,
        },
      }),
      baseQuery(LINKED_JOB_ROW)
    );
    const orchestrator = createMockOrchestrator('success');
    const processJob = makeWorker(client, orchestrator);

    await processJob(MOCK_QUEUE_MESSAGE);

    const calls = (
      client as unknown as { rpc: { mock: { calls: unknown[][] } } }
    ).rpc.mock.calls;
    const names = rpcNames(client);
    expect(names.filter((n) => n === 'begin_draft_entitlement_execution')).toHaveLength(2);
    expect(names).not.toContain('reserve_draft_usage');
    expect(orchestrator.generateDraft).not.toHaveBeenCalled();
    const skipCall = calls.find((c) => c[0] === 'skip_draft_job') as
      | [string, Record<string, unknown>]
      | undefined;
    expect(skipCall).toBeDefined();
    expect(skipCall![1].p_skip_reason).toBe('QUOTA_DENIED');
  });

  it('creates the pre-submission successor through begin again, never the legacy seam', async () => {
    let beginCalls = 0;
    const client = createMockClient(
      baseRpc({
        begin_draft_entitlement_execution: () => {
          beginCalls++;
          return {
            data: beginDescriptor(
              beginCalls === 1 ? ATTEMPT_1_ID : ATTEMPT_2_ID,
              beginCalls
            ),
            error: null,
          };
        },
      }),
      baseQuery(LINKED_JOB_ROW)
    );
    const orchestrator = {
      generateDraft: vi
        .fn()
        .mockResolvedValueOnce({
          success: false as const,
          error: { provider: 'langdock', category: 'INVALID_CONFIGURATION' },
        })
        .mockResolvedValue({
          success: true as const,
          result: {
            text: MOCK_DRAFT_TEXT,
            provider: MOCK_PROVIDER,
            model: MOCK_MODEL,
            latencyMs: 150,
            providerReference: MOCK_PROVIDER_REFERENCE,
            usage: MOCK_USAGE,
          },
        }),
    };
    const processJob = makeWorker(client, orchestrator);

    await processJob(MOCK_QUEUE_MESSAGE);

    const names = rpcNames(client);
    expect(beginCalls).toBe(2);
    expect(names).toContain('record_draft_model_pre_submission_failure');
    expect(names).not.toContain('reserve_draft_usage');
    expect(names).toContain('store_draft');
  });

  it('guesses no authority when the pre-check read fails: queue retry, no reserve of either kind', async () => {
    const query = baseQuery(MOCK_JOB_ROW);
    query.draft_usage_reservations = {
      filters: { draft_generation_job_id: MOCK_JOB_ID },
      data: null,
      error: { code: 'PGRST000', message: 'connection dropped' },
    };
    const client = createMockClient(
      baseRpc({
        is_feature_enabled: flags(true, true),
        reserve_draft_usage: {
          data: { status: 'NEWLY_RESERVED', reason: null },
          error: null,
        },
      }),
      query
    );
    const orchestrator = createMockOrchestrator('success');
    const processJob = makeWorker(client, orchestrator);

    await processJob(MOCK_QUEUE_MESSAGE);

    const names = rpcNames(client);
    expect(names).not.toContain('reserve_draft_usage');
    expect(names).not.toContain('reserve_entitlement');
    expect(names).not.toContain('begin_draft_entitlement_execution');
    expect(orchestrator.generateDraft).not.toHaveBeenCalled();
    expect(names).toContain('set_draft_generation_visibility');
  });
});
