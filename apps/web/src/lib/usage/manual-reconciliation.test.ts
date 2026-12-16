import { describe, it, expect, vi } from "vitest";
import {
  manualReconciliationRequestKey,
  reconcileUnmatchedCharge,
  type ManualDraftAttemptView,
  type ManualReconciliationInput,
  type ManualReconciliationPorts,
  type ManualReservationView,
} from "./manual-reconciliation";

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG = "22222222-2222-4222-8222-222222222222";
const ACTOR = "33333333-3333-4333-8333-333333333333";
const RESERVATION = "44444444-4444-4444-8444-444444444444";
const ATTEMPT = "55555555-5555-4555-8555-555555555555";
const DRAFT_JOB = "66666666-6666-4666-8666-666666666666";
const ATTEMPT_KEY = `draft-model:${DRAFT_JOB}:1`;
const NOW = new Date("2026-12-15T12:00:00Z");

function baseInput(overrides: Partial<ManualReconciliationInput> = {}): ManualReconciliationInput {
  return {
    actorUserId: ACTOR,
    organizationId: ORG,
    provider: "gladia",
    model: null,
    modality: "audio",
    quantities: { audio_seconds: 137 },
    providerReference: "gladia-job-123",
    evidenceReference: "Gladia dashboard, Dec 2026 statement, line 41",
    occurredAt: "2026-12-10T09:30:00Z",
    ...overrides,
  };
}

function reservationView(overrides: Partial<ManualReservationView> = {}): ManualReservationView {
  return {
    id: RESERVATION,
    organizationId: ORG,
    state: "expired",
    periodStart: "2026-12-01",
    periodEnd: "2027-01-01",
    providerRef: null,
    ...overrides,
  };
}

function attemptView(overrides: Partial<ManualDraftAttemptView> = {}): ManualDraftAttemptView {
  return {
    id: ATTEMPT,
    organizationId: ORG,
    draftGenerationJobId: DRAFT_JOB,
    state: "reconciled_consumed",
    idempotencyKey: ATTEMPT_KEY,
    providerUsageEventId: null,
    ...overrides,
  };
}

function draftInput(overrides: Partial<ManualReconciliationInput> = {}): ManualReconciliationInput {
  return baseInput({
    provider: "langdock",
    model: "gpt-5-mini",
    modality: "text",
    quantities: { input_tokens: 1200, output_tokens: 340 },
    providerReference: "provider-draft-1",
    draftAttemptId: ATTEMPT,
    ...overrides,
  });
}

function fakePorts(overrides: Partial<ManualReconciliationPorts> = {}) {
  const ports: ManualReconciliationPorts = {
    membershipRole: vi.fn(async () => "owner"),
    findUsageEventByRequestId: vi.fn(async () => null),
    getReservation: vi.fn(async () => null),
    getDraftAttempt: vi.fn(async () => null),
    linkDraftAttemptUsageEvent: vi.fn(async () => true),
    reconcileReservation: vi.fn(async () => true),
    recordUsage: vi.fn(async () => ({ id: "event-1" })),
    writeAudit: vi.fn(async () => undefined),
    ...overrides,
  };
  return ports;
}

describe("manualReconciliationRequestKey", () => {
  it("is deterministic and carries org, provider and reference", () => {
    expect(manualReconciliationRequestKey(ORG, "gladia", "job-1")).toBe(
      `manual-recon:${ORG}:gladia:job-1`,
    );
    expect(manualReconciliationRequestKey(ORG, "gladia", "job-1")).toBe(
      manualReconciliationRequestKey(ORG, "gladia", "job-1"),
    );
  });

  it("truncates only the key's reference segment", () => {
    const key = manualReconciliationRequestKey(ORG, "gladia", "x".repeat(500));
    expect(key.length).toBeLessThanOrEqual(`manual-recon:${ORG}:gladia:`.length + 128);
  });
});

