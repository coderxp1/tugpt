/**
 * Manual reconciliation for confirmed provider charges that cannot be
 * matched normally (finding F4, Agent 8's extended entitlement
 * acceptance, 2026-12-15).
 *
 * THE GAP THIS CLOSES
 *
 * Migration 041's rule is deliberate: a reservation that lapses while
 * still a plain `reserved` hold can never be consumed, flagged, or
 * reconciled afterwards, because its unit may already have been reused.
 * That rule is correct — and it means a provider charge that really
 * happened against such a reservation (or against a path that never
 * reserved at all: a Gladia submission whose outcome was uncertain, a
 * chat call whose response was lost) has no database path. Without this
 * module the charge is handled out of band, in a spreadsheet, or lost.
 *
 * THE MECHANISM
 *
 * An operator (an owner or admin of the charged organization — checked
 * here, on every call) records the charge into the usage ledger through
 * the existing `record_provider_usage`, with three properties the normal
 * path does not need and this one cannot do without:
 *
 *   1. EVIDENCE. A provider reference (the provider's own charge or job
 *      id) AND a separate evidence reference (invoice, statement line,
 *      provider dashboard record) are both mandatory. A charge nobody
 *      can point to in the provider's own records is not recorded.
 *   2. NO RESURRECTION, NO DOUBLE COUNT. An expired reservation is never
 *      transitioned, revived, or consumed by this path: the charge is
 *      recorded standalone, attributed to the charge's own time (so the
 *      price book resolves the rate in force then) and carrying the
 *      expired reservation's captured period in its metadata. A live
 *      `reserved` hold is refused — while a hold is live, the designed
 *      flag-then-reconcile path is the only route. A terminal
 *      reservation is refused — it is already accounted. A
 *      `reconciliation_pending` reservation goes through 041's own
 *      `reconcile_entitlement_reservation`, never around it.
 *   3. EXACTLY ONCE, AUDITED. Every attempt writes under the
 *      deterministic request key
 *      `manual-recon:<organization>:<provider>:<providerReference>`
 *      carried in the event's `request_id` (the same column the draft
 *      and transcription workers record under); a repeat returns the
 *      existing record instead of writing a second one. Every outcome —
 *      recorded, already recorded, or refused, and the reason — is
 *      written to `audit_logs` with the actor.
 *
 * The exactly-once guarantee at this layer is check-then-write; the
 * database backstop (a partial unique index over the
 * manual-reconciliation request key) is specced in
 * AGENT4-F4-EXECUTION-PATHS.md and waits for a coordinator-assigned
 * migration identifier. Until it lands, this service is the only writer
 * of `manual-recon:` request keys, which is what makes the check
 * authoritative in practice.
 *
 * DRAFT ATTEMPTS (G1, migration 20261129000048)
 *
 * A draft model execution attempt resolved to `reconciled_consumed`
 * takes a different key: its charge must be recorded under the
 * attempt's own durable identity, `draft-model:<job>:<attempt_no>` —
 * never a `manual-recon:` key — because
 * `complete_draft_model_execution` links an event to an attempt only
 * when the event's `request_id` IS the attempt key. When the input
 * names a draft attempt, this service looks the event up by the
 * attempt key as well: an event already recorded under it is linked
 * (or reported as already recorded when the link exists), and a fresh
 * recording is written under the attempt key and linked in the same
 * call, so the operator flow is one action. Migration 048 widened the
 * completion gate to accept `reconciled_consumed` alongside
 * `succeeded`, which is what makes that link possible at all.
 *
 * Nothing here flips entitlement enforcement, which stays disabled.
 */

export interface ManualReservationView {
  readonly id: string;
  readonly organizationId: string;
  readonly state: "reserved" | "consumed" | "released" | "expired" | "reconciliation_pending";
  readonly periodStart: string | null;
  readonly periodEnd: string | null;
  readonly providerRef: string | null;
}

