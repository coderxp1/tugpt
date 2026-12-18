/**
 * @file vision-capability-registry.ts
 * @description The registry of record for which configured models may be
 * sent images, and on what evidence. ChatGPT accepted the shared vision
 * architecture with this addition: a model's image support is a registry
 * STATE, never an inference.
 *
 * THE FIVE STATES (the complete vocabulary — no others exist)
 *
 *   unsupported               the default for every model. Nothing has
 *                             been declared or proven. An unsupported
 *                             model is never sent an image.
 *   operator_declared         an operator has declared image support in
 *                             configuration. This is the ONLY way a model
 *                             leaves `unsupported` (or `verification_pending`)
 *                             without a probe: a human statement of intent,
 *                             recorded as such — not evidence.
 *   verification_pending      declared, and a verification probe has been
 *                             scheduled but has not yet produced a record.
 *                             Also the state an approved RECOVERY passes
 *                             through (see below).
 *   verified                  a probe produced a STORED verification
 *                             record — date, endpoint identity, probe
 *                             identity and a successful outcome — and that
 *                             record is what this state rests on. Nothing
 *                             else can produce this state: the registry's
 *                             only path into it validates a complete
 *                             record and refuses an incomplete one.
 *   temporarily_unavailable   a model that WAS verified and then failed
 *                             (a failed probe, or a live call failure
 *                             reported back). It leaves the usable set
 *                             until a fresh successful probe restores it.
 *                             Crucially, entering this state NEVER reroutes
 *                             a request onto another model silently: a
 *                             caller asking for this model is refused,
 *                             and the refusal names the state.
 *
 * FAILURE CLASSIFICATION (at this boundary, from the recorded error
 * category — see {@link classifyVisionFailure})
 *
 *   transient    the provider could not be reached or did not answer in
 *                a usable way (network, timeout, rate limit, 5xx). This
 *                says something about the provider's availability and
 *                NOTHING about the model's capability.
 *   capability   the provider answered and rejected the capability
 *                itself (unsupported content, persistent 4xx rejection,
 *                a response the capability cannot use). This is evidence
 *                AGAINST the model's image support.
 *   unknown      anything else, including credential/configuration
 *                categories and unrecognized categories. Unknown is
 *                treated conservatively: like capability for recovery
 *                purposes, never as proof of a transient outage.
 *
 * RECOVERY — how a model leaves `temporarily_unavailable`
 *
 * A transient outage must not disable a model forever, and a genuine
 * capability failure must not be waved away. The controlled path:
 *
 *   1. An operator calls {@link VisionCapabilityRegistry.requestReverification},
 *      naming who is asking and when. For a TRANSIENT failure that is
 *      sufficient basis. For a CAPABILITY or UNKNOWN failure the request
 *      must also carry CHANGED EVIDENCE (what is different now — a
 *      provider-side fix, a corrected configuration, a new endpoint);
 *      without it the request is refused and the refusal is recorded.
 *   2. An accepted request moves the model back to
 *      `verification_pending` — and it stays OUT of the usable set for
 *      the whole recovery: pending-after-failure is not the same as
 *      pending-before-first-proof.
 *   3. Only a FRESH, COMPLETE probe record (later than the failure it
 *      answers) restores `verified`, through the same
 *      `recordProbeSuccess` validation as the first verification.
 *
 * There is no timer, no automatic retry and no self-healing anywhere in
 * this module: nothing here moves a state on its own. A probe success
 * submitted for an unavailable model WITHOUT an accepted recovery
 * request is refused, as is a stale record that predates the failure,
 * and `beginVerification` refuses an unavailable model outright — the
 * recovery gate cannot be bypassed by using the first-verification
 * path. Repeated transient failures escalate operator visibility
 * (see {@link visionRecoveryStatus}) without ever rerouting traffic.
 *
 * STATE HISTORY
 *
 * Every transition is appended to an operator-visible history behind
 * the same store interface: who or what moved the state (the actor),
 * when, from what to what, and on what evidence (the probe record, the
 * failure classification and category, or the changed evidence a
 * recovery rests on). Refused recovery requests are recorded too.
 *
 * NEVER INFERRED FROM A NAME
 *
 * Availability is never derived from a model's marketing name, id
 * substrings, or family resemblance. The registry keys on the exact
 * configured model identity and consults only declarations and records;
 * a model called "…-vision-…" that nobody declared is `unsupported`,
 * and the battery's tests pin exactly that.
 *
 * CONF-1 POSTURE
 *
 * The registry's internal entries carry provider identity, model
 * identity, endpoint identity and probe records — operator-plane data.
 * Customer-facing surfaces receive only {@link PublicVisionCapability}:
 * the boolean capability and the public state, with no provider name, no
 * upstream model name and no endpoint identity. That projection is the
 * only shape this module offers a browser, mirroring the chat
 * catalogue's boolean-only vision flag.
 *
 * PERSISTENCE
 *
 * The registry reads and writes through {@link VisionCapabilityStore}.
 * An in-memory store ships here (tests, single-process use); production
 * backs the same interface with durable storage so a `verified` state is
 * always traceable to the record that earned it, across restarts.
 */

