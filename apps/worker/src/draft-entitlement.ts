/**
 * Unified accounting cutover (Agent 1): the shadow-form 041
 * reservation lifecycle for the draft path, per
 * UNIFIED-ACCOUNTING-CUTOVER-DESIGN.md §1.1 (shadow operation),
 * §1.2 (the seam), §1.3 (execution identity), §2.1 (outcome
 * mapping), migration 20261129000053 (the database bridge: link
 * column, deterministic resolution, legacy-mint guard) and
 * migration 20261129000054 (the claim/store composition that wired
 * this lifecycle into the draft worker;
 * UNIFIED-ACCOUNTING-MA-REVISED.md records the 053 revision that
 * superseded the migration-051 scaffolding).
 *
 * SHADOW DISCIPLINE. Enforcement remains disabled. When the cutover
 * flag is on for an organization, a draft job's allowance authority
 * is a 041 reservation created, flagged and settled exactly as in
 * enforce mode; the ONLY difference is that a denial on insufficient
 * allowance is suppressed (reserveShadow reports it as
 * 'shadow_denied' and creates nothing) instead of stopping the job.
 * When the flag is off or missing -- the default everywhere -- this
 * module is not consulted and the legacy seam runs untouched.
 *
 * POST-G1 COMPOSITION. Migrations 047/048 have landed (Batch 16):
 * the G1 attempt ledger exists, and attempt 1's idempotency key is
 * built by the database as exactly the key this module reserves
 * under ('draft-model:<job>:1'), so the reservation, the attempt
 * ledger and the actuals event name one execution with no mapping
 * layer. Rotation and successor attempts (attempt_no > 1) share the
 * job's ONE reservation (§2.1): this lifecycle is job-level and
 * never reserves, flags or settles per attempt.
 *
 * WIRED INTO draft-worker (migration 20261129000054, the claim/
 * store composition). The worker's Step 5 seam switch pre-checks
 * the job's existing authority before reserving (a stored link, or
 * any legacy hold row) and consults this lifecycle only for jobs
 * with no authority yet: isCutoverEnabled, then reserveShadow,
 * then the database's begin_draft_entitlement_execution. The flag
 * and settle halves of the lifecycle are NOT called by the wired
 * worker: migration 054 composes them into the database writes
 * themselves -- the claim RPC writes the §1.2.5 flag in the claim
 * transaction, store_draft consumes through 041, the uncertain
 * resolution reconciles through 041, and archive/skip end the
 * reservation through 041 -- which is strictly stronger for I3
 * than a worker-side flag call (no crash window between claim and
 * flag). flagBeforeDispatch and settle remain the lifecycle's
 * standalone surface, kept under their own tests for callers that
 * drive the reservation outside the composed RPCs; their semantics
 * are unchanged.
 *
 * The execution identity is the join key (§1.3): attempt 1's key,
 * 'draft-model:<job>:1', is simultaneously the 041 idempotency key,
 * the reconciliation provider reference (§1.2.5: passed as
 * provider_ref; 041 needs no extension), and the actuals request
 * identity. Crash recovery is replay: reserve_entitlement with the
 * same key returns the same reservation, and the link RPC repairs
 * the job's link from the (org, key) lookup -- no state is carried
 * in this process beyond whether THIS lifecycle flagged the
 * reservation before dispatch.
 */

export const DRAFT_ENTITLEMENT_CUTOVER_FLAG = 'draft_entitlement_cutover';
export const DRAFT_ENTITLEMENT_METRIC = 'ai_drafts';
export const DRAFT_ENTITLEMENT_UNITS = 1;

export function draftEntitlementKey(draftGenerationJobId: string): string {
  return `draft-model:${draftGenerationJobId}:1`;
}

/** The minimal RPC surface this lifecycle needs (the worker's
 *  Supabase-shaped client satisfies it structurally). */
export interface EntitlementRpcClient {
  rpc(
    fn: string,
    args: Record<string, unknown>,
  ): Promise<{ data: unknown; error: { message: string } | null }>;
}

export class DraftEntitlementError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'RESERVE_RPC_ERROR'
      | 'LINK_RPC_ERROR'
      | 'LINK_MISMATCH'
      | 'FLAG_FAILED',
  ) {
    super(message);
    this.name = 'DraftEntitlementError';
  }
}

