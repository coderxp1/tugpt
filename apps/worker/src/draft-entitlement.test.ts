import { describe, expect, it } from 'vitest';

import {
  DraftEntitlementError,
  DraftEntitlementLifecycle,
  draftEntitlementKey,
  type EntitlementRpcClient,
} from './draft-entitlement';

const ORG = 'aaaaaaaa-5100-0000-0000-000000000001';
const JOB = '99999999-5100-0000-0000-0000000000aa';
const RES = '77777777-5100-0000-0000-0000000000bb';

interface RpcCall {
  fn: string;
  args: Record<string, unknown>;
}

type RpcResult = { data: unknown; error: { message: string } | null };

/** A recording mock: handlers map fn name -> result (or a function
 *  of the args). Unlisted functions throw, so a test fails loudly
 *  if the lifecycle calls anything it should not. */
function mockClient(handlers: Record<string, RpcResult | ((args: Record<string, unknown>) => RpcResult)>) {
  const calls: RpcCall[] = [];
  const client: EntitlementRpcClient = {
    async rpc(fn, args) {
      calls.push({ fn, args });
      const h = handlers[fn];
      if (!h) throw new Error(`unexpected rpc: ${fn}`);
      return typeof h === 'function' ? h(args) : h;
    },
  };
  return { client, calls };
}

const ok = (data: unknown): RpcResult => ({ data, error: null });
const err = (message: string): RpcResult => ({ data: null, error: { message } });

function reservedPayload(overrides: Record<string, unknown> = {}): RpcResult {
  return ok({
    reserved: true,
    reservation_id: RES,
    replayed: false,
    granted: true,
    allowance: 10,
    used: 1,
    source: 'plan',
    denial_reason: null,
    ...overrides,
  });
}

function linkRow(overrides: Record<string, unknown> = {}): RpcResult {
  return ok([{ reservation_id: RES, linked: true, replayed: false, ...overrides }]);
}

describe('draftEntitlementKey', () => {
  it('is the §1.3 execution identity for attempt 1', () => {
    expect(draftEntitlementKey(JOB)).toBe(`draft-model:${JOB}:1`);
  });
});

describe('isCutoverEnabled', () => {
  it('is true only when the flag RPC answers true', async () => {
    const { client } = mockClient({ is_feature_enabled: ok(true) });
    await expect(new DraftEntitlementLifecycle(client).isCutoverEnabled(ORG)).resolves.toBe(true);
  });

  it('defaults to legacy on false, null, and RPC error', async () => {
    for (const result of [ok(false), ok(null), err('boom')]) {
      const { client } = mockClient({ is_feature_enabled: result });
      await expect(new DraftEntitlementLifecycle(client).isCutoverEnabled(ORG)).resolves.toBe(false);
    }
  });

  it('reads the draft_entitlement_cutover flag through the sanctioned reader', async () => {
    const { client, calls } = mockClient({ is_feature_enabled: ok(false) });
    await new DraftEntitlementLifecycle(client).isCutoverEnabled(ORG);
    expect(calls).toEqual([
      {
        fn: 'is_feature_enabled',
        args: { p_organization_id: ORG, p_flag_key: 'draft_entitlement_cutover' },
      },
    ]);
  });
});

describe('reserveShadow', () => {
  it('reserves one ai_drafts unit under the execution key, then links the job', async () => {
    const { client, calls } = mockClient({
      reserve_entitlement: reservedPayload(),
      link_draft_entitlement_reservation: linkRow(),
    });
    const result = await new DraftEntitlementLifecycle(client).reserveShadow(ORG, JOB);
    expect(result).toEqual({ kind: 'reserved', reservationId: RES, replayed: false });
    expect(calls[0]).toEqual({
      fn: 'reserve_entitlement',
      args: {
        p_organization_id: ORG,
        p_metric: 'ai_drafts',
        p_units: 1,
        p_idempotency_key: `draft-model:${JOB}:1`,
      },
    });
    expect(calls[1]).toEqual({
      fn: 'link_draft_entitlement_reservation',
      args: { p_draft_generation_job_id: JOB },
    });
  });

  it('propagates replay from either the reserve or the link (crash recovery)', async () => {
    const { client } = mockClient({
      reserve_entitlement: reservedPayload({ replayed: true }),
      link_draft_entitlement_reservation: linkRow({ linked: false, replayed: true }),
    });
    const result = await new DraftEntitlementLifecycle(client).reserveShadow(ORG, JOB);
    expect(result).toEqual({ kind: 'reserved', reservationId: RES, replayed: true });
  });

  it('suppresses a denial in shadow mode and links nothing', async () => {
    const { client, calls } = mockClient({
      reserve_entitlement: ok({
        reserved: false,
        reservation_id: null,
        replayed: false,
        granted: true,
        allowance: 10,
        used: 10,
        source: 'plan',
        denial_reason: 'exceeded',
      }),
    });
    const result = await new DraftEntitlementLifecycle(client).reserveShadow(ORG, JOB);
    expect(result).toEqual({ kind: 'shadow_denied', denialReason: 'exceeded' });
    expect(calls.map((c) => c.fn)).toEqual(['reserve_entitlement']);
  });

  it('throws on a reserve RPC error (pre-dispatch integrity failure)', async () => {
    const { client } = mockClient({ reserve_entitlement: err('db down') });
    await expect(new DraftEntitlementLifecycle(client).reserveShadow(ORG, JOB)).rejects.toBeInstanceOf(
      DraftEntitlementError,
    );
  });

  it('throws when the link names a different reservation than the reserve', async () => {
    const { client } = mockClient({
      reserve_entitlement: reservedPayload(),
      link_draft_entitlement_reservation: linkRow({
        reservation_id: '88888888-5100-0000-0000-0000000000cc',
      }),
    });
    await expect(new DraftEntitlementLifecycle(client).reserveShadow(ORG, JOB)).rejects.toMatchObject({
      code: 'LINK_MISMATCH',
    });
  });

  it('reports legacy_authority (never throws) when the link refuses a live legacy hold', async () => {
    // Post-G1, every job that ran the legacy seam holds a legacy
    // reservation and (atomically) its attempt 1. If such a
    // pre-cutover job is redelivered after the flag flips on, the
    // database refuses the link with P3B18
    // DRAFT_DUAL_ACCOUNTING_AUTHORITY: the job finishes under the
    // legacy authority (§1.2.1), so the lifecycle reports it as a
    // result the seam can act on, not as an integrity failure.
    const { client, calls } = mockClient({
      reserve_entitlement: reservedPayload(),
      link_draft_entitlement_reservation: err(
        'DRAFT_DUAL_ACCOUNTING_AUTHORITY: Job holds a live legacy draft reservation',
      ),
    });
    const result = await new DraftEntitlementLifecycle(client).reserveShadow(ORG, JOB);
    expect(result).toEqual({ kind: 'legacy_authority' });
    expect(calls.map((c) => c.fn)).toEqual([
      'reserve_entitlement',
      'link_draft_entitlement_reservation',
    ]);
  });

  it('still throws on a generic link RPC error (pre-dispatch integrity failure)', async () => {
    const { client } = mockClient({
      reserve_entitlement: reservedPayload(),
      link_draft_entitlement_reservation: err('db down'),
    });
    await expect(new DraftEntitlementLifecycle(client).reserveShadow(ORG, JOB)).rejects.toMatchObject({
      code: 'LINK_RPC_ERROR',
    });
  });
});