/** The complete vision-capability state vocabulary. */
export type VisionCapabilityState =
  | 'operator_declared'
  | 'verified'
  | 'unsupported'
  | 'verification_pending'
  | 'temporarily_unavailable';

/**
 * A stored successful probe record. `verified` rests on this and only
 * this: when it was run, against which endpoint identity, which probe,
 * and that it succeeded. A record missing any field is refused.
 */
export interface VisionVerificationRecord {
  readonly provider: string;
  readonly model: string;
  /** ISO-8601 timestamp of the probe run. */
  readonly verifiedAt: string;
  /** Identity of the endpoint the probe ran against (operator-plane only). */
  readonly endpointIdentity: string;
  /** Identity of the probe that ran (its protocol/id, e.g. the staging probe id). */
  readonly probeId: string;
  readonly outcome: 'success';
}

/**
 * The classification of a failure, decided HERE at the registry boundary
 * from the recorded error category — never by the caller, never from a
 * model's name. See the module header for what each class means.
 */
export type VisionFailureClass = 'transient' | 'capability' | 'unknown';

/** Categories that evidence a provider-availability problem, not a capability problem. */
const TRANSIENT_ERROR_CATEGORIES: ReadonlySet<string> = new Set([
  'NETWORK_FAILURE',
  'TIMEOUT',
  'HTTP_408',
  'HTTP_429',
  'HTTP_5XX',
]);

/** Categories where the provider answered and rejected the capability itself. */
const CAPABILITY_ERROR_CATEGORIES: ReadonlySet<string> = new Set([
  'HTTP_400',
  'HTTP_404',
  'HTTP_422',
  'INVALID_REQUEST',
  'MALFORMED_PROVIDER_RESPONSE',
  'EMPTY_OUTPUT',
  'OUTPUT_TOO_LONG',
]);

/**
 * Classify a failure from its normalized error category (the
 * `ProviderErrorCategory` vocabulary of errors.ts, or any string — an
 * unrecognized category classifies as `unknown`, never as transient).
 * Credential and configuration categories (HTTP_401, HTTP_403,
 * INVALID_CONFIGURATION, UNKNOWN_FAILURE) are deliberately `unknown`:
 * they may be an operator-side problem rather than either an outage or
 * a capability verdict, and recovery treats them conservatively.
 */
export function classifyVisionFailure(errorCategory: string): VisionFailureClass {
  if (TRANSIENT_ERROR_CATEGORIES.has(errorCategory)) return 'transient';
  if (CAPABILITY_ERROR_CATEGORIES.has(errorCategory)) return 'capability';
  return 'unknown';
}

/** A stored failed probe or live-call failure, kept for the audit trail. */
export interface VisionFailureRecord {
  readonly provider: string;
  readonly model: string;
  /** ISO-8601 timestamp. */
  readonly recordedAt: string;
  /** 'probe' for a verification probe, 'live_call' for a production call failure. */
  readonly source: 'probe' | 'live_call';
  /** Operator-plane error classification (e.g. a ProviderError category). */
  readonly errorCategory: string;
  /** Decided by the registry from `errorCategory` via {@link classifyVisionFailure}. */
  readonly failureClass: VisionFailureClass;
  /** Operator-readable evidence note for this failure (may be empty). */
  readonly evidence: string;
}