export type ReserveShadowResult =
  | {
      kind: 'reserved';
      reservationId: string;
      /** True when the reservation (or the link) already existed:
       *  this call was a replay / crash-recovery, not a new hold. */
      replayed: boolean;
    }
  | {
      kind: 'shadow_denied';
      /** The 041 denial that shadow mode suppresses. The job
       *  proceeds under no 041 hold; the denial is data for the
       *  shadow soak (design §5 battery item 1), never a stop. */
      denialReason: string | null;
    }
  | {
      kind: 'legacy_authority';
      /** The job already holds a live legacy reservation, so the
       *  link RPC refused with DRAFT_DUAL_ACCOUNTING_AUTHORITY
       *  (P3B18): this job is pre-cutover and finishes under the
       *  legacy authority (§1.2.1), however the flag is set. The
       *  caller runs the legacy seam for this job. Not an error --
       *  the drain working as designed. The 041 row the reserve
       *  just created stays UNLINKED: it is never this job's
       *  authority (the stored link is the distinction), it never
       *  enters the legacy aggregate, and it leaves through 041's
       *  ordinary expiry. The seam-wiring follow-up pre-checks a
       *  job's existing authority before reserving, so this result
       *  is the backstop, not the expected path. */
    };

export type DraftSettleOutcome =
  | { type: 'success'; reportedUnits?: number }
  | { type: 'definitive_pre_submission_failure' }
  | { type: 'ambiguous' };

export interface SettleResult {
  action: 'consumed' | 'released' | 'left_pending';
  /** False when the settle RPC reported no transition or errored.
   *  Settle runs after dispatch, so -- like recordUsage -- it
   *  reports failure in its result instead of throwing into a job
   *  whose provider outcome is already a fact. */
  applied: boolean;
  error: string | null;
}

interface ReserveEntitlementPayload {
  reserved: boolean;
  reservation_id: string | null;
  replayed: boolean;
  denial_reason: string | null;
}

interface LinkResultRow {
  reservation_id: string | null;
  linked: boolean;
  replayed: boolean;
}

export class DraftEntitlementLifecycle {
  /** Reservations this lifecycle flagged before dispatch. Settle
   *  uses it to choose reconcile (from reconciliation_pending)
   *  over consume/release (from reserved): the two 041 exits are
   *  state-specific and picking the wrong one is a refused no-op. */
  private readonly flagged = new Set<string>();

  constructor(private readonly client: EntitlementRpcClient) {}

  /** The per-path cutover flag (§4.3 Phase 1). Missing row, null,
   *  or an RPC error all resolve to legacy: the flag is the
   *  sanctioned is_feature_enabled reader, and every doubt leaves
   *  the existing authority in charge. */
  async isCutoverEnabled(organizationId: string): Promise<boolean> {
    const { data, error } = await this.client.rpc('is_feature_enabled', {
      p_organization_id: organizationId,
      p_flag_key: DRAFT_ENTITLEMENT_CUTOVER_FLAG,
    });
    if (error || data === null || data === undefined) {
      return false;
    }
    return data === true;
  }

  /**
   * Reserve the job's one 041 hold and store the job's link to it.
   * Idempotent by execution key: a redelivered job replays to the
   * same reservation (I1) and the link RPC repairs the link if the
   * first call crashed between reserve and link (the A2 pattern).
   *
   * Throws only on RPC failure or a link that names a different
   * reservation than the reserve returned -- both are
   * pre-dispatch integrity failures where proceeding would dispatch
   * against an authority this process cannot account for. The one
   * non-throwing refusal is the database's dual-authority signal:
   * a job holding a live legacy hold is pre-cutover by definition
   * and is reported as { kind: 'legacy_authority' } so the caller
   * runs the legacy seam for it (§1.2.1).
   */
  async reserveShadow(
    organizationId: string,
    draftGenerationJobId: string,
  ): Promise<ReserveShadowResult> {
    const { data, error } = await this.client.rpc('reserve_entitlement', {
      p_organization_id: organizationId,
      p_metric: DRAFT_ENTITLEMENT_METRIC,
      p_units: DRAFT_ENTITLEMENT_UNITS,
      p_idempotency_key: draftEntitlementKey(draftGenerationJobId),
    });
    if (error) {
      throw new DraftEntitlementError(
        `reserve_entitlement failed: ${error.message}`,
        'RESERVE_RPC_ERROR',
      );
    }
    const payload = data as ReserveEntitlementPayload;
    if (!payload.reserved || !payload.reservation_id) {
      return { kind: 'shadow_denied', denialReason: payload.denial_reason };
    }

    const link = await this.client.rpc('link_draft_entitlement_reservation', {
      p_draft_generation_job_id: draftGenerationJobId,
    });
    if (link.error) {
      // The database's dual-authority refusal (P3B18) is not an
      // integrity failure: it is the deterministic signal that this
      // job is pre-cutover (a live legacy hold exists) and must
      // finish under the legacy authority, per §1.2.1. It is the
      // one link outcome reported as a result instead of a throw.
      if (link.error.message.includes('DRAFT_DUAL_ACCOUNTING_AUTHORITY')) {
        return { kind: 'legacy_authority' };
      }
      throw new DraftEntitlementError(
        `link_draft_entitlement_reservation failed: ${link.error.message}`,
        'LINK_RPC_ERROR',
      );
    }
    const row = (link.data as LinkResultRow[])[0];
    if (!row || row.reservation_id !== payload.reservation_id) {
      throw new DraftEntitlementError(
        `link named ${row?.reservation_id ?? 'no reservation'} for job ` +
          `${draftGenerationJobId}; reserve returned ${payload.reservation_id}`,
        'LINK_MISMATCH',
      );
    }

    return {
      kind: 'reserved',
      reservationId: payload.reservation_id,
      replayed: payload.replayed || row.replayed,
    };
  }

