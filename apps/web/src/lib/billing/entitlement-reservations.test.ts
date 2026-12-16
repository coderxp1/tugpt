import { describe, expect, it } from 'vitest';
import {
  releaseOrgEntitlementReservation,
  reserveOrgEntitlement,
} from './entitlement-reservations';

/**
 * A fake RPC client that reproduces the specced database semantics:
 * calls are SERIALIZED (the advisory-lock behavior of
 * reserve_entitlement), a reservation consumes allowance until
 * released, and an idempotency key replays its original outcome.
 * The concurrency tests below are meaningful precisely because the
 * fake serializes: they prove the app layer maps concurrent
 * outcomes correctly (exactly allowance-many winners). The
 * database-level lock proof itself belongs to the migration's
 * pgTAP + hosted concurrency probes once its identifier is assigned;
 * these tests do not claim it.
 */
class FakeReserveDb {
  allowance: number | null;
  baseUsed: number;
  reservations = new Map<string, { id: string; units: number }>();
  private byKey = new Map<string, string>();
  private seq = 0;
  private chain: Promise<unknown> = Promise.resolve();
  failNext = false;
  calls: string[] = [];

  constructor(allowance: number | null, baseUsed = 0) {
    this.allowance = allowance;
    this.baseUsed = baseUsed;
  }

  private usedTotal(): number {
    let reserved = 0;
    for (const r of this.reservations.values()) reserved += r.units;
    return this.baseUsed + reserved;
  }