/** What a caller supplies to record a failure; the registry classifies it. */
export interface VisionFailureInput {
  readonly provider: string;
  readonly model: string;
  /** ISO-8601 timestamp. */
  readonly recordedAt: string;
  /** Operator-plane error classification (e.g. a ProviderError category). */
  readonly errorCategory: string;
  /** Operator-readable evidence note (what was observed). Optional. */
  readonly evidence?: string;
}

/**
 * An accepted recovery request: the ONLY basis on which a
 * `temporarily_unavailable` model may re-enter `verification_pending`.
 */
export interface VisionRecoveryRequest {
  /** Who asked for re-verification (an operator identity, operator-plane). */
  readonly requestedBy: string;
  /** ISO-8601 timestamp of the request. */
  readonly requestedAt: string;
  /** `recordedAt` of the failure this recovery answers. */
  readonly basisFailureAt: string;
  /** Classification of that failure. */
  readonly basisFailureClass: VisionFailureClass;
  /**
   * What changed since the failure. REQUIRED (non-empty) for capability
   * and unknown-class failures; null for transient failures, where the
   * passage of an outage needs no further justification.
   */
  readonly changedEvidence: string | null;
}

/** One registry entry (operator-plane; never sent to a browser as-is). */
export interface VisionCapabilityEntry {
  readonly provider: string;
  readonly model: string;
  readonly state: VisionCapabilityState;
  readonly declared: boolean;
  readonly verificationPending: boolean;
  readonly lastVerification: VisionVerificationRecord | null;
  readonly lastFailure: VisionFailureRecord | null;
  /** Transient failures in a row since the last verification or capability failure. */
  readonly consecutiveTransientFailures: number;
  /** The accepted recovery request, while a recovery is in progress. */
  readonly recovery: VisionRecoveryRequest | null;
}

/** The actions that can appear in the operator-visible state history. */
export type VisionStateHistoryAction =
  | 'declared'
  | 'declaration_revoked'
  | 'verification_begun'
  | 'probe_succeeded'
  | 'probe_failed'
  | 'call_failed'
  | 'reverification_requested'
  | 'reverification_refused';

/**
 * One recorded state transition (or refused recovery request): who or
 * what moved the state, when, from what to what, and on what evidence.
 * Operator-plane only; never part of the customer-facing projection.
 */
export interface VisionStateHistoryEvent {
  readonly provider: string;
  readonly model: string;
  /** ISO-8601 timestamp of the transition. */
  readonly at: string;
  /** Who or what caused it: an operator identity, 'probe', or 'live_call'. */
  readonly actor: string;
  readonly action: VisionStateHistoryAction;
  readonly fromState: VisionCapabilityState;
  readonly toState: VisionCapabilityState;
  /** The evidence the transition rests on, in operator-readable form. */
  readonly evidence: string;
  readonly failureClass: VisionFailureClass | null;
  readonly errorCategory: string | null;
}

/** Durable storage behind the registry, including the state history. */
export interface VisionCapabilityStore {
  get(provider: string, model: string): Promise<VisionCapabilityEntry | undefined>;
  put(entry: VisionCapabilityEntry): Promise<void>;
  list(provider: string): Promise<readonly VisionCapabilityEntry[]>;
  appendHistory(event: VisionStateHistoryEvent): Promise<void>;
  history(provider: string, model: string): Promise<readonly VisionStateHistoryEvent[]>;
}

/** In-memory store: tests and single-process use. */
export class InMemoryVisionCapabilityStore implements VisionCapabilityStore {
  private readonly entries = new Map<string, VisionCapabilityEntry>();
  private readonly histories = new Map<string, VisionStateHistoryEvent[]>();

  private key(provider: string, model: string): string {
    return `${provider}${model}`;
  }

