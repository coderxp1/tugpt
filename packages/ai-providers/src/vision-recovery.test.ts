/**
 * Vision recovery battery. ChatGPT's ninth-update instruction: a
 * temporary provider failure must not disable a model indefinitely,
 * and a genuine capability failure must not be waved away. What is
 * defended:
 *
 *   - Failures are classified at the registry boundary: transient
 *     (provider availability) vs capability (the provider answered and
 *     rejected the capability) vs unknown (conservative).
 *   - Recovery is a controlled path: temporarily_unavailable ->
 *     (operator request) -> verification_pending -> (fresh complete
 *     probe record) -> verified. Never automatic, never by timer,
 *     never by a bare probe submission, a stale record, a declaration,
 *     or the first-verification path.
 *   - A capability (or unknown) failure restores only on CHANGED
 *     EVIDENCE named in the request; a refusal is recorded in the
 *     operator-visible history.
 *   - Repeated transient failures escalate operator visibility while
 *     the model stays out of the usable set — no silent rerouting.
 *   - Every transition lands in the state history with actor, time and
 *     evidence, behind the store interface.
 *   - The live probe execution pack is pinned: all ten cases, a fixed
 *     budget of billable calls. The pack is specification only; no
 *     probe is executed here.
 */
import { describe, expect, it } from 'vitest';
import {
  InMemoryVisionCapabilityStore,
  VisionCapabilityRegistry,
  classifyVisionFailure,
  toPublicVisionCapability,
  type VisionVerificationRecord,
} from './vision-capability-registry';
import {
  VISION_PROBE_CASES,
  VISION_PROBE_EXECUTION_PLAN,
  VISION_PROBE_TOTAL_PROVIDER_CALLS,
} from './vision-probe';

const PROVIDER = 'langdock';
const MODEL = 'model-a';
const OPERATOR = 'operator-paul';
const T = (h: number) => `2026-12-16T${String(h).padStart(2, '0')}:00:00.000Z`;

function successRecord(at: string): VisionVerificationRecord {
  return {
    provider: PROVIDER,
    model: MODEL,
    verifiedAt: at,
    endpointIdentity: 'langdock-eu-endpoint-1',
    probeId: 'staging-vision-probe-v1',
    outcome: 'success',
  };
}

function registry() {
  return new VisionCapabilityRegistry(new InMemoryVisionCapabilityStore());
}

/** A model that was declared, probed and verified at T(1). */
async function verifiedRegistry() {
  const r = registry();
  await r.declareVisionSupport(PROVIDER, MODEL, { actor: OPERATOR, at: T(0) });
  await r.beginVerification(PROVIDER, MODEL, { actor: OPERATOR, at: T(0) });
  await r.recordProbeSuccess(successRecord(T(1)));
  return r;
}

describe('failure classification at the registry boundary', () => {
  it('provider-availability categories classify as transient', () => {
    for (const c of ['NETWORK_FAILURE', 'TIMEOUT', 'HTTP_408', 'HTTP_429', 'HTTP_5XX']) {
      expect(classifyVisionFailure(c)).toBe('transient');
    }
  });

  it('answered-and-rejected categories classify as capability', () => {
    for (const c of ['HTTP_400', 'HTTP_404', 'HTTP_422', 'INVALID_REQUEST', 'MALFORMED_PROVIDER_RESPONSE', 'EMPTY_OUTPUT', 'OUTPUT_TOO_LONG']) {
      expect(classifyVisionFailure(c)).toBe('capability');
    }
  });

  it('credential, configuration and unrecognized categories classify as unknown, never transient', () => {
    for (const c of ['HTTP_401', 'HTTP_403', 'INVALID_CONFIGURATION', 'UNKNOWN_FAILURE', 'SOMETHING_UNLISTED', '']) {
      expect(classifyVisionFailure(c)).toBe('unknown');
    }
  });

  it('the classification is stored on the failure record with its evidence', async () => {
    const r = await verifiedRegistry();
    const entry = await r.recordCallFailure({
      provider: PROVIDER,
      model: MODEL,
      recordedAt: T(2),
      errorCategory: 'HTTP_5XX',
      evidence: 'Langdock returned 503 for every vision call in the window.',
    });
    expect(entry.lastFailure?.failureClass).toBe('transient');
    expect(entry.lastFailure?.evidence).toContain('503');
  });
});