describe("reconcileUnmatchedCharge — authorization and shape", () => {
  it("refuses a plain member: operator work needs owner or admin", async () => {
    const ports = fakePorts({ membershipRole: vi.fn(async () => "member") });
    const result = await reconcileUnmatchedCharge(ports, baseInput(), NOW);
    expect(result).toMatchObject({ status: "refused", reason: "not_authorized" });
    expect(ports.recordUsage).not.toHaveBeenCalled();
    expect(ports.writeAudit).toHaveBeenCalledTimes(1);
  });

  it("refuses a non-member of the charged organization, even an owner elsewhere", async () => {
    const ports = fakePorts({ membershipRole: vi.fn(async () => null) });
    const result = await reconcileUnmatchedCharge(ports, baseInput(), NOW);
    expect(result).toMatchObject({ status: "refused", reason: "not_authorized" });
    expect(ports.recordUsage).not.toHaveBeenCalled();
  });

  it("accepts an admin as well as an owner", async () => {
    const ports = fakePorts({ membershipRole: vi.fn(async () => "admin") });
    const result = await reconcileUnmatchedCharge(ports, baseInput(), NOW);
    expect(result.status).toBe("recorded");
  });

  it("refuses without an evidence reference: an unevidenced charge is not recorded", async () => {
    const ports = fakePorts();
    const result = await reconcileUnmatchedCharge(
      ports,
      baseInput({ evidenceReference: "  " }),
      NOW,
    );
    expect(result).toMatchObject({ status: "refused", reason: "invalid_input" });
    expect(ports.recordUsage).not.toHaveBeenCalled();
  });

  it("refuses empty or non-positive quantities", async () => {
    const ports = fakePorts();
    expect(
      await reconcileUnmatchedCharge(ports, baseInput({ quantities: {} }), NOW),
    ).toMatchObject({ status: "refused", reason: "invalid_input" });
    expect(
      await reconcileUnmatchedCharge(ports, baseInput({ quantities: { audio_seconds: 0 } }), NOW),
    ).toMatchObject({ status: "refused", reason: "invalid_input" });
    expect(ports.recordUsage).not.toHaveBeenCalled();
  });

  it("refuses a charge dated in the future", async () => {
    const ports = fakePorts();
    const result = await reconcileUnmatchedCharge(
      ports,
      baseInput({ occurredAt: "2027-01-01T00:00:00Z" }),
      NOW,
    );
    expect(result).toMatchObject({ status: "refused", reason: "invalid_input" });
  });
});

describe("reconcileUnmatchedCharge — exactly once", () => {
  it("returns the existing record instead of writing a duplicate", async () => {
    const ports = fakePorts({
      findUsageEventByRequestId: vi.fn(async () => ({ id: "event-existing" })),
    });
    const result = await reconcileUnmatchedCharge(ports, baseInput(), NOW);
    expect(result).toMatchObject({ status: "already_recorded", eventId: "event-existing" });
    expect(ports.recordUsage).not.toHaveBeenCalled();
    expect(ports.reconcileReservation).not.toHaveBeenCalled();
  });

  it("checks for a duplicate under the deterministic key before any reservation work", async () => {
    const ports = fakePorts({
      findUsageEventByRequestId: vi.fn(async () => ({ id: "event-existing" })),
      getReservation: vi.fn(async () => reservationView({ state: "reconciliation_pending" })),
    });
    await reconcileUnmatchedCharge(ports, baseInput({ reservationId: RESERVATION }), NOW);
    expect(ports.getReservation).not.toHaveBeenCalled();
    expect(ports.reconcileReservation).not.toHaveBeenCalled();
  });
});