describe('flagBeforeDispatch', () => {
  it('flags with the execution identity as provider_ref (§1.2.5)', async () => {
    const { client, calls } = mockClient({ flag_entitlement_reconciliation: ok(true) });
    await new DraftEntitlementLifecycle(client).flagBeforeDispatch(RES, JOB);
    expect(calls).toEqual([
      {
        fn: 'flag_entitlement_reconciliation',
        args: {
          p_reservation_id: RES,
          p_provider_ref: `draft-model:${JOB}:1`,
          p_note: 'draft cutover: dispatch under execution identity',
        },
      },
    ]);
  });

  it('throws when the flag is refused or errors: no dispatch on an unflagged hold (I3)', async () => {
    for (const result of [ok(false), err('nope')]) {
      const { client } = mockClient({ flag_entitlement_reconciliation: result });
      await expect(
        new DraftEntitlementLifecycle(client).flagBeforeDispatch(RES, JOB),
      ).rejects.toBeInstanceOf(DraftEntitlementError);
    }
  });
});

describe('settle', () => {
  async function flaggedLifecycle(extra: Record<string, RpcResult>) {
    const { client, calls } = mockClient({
      flag_entitlement_reconciliation: ok(true),
      ...extra,
    });
    const lifecycle = new DraftEntitlementLifecycle(client);
    await lifecycle.flagBeforeDispatch(RES, JOB);
    calls.length = 0;
    return { lifecycle, calls };
  }

  it('success after flag reconciles consumed with the reported units', async () => {
    const { lifecycle, calls } = await flaggedLifecycle({
      reconcile_entitlement_reservation: ok(true),
    });
    const result = await lifecycle.settle(RES, { type: 'success', reportedUnits: 1 });
    expect(result).toEqual({ action: 'consumed', applied: true, error: null });
    expect(calls).toEqual([
      {
        fn: 'reconcile_entitlement_reservation',
        args: { p_reservation_id: RES, p_outcome: 'consumed', p_actual_units: 1 },
      },
    ]);
  });

  it('success without a flag consumes the plain hold', async () => {
    const { client, calls } = mockClient({ consume_entitlement_reservation: ok(true) });
    const result = await new DraftEntitlementLifecycle(client).settle(RES, { type: 'success' });
    expect(result).toEqual({ action: 'consumed', applied: true, error: null });
    expect(calls[0].fn).toBe('consume_entitlement_reservation');
  });

  it('definitive pre-submission failure after flag reconciles released', async () => {
    const { lifecycle, calls } = await flaggedLifecycle({
      reconcile_entitlement_reservation: ok(true),
    });
    const result = await lifecycle.settle(RES, { type: 'definitive_pre_submission_failure' });
    expect(result).toEqual({ action: 'released', applied: true, error: null });
    expect(calls[0].args).toMatchObject({ p_outcome: 'released' });
  });

  it('definitive pre-submission failure without a flag uses the ordinary release', async () => {
    const { client, calls } = mockClient({ release_entitlement_reservation: ok(true) });
    const result = await new DraftEntitlementLifecycle(client).settle(RES, {
      type: 'definitive_pre_submission_failure',
    });
    expect(result).toEqual({ action: 'released', applied: true, error: null });
    expect(calls[0].fn).toBe('release_entitlement_reservation');
  });

  it('ambiguous outcome makes ZERO rpc calls and leaves the reservation pending (I4)', async () => {
    const { lifecycle, calls } = await flaggedLifecycle({});
    const result = await lifecycle.settle(RES, { type: 'ambiguous' });
    expect(result).toEqual({ action: 'left_pending', applied: false, error: null });
    expect(calls).toEqual([]);
  });

  it('a settle RPC error is reported in the result, never thrown into the finished job', async () => {
    const { client } = mockClient({ consume_entitlement_reservation: err('db down') });
    const result = await new DraftEntitlementLifecycle(client).settle(RES, { type: 'success' });
    expect(result).toEqual({ action: 'consumed', applied: false, error: 'db down' });
  });
});