describe('transient failure: controlled recovery restores verified', () => {
  it('unavailable -> requested -> pending (still unusable) -> fresh probe -> verified', async () => {
    const r = await verifiedRegistry();
    await r.recordCallFailure({ provider: PROVIDER, model: MODEL, recordedAt: T(2), errorCategory: 'TIMEOUT' });
    expect(await r.getState(PROVIDER, MODEL)).toBe('temporarily_unavailable');
    expect(await r.usableModels(PROVIDER)).toEqual([]);

    const pending = await r.requestReverification(PROVIDER, MODEL, {
      requestedBy: OPERATOR,
      requestedAt: T(3),
    });
    expect(pending.state).toBe('verification_pending');
    expect(pending.recovery?.basisFailureClass).toBe('transient');
    // Pending-after-failure is NOT usable and does not project as vision.
    expect(await r.usableModels(PROVIDER)).toEqual([]);
    expect(toPublicVisionCapability(pending)).toEqual({
      vision: false,
      capabilityState: 'verification_pending',
    });

    const restored = await r.recordProbeSuccess(successRecord(T(4)));
    expect(restored.state).toBe('verified');
    expect(restored.recovery).toBeNull();
    expect(restored.consecutiveTransientFailures).toBe(0);
    expect(await r.usableModels(PROVIDER)).toEqual([MODEL]);
  });

  it('nothing about the passage of time restores the model on its own', async () => {
    const r = await verifiedRegistry();
    await r.recordCallFailure({ provider: PROVIDER, model: MODEL, recordedAt: T(2), errorCategory: 'NETWORK_FAILURE' });
    // Repeated reads at any later moment: the state is what the records say.
    for (let i = 0; i < 3; i++) {
      expect(await r.getState(PROVIDER, MODEL)).toBe('temporarily_unavailable');
    }
    const status = await r.getRecoveryStatus(PROVIDER, MODEL);
    expect(status.recoveryInProgress).toBe(false);
    expect(status.escalationLevel).toBe(1);
    expect(status.operatorAttentionRequired).toBe(false);
  });
});

describe('capability failure: no restoration without changed evidence', () => {
  it('a request without changed evidence is refused, recorded, and changes nothing', async () => {
    const r = await verifiedRegistry();
    await r.recordCallFailure({
      provider: PROVIDER,
      model: MODEL,
      recordedAt: T(2),
      errorCategory: 'HTTP_422',
      evidence: 'Provider answered: image input not supported for this model.',
    });
    await expect(
      r.requestReverification(PROVIDER, MODEL, { requestedBy: OPERATOR, requestedAt: T(3) })
    ).rejects.toThrow(/changed evidence/);
    expect(await r.getState(PROVIDER, MODEL)).toBe('temporarily_unavailable');

    const history = await r.getHistory(PROVIDER, MODEL);
    const refusal = history.find((h) => h.action === 'reverification_refused');
    expect(refusal?.actor).toBe(OPERATOR);
    expect(refusal?.failureClass).toBe('capability');
    expect(refusal?.fromState).toBe('temporarily_unavailable');
    expect(refusal?.toState).toBe('temporarily_unavailable');
  });

  it('changed evidence opens the path, but only the fresh probe restores verified', async () => {
    const r = await verifiedRegistry();
    await r.recordCallFailure({ provider: PROVIDER, model: MODEL, recordedAt: T(2), errorCategory: 'HTTP_422' });
    const pending = await r.requestReverification(PROVIDER, MODEL, {
      requestedBy: OPERATOR,
      requestedAt: T(3),
      changedEvidence: 'Langdock enabled image input for this model on the EU endpoint (provider ticket LD-2210).',
    });
    expect(pending.state).toBe('verification_pending');
    expect(pending.recovery?.changedEvidence).toContain('LD-2210');
    // Changed evidence alone restores nothing.
    expect(await r.usableModels(PROVIDER)).toEqual([]);
    const restored = await r.recordProbeSuccess(successRecord(T(4)));
    expect(restored.state).toBe('verified');
  });

  it('an unknown-class failure is treated conservatively: changed evidence required', async () => {
    const r = await verifiedRegistry();
    await r.recordCallFailure({ provider: PROVIDER, model: MODEL, recordedAt: T(2), errorCategory: 'HTTP_401' });
    await expect(
      r.requestReverification(PROVIDER, MODEL, { requestedBy: OPERATOR, requestedAt: T(3) })
    ).rejects.toThrow(/changed evidence/);
    const pending = await r.requestReverification(PROVIDER, MODEL, {
      requestedBy: OPERATOR,
      requestedAt: T(3),
      changedEvidence: 'Rotated the staging Langdock key; the 401 was our expired credential.',
    });
    expect(pending.state).toBe('verification_pending');
  });
});