describe("reconcileUnmatchedCharge — reservation disposition", () => {
  it("records a standalone charge when no reservation is named, with evidence and actor in metadata", async () => {
    const ports = fakePorts();
    const result = await reconcileUnmatchedCharge(ports, baseInput(), NOW);
    expect(result).toMatchObject({ status: "recorded", via: "standalone", audit: "written" });
    const written = (ports.recordUsage as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(written.requestId).toBe(manualReconciliationRequestKey(ORG, "gladia", "gladia-job-123"));
    expect(written.providerReference).toBe("gladia-job-123");
    expect(written.occurredAt).toBe("2026-12-10T09:30:00.000Z");
    expect(written.metadata).toMatchObject({
      source: "manual_reconciliation",
      evidence_reference: "Gladia dashboard, Dec 2026 statement, line 41",
      actor_user_id: ACTOR,
    });
  });

  it("F4: records against an EXPIRED reservation without touching the reservation", async () => {
    const ports = fakePorts({ getReservation: vi.fn(async () => reservationView()) });
    const result = await reconcileUnmatchedCharge(
      ports,
      baseInput({ reservationId: RESERVATION }),
      NOW,
    );
    expect(result).toMatchObject({ status: "recorded", via: "expired_reservation" });
    expect(ports.reconcileReservation).not.toHaveBeenCalled();
    const written = (ports.recordUsage as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(written.metadata).toMatchObject({
      reservation_id: RESERVATION,
      reservation_state_before: "expired",
      reservation_period_start: "2026-12-01",
      reservation_period_end: "2027-01-01",
    });
  });

  it("routes a reconciliation_pending reservation through 041's own reconcile, then records the charge", async () => {
    const ports = fakePorts({
      getReservation: vi.fn(async () =>
        reservationView({ state: "reconciliation_pending", providerRef: "gladia-job-123" }),
      ),
    });
    const result = await reconcileUnmatchedCharge(
      ports,
      baseInput({ reservationId: RESERVATION, reservationActualUnits: 3 }),
      NOW,
    );
    expect(result).toMatchObject({ status: "recorded", via: "pending_reservation" });
    expect(ports.reconcileReservation).toHaveBeenCalledWith(RESERVATION, 3);
    expect(ports.recordUsage).toHaveBeenCalledTimes(1);
  });

  it("refuses the pending path without the reservation's actual units", async () => {
    const ports = fakePorts({
      getReservation: vi.fn(async () => reservationView({ state: "reconciliation_pending" })),
    });
    const result = await reconcileUnmatchedCharge(
      ports,
      baseInput({ reservationId: RESERVATION }),
      NOW,
    );
    expect(result).toMatchObject({ status: "refused", reason: "invalid_input" });
    expect(ports.reconcileReservation).not.toHaveBeenCalled();
    expect(ports.recordUsage).not.toHaveBeenCalled();
  });

  it("refuses when the pending reservation was settled by someone else first (race)", async () => {
    const ports = fakePorts({
      getReservation: vi.fn(async () => reservationView({ state: "reconciliation_pending" })),
      reconcileReservation: vi.fn(async () => false),
    });
    const result = await reconcileUnmatchedCharge(
      ports,
      baseInput({ reservationId: RESERVATION, reservationActualUnits: 3 }),
      NOW,
    );
    expect(result).toMatchObject({ status: "refused", reason: "reservation_race" });
    expect(ports.recordUsage).not.toHaveBeenCalled();
  });

  it("refuses a live unflagged hold: flag-then-reconcile is the only route while it is live", async () => {
    const ports = fakePorts({
      getReservation: vi.fn(async () => reservationView({ state: "reserved" })),
    });
    const result = await reconcileUnmatchedCharge(
      ports,
      baseInput({ reservationId: RESERVATION }),
      NOW,
    );
    expect(result).toMatchObject({ status: "refused", reason: "reservation_live_unflagged" });
    expect(ports.recordUsage).not.toHaveBeenCalled();
    expect(ports.reconcileReservation).not.toHaveBeenCalled();
  });

  it.each(["consumed", "released"])(
    "refuses a %s reservation: already accounted, recording again would duplicate",
    async (state) => {
      const ports = fakePorts({
        getReservation: vi.fn(async () =>
          reservationView({ state: state as ManualReservationView["state"] }),
        ),
      });
      const result = await reconcileUnmatchedCharge(
        ports,
        baseInput({ reservationId: RESERVATION }),
        NOW,
      );
      expect(result).toMatchObject({ status: "refused", reason: "reservation_terminal" });
      expect(ports.recordUsage).not.toHaveBeenCalled();
    },
  );

  it("refuses a reservation from another tenant and records nothing against it", async () => {
    const ports = fakePorts({
      getReservation: vi.fn(async () => reservationView({ organizationId: OTHER_ORG })),
    });
    const result = await reconcileUnmatchedCharge(
      ports,
      baseInput({ reservationId: RESERVATION }),
      NOW,
    );
    expect(result).toMatchObject({ status: "refused", reason: "reservation_org_mismatch" });
    expect(ports.recordUsage).not.toHaveBeenCalled();
    expect(ports.reconcileReservation).not.toHaveBeenCalled();
  });

  it("refuses an unknown reservation id", async () => {
    const ports = fakePorts({ getReservation: vi.fn(async () => null) });
    const result = await reconcileUnmatchedCharge(
      ports,
      baseInput({ reservationId: RESERVATION }),
      NOW,
    );
    expect(result).toMatchObject({ status: "refused", reason: "reservation_not_found" });
    expect(ports.recordUsage).not.toHaveBeenCalled();
  });
});

describe("reconcileUnmatchedCharge — draft attempt disposition (migration 048)", () => {
  it("records the charge under the attempt key — never a manual-recon key — and links it in the same call", async () => {
    const ports = fakePorts({ getDraftAttempt: vi.fn(async () => attemptView()) });
    const result = await reconcileUnmatchedCharge(ports, draftInput(), NOW);
    expect(result).toMatchObject({ status: "recorded", via: "draft_attempt", eventId: "event-1" });
    const written = (ports.recordUsage as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(written.requestId).toBe(ATTEMPT_KEY);
    expect(written.requestId).not.toContain("manual-recon:");
    expect(written.draftGenerationJobId).toBe(DRAFT_JOB);
    expect(written.metadata).toMatchObject({
      source: "manual_reconciliation",
      draft_attempt_id: ATTEMPT,
      draft_generation_job_id: DRAFT_JOB,
    });
    expect(ports.linkDraftAttemptUsageEvent).toHaveBeenCalledWith(ATTEMPT, "event-1");
    // The audit trail carries the attempt key as the request identity.
    const entry = (ports.writeAudit as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(entry.outcome).toBe("recorded");
    expect(entry.details).toMatchObject({ request_id: ATTEMPT_KEY, draft_attempt_id: ATTEMPT });
  });

  it("reports an already linked attempt as already recorded and writes nothing", async () => {
    const ports = fakePorts({
      getDraftAttempt: vi.fn(async () => attemptView({ providerUsageEventId: "event-linked" })),
    });
    const result = await reconcileUnmatchedCharge(ports, draftInput(), NOW);
    expect(result).toMatchObject({ status: "already_recorded", eventId: "event-linked" });
    expect(ports.recordUsage).not.toHaveBeenCalled();
    expect(ports.linkDraftAttemptUsageEvent).not.toHaveBeenCalled();
  });

  it("finds an event recorded under the attempt key and completes the link instead of recording a second one", async () => {
    const ports = fakePorts({
      getDraftAttempt: vi.fn(async () => attemptView()),
      findUsageEventByRequestId: vi.fn(async (_org: string, key: string) =>
        key === ATTEMPT_KEY ? { id: "event-orphan" } : null,
      ),
    });
    const result = await reconcileUnmatchedCharge(ports, draftInput(), NOW);
    expect(result).toMatchObject({ status: "already_recorded", eventId: "event-orphan" });
    expect(ports.recordUsage).not.toHaveBeenCalled();
    expect(ports.linkDraftAttemptUsageEvent).toHaveBeenCalledWith(ATTEMPT, "event-orphan");
  });

  it("refuses when the attempt-key event cannot be linked", async () => {
    const ports = fakePorts({
      getDraftAttempt: vi.fn(async () => attemptView()),
      findUsageEventByRequestId: vi.fn(async () => ({ id: "event-orphan" })),
      linkDraftAttemptUsageEvent: vi.fn(async () => false),
    });
    const result = await reconcileUnmatchedCharge(ports, draftInput(), NOW);
    expect(result).toMatchObject({ status: "refused", reason: "draft_attempt_link_failed" });
    expect(ports.recordUsage).not.toHaveBeenCalled();
  });

  it("records but reports the partial outcome when the link fails after recording", async () => {
    const ports = fakePorts({
      getDraftAttempt: vi.fn(async () => attemptView()),
      linkDraftAttemptUsageEvent: vi.fn(async () => false),
    });
    const result = await reconcileUnmatchedCharge(ports, draftInput(), NOW);
    expect(result).toMatchObject({ status: "recorded", via: "draft_attempt", eventId: "event-1" });
    const entry = (ports.writeAudit as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(entry.outcome).toBe("recorded_link_failed");
  });

  it.each(["submission_uncertain", "succeeded", "reconciled_released", "superseded"])(
    "refuses an attempt in state %s with nothing recorded: only reconciled_consumed establishes the charge",
    async (state) => {
      const ports = fakePorts({ getDraftAttempt: vi.fn(async () => attemptView({ state })) });
      const result = await reconcileUnmatchedCharge(ports, draftInput(), NOW);
      expect(result).toMatchObject({ status: "refused", reason: "draft_attempt_not_reconciled" });
      expect(ports.recordUsage).not.toHaveBeenCalled();
      expect(ports.linkDraftAttemptUsageEvent).not.toHaveBeenCalled();
    },
  );

  it("refuses an attempt from another tenant and records nothing against it", async () => {
    const ports = fakePorts({
      getDraftAttempt: vi.fn(async () => attemptView({ organizationId: OTHER_ORG })),
    });
    const result = await reconcileUnmatchedCharge(ports, draftInput(), NOW);
    expect(result).toMatchObject({ status: "refused", reason: "draft_attempt_org_mismatch" });
    expect(ports.recordUsage).not.toHaveBeenCalled();
  });

  it("refuses an unknown attempt id", async () => {
    const ports = fakePorts({ getDraftAttempt: vi.fn(async () => null) });
    const result = await reconcileUnmatchedCharge(ports, draftInput(), NOW);
    expect(result).toMatchObject({ status: "refused", reason: "draft_attempt_not_found" });
    expect(ports.recordUsage).not.toHaveBeenCalled();
  });

  it("refuses a call naming both a reservation and a draft attempt", async () => {
    const ports = fakePorts({ getDraftAttempt: vi.fn(async () => attemptView()) });
    const result = await reconcileUnmatchedCharge(
      ports,
      draftInput({ reservationId: RESERVATION }),
      NOW,
    );
    expect(result).toMatchObject({ status: "refused", reason: "invalid_input" });
    expect(ports.getDraftAttempt).not.toHaveBeenCalled();
    expect(ports.recordUsage).not.toHaveBeenCalled();
  });
});

describe("reconcileUnmatchedCharge — audit", () => {
  it("audits a recording with actor, evidence and outcome", async () => {
    const ports = fakePorts();
    await reconcileUnmatchedCharge(ports, baseInput(), NOW);
    const entry = (ports.writeAudit as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(entry.organizationId).toBe(ORG);
    expect(entry.actorUserId).toBe(ACTOR);
    expect(entry.outcome).toBe("recorded");
    expect(entry.details).toMatchObject({
      evidence_reference: "Gladia dashboard, Dec 2026 statement, line 41",
      provider_reference: "gladia-job-123",
      event_id: "event-1",
    });
  });

  it("audits a refusal with its reason", async () => {
    const ports = fakePorts({ membershipRole: vi.fn(async () => "member") });
    await reconcileUnmatchedCharge(ports, baseInput(), NOW);
    const entry = (ports.writeAudit as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(entry.outcome).toBe("refused:not_authorized");
  });

  it("reports a failed audit write on the result instead of hiding it", async () => {
    const ports = fakePorts({
      writeAudit: vi.fn(async () => {
        throw new Error("audit down");
      }),
    });
    const result = await reconcileUnmatchedCharge(ports, baseInput(), NOW);
    expect(result).toMatchObject({ status: "recorded", audit: "failed" });
  });
});