  async get(provider: string, model: string): Promise<VisionCapabilityEntry | undefined> {
    return this.entries.get(this.key(provider, model));
  }

  async put(entry: VisionCapabilityEntry): Promise<void> {
    this.entries.set(this.key(entry.provider, entry.model), entry);
  }

  async list(provider: string): Promise<readonly VisionCapabilityEntry[]> {
    return [...this.entries.values()].filter((e) => e.provider === provider);
  }

  async appendHistory(event: VisionStateHistoryEvent): Promise<void> {
    const key = this.key(event.provider, event.model);
    const existing = this.histories.get(key) ?? [];
    this.histories.set(key, [...existing, event]);
  }

  async history(provider: string, model: string): Promise<readonly VisionStateHistoryEvent[]> {
    return this.histories.get(this.key(provider, model)) ?? [];
  }
}

const DEFAULT_ENTRY = (
  provider: string,
  model: string
): VisionCapabilityEntry => ({
  provider,
  model,
  state: 'unsupported',
  declared: false,
  verificationPending: false,
  lastVerification: null,
  lastFailure: null,
  consecutiveTransientFailures: 0,
  recovery: null,
});

/**
 * Derive the state from an entry's facts. This is the ONLY derivation,
 * and it consults declarations and records exclusively — never names.
 * An accepted recovery request outranks the failure it answers (the
 * model is pending its fresh probe); an active failure on a verified
 * model outranks its earlier verification until a newer verification
 * supersedes it, which the registry enforces by clearing the failure
 * when a probe succeeds.
 */
function deriveState(entry: VisionCapabilityEntry): VisionCapabilityState {
  if (!entry.declared) return 'unsupported';
  if (entry.recovery) return 'verification_pending';
  if (entry.lastFailure && entry.lastVerification) {
    return entry.lastFailure.recordedAt > entry.lastVerification.verifiedAt
      ? 'temporarily_unavailable'
      : 'verified';
  }
  if (entry.lastFailure && entry.lastVerification === null) return 'operator_declared';
  if (entry.lastVerification) return 'verified';
  if (entry.verificationPending) return 'verification_pending';
  return 'operator_declared';
}

/**
 * Whether an entry may be sent images right now. A model in recovery
 * (verification_pending AFTER a failure) is NOT usable: it re-enters
 * the usable set only when its fresh probe restores `verified`.
 */
function isUsable(entry: VisionCapabilityEntry): boolean {
  const s = deriveState(entry);
  if (s === 'operator_declared' || s === 'verified') return true;
  if (s === 'verification_pending') return entry.recovery === null;
  return false;
}

/** Operator-visible recovery and escalation summary for one entry. */
export interface VisionRecoveryStatus {
  readonly state: VisionCapabilityState;
  /** Classification of the failure that currently governs the state, if any. */
  readonly lastFailureClass: VisionFailureClass | null;
  readonly consecutiveTransientFailures: number;
  /**
   * 0 — nothing outstanding. 1 — unavailable, recovery may be requested.
   * 2 — operator attention required: a capability-class failure, or
   * three or more consecutive transient failures.
   */
  readonly escalationLevel: 0 | 1 | 2;
  readonly operatorAttentionRequired: boolean;
  /** True while an accepted recovery request awaits its fresh probe. */
  readonly recoveryInProgress: boolean;
  /**
   * True when recovery may only be requested with changed evidence
   * (the governing failure is capability or unknown class).
   */
  readonly recoveryRequiresChangedEvidence: boolean;
}

/** The escalation threshold: this many transient failures in a row demand operator attention. */
export const VISION_TRANSIENT_ESCALATION_THRESHOLD = 3;

export function visionRecoveryStatus(entry: VisionCapabilityEntry): VisionRecoveryStatus {
  const state = deriveState(entry);
  const lastFailureClass = entry.lastFailure?.failureClass ?? null;
  const attention =
    state === 'temporarily_unavailable' &&
    (lastFailureClass === 'capability' ||
      entry.consecutiveTransientFailures >= VISION_TRANSIENT_ESCALATION_THRESHOLD);
  const escalationLevel: 0 | 1 | 2 =
    state !== 'temporarily_unavailable' ? 0 : attention ? 2 : 1;
  return {
    state,
    lastFailureClass,
    consecutiveTransientFailures: entry.consecutiveTransientFailures,
    escalationLevel,
    operatorAttentionRequired: escalationLevel === 2,
    recoveryInProgress: entry.recovery !== null,
    recoveryRequiresChangedEvidence:
      state === 'temporarily_unavailable' && lastFailureClass !== 'transient',
  };
}

