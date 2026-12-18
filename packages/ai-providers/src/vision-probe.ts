/**
 * @file vision-probe.ts
 * @description SPECIFICATION ONLY — the controlled live probe protocol
 * that moves a model from `operator_declared` / `verification_pending`
 * to `verified` in the capability registry. This module defines the
 * probe cases and the pass/fail record shape; it contains NO code that
 * calls a provider, and it must never grow any: the probe runs once,
 * deliberately, against staging, under the staging gate — never in CI,
 * never against production, never on a customer's image.
 *
 * THE PROTOCOL
 *
 * Preconditions (all must hold before the first probe call):
 *   - The target is the STAGING deployment's configured Langdock
 *     endpoint; its identity is recorded verbatim in every record
 *     (`endpointIdentity`).
 *   - The model under probe carries an operator declaration and is in
 *     `verification_pending` in the registry.
 *   - Probe images are synthetic fixtures generated for the probe (a
 *     known scene with a known answer), never customer content.
 *   - The probe runs under a dedicated probe organization, so its usage
 *     events are attributable and excludable from customer accounting.
 *   - The probe budget is fixed in advance: exactly the calls in the
 *     case list below, no retries beyond what a case specifies. An
 *     ambiguous outcome is recorded as a failure of that case, never
 *     silently repeated (the G1 rule applies to probes too).
 *
 * Outcome handling:
 *   - Every case produces exactly one {@link VisionProbeCaseResult}.
 *   - The model is `verified` only when EVERY case passes; the
 *     successful run's record (date, endpoint identity, probe id) is
 *     stored via `recordProbeSuccess` as one
 *     {@link VisionVerificationRecord}.
 *   - Any failed case is stored via `recordProbeFailure` with its error
 *     classification, and the model stays declared (or, if it was
 *     previously verified and this was a re-probe, becomes
 *     `temporarily_unavailable`).
 */

import type { VisionVerificationRecord } from './vision-capability-registry';

/** The probe protocol's identity. Bump the version when the cases change. */
export const VISION_PROBE_ID = 'staging-vision-probe-v1';

export type VisionProbeCaseId =
  | 'format_support_jpeg'
  | 'format_support_png'
  | 'format_support_webp'
  | 'format_support_gif'
  | 'interpretation_success'
  | 'max_input_constraints'
  | 'usage_reporting'
  | 'error_classification'
  | 'tenant_authorization'
  | 'no_unintended_fallback';

export interface VisionProbeCase {
  readonly id: VisionProbeCaseId;
  /** What the case does, in one operator-readable sentence. */
  readonly procedure: string;
  /** The objective pass condition. A case passes only when this holds exactly. */
  readonly passCondition: string;
}

/**
 * The case list. Each case is one or two probe calls at most; the full
 * protocol is 10 cases and a fixed, pre-declared call budget.
 */
export const VISION_PROBE_CASES: readonly VisionProbeCase[] = [
  {
    id: 'format_support_jpeg',
    procedure: 'Send the synthetic JPEG fixture with the standard probe question.',
    passCondition:
      'The call succeeds and the answer describes the fixture scene; the response carries the probed model identity.',
  },
  {
    id: 'format_support_png',
    procedure: 'Send the synthetic PNG fixture with the standard probe question.',
    passCondition: 'As format_support_jpeg, for PNG.',
  },
  {
    id: 'format_support_webp',
    procedure: 'Send the synthetic WebP fixture with the standard probe question.',
    passCondition: 'As format_support_jpeg, for WebP.',
  },
  {
    id: 'format_support_gif',
    procedure: 'Send the synthetic GIF fixture with the standard probe question.',
    passCondition: 'As format_support_jpeg, for GIF.',
  },
  {
    id: 'interpretation_success',
    procedure:
      'Send a fixture containing a known object and a known rendered word; ask for both.',
    passCondition:
      'The answer names the object AND reproduces the word exactly. A fluent but wrong answer fails: this case proves the image reached the model, not merely that the call returned text.',
  },
  {
    id: 'max_input_constraints',
    procedure:
      'Send (a) the largest fixture within the intake limits and (b) four images in one call (VISION_MAX_IMAGES).',
    passCondition:
      'Both calls succeed. Separately, an over-limit image is refused by TuGPT intake before any provider call (verified from the call log, not from a provider error).',
  },
  {
    id: 'usage_reporting',
    procedure: 'For every probe call, compare the provider response usage with the recorded usage event.',
    passCondition:
      'Each successful call produced exactly one usage event under its requestId, with quantities equal to the provider-reported usage and the probe organization as owner.',
  },
  {
    id: 'error_classification',
    procedure:
      'Send one request with a corrupt image payload directly at the adapter boundary (bypassing intake) and one with an undeclared model.',
    passCondition:
      'The corrupt payload surfaces as a classified provider error (not a crash, not a success), and the undeclared model is refused as INVALID_CONFIGURATION before any request is made.',
  },
  {
    id: 'tenant_authorization',
    procedure:
      'Run one probe call under the probe organization, then attempt to read its usage event and result under a second organization.',
    passCondition:
      'The second organization sees neither the usage event nor the result; the probe organization sees both.',
  },
  {
    id: 'no_unintended_fallback',
    procedure:
      'With a second declared model present in the routing order, force an ambiguous failure (timeout) on the probed model.',
    passCondition:
      'Exactly one provider submission occurred, addressed to the probed model; the second model received no call, and the outcome was recorded as a failure of this case set, not retried.',
  },
];

