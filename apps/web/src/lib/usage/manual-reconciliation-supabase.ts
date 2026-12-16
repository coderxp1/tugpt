/**
 * Supabase adapter for the manual reconciliation ports
 * (manual-reconciliation.ts). Thin by design: every rule lives in the
 * service; this file only moves rows.
 *
 * The client is the server-side control client. Two of the reads cross
 * tables the caller has no business browsing wholesale
 * (entitlement_reservations, provider_usage_events), so they are
 * single-row lookups by exact key, never list scans.
 *
 * `reconcile_entitlement_reservation` (migration 041) membership-checks
 * a user caller itself and treats a caller with no auth.uid() as the
 * trusted server path; the owner/admin authorization for THIS operation
 * is enforced in the service before the adapter is reached, and the
 * actor is carried into the audit row and the event metadata.
 */
import type {
  ManualDraftAttemptView,
  ManualReconciliationPorts,
  ManualReservationView,
} from "./manual-reconciliation";

interface RpcResult {
  readonly data: unknown;
  readonly error: { readonly code?: string; readonly message?: string } | null;
}

interface SingleRowQuery extends PromiseLike<{ data: unknown; error: unknown }> {
  eq(column: string, value: string): SingleRowQuery;
  maybeSingle(): PromiseLike<{ data: unknown; error: unknown }>;
}

export interface ManualReconciliationDbClient {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<RpcResult>;
  from(table: string): {
    select(columns: string): SingleRowQuery;
    insert(row: Record<string, unknown>): PromiseLike<{ error: unknown }>;
  };
}

const RESERVATION_STATES: ReadonlySet<string> = new Set([
  "reserved",
  "consumed",
  "released",
  "expired",
  "reconciliation_pending",
]);

const DRAFT_ATTEMPT_STATES: ReadonlySet<string> = new Set([
  "ready",
  "submitting",
  "not_submitted",
  "provider_rejected",
  "succeeded",
  "submission_uncertain",
  "reconciled_consumed",
  "reconciled_released",
  "superseded",
]);

export function createSupabaseManualReconciliationPorts(
  db: ManualReconciliationDbClient,
): ManualReconciliationPorts {
  return {
    async membershipRole(organizationId, userId) {
      const { data, error } = await db
        .from("organization_members")
        .select("role")
        .eq("organization_id", organizationId)
        .eq("user_id", userId)
        .maybeSingle();
      if (error || !data) return null;
      const role = (data as { role?: unknown }).role;
      return typeof role === "string" ? role : null;
    },

    async findUsageEventByRequestId(organizationId, requestId) {
      const { data, error } = await db
        .from("provider_usage_events")
        .select("id")
        .eq("organization_id", organizationId)
        .eq("request_id", requestId)
        .maybeSingle();
      if (error || !data) return null;
      const id = (data as { id?: unknown }).id;
      return typeof id === "string" ? { id } : null;
    },

    async getReservation(reservationId) {
      const { data, error } = await db
        .from("entitlement_reservations")
        .select("id, organization_id, state, period_start, period_end, provider_ref")
        .eq("id", reservationId)
        .maybeSingle();
      if (error || !data) return null;
      const row = data as Record<string, unknown>;
      if (typeof row.state !== "string" || !RESERVATION_STATES.has(row.state)) return null;
      const view: ManualReservationView = {
        id: row.id as string,
        organizationId: row.organization_id as string,
        state: row.state as ManualReservationView["state"],
        periodStart: typeof row.period_start === "string" ? row.period_start : null,
        periodEnd: typeof row.period_end === "string" ? row.period_end : null,
        providerRef: typeof row.provider_ref === "string" ? row.provider_ref : null,
      };
      return view;
    },

    async getDraftAttempt(attemptId) {
      const { data, error } = await db
        .from("draft_model_execution_attempts")
        .select(
          "id, organization_id, draft_generation_job_id, state, idempotency_key, provider_usage_event_id",
        )
        .eq("id", attemptId)
        .maybeSingle();
      if (error || !data) return null;
      const row = data as Record<string, unknown>;
      if (typeof row.state !== "string" || !DRAFT_ATTEMPT_STATES.has(row.state)) return null;
      if (
        typeof row.draft_generation_job_id !== "string" ||
        typeof row.idempotency_key !== "string"
      ) {
        return null;
      }
      const view: ManualDraftAttemptView = {
        id: row.id as string,
        organizationId: row.organization_id as string,
        draftGenerationJobId: row.draft_generation_job_id,
        state: row.state,
        idempotencyKey: row.idempotency_key,
        providerUsageEventId:
          typeof row.provider_usage_event_id === "string"
            ? row.provider_usage_event_id
            : null,
      };
      return view;
    },

    async linkDraftAttemptUsageEvent(attemptId, eventId) {
      const { data, error } = await db.rpc("complete_draft_model_execution", {
        p_attempt_id: attemptId,
        p_provider_usage_event_id: eventId,
      });
      if (error) return false;
      const row = Array.isArray(data) ? data[0] : data;
      const status = (row as { status?: unknown } | null)?.status;
      return status === "COMPLETED" || status === "REPLAYED";
    },

    async reconcileReservation(reservationId, actualUnits) {
      const { data, error } = await db.rpc("reconcile_entitlement_reservation", {
        p_reservation_id: reservationId,
        p_outcome: "consumed",
        p_actual_units: actualUnits,
      });
      if (error) return false;
      return data === true;
    },

    async recordUsage(input) {
      const { data, error } = await db.rpc("record_provider_usage", {
        p_organization_id: input.organizationId,
        p_modality: input.modality,
        p_provider: input.provider,
        p_model: input.model,
        p_quantities: input.quantities,
        p_provider_reference: input.providerReference,
        p_request_id: input.requestId,
        p_metadata: input.metadata,
        p_occurred_at: input.occurredAt,
        ...(input.draftGenerationJobId
          ? { p_draft_generation_job_id: input.draftGenerationJobId }
          : {}),
      });
      if (error || typeof data !== "string") {
        throw new Error(
          `record_provider_usage failed: ${error?.code ?? "NO_EVENT_ID"}`,
        );
      }
      return { id: data };
    },

    async writeAudit(entry) {
      const { error } = await db.from("audit_logs").insert({
        organization_id: entry.organizationId,
        user_id: entry.actorUserId,
        action: "billing.manual_reconciliation",
        resource: "provider_usage_events",
        details: { outcome: entry.outcome, ...entry.details },
      });
      if (error) throw new Error("audit_logs insert failed");
    },
  };
}