/** Optional actor/timestamp attribution for operator-initiated transitions. */
export interface VisionTransitionAttribution {
  /** Who is acting (operator identity). Defaults to 'operator'. */
  readonly actor?: string;
  /** ISO-8601 timestamp. Defaults to the current time. */
  readonly at?: string;
}

export class VisionCapabilityRegistry {
  private readonly store: VisionCapabilityStore;

  constructor(store: VisionCapabilityStore = new InMemoryVisionCapabilityStore()) {
    this.store = store;
  }

  private async entry(provider: string, model: string): Promise<VisionCapabilityEntry> {
    const stored = await this.store.get(provider, model);
    if (!stored) return DEFAULT_ENTRY(provider, model);
    // Tolerate entries written before the recovery fields existed.
    return {
      ...DEFAULT_ENTRY(provider, model),
      ...stored,
      consecutiveTransientFailures: stored.consecutiveTransientFailures ?? 0,
      recovery: stored.recovery ?? null,
    };
  }

  private async save(entry: VisionCapabilityEntry): Promise<VisionCapabilityEntry> {
    const saved = { ...entry, state: deriveState(entry) };
    await this.store.put(saved);
    return saved;
  }

  private async recordHistory(
    event: Omit<VisionStateHistoryEvent, 'provider' | 'model'> & {
      readonly provider: string;
      readonly model: string;
    }
  ): Promise<void> {
    await this.store.appendHistory(event);
  }

  /**
   * The operator declaration — the only human act that moves a model out
   * of `unsupported` without a probe. Recorded as a declaration, never
   * upgraded to evidence by the recording. Declaring an already-declared
   * model changes nothing about a failure: it is NOT a recovery path.
   */
  async declareVisionSupport(
    provider: string,
    model: string,
    attribution: VisionTransitionAttribution = {}
  ): Promise<VisionCapabilityEntry> {
    const entry = await this.entry(provider, model);
    const saved = await this.save({ ...entry, declared: true });
    await this.recordHistory({
      provider,
      model,
      at: attribution.at ?? new Date().toISOString(),
      actor: attribution.actor ?? 'operator',
      action: 'declared',
      fromState: deriveState(entry),
      toState: saved.state,
      evidence: 'Operator declaration recorded. A declaration is intent, not probe evidence.',
      failureClass: null,
      errorCategory: null,
    });
    return saved;
  }

  /** Withdraw the declaration. The model returns to `unsupported` regardless of history. */
  async revokeDeclaration(
    provider: string,
    model: string,
    attribution: VisionTransitionAttribution = {}
  ): Promise<VisionCapabilityEntry> {
    const entry = await this.entry(provider, model);
    const saved = await this.save({ ...entry, declared: false, verificationPending: false });
    await this.recordHistory({
      provider,
      model,
      at: attribution.at ?? new Date().toISOString(),
      actor: attribution.actor ?? 'operator',
      action: 'declaration_revoked',
      fromState: deriveState(entry),
      toState: saved.state,
      evidence: 'Operator declaration withdrawn; the model returns to unsupported.',
      failureClass: null,
      errorCategory: null,
    });
    return saved;
  }