/** One case's outcome. Exactly one of these exists per case per probe run. */
export interface VisionProbeCaseResult {
  readonly caseId: VisionProbeCaseId;
  readonly outcome: 'pass' | 'fail';
  /** ISO-8601 timestamp of the case run. */
  readonly recordedAt: string;
  /** Provider-reported call id for the case's call(s), when a call was made. */
  readonly providerReference: string | null;
  /** On failure: the classified error category. On pass: null. */
  readonly errorCategory: string | null;
  /** Operator-readable evidence note (what was observed, verbatim where it matters). */
  readonly evidence: string;
}

/** A complete probe run against one model on one endpoint. */
export interface VisionProbeRun {
  readonly probeId: typeof VISION_PROBE_ID;
  readonly provider: string;
  readonly model: string;
  /** Identity of the staging endpoint the run targeted, recorded verbatim. */
  readonly endpointIdentity: string;
  /** The dedicated probe organization the run executed under. */
  readonly organizationId: string;
  readonly startedAt: string;
  readonly cases: readonly VisionProbeCaseResult[];
}

/** A run verifies its model only when every case passed. */
export function probeRunPassed(run: VisionProbeRun): boolean {
  return (
    run.cases.length === VISION_PROBE_CASES.length &&
    VISION_PROBE_CASES.every((c) => run.cases.some((r) => r.caseId === c.id && r.outcome === 'pass'))
  );
}

/**
 * The registry record a passed run produces. Feed it to
 * `VisionCapabilityRegistry.recordProbeSuccess` — that call re-validates
 * completeness, so a run that somehow lacks an endpoint identity or date
 * still cannot manufacture a `verified` state.
 */
export function verificationRecordFromProbeRun(
  run: VisionProbeRun,
  completedAt: string
): VisionVerificationRecord {
  if (!probeRunPassed(run)) {
    throw new Error(
      'A failed or incomplete probe run produces no verification record. Record the failure instead.'
    );
  }
  return {
    provider: run.provider,
    model: run.model,
    verifiedAt: completedAt,
    endpointIdentity: run.endpointIdentity,
    probeId: run.probeId,
    outcome: 'success',
  };
}

/**
 * THE EXECUTION PACK — the fixed, pre-declared shape of one live probe
 * run. This is still specification: it declares exactly what a run
 * would do so the run can be approved, budgeted and audited before it
 * happens. It contains no provider-calling code.
 *
 * COST-BEARING: every provider call in this plan is a real, billable
 * Langdock request against the staging deployment's key. The full
 * protocol is {@link VISION_PROBE_TOTAL_PROVIDER_CALLS} calls — no
 * retries beyond what a case specifies, no extra exploratory calls.
 * Executing the pack requires paul's separate approval; preparing it
 * authorizes nothing.
 */
export interface VisionProbeCasePlan {
  readonly caseId: VisionProbeCaseId;
  /** Provider calls this case makes. Every one is billable. */
  readonly providerCalls: number;
  /** What the run operator must have ready before this case starts. */
  readonly preparation: string;
}

export const VISION_PROBE_EXECUTION_PLAN: readonly VisionProbeCasePlan[] = [
  { caseId: 'format_support_jpeg', providerCalls: 1, preparation: 'Synthetic JPEG fixture (known scene) generated and checksummed.' },
  { caseId: 'format_support_png', providerCalls: 1, preparation: 'Synthetic PNG fixture of the same scene.' },
  { caseId: 'format_support_webp', providerCalls: 1, preparation: 'Synthetic WebP fixture of the same scene.' },
  { caseId: 'format_support_gif', providerCalls: 1, preparation: 'Synthetic GIF fixture of the same scene.' },
  { caseId: 'interpretation_success', providerCalls: 1, preparation: 'Fixture with a known object and a known rendered word; expected answer recorded in advance.' },
  { caseId: 'max_input_constraints', providerCalls: 2, preparation: 'Largest in-limit fixture; a four-image set; one over-limit image for the intake-refusal check (refused before any call, so not counted).' },
  { caseId: 'usage_reporting', providerCalls: 0, preparation: 'No calls of its own: it audits the usage events of the calls the other cases already made.' },
  { caseId: 'error_classification', providerCalls: 1, preparation: 'One corrupt-payload call at the adapter boundary. The undeclared-model half is refused before any request and costs no call.' },
  { caseId: 'tenant_authorization', providerCalls: 1, preparation: 'A second organization with read access attempts, prepared in advance; the probe call itself runs under the probe organization.' },
  { caseId: 'no_unintended_fallback', providerCalls: 1, preparation: 'A second declared model present in the routing order; the forced timeout is induced on the probed model only.' },
];

/** The fixed call budget of one complete probe run. Every call is billable. */
export const VISION_PROBE_TOTAL_PROVIDER_CALLS: number = VISION_PROBE_EXECUTION_PLAN.reduce(
  (sum, c) => sum + c.providerCalls,
  0
);