export interface ManualDraftAttemptView {
  readonly id: string;
  readonly organizationId: string;
  readonly draftGenerationJobId: string;
  readonly state: string;
  /** The attempt's durable identity: `draft-model:<job>:<attempt_no>`. */
  readonly idempotencyKey: string;
  readonly providerUsageEventId: string | null;
}

export interface ManualUsageRecordInput {
  readonly organizationId: string;
  readonly modality: string;
  readonly provider: string;
  readonly model: string | null;
  readonly quantities: Record<string, number>;
  readonly providerReference: string;
  /** The deterministic manual-reconciliation key (duplicate guard). */
  readonly requestId: string;
  readonly occurredAt: string;
  readonly metadata: Record<string, unknown>;
  /** Set on the draft-attempt path: the event must carry the job so
   * `complete_draft_model_execution` can validate and link it. */
  readonly draftGenerationJobId?: string | null;
}

export interface ManualAuditEntry {
  readonly organizationId: string;
  readonly actorUserId: string;
  readonly outcome: string;
  readonly details: Record<string, unknown>;
}

export interface ManualReconciliationPorts {
  /** The actor's role in the organization, or null when not a member. */
  membershipRole(organizationId: string, userId: string): Promise<string | null>;
  /** An existing usage event written under this request key, if any. */
  findUsageEventByRequestId(
    organizationId: string,
    requestId: string,
  ): Promise<{ readonly id: string } | null>;
  getReservation(reservationId: string): Promise<ManualReservationView | null>;
  /** A draft model execution attempt (migration 047), or null. */
  getDraftAttempt(attemptId: string): Promise<ManualDraftAttemptView | null>;
  /**
   * `complete_draft_model_execution`: link the event to the attempt.
   * True on COMPLETED or REPLAYED (already linked to this event).
   */
  linkDraftAttemptUsageEvent(attemptId: string, eventId: string): Promise<boolean>;
  /** 041's own reconcile, outcome 'consumed'. False = the row was no longer pending. */
  reconcileReservation(reservationId: string, actualUnits: number): Promise<boolean>;
  recordUsage(input: ManualUsageRecordInput): Promise<{ readonly id: string }>;
  writeAudit(entry: ManualAuditEntry): Promise<void>;
}

export interface ManualReconciliationInput {
  readonly actorUserId: string;
  readonly organizationId: string;
  readonly provider: string;
  readonly model?: string | null;
  readonly modality: string;
  readonly quantities: Record<string, number>;
  /** The provider's own identifier for the charge or job. */
  readonly providerReference: string;
  /** Where the charge is evidenced: invoice, statement line, provider dashboard record. */
  readonly evidenceReference: string;
  /** When the provider charged, ISO 8601. Prices resolve as of this instant. */
  readonly occurredAt: string;
  readonly reservationId?: string | null;
  /** Required when the named reservation is reconciliation_pending. */
  readonly reservationActualUnits?: number | null;
  /**
   * A draft model execution attempt to record the charge against
   * (migration 048). Mutually exclusive with `reservationId`: the
   * charge is recorded under the attempt's own key and linked to it.
   */
  readonly draftAttemptId?: string | null;
  readonly note?: string | null;
}

export type ManualReconciliationRefusal =
  | "invalid_input"
  | "not_authorized"
  | "reservation_not_found"
  | "reservation_org_mismatch"
  | "reservation_live_unflagged"
  | "reservation_terminal"
  | "reservation_race"
  | "draft_attempt_not_found"
  | "draft_attempt_org_mismatch"
  | "draft_attempt_not_reconciled"
  | "draft_attempt_link_failed";