  /**
   * Mark a declared model as awaiting its verification probe. Refused
   * for an undeclared model: there is nothing to verify a claim nobody
   * made. Refused for a `temporarily_unavailable` model: recovery goes
   * through {@link requestReverification}, never through this path.
   */
  async beginVerification(
    provider: string,
    model: string,
    attribution: VisionTransitionAttribution = {}
  ): Promise<VisionCapabilityEntry> {
    const entry = await this.entry(provider, model);
    if (!entry.declared) {
      throw new Error(
        `Cannot begin verification for '${provider}/${model}': no operator declaration exists. ` +
          'Verification tests a declaration; it does not create one.'
      );
    }
    if (deriveState(entry) === 'temporarily_unavailable') {
      throw new Error(
        `Cannot begin verification for '${provider}/${model}': the model is temporarily_unavailable. ` +
          'Recovery requires an accepted re-verification request (requestReverification) followed by a fresh probe.'
      );
    }
    const saved = await this.save({ ...entry, verificationPending: true });
    await this.recordHistory({
      provider,
      model,
      at: attribution.at ?? new Date().toISOString(),
      actor: attribution.actor ?? 'operator',
      action: 'verification_begun',
      fromState: deriveState(entry),
      toState: saved.state,
      evidence: 'Verification probe scheduled; no probe record exists yet.',
      failureClass: null,
      errorCategory: null,
    });
    return saved;
  }

  /**
   * Request re-verification of a `temporarily_unavailable` model — step
   * 1 of the controlled recovery path (see the module header). A
   * transient failure needs no further basis; a capability or unknown
   * failure requires `changedEvidence` stating what is different now,
   * and a request without it is refused AND the refusal is recorded in
   * the state history. An accepted request moves the model to
   * `verification_pending` (still unusable) and restores NOTHING by
   * itself: only the fresh probe that follows can restore `verified`.
   */
  async requestReverification(
    provider: string,
    model: string,
    request: {
      readonly requestedBy: string;
      readonly requestedAt: string;
      readonly changedEvidence?: string;
    }
  ): Promise<VisionCapabilityEntry> {
    if (!request.requestedBy || !request.requestedAt || Number.isNaN(Date.parse(request.requestedAt))) {
      throw new Error(
        'A re-verification request must name who is asking (requestedBy) and a valid request time (requestedAt). ' +
          'The request was refused; no state changed.'
      );
    }
    const entry = await this.entry(provider, model);
    const state = deriveState(entry);
    if (state !== 'temporarily_unavailable' || !entry.lastFailure) {
      throw new Error(
        `Cannot request re-verification for '${provider}/${model}': the model is '${state}', not temporarily_unavailable. ` +
          'Recovery applies only to a model an outstanding failure has taken out of service.'
      );
    }
    const failure = entry.lastFailure;
    const changedEvidence = request.changedEvidence?.trim() ? request.changedEvidence.trim() : null;
    if (failure.failureClass !== 'transient' && changedEvidence === null) {
      const reason =
        `Re-verification of '${provider}/${model}' refused: the governing failure is ` +
        `'${failure.failureClass}' class (${failure.errorCategory}), so the request must carry changed evidence ` +
        'stating what is different now. Elapsed time alone is not evidence.';
      await this.recordHistory({
        provider,
        model,
        at: request.requestedAt,
        actor: request.requestedBy,
        action: 'reverification_refused',
        fromState: state,
        toState: state,
        evidence: reason,
        failureClass: failure.failureClass,
        errorCategory: failure.errorCategory,
      });
      throw new Error(reason);
    }
    const recovery: VisionRecoveryRequest = {
      requestedBy: request.requestedBy,
      requestedAt: request.requestedAt,
      basisFailureAt: failure.recordedAt,
      basisFailureClass: failure.failureClass,
      changedEvidence,
    };
    const saved = await this.save({ ...entry, recovery, verificationPending: true });
    await this.recordHistory({
      provider,
      model,
      at: request.requestedAt,
      actor: request.requestedBy,
      action: 'reverification_requested',
      fromState: state,
      toState: saved.state,
      evidence:
        failure.failureClass === 'transient'
          ? `Recovery requested after a transient failure (${failure.errorCategory} at ${failure.recordedAt}). ` +
            'Restoration still requires a fresh complete probe record.'
          : `Recovery requested after a '${failure.failureClass}' failure (${failure.errorCategory} at ${failure.recordedAt}) ` +
            `on changed evidence: ${changedEvidence}`,
      failureClass: failure.failureClass,
      errorCategory: failure.errorCategory,
    });
    return saved;
  }

