/**
 * Capability registry battery. The registry is the record of which
 * models may be sent images, and on what evidence. What is defended:
 *
 *   - Every model starts `unsupported`, and a suggestive marketing name
 *     changes nothing: availability is never inferred from a name.
 *   - Only an operator declaration moves a model out of `unsupported`
 *     without a probe; only a complete stored probe record (date,
 *     endpoint identity, probe identity, success) produces `verified`.
 *     Incomplete records and probes for undeclared models are refused.
 *   - A failure moves a VERIFIED model to `temporarily_unavailable` and
 *     out of the usable set; it does not touch a merely declared model.
 *     A later successful probe restores `verified`.
 *   - The customer-facing projection carries only the boolean and the
 *     state — no provider, model, or endpoint identity (CONF-1).
 */
import { describe, expect, it } from 'vitest';
import {
  InMemoryVisionCapabilityStore,
  VisionCapabilityRegistry,
  toPublicVisionCapability,
  type VisionVerificationRecord,
} from './vision-capability-registry';

const PROVIDER = 'langdock';
const MODEL = 'model-a';
const T1 = '2026-12-16T10:00:00.000Z';
const T2 = '2026-12-16T11:00:00.000Z';
const T3 = '2026-12-16T12:00:00.000Z';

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

describe('defaults and the name trap', () => {
  it('an unknown model is unsupported and unusable', async () => {
    const r = registry();
    expect(await r.getState(PROVIDER, MODEL)).toBe('unsupported');
    expect(await r.usableModels(PROVIDER)).toEqual([]);
  });

  it('a vision-sounding marketing name is still unsupported without a declaration', async () => {
    const r = registry();
    for (const name of ['acme-vision-ultra', 'gpt-4-vision-preview', 'sees-everything-4k']) {
      expect(await r.getState(PROVIDER, name)).toBe('unsupported');
    }
    expect(await r.usableModels(PROVIDER)).toEqual([]);
  });
});

describe('declaration and verification transitions', () => {
  it('only the operator declaration moves a model out of unsupported', async () => {
    const r = registry();
    const entry = await r.declareVisionSupport(PROVIDER, MODEL);
    expect(entry.state).toBe('operator_declared');
    expect(await r.usableModels(PROVIDER)).toEqual([MODEL]);
  });

  it('beginVerification requires a declaration, then marks verification_pending', async () => {
    const r = registry();
    await expect(r.beginVerification(PROVIDER, MODEL)).rejects.toThrow(/no operator declaration/);
    await r.declareVisionSupport(PROVIDER, MODEL);
    expect((await r.beginVerification(PROVIDER, MODEL)).state).toBe('verification_pending');
    expect(await r.usableModels(PROVIDER)).toEqual([MODEL]);
  });

  it('a complete successful probe record produces verified, resting on that record', async () => {
    const r = registry();
    await r.declareVisionSupport(PROVIDER, MODEL);
    await r.beginVerification(PROVIDER, MODEL);
    const entry = await r.recordProbeSuccess(successRecord(T1));
    expect(entry.state).toBe('verified');
    expect(entry.lastVerification).toEqual(successRecord(T1));
  });

  it('an incomplete probe record is refused and the state does not move', async () => {
    const r = registry();
    await r.declareVisionSupport(PROVIDER, MODEL);
    const incomplete: VisionVerificationRecord = { ...successRecord(T1), endpointIdentity: '' };
    await expect(r.recordProbeSuccess(incomplete)).rejects.toThrow(/refused/);
    const badDate: VisionVerificationRecord = { ...successRecord(T1), verifiedAt: 'not-a-date' };
    await expect(r.recordProbeSuccess(badDate)).rejects.toThrow(/refused/);
    expect(await r.getState(PROVIDER, MODEL)).toBe('operator_declared');
  });

  it('a probe result for an undeclared model is refused: a probe does not create a declaration', async () => {
    const r = registry();
    await expect(r.recordProbeSuccess(successRecord(T1))).rejects.toThrow(/no operator declaration/);
    expect(await r.getState(PROVIDER, MODEL)).toBe('unsupported');
  });

  it('revoking the declaration returns the model to unsupported, whatever its history', async () => {
    const r = registry();
    await r.declareVisionSupport(PROVIDER, MODEL);
    await r.recordProbeSuccess(successRecord(T1));
    expect((await r.revokeDeclaration(PROVIDER, MODEL)).state).toBe('unsupported');
    expect(await r.usableModels(PROVIDER)).toEqual([]);
  });
});