  /**
   * Flag the reservation reconciliation_pending BEFORE dispatch,
   * with the execution identity as the provider reference (§1.2.5).
   * This is a hard precondition (I3: no dispatch on an unflagged
   * reservation): any failure throws, and the caller must not
   * dispatch.
   */
  async flagBeforeDispatch(
    reservationId: string,
    draftGenerationJobId: string,
  ): Promise<void> {
    const { data, error } = await this.client.rpc(
      'flag_entitlement_reconciliation',
      {
        p_reservation_id: reservationId,
        p_provider_ref: draftEntitlementKey(draftGenerationJobId),
        p_note: 'draft cutover: dispatch under execution identity',
      },
    );
    if (error) {
      throw new DraftEntitlementError(
        `flag_entitlement_reconciliation failed: ${error.message}`,
        'FLAG_FAILED',
      );
    }
    if (data !== true) {
      throw new DraftEntitlementError(
        `flag_entitlement_reconciliation refused reservation ${reservationId} ` +
          '(not in a flaggable state)',
        'FLAG_FAILED',
      );
    }
    this.flagged.add(reservationId);
  }

  /**
   * Settle the reservation after the execution outcome is known,
   * per the §2.1 outcome mapping:
   *   success                              -> consumed (exactly once)
   *   definitive pre-submission failure    -> released (no provider
   *                                           expenditure is in question)
   *   ambiguous                            -> NOTHING. The reservation
   *                                           stays reconciliation_pending
   *                                           and the execution stays
   *                                           uncertain (I4): never
   *                                           auto-resolved, never
   *                                           auto-released.
   */
  async settle(
    reservationId: string,
    outcome: DraftSettleOutcome,
  ): Promise<SettleResult> {
    if (outcome.type === 'ambiguous') {
      return { action: 'left_pending', applied: false, error: null };
    }

    const wasFlagged = this.flagged.has(reservationId);
    let result: SettleResult;
    if (outcome.type === 'success') {
      const units = outcome.reportedUnits ?? DRAFT_ENTITLEMENT_UNITS;
      const { data, error } = wasFlagged
        ? await this.client.rpc('reconcile_entitlement_reservation', {
            p_reservation_id: reservationId,
            p_outcome: 'consumed',
            p_actual_units: units,
          })
        : await this.client.rpc('consume_entitlement_reservation', {
            p_reservation_id: reservationId,
            p_actual_units: units,
          });
      result = error
        ? { action: 'consumed', applied: false, error: error.message }
        : { action: 'consumed', applied: data === true, error: null };
    } else {
      // definitive_pre_submission_failure
      const { data, error } = wasFlagged
        ? await this.client.rpc('reconcile_entitlement_reservation', {
            p_reservation_id: reservationId,
            p_outcome: 'released',
            p_actual_units: 0,
          })
        : await this.client.rpc('release_entitlement_reservation', {
            p_reservation_id: reservationId,
          });
      result = error
        ? { action: 'released', applied: false, error: error.message }
        : { action: 'released', applied: data === true, error: null };
    }
    this.flagged.delete(reservationId);
    return result;
  }
}