  /**
   * Record a SUCCESSFUL probe. This is the only path into `verified`,
   * and it validates the record first: a probe outcome without a date,
   * an endpoint identity, or a probe identity is not evidence and is
   * refused — the state does not move. For a model in
   * `temporarily_unavailable` it additionally requires an accepted
   * recovery request and a record FRESHER than the failure it answers:
   * a stale or unrequested probe result cannot restore the model.
   */
  async recordProbeSuccess(record: VisionVerificationRecord): Promise<VisionCapabilityEntry> {
    if (
      !record.provider ||
      !record.model ||
      !record.endpointIdentity ||
      !record.probeId ||
      !record.verifiedAt ||
      Number.isNaN(Date.parse(record.verifiedAt)) ||
      record.outcome !== 'success'
    ) {
      throw new Error(
        'A verification record must carry provider, model, endpoint identity, probe identity, ' +
          'a valid date and a successful outcome. The record was refused; no state changed.'
      );
    }
    const entry = await this.entry(record.provider, record.model);
    if (!entry.declared) {
      throw new Error(
        `Cannot verify '${record.provider}/${record.model}': no operator declaration exists. ` +
          'A probe result does not substitute for the declaration.'
      );
    }
    if (entry.lastFailure && record.verifiedAt <= entry.lastFailure.recordedAt) {
      throw new Error(
        `Cannot verify '${record.provider}/${record.model}': the probe record at ${record.verifiedAt} does not ` +
          `postdate the outstanding failure at ${entry.lastFailure.recordedAt}. Stale evidence cannot restore a model; ` +
          'a fresh probe is required.'
      );
    }
    if (deriveState(entry) === 'temporarily_unavailable' && entry.recovery === null) {
      throw new Error(
        `Cannot verify '${record.provider}/${record.model}': the model is temporarily_unavailable and no ` +
          're-verification has been requested. Recovery goes through requestReverification first, then a fresh probe.'
      );
    }
    const saved = await this.save({
      ...entry,
      verificationPending: false,
      recovery: null,
      consecutiveTransientFailures: 0,
      lastVerification: record,
      // A successful probe supersedes an earlier failure.
      lastFailure:
        entry.lastFailure && entry.lastFailure.recordedAt > record.verifiedAt
          ? entry.lastFailure
          : null,
    });
    await this.recordHistory({
      provider: record.provider,
      model: record.model,
      at: record.verifiedAt,
      actor: 'probe',
      action: 'probe_succeeded',
      fromState: deriveState(entry),
      toState: saved.state,
      evidence:
        `Probe '${record.probeId}' succeeded against endpoint '${record.endpointIdentity}' ` +
        `at ${record.verifiedAt}. This stored record is the basis of the verified state.`,
      failureClass: null,
      errorCategory: null,
    });
    return saved;
  }

  /**
   * Record a FAILED probe. The registry classifies the failure from its
   * error category. On a verified model this is the transition into
   * `temporarily_unavailable`; on a merely declared one the state stays
   * declared (nothing was ever proven, so nothing is "down"), and the
   * failure is kept for the audit trail either way. A failed probe
   * during a recovery ends that recovery: the model returns to
   * `temporarily_unavailable` and a new request is required.
   */
  async recordProbeFailure(failure: VisionFailureInput): Promise<VisionCapabilityEntry> {
    const entry = await this.entry(failure.provider, failure.model);
    const failureClass = classifyVisionFailure(failure.errorCategory);
    const record: VisionFailureRecord = {
      ...failure,
      evidence: failure.evidence?.trim() ?? '',
      source: 'probe',
      failureClass,
    };
    const saved = await this.save({
      ...entry,
      verificationPending: false,
      recovery: null,
      consecutiveTransientFailures: nextTransientStreak(entry, failureClass),
      lastFailure: record,
    });
    await this.recordHistory({
      provider: failure.provider,
      model: failure.model,
      at: failure.recordedAt,
      actor: 'probe',
      action: 'probe_failed',
      fromState: deriveState(entry),
      toState: saved.state,
      evidence:
        record.evidence ||
        `Probe failed with ${failure.errorCategory} (classified '${failureClass}').`,
      failureClass,
      errorCategory: failure.errorCategory,
    });
    return saved;
  }