describe('repeated transient failures escalate visibility, never reroute', () => {
  it('the streak grows across failed recoveries and demands operator attention at three', async () => {
    const r = await verifiedRegistry();
    // Failure 1 (live call), recovery, probe fails transiently (2), recovery, probe fails (3).
    await r.recordCallFailure({ provider: PROVIDER, model: MODEL, recordedAt: T(2), errorCategory: 'TIMEOUT' });
    await r.requestReverification(PROVIDER, MODEL, { requestedBy: OPERATOR, requestedAt: T(3) });
    await r.recordProbeFailure({ provider: PROVIDER, model: MODEL, recordedAt: T(4), errorCategory: 'HTTP_5XX' });
    expect(await r.getState(PROVIDER, MODEL)).toBe('temporarily_unavailable');
    await r.requestReverification(PROVIDER, MODEL, { requestedBy: OPERATOR, requestedAt: T(5) });
    await r.recordProbeFailure({ provider: PROVIDER, model: MODEL, recordedAt: T(6), errorCategory: 'NETWORK_FAILURE' });

    const status = await r.getRecoveryStatus(PROVIDER, MODEL);
    expect(status.consecutiveTransientFailures).toBe(3);
    expect(status.escalationLevel).toBe(2);
    expect(status.operatorAttentionRequired).toBe(true);
    // Still out of service, still not silently replaced by anything.
    expect(await r.usableModels(PROVIDER)).toEqual([]);
    expect(toPublicVisionCapability(await r.getEntry(PROVIDER, MODEL))).toEqual({
      vision: false,
      capabilityState: 'temporarily_unavailable',
    });
  });

  it('a capability failure on a verified model demands attention immediately', async () => {
    const r = await verifiedRegistry();
    await r.recordCallFailure({ provider: PROVIDER, model: MODEL, recordedAt: T(2), errorCategory: 'INVALID_REQUEST' });
    const status = await r.getRecoveryStatus(PROVIDER, MODEL);
    expect(status.lastFailureClass).toBe('capability');
    expect(status.escalationLevel).toBe(2);
    expect(status.operatorAttentionRequired).toBe(true);
    expect(status.recoveryRequiresChangedEvidence).toBe(true);
  });

  it('a failed recovery probe ends that recovery: a new request is required', async () => {
    const r = await verifiedRegistry();
    await r.recordCallFailure({ provider: PROVIDER, model: MODEL, recordedAt: T(2), errorCategory: 'TIMEOUT' });
    await r.requestReverification(PROVIDER, MODEL, { requestedBy: OPERATOR, requestedAt: T(3) });
    await r.recordProbeFailure({ provider: PROVIDER, model: MODEL, recordedAt: T(4), errorCategory: 'TIMEOUT' });
    expect(await r.getState(PROVIDER, MODEL)).toBe('temporarily_unavailable');
    // The spent recovery cannot be reused by a bare probe submission.
    await expect(r.recordProbeSuccess(successRecord(T(5)))).rejects.toThrow(/requestReverification/);
    await r.requestReverification(PROVIDER, MODEL, { requestedBy: OPERATOR, requestedAt: T(5) });
    expect((await r.recordProbeSuccess(successRecord(T(6)))).state).toBe('verified');
  });
});