export type ManualReconciliationResult =
  | {
      readonly status: "recorded";
      readonly eventId: string;
      readonly via: "standalone" | "expired_reservation" | "pending_reservation" | "draft_attempt";
      readonly audit: "written" | "failed";
    }
  | { readonly status: "already_recorded"; readonly eventId: string; readonly audit: "written" | "failed" }
  | { readonly status: "refused"; readonly reason: ManualReconciliationRefusal; readonly audit: "written" | "failed" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROVIDER = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const DIMENSION = /^[a-z][a-z0-9_]{0,63}$/;
const OPERATOR_ROLES: ReadonlySet<string> = new Set(["owner", "admin"]);

export function manualReconciliationRequestKey(
  organizationId: string,
  provider: string,
  providerReference: string,
): string {
  // The reference segment is truncated for the KEY only (128 chars keeps
  // the whole key bounded); the full reference is preserved verbatim in
  // the event's provider_reference column and the audit details.
  return `manual-recon:${organizationId}:${provider}:${providerReference.slice(0, 128)}`;
}

function validQuantities(q: Record<string, number>): boolean {
  if (!q || typeof q !== "object" || Array.isArray(q)) return false;
  const keys = Object.keys(q);
  if (keys.length === 0) return false;
  return keys.every(
    (k) =>
      DIMENSION.test(k) &&
      typeof q[k] === "number" &&
      Number.isInteger(q[k]) &&
      (q[k] as number) > 0 &&
      (q[k] as number) <= 1_000_000_000,
  );
}

function validReference(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0 && v.length <= 200;
}

export async function reconcileUnmatchedCharge(
  ports: ManualReconciliationPorts,
  input: ManualReconciliationInput,
  now: Date = new Date(),
): Promise<ManualReconciliationResult> {
  const organizationId = input.organizationId;
  const actorUserId = input.actorUserId;
  const provider =
    typeof input.provider === "string" ? input.provider.trim().toLowerCase() : "";
  const requestKey =
    UUID.test(organizationId ?? "") && PROVIDER.test(provider) && validReference(input.providerReference)
      ? manualReconciliationRequestKey(organizationId, provider, input.providerReference.trim())
      : "manual-recon:invalid";

  async function audit(
    outcome: string,
    details: Record<string, unknown>,
  ): Promise<"written" | "failed"> {
    // An audit row needs a real organization and actor to attach to; a
    // syntactically invalid attempt has neither and is refused unaudited
    // rather than written against a fabricated tenant.
    if (!UUID.test(organizationId ?? "") || !UUID.test(actorUserId ?? "")) return "failed";
    try {
      await ports.writeAudit({
        organizationId,
        actorUserId,
        outcome,
        details: {
          provider,
          provider_reference: input.providerReference ?? null,
          evidence_reference: input.evidenceReference ?? null,
          reservation_id: input.reservationId ?? null,
          request_id: requestKey,
          ...details,
        },
      });
      return "written";
    } catch {
      return "failed";
    }
  }

  async function refuse(
    reason: ManualReconciliationRefusal,
    details: Record<string, unknown> = {},
  ): Promise<ManualReconciliationResult> {
    const auditResult = await audit(`refused:${reason}`, details);
    return { status: "refused", reason, audit: auditResult };
  }

  // -- 1. Shape ------------------------------------------------------------
  const occurredAtMs = typeof input.occurredAt === "string" ? Date.parse(input.occurredAt) : NaN;
  if (
    !UUID.test(organizationId ?? "") ||
    !UUID.test(actorUserId ?? "") ||
    !PROVIDER.test(provider) ||
    typeof input.modality !== "string" ||
    !PROVIDER.test(input.modality.trim().toLowerCase()) ||
    !validQuantities(input.quantities) ||
    !validReference(input.providerReference) ||
    !validReference(input.evidenceReference) ||
    Number.isNaN(occurredAtMs) ||
    occurredAtMs > now.getTime() + 5 * 60 * 1000 ||
    (input.reservationId != null && !UUID.test(input.reservationId)) ||
    (input.draftAttemptId != null && !UUID.test(input.draftAttemptId)) ||
    (input.reservationId != null && input.draftAttemptId != null) ||
    (input.reservationActualUnits != null &&
      (!Number.isInteger(input.reservationActualUnits) || input.reservationActualUnits < 0))
  ) {
    return refuse("invalid_input");
  }

  // -- 2. Tenant authorization --------------------------------------------
  // The operator must be an owner or admin OF THE CHARGED ORGANIZATION.
  // Membership in some other tenant authorizes nothing here.
  const role = await ports.membershipRole(organizationId, actorUserId);
  if (role === null || !OPERATOR_ROLES.has(role)) {
    return refuse("not_authorized", { actor_role: role });
  }

  const baseMetadata: Record<string, unknown> = {
    source: "manual_reconciliation",
    evidence_reference: input.evidenceReference.trim(),
    actor_user_id: actorUserId,
    ...(input.note ? { note: input.note } : {}),
  };

  // -- 2b. Draft attempt disposition (G1, migration 048) --------------------
  // The charge belongs to a draft execution attempt, so its identity is
  // the attempt's key, not a manual-recon key: the lookup runs against
  // the attempt key, the recording is written under it, and the link
  // completes the flow in the same call.
  if (input.draftAttemptId != null) {
    const attempt = await ports.getDraftAttempt(input.draftAttemptId);
    if (!attempt) {
      return refuse("draft_attempt_not_found", { draft_attempt_id: input.draftAttemptId });
    }
    if (attempt.organizationId !== organizationId) {
      // An attempt id from another tenant authorizes nothing here and
      // must not be recorded or linked against.
      return refuse("draft_attempt_org_mismatch", {
        draft_attempt_id: attempt.id,
        attempt_state: attempt.state,
      });
    }
    const attemptAudit: Record<string, unknown> = {
      draft_attempt_id: attempt.id,
      draft_generation_job_id: attempt.draftGenerationJobId,
      request_id: attempt.idempotencyKey,
    };

    // Already linked: recorded and attached. Nothing left to do.
    if (attempt.providerUsageEventId) {
      const auditResult = await audit("already_recorded", {
        ...attemptAudit,
        event_id: attempt.providerUsageEventId,
      });
      return { status: "already_recorded", eventId: attempt.providerUsageEventId, audit: auditResult };
    }

    // Recorded under the attempt key but never linked — the recording
    // process died, or the link itself failed. Complete the link; that
    // repair is exactly what 048's widened completion gate allows.
    const existingForAttempt = await ports.findUsageEventByRequestId(
      organizationId,
      attempt.idempotencyKey,
    );
    if (existingForAttempt) {
      const linked = await ports.linkDraftAttemptUsageEvent(attempt.id, existingForAttempt.id);
      if (!linked) {
        return refuse("draft_attempt_link_failed", {
          ...attemptAudit,
          event_id: existingForAttempt.id,
        });
      }
      const auditResult = await audit("already_recorded", {
        ...attemptAudit,
        event_id: existingForAttempt.id,
        link_repaired: true,
      });
      return { status: "already_recorded", eventId: existingForAttempt.id, audit: auditResult };
    }

    // Nothing recorded yet. Only a reconciled-consumed resolution
    // establishes that the provider executed this dispatch; recording
    // against any other state would invent a charge the resolution
    // never confirmed (and the completion gate would refuse to link).
    if (attempt.state !== "reconciled_consumed") {
      return refuse("draft_attempt_not_reconciled", {
        ...attemptAudit,
        attempt_state: attempt.state,
      });
    }

    const event = await ports.recordUsage({
      organizationId,
      modality: input.modality.trim().toLowerCase(),
      provider,
      model: typeof input.model === "string" && input.model.length > 0 ? input.model.slice(0, 200) : null,
      quantities: input.quantities,
      providerReference: input.providerReference.trim(),
      requestId: attempt.idempotencyKey,
      occurredAt: new Date(occurredAtMs).toISOString(),
      metadata: {
        ...baseMetadata,
        draft_attempt_id: attempt.id,
        draft_generation_job_id: attempt.draftGenerationJobId,
      },
      draftGenerationJobId: attempt.draftGenerationJobId,
    });
    const linked = await ports.linkDraftAttemptUsageEvent(attempt.id, event.id);
    if (!linked) {
      // The charge IS recorded under the attempt key; a retry of this
      // call finds it above and completes the link. Audit the partial
      // outcome rather than reporting a clean recording.
      const auditResult = await audit("recorded_link_failed", {
        ...attemptAudit,
        event_id: event.id,
        via: "draft_attempt",
      });
      return { status: "recorded", eventId: event.id, via: "draft_attempt", audit: auditResult };
    }
    const auditResult = await audit("recorded", {
      ...attemptAudit,
      event_id: event.id,
      via: "draft_attempt",
    });
    return { status: "recorded", eventId: event.id, via: "draft_attempt", audit: auditResult };
  }

  // -- 3. Exactly once ------------------------------------------------------
  const existing = await ports.findUsageEventByRequestId(organizationId, requestKey);
  if (existing) {
    const auditResult = await audit("already_recorded", { event_id: existing.id });
    return { status: "already_recorded", eventId: existing.id, audit: auditResult };
  }

  async function record(
    via: "standalone" | "expired_reservation" | "pending_reservation",
    metadata: Record<string, unknown>,
  ): Promise<ManualReconciliationResult> {
    const event = await ports.recordUsage({
      organizationId,
      modality: input.modality.trim().toLowerCase(),
      provider,
      model: typeof input.model === "string" && input.model.length > 0 ? input.model.slice(0, 200) : null,
      quantities: input.quantities,
      providerReference: input.providerReference.trim(),
      requestId: requestKey,
      occurredAt: new Date(occurredAtMs).toISOString(),
      metadata,
    });
    const auditResult = await audit("recorded", { event_id: event.id, via });
    return { status: "recorded", eventId: event.id, via, audit: auditResult };
  }

  // -- 4. Reservation disposition ------------------------------------------
  if (input.reservationId == null) {
    return record("standalone", baseMetadata);
  }

  const reservation = await ports.getReservation(input.reservationId);
  if (!reservation) return refuse("reservation_not_found");
  if (reservation.organizationId !== organizationId) {
    // A reservation id from another tenant is not evidence about this
    // one, and naming it here must not move or record against it.
    return refuse("reservation_org_mismatch", { reservation_state: reservation.state });
  }

  switch (reservation.state) {
    case "reconciliation_pending": {
      // The designed path exists and is live: use it, never go around it.
      if (input.reservationActualUnits == null) {
        return refuse("invalid_input", { missing: "reservationActualUnits" });
      }
      const reconciled = await ports.reconcileReservation(
        reservation.id,
        input.reservationActualUnits,
      );
      if (!reconciled) {
        // Someone else settled it between our read and the call. The
        // charge record must not be written on a guess.
        return refuse("reservation_race", { reservation_state: reservation.state });
      }
      return record("pending_reservation", {
        ...baseMetadata,
        reservation_id: reservation.id,
        reservation_state_before: reservation.state,
        reservation_period_start: reservation.periodStart,
        reservation_period_end: reservation.periodEnd,
      });
    }
    case "expired":
      // F4 itself. The reservation is NOT touched: its unit may have been
      // reused, and resurrecting it would double-count. The charge is
      // recorded standalone, at its own time, with the reservation's
      // captured period preserved in the metadata for attribution.
      return record("expired_reservation", {
        ...baseMetadata,
        reservation_id: reservation.id,
        reservation_state_before: "expired",
        reservation_period_start: reservation.periodStart,
        reservation_period_end: reservation.periodEnd,
      });
    case "reserved":
      // Still live and unflagged: flag-then-reconcile is the only route,
      // and it is the submitting system's job, not an operator override.
      return refuse("reservation_live_unflagged", { reservation_state: reservation.state });
    case "consumed":
    case "released":
      return refuse("reservation_terminal", { reservation_state: reservation.state });
  }
}