  /**
   * Report a live call failure back to the registry. Same rule as a
   * failed probe: a verified model becomes `temporarily_unavailable`
   * (and leaves the usable set — no silent fallback); a declared-only
   * model keeps its state, with the failure recorded and classified.
   */
  async recordCallFailure(failure: VisionFailureInput): Promise<VisionCapabilityEntry> {
    const entry = await this.entry(failure.provider, failure.model);
    const failureClass = classifyVisionFailure(failure.errorCategory);
    const record: VisionFailureRecord = {
      ...failure,
      evidence: failure.evidence?.trim() ?? '',
      source: 'live_call',
      failureClass,
    };
    const saved = await this.save({
      ...entry,
      consecutiveTransientFailures: nextTransientStreak(entry, failureClass),
      lastFailure: record,
    });
    await this.recordHistory({
      provider: failure.provider,
      model: failure.model,
      at: failure.recordedAt,
      actor: 'live_call',
      action: 'call_failed',
      fromState: deriveState(entry),
      toState: saved.state,
      evidence:
        record.evidence ||
        `Live call failed with ${failure.errorCategory} (classified '${failureClass}').`,
      failureClass,
      errorCategory: failure.errorCategory,
    });
    return saved;
  }

  /** The full internal entry, or the `unsupported` default for an unknown model. */
  async getEntry(provider: string, model: string): Promise<VisionCapabilityEntry> {
    const entry = await this.entry(provider, model);
    return { ...entry, state: deriveState(entry) };
  }

  async getState(provider: string, model: string): Promise<VisionCapabilityState> {
    return (await this.getEntry(provider, model)).state;
  }

  /**
   * The operator-visible state history for one model, oldest first:
   * every transition with its actor, timestamp and evidence, including
   * refused recovery requests.
   */
  async getHistory(
    provider: string,
    model: string
  ): Promise<readonly VisionStateHistoryEvent[]> {
    return this.store.history(provider, model);
  }

  /** The operator-visible recovery/escalation summary for one model. */
  async getRecoveryStatus(provider: string, model: string): Promise<VisionRecoveryStatus> {
    return visionRecoveryStatus(await this.getEntry(provider, model));
  }

  /**
   * The models a router may send images to for this provider: declared
   * and not proven-down. `verified` and `operator_declared` (and a
   * declared model whose FIRST probe is still pending) are usable;
   * `temporarily_unavailable`, `unsupported`, and a model in recovery
   * pending its fresh probe are not, and an unavailable model is NEVER
   * replaced by another silently at this layer — routing sees it as
   * absent, and an explicit request for it is refused by the caller
   * with the state as the reason.
   */
  async usableModels(provider: string): Promise<readonly string[]> {
    const entries = await this.store.list(provider);
    return entries.filter((e) => isUsable(e)).map((e) => e.model);
  }
}

/**
 * The transient-failure streak: a transient failure extends it, a
 * capability failure ends it (a different story now governs), an
 * unknown failure leaves it untouched, and a successful probe resets
 * it (handled in recordProbeSuccess).
 */
function nextTransientStreak(entry: VisionCapabilityEntry, failureClass: VisionFailureClass): number {
  if (failureClass === 'transient') return entry.consecutiveTransientFailures + 1;
  if (failureClass === 'capability') return 0;
  return entry.consecutiveTransientFailures;
}

/**
 * The customer-facing projection (CONF-1): the boolean capability and
 * the registry state — and nothing else. No provider name, no upstream
 * model name, no endpoint identity, no probe data. This shape is the
 * only one a browser may receive about vision capability.
 */
export interface PublicVisionCapability {
  readonly vision: boolean;
  readonly capabilityState: VisionCapabilityState;
}

export function toPublicVisionCapability(entry: VisionCapabilityEntry): PublicVisionCapability {
  return { vision: isUsable(entry), capabilityState: deriveState(entry) };
}