describe('no transition bypasses the probe requirement', () => {
  it('a bare probe success for an unavailable model is refused without a recovery request', async () => {
    const r = await verifiedRegistry();
    await r.recordCallFailure({ provider: PROVIDER, model: MODEL, recordedAt: T(2), errorCategory: 'TIMEOUT' });
    await expect(r.recordProbeSuccess(successRecord(T(3)))).rejects.toThrow(/requestReverification/);
    expect(await r.getState(PROVIDER, MODEL)).toBe('temporarily_unavailable');
  });

  it('beginVerification cannot be used as the recovery path', async () => {
    const r = await verifiedRegistry();
    await r.recordCallFailure({ provider: PROVIDER, model: MODEL, recordedAt: T(2), errorCategory: 'TIMEOUT' });
    await expect(r.beginVerification(PROVIDER, MODEL)).rejects.toThrow(/requestReverification/);
    expect(await r.getState(PROVIDER, MODEL)).toBe('temporarily_unavailable');
  });

  it('re-declaring support does not restore an unavailable model', async () => {
    const r = await verifiedRegistry();
    await r.recordCallFailure({ provider: PROVIDER, model: MODEL, recordedAt: T(2), errorCategory: 'TIMEOUT' });
    const entry = await r.declareVisionSupport(PROVIDER, MODEL);
    expect(entry.state).toBe('temporarily_unavailable');
    expect(await r.usableModels(PROVIDER)).toEqual([]);
  });

  it('a stale probe record (predating the failure) is refused even during recovery', async () => {
    const r = await verifiedRegistry();
    await r.recordCallFailure({ provider: PROVIDER, model: MODEL, recordedAt: T(5), errorCategory: 'TIMEOUT' });
    await r.requestReverification(PROVIDER, MODEL, { requestedBy: OPERATOR, requestedAt: T(6) });
    await expect(r.recordProbeSuccess(successRecord(T(4)))).rejects.toThrow(/does not postdate/);
    expect(await r.getState(PROVIDER, MODEL)).toBe('verification_pending');
  });

  it('an incomplete probe record during recovery is refused and the recovery survives', async () => {
    const r = await verifiedRegistry();
    await r.recordCallFailure({ provider: PROVIDER, model: MODEL, recordedAt: T(2), errorCategory: 'TIMEOUT' });
    await r.requestReverification(PROVIDER, MODEL, { requestedBy: OPERATOR, requestedAt: T(3) });
    const incomplete: VisionVerificationRecord = { ...successRecord(T(4)), probeId: '' };
    await expect(r.recordProbeSuccess(incomplete)).rejects.toThrow(/refused/);
    expect(await r.getState(PROVIDER, MODEL)).toBe('verification_pending');
    expect((await r.recordProbeSuccess(successRecord(T(4)))).state).toBe('verified');
  });

  it('re-verification cannot be requested for a model that is not unavailable', async () => {
    const r = await verifiedRegistry();
    await expect(
      r.requestReverification(PROVIDER, MODEL, { requestedBy: OPERATOR, requestedAt: T(2) })
    ).rejects.toThrow(/not temporarily_unavailable/);
    const fresh = registry();
    await expect(
      fresh.requestReverification(PROVIDER, MODEL, { requestedBy: OPERATOR, requestedAt: T(2) })
    ).rejects.toThrow(/not temporarily_unavailable/);
  });
});

describe('operator-visible state history', () => {
  it('records every transition in order, with actor, time and evidence', async () => {
    const r = await verifiedRegistry();
    await r.recordCallFailure({
      provider: PROVIDER,
      model: MODEL,
      recordedAt: T(2),
      errorCategory: 'TIMEOUT',
      evidence: 'Three consecutive live calls timed out.',
    });
    await r.requestReverification(PROVIDER, MODEL, { requestedBy: OPERATOR, requestedAt: T(3) });
    await r.recordProbeSuccess(successRecord(T(4)));

    const history = await r.getHistory(PROVIDER, MODEL);
    expect(history.map((h) => h.action)).toEqual([
      'declared',
      'verification_begun',
      'probe_succeeded',
      'call_failed',
      'reverification_requested',
      'probe_succeeded',
    ]);
    expect(history.map((h) => h.toState)).toEqual([
      'operator_declared',
      'verification_pending',
      'verified',
      'temporarily_unavailable',
      'verification_pending',
      'verified',
    ]);
    const failure = history.find((h) => h.action === 'call_failed');
    expect(failure?.actor).toBe('live_call');
    expect(failure?.failureClass).toBe('transient');
    expect(failure?.errorCategory).toBe('TIMEOUT');
    expect(failure?.evidence).toContain('timed out');
    const recovery = history.find((h) => h.action === 'reverification_requested');
    expect(recovery?.actor).toBe(OPERATOR);
    expect(recovery?.at).toBe(T(3));
    const reprobe = history[history.length - 1];
    expect(reprobe?.actor).toBe('probe');
    expect(reprobe?.evidence).toContain('staging-vision-probe-v1');
  });
});

describe('the live probe execution pack (specification only, never executed here)', () => {
  it('covers every protocol case exactly once', () => {
    expect(VISION_PROBE_EXECUTION_PLAN.map((c) => c.caseId).sort()).toEqual(
      VISION_PROBE_CASES.map((c) => c.id).sort()
    );
    for (const plan of VISION_PROBE_EXECUTION_PLAN) {
      expect(plan.preparation.length).toBeGreaterThan(0);
    }
  });

  it('pins the fixed billable call budget at ten calls, with no hidden retries', () => {
    expect(VISION_PROBE_TOTAL_PROVIDER_CALLS).toBe(10);
    expect(VISION_PROBE_EXECUTION_PLAN.reduce((s, c) => s + c.providerCalls, 0)).toBe(10);
  });
});