describe('failure handling', () => {
  it('a failed probe moves a verified model to temporarily_unavailable and out of the usable set', async () => {
    const r = registry();
    await r.declareVisionSupport(PROVIDER, MODEL);
    await r.recordProbeSuccess(successRecord(T1));
    const entry = await r.recordProbeFailure({
      provider: PROVIDER,
      model: MODEL,
      recordedAt: T2,
      errorCategory: 'TIMEOUT',
    });
    expect(entry.state).toBe('temporarily_unavailable');
    expect(entry.lastFailure?.source).toBe('probe');
    expect(await r.usableModels(PROVIDER)).toEqual([]);
  });

  it('a live call failure does the same to a verified model', async () => {
    const r = registry();
    await r.declareVisionSupport(PROVIDER, MODEL);
    await r.recordProbeSuccess(successRecord(T1));
    const entry = await r.recordCallFailure({
      provider: PROVIDER,
      model: MODEL,
      recordedAt: T2,
      errorCategory: 'NETWORK_FAILURE',
    });
    expect(entry.state).toBe('temporarily_unavailable');
    expect(entry.lastFailure?.source).toBe('live_call');
  });

  it('a failure does not downgrade a merely declared model, but is recorded', async () => {
    const r = registry();
    await r.declareVisionSupport(PROVIDER, MODEL);
    const entry = await r.recordProbeFailure({
      provider: PROVIDER,
      model: MODEL,
      recordedAt: T1,
      errorCategory: 'HTTP_5XX',
    });
    expect(entry.state).toBe('operator_declared');
    expect(entry.lastFailure?.errorCategory).toBe('HTTP_5XX');
    expect(await r.usableModels(PROVIDER)).toEqual([MODEL]);
  });

  it('a fresh successful probe restores a temporarily_unavailable model to verified, via the recovery path', async () => {
    const r = registry();
    await r.declareVisionSupport(PROVIDER, MODEL);
    await r.recordProbeSuccess(successRecord(T1));
    await r.recordCallFailure({ provider: PROVIDER, model: MODEL, recordedAt: T2, errorCategory: 'TIMEOUT' });
    expect(await r.getState(PROVIDER, MODEL)).toBe('temporarily_unavailable');
    // Recovery is a controlled path, not a bare probe submission: the
    // operator requests re-verification first (see vision-recovery.test.ts).
    await r.requestReverification(PROVIDER, MODEL, { requestedBy: 'operator-1', requestedAt: T2 });
    expect(await r.getState(PROVIDER, MODEL)).toBe('verification_pending');
    const entry = await r.recordProbeSuccess(successRecord(T3));
    expect(entry.state).toBe('verified');
    expect(await r.usableModels(PROVIDER)).toEqual([MODEL]);
  });
});

describe('the customer-facing projection (CONF-1)', () => {
  it('carries only the boolean and the state: no provider, model, or endpoint identity', async () => {
    const r = registry();
    await r.declareVisionSupport(PROVIDER, MODEL);
    const entry = await r.recordProbeSuccess(successRecord(T1));
    const pub = toPublicVisionCapability(entry);
    expect(Object.keys(pub).sort()).toEqual(['capabilityState', 'vision']);
    expect(pub).toEqual({ vision: true, capabilityState: 'verified' });
    const json = JSON.stringify(pub);
    expect(json).not.toContain(PROVIDER);
    expect(json).not.toContain(MODEL);
    expect(json).not.toContain('endpoint');
    expect(json).not.toContain('probe');
  });

  it('an unsupported model projects to vision: false', async () => {
    const r = registry();
    const pub = toPublicVisionCapability(await r.getEntry(PROVIDER, MODEL));
    expect(pub).toEqual({ vision: false, capabilityState: 'unsupported' });
  });

  it('a temporarily_unavailable model projects to vision: false with its state visible', async () => {
    const r = registry();
    await r.declareVisionSupport(PROVIDER, MODEL);
    await r.recordProbeSuccess(successRecord(T1));
    const entry = await r.recordCallFailure({
      provider: PROVIDER,
      model: MODEL,
      recordedAt: T2,
      errorCategory: 'TIMEOUT',
    });
    expect(toPublicVisionCapability(entry)).toEqual({
      vision: false,
      capabilityState: 'temporarily_unavailable',
    });
  });
});
