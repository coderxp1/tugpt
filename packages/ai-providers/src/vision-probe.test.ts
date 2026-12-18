/**
 * Probe specification tests. The probe itself is NOT executed here or
 * anywhere in CI — these tests pin the specification's record shapes:
 * a run verifies a model only when every case passed, and a failed or
 * incomplete run cannot be converted into a verification record.
 */
import { describe, expect, it } from 'vitest';
import {
  VISION_PROBE_CASES,
  probeRunPassed,
  verificationRecordFromProbeRun,
  type VisionProbeRun,
} from './vision-probe';

function runWith(outcomeFor: (id: string) => 'pass' | 'fail', dropCase = false): VisionProbeRun {
  return {
    probeId: 'staging-vision-probe-v1',
    provider: 'langdock',
    model: 'model-a',
    endpointIdentity: 'staging-langdock-endpoint',
    organizationId: 'probe-org',
    startedAt: '2026-12-16T10:00:00.000Z',
    cases: VISION_PROBE_CASES.filter((c) => !(dropCase && c.id === 'usage_reporting')).map((c) => ({
      caseId: c.id,
      outcome: outcomeFor(c.id),
      recordedAt: '2026-12-16T10:01:00.000Z',
      providerReference: 'probe-call-1',
      errorCategory: outcomeFor(c.id) === 'fail' ? 'TIMEOUT' : null,
      evidence: 'recorded',
    })),
  };
}

describe('vision probe specification', () => {
  it('the protocol declares exactly the ten required cases', () => {
    expect(VISION_PROBE_CASES.map((c) => c.id)).toEqual([
      'format_support_jpeg',
      'format_support_png',
      'format_support_webp',
      'format_support_gif',
      'interpretation_success',
      'max_input_constraints',
      'usage_reporting',
      'error_classification',
      'tenant_authorization',
      'no_unintended_fallback',
    ]);
    for (const c of VISION_PROBE_CASES) {
      expect(c.procedure.length).toBeGreaterThan(0);
      expect(c.passCondition.length).toBeGreaterThan(0);
    }
  });

  it('a run passes only when every case passes', () => {
    expect(probeRunPassed(runWith(() => 'pass'))).toBe(true);
    expect(probeRunPassed(runWith((id) => (id === 'interpretation_success' ? 'fail' : 'pass')))).toBe(
      false
    );
    expect(probeRunPassed(runWith(() => 'pass', true))).toBe(false); // a missing case is not a pass
  });

  it('a passed run converts to a complete registry verification record', () => {
    const record = verificationRecordFromProbeRun(runWith(() => 'pass'), '2026-12-16T10:05:00.000Z');
    expect(record).toEqual({
      provider: 'langdock',
      model: 'model-a',
      verifiedAt: '2026-12-16T10:05:00.000Z',
      endpointIdentity: 'staging-langdock-endpoint',
      probeId: 'staging-vision-probe-v1',
      outcome: 'success',
    });
  });

  it('a failed run cannot be converted into a verification record', () => {
    expect(() =>
      verificationRecordFromProbeRun(
        runWith((id) => (id === 'no_unintended_fallback' ? 'fail' : 'pass')),
        '2026-12-16T10:05:00.000Z'
      )
    ).toThrow(/no verification record/);
  });
});