  rpc = (fn: string, args: Record<string, unknown>) => {
    this.calls.push(fn);
    const run = async () => {
      if (this.failNext) {
        this.failNext = false;
        return { data: null, error: new Error('rpc down') };
      }
      if (fn === 'organization_entitlements') {
        return {
          data: [
            {
              metric: 'seats', kind: 'limit', unit: 'seat',
              granted: this.allowance !== null || true,
              allowance: this.allowance, used: this.usedTotal(), source: 'plan',
            },
          ],
          error: null,
        };
      }
      if (fn === 'reserve_entitlement') {
        const key = String(args.p_idempotency_key);
        const existingId = this.byKey.get(key);
        if (existingId && this.reservations.has(existingId)) {
          return {
            data: {
              reserved: true, reservation_id: existingId, replayed: true,
              granted: true, allowance: this.allowance, used: this.usedTotal(),
              source: 'plan', denial_reason: null,
            },
            error: null,
          };
        }
        const units = Number(args.p_units);
        if (this.allowance !== null && this.usedTotal() + units > this.allowance) {
          return {
            data: {
              reserved: false, reservation_id: null, replayed: false,
              granted: true, allowance: this.allowance, used: this.usedTotal(),
              source: 'plan', denial_reason: 'exceeded',
            },
            error: null,
          };
        }
        const id = `res-${++this.seq}`;
        this.reservations.set(id, { id, units });
        this.byKey.set(key, id);
        return {
          data: {
            reserved: true, reservation_id: id, replayed: false,
            granted: true, allowance: this.allowance, used: this.usedTotal(),
            source: 'plan', denial_reason: null,
          },
          error: null,
        };
      }
      if (fn === 'release_entitlement_reservation') {
        const id = String(args.p_reservation_id);
        const existed = this.reservations.delete(id);
        return { data: existed, error: null };
      }
      return { data: null, error: new Error(`unknown fn ${fn}`) };
    };
    // Serialize: each call runs only after the previous one settled,
    // mirroring the per-organization advisory lock in the spec.
    const result = this.chain.then(run, run);
    this.chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}

const ORG = 'org-1';

describe('reserveOrgEntitlement — off mode (shipped default)', () => {
  it('makes no reservation RPC and stays advisory-allowed', async () => {
    const db = new FakeReserveDb(1, 1); // already at allowance
    const r = await reserveOrgEntitlement(db, ORG, 'seats', 1, 'k1', 'off');
    expect(r.allowed).toBe(true);
    expect(r.reserved).toBe(false);
    expect(db.calls).not.toContain('reserve_entitlement');
  });

  it('release is a no-op in off mode', async () => {
    const db = new FakeReserveDb(5);
    await expect(
      releaseOrgEntitlementReservation(db, 'res-1', 'off'),
    ).resolves.toBe(false);
    expect(db.calls).not.toContain('release_entitlement_reservation');
  });
});

describe('reserveOrgEntitlement — enforce mode', () => {
  it('reserves within the allowance and reports the id', async () => {
    const db = new FakeReserveDb(5, 3);
    const r = await reserveOrgEntitlement(db, ORG, 'seats', 1, 'k1', 'enforce');
    expect(r).toMatchObject({ allowed: true, reserved: true, replayed: false });
    expect(r.reservationId).toBeTruthy();
    expect(r.remaining).toBe(1);
  });

  it('denies with exceeded at the boundary', async () => {
    const db = new FakeReserveDb(5, 5);
    const r = await reserveOrgEntitlement(db, ORG, 'seats', 1, 'k1', 'enforce');
    expect(r).toMatchObject({ allowed: false, reserved: false, denialReason: 'exceeded' });
  });

  it('fails closed when the RPC errors', async () => {
    const db = new FakeReserveDb(5);
    db.failNext = true;
    const r = await reserveOrgEntitlement(db, ORG, 'seats', 1, 'k1', 'enforce');
    expect(r).toMatchObject({ allowed: false, reserved: false, denialReason: 'resolution_unavailable' });
  });

  it('fails closed on a malformed RPC payload', async () => {
    const client = { rpc: async () => ({ data: { nope: true }, error: null }) };
    const r = await reserveOrgEntitlement(client, ORG, 'seats', 1, 'k1', 'enforce');
    expect(r.denialReason).toBe('resolution_unavailable');
  });

  it('rejects non-positive or fractional units and empty keys', async () => {
    const db = new FakeReserveDb(5);
    await expect(reserveOrgEntitlement(db, ORG, 'seats', 0, 'k', 'enforce')).rejects.toThrow();
    await expect(reserveOrgEntitlement(db, ORG, 'seats', 1.5, 'k', 'enforce')).rejects.toThrow();
    await expect(reserveOrgEntitlement(db, ORG, 'seats', 1, '', 'enforce')).rejects.toThrow();
  });

  it('replays an idempotency key without consuming allowance twice', async () => {
    const db = new FakeReserveDb(1, 0);
    const first = await reserveOrgEntitlement(db, ORG, 'seats', 1, 'same-key', 'enforce');
    const second = await reserveOrgEntitlement(db, ORG, 'seats', 1, 'same-key', 'enforce');
    expect(first.reserved).toBe(true);
    expect(second).toMatchObject({ reserved: true, replayed: true, reservationId: first.reservationId });
    expect(db.reservations.size).toBe(1);
  });

  it('release frees the allowance for a later reservation', async () => {
    const db = new FakeReserveDb(1, 0);
    const first = await reserveOrgEntitlement(db, ORG, 'seats', 1, 'k1', 'enforce');
    const blocked = await reserveOrgEntitlement(db, ORG, 'seats', 1, 'k2', 'enforce');
    expect(blocked.allowed).toBe(false);
    await expect(
      releaseOrgEntitlementReservation(db, first.reservationId!, 'enforce'),
    ).resolves.toBe(true);
    const after = await reserveOrgEntitlement(db, ORG, 'seats', 1, 'k3', 'enforce');
    expect(after.reserved).toBe(true);
  });
});

describe('reserveOrgEntitlement — concurrency', () => {
  it('20 concurrent reservations against an allowance of 5 yield exactly 5 winners', async () => {
    const db = new FakeReserveDb(5, 0);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        reserveOrgEntitlement(db, ORG, 'seats', 1, `burst-${i}`, 'enforce'),
      ),
    );
    expect(results.filter((r) => r.reserved)).toHaveLength(5);
    expect(results.filter((r) => !r.reserved && r.denialReason === 'exceeded')).toHaveLength(15);
    expect(db.reservations.size).toBe(5);
  });

  it('concurrent multi-unit reservations never overshoot the allowance', async () => {
    const db = new FakeReserveDb(10, 0);
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        reserveOrgEntitlement(db, ORG, 'seats', 3, `multi-${i}`, 'enforce'),
      ),
    );
    const winners = results.filter((r) => r.reserved);
    expect(winners.length * 3).toBeLessThanOrEqual(10);
    expect(winners).toHaveLength(3); // 3*3=9 <= 10; a 4th would reach 12
  });

  it('concurrent duplicate keys collapse to one reservation', async () => {
    const db = new FakeReserveDb(5, 0);
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        reserveOrgEntitlement(db, ORG, 'seats', 1, 'one-logical-action', 'enforce'),
      ),
    );
    expect(results.every((r) => r.reserved)).toBe(true);
    expect(new Set(results.map((r) => r.reservationId)).size).toBe(1);
    expect(db.reservations.size).toBe(1);
  });
});
