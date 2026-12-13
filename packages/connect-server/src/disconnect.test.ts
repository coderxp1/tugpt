/**
 * @file disconnect.test.ts
 * @description Unit tests for disconnectProvider. The ordering is the
 * contract (disconnect.ts header): the broker revokes FIRST, and only a
 * successful revoke marks the connected_accounts row revoked — a broker
 * failure throws and leaves the row untouched, so a connection the broker
 * still holds a credential for is never presented as disconnected.
 * Org scoping is asserted on the recorded query filters: another org's
 * connection is never selected, revoked, or modified.
 */

import { describe, it, expect } from 'vitest';
import { disconnectProvider } from './disconnect.js';
import { FakeBroker, FakeSupabase, type Row } from '../tests/fake-supabase.js';

const ORG = '11111111-2222-3333-4444-555555555555';
const OTHER_ORG = '22222222-3333-4444-5555-666666666666';

function connection(overrides: Row = {}): Row {
  return {
    id: 'conn-1',
    organization_id: ORG,
    provider_key: 'google',
    owner_type: 'organization',
    owner_user_id: null,
    scopes: ['https://www.googleapis.com/auth/calendar.freebusy'],
    status: 'connected',
    created_at: '2026-01-10T00:00:00.000Z',
    ...overrides,
  };
}

describe('disconnectProvider', () => {
  it('revokes through the broker first, then marks the row revoked', async () => {
    const db = new FakeSupabase();
    db.seed('connected_accounts', [connection()]);
    const broker = new FakeBroker();

    const result = await disconnectProvider({
      db: db.asClient(),
      broker: broker.asClient(),
      provider: 'google',
      organizationId: ORG,
    });

    expect(result).toEqual({ connectionId: 'conn-1' });
    expect(broker.revokeCalls).toEqual([{ organizationId: ORG, connectionId: 'conn-1' }]);
    // The schema vocabulary for a revoked connection is status 'disconnected'
    // with revoked_at set (the status CHECK has no 'revoked' value).
    expect(db.rows('connected_accounts')[0]?.['status']).toBe('disconnected');
    expect(typeof db.rows('connected_accounts')[0]?.['revoked_at']).toBe('string');
    // The status update is scoped to the same org + connection.
    const update = db.calls.find((c) => c.table === 'connected_accounts' && c.op === 'update');
    expect(update?.payload?.['status']).toBe('disconnected');
    expect(typeof update?.payload?.['revoked_at']).toBe('string');
    expect(update?.filters).toEqual([
      { column: 'id', op: 'eq', value: 'conn-1' },
      { column: 'organization_id', op: 'eq', value: ORG },
    ]);
  });

  it('broker revoke failure: throws and the row is left untouched (fail-closed ordering)', async () => {
    const db = new FakeSupabase();
    db.seed('connected_accounts', [connection()]);
    const broker = new FakeBroker();
    broker.revokeResult = { ok: false, code: 'UNAVAILABLE' };

    await expect(
      disconnectProvider({
        db: db.asClient(),
        broker: broker.asClient(),
        provider: 'google',
        organizationId: ORG,
      }),
    ).rejects.toThrow('could not revoke the credential');

    expect(db.rows('connected_accounts')[0]?.['status']).toBe('connected');
    expect(db.calls.some((c) => c.table === 'connected_accounts' && c.op === 'update')).toBe(false);
  });

  it('no connection for the org/provider: no-op, broker never called', async () => {
    const db = new FakeSupabase();
    const broker = new FakeBroker();

    const result = await disconnectProvider({
      db: db.asClient(),
      broker: broker.asClient(),
      provider: 'google',
      organizationId: ORG,
    });

    expect(result).toEqual({ connectionId: null });
    expect(broker.revokeCalls).toHaveLength(0);
  });

  it("org scoping: another org's connection is never selected or revoked", async () => {
    const db = new FakeSupabase();
    db.seed('connected_accounts', [connection({ id: 'conn-other', organization_id: OTHER_ORG })]);
    const broker = new FakeBroker();

    const result = await disconnectProvider({
      db: db.asClient(),
      broker: broker.asClient(),
      provider: 'google',
      organizationId: ORG,
    });

    expect(result).toEqual({ connectionId: null });
    expect(broker.revokeCalls).toHaveLength(0);
    const select = db.calls.find((c) => c.table === 'connected_accounts' && c.op === 'select');
    expect(select?.filters).toContainEqual({ column: 'organization_id', op: 'eq', value: ORG });
    expect(db.rows('connected_accounts')[0]?.['status']).toBe('connected');
  });

  it('provider scoping: a google disconnect never touches the microsoft connection', async () => {
    const db = new FakeSupabase();
    db.seed('connected_accounts', [connection({ id: 'conn-ms', provider_key: 'microsoft' })]);
    const broker = new FakeBroker();

    const result = await disconnectProvider({
      db: db.asClient(),
      broker: broker.asClient(),
      provider: 'google',
      organizationId: ORG,
    });

    expect(result).toEqual({ connectionId: null });
    expect(broker.revokeCalls).toHaveLength(0);
  });

  it('revokes the newest connection when several exist for the org/provider', async () => {
    const db = new FakeSupabase();
    db.seed('connected_accounts', [
      connection({ id: 'conn-old', created_at: '2026-01-01T00:00:00.000Z' }),
      connection({ id: 'conn-new', created_at: '2026-01-12T00:00:00.000Z' }),
    ]);
    const broker = new FakeBroker();

    const result = await disconnectProvider({
      db: db.asClient(),
      broker: broker.asClient(),
      provider: 'google',
      organizationId: ORG,
    });

    expect(result).toEqual({ connectionId: 'conn-new' });
    expect(broker.revokeCalls).toEqual([{ organizationId: ORG, connectionId: 'conn-new' }]);
    const rows = db.rows('connected_accounts');
    expect(rows.find((r) => r['id'] === 'conn-new')?.['status']).toBe('disconnected');
    expect(rows.find((r) => r['id'] === 'conn-old')?.['status']).toBe('connected');
  });

  it('a database error on the lookup is a no-op, not a revoke', async () => {
    const db = new FakeSupabase();
    db.seed('connected_accounts', [connection()]);
    db.injectError('connected_accounts', 'select', { message: 'db down' });
    const broker = new FakeBroker();

    const result = await disconnectProvider({
      db: db.asClient(),
      broker: broker.asClient(),
      provider: 'google',
      organizationId: ORG,
    });

    expect(result).toEqual({ connectionId: null });
    expect(broker.revokeCalls).toHaveLength(0);
  });

  it('works for microsoft connections through the same path', async () => {
    const db = new FakeSupabase();
    db.seed('connected_accounts', [connection({ id: 'conn-ms', provider_key: 'microsoft' })]);
    const broker = new FakeBroker();

    const result = await disconnectProvider({
      db: db.asClient(),
      broker: broker.asClient(),
      provider: 'microsoft',
      organizationId: ORG,
    });

    expect(result).toEqual({ connectionId: 'conn-ms' });
    expect(db.rows('connected_accounts')[0]?.['status']).toBe('disconnected');
  });

  it('disconnects the live connection, not a newer abandoned reconnect attempt', async () => {
    const db = new FakeSupabase();
    db.seed('connected_accounts', [
      connection({ id: 'conn-live', created_at: '2026-01-10T00:00:00.000Z' }),
      connection({ id: 'conn-pending', status: 'requires_authorization', created_at: '2026-01-12T00:00:00.000Z' }),
    ]);
    const broker = new FakeBroker();

    const result = await disconnectProvider({
      db: db.asClient(),
      broker: broker.asClient(),
      provider: 'google',
      organizationId: ORG,
    });

    expect(result).toEqual({ connectionId: 'conn-live' });
    expect(broker.revokeCalls).toEqual([{ organizationId: ORG, connectionId: 'conn-live' }]);
    const rows = db.rows('connected_accounts');
    expect(rows.find((r) => r['id'] === 'conn-live')?.['status']).toBe('disconnected');
    expect(rows.find((r) => r['id'] === 'conn-pending')?.['status']).toBe('requires_authorization');
  });

  it('an already-disconnected connection is terminal: no-op, broker never called', async () => {
    const db = new FakeSupabase();
    db.seed('connected_accounts', [
      connection({ status: 'disconnected', revoked_at: '2026-01-11T00:00:00.000Z' }),
    ]);
    const broker = new FakeBroker();

    const result = await disconnectProvider({
      db: db.asClient(),
      broker: broker.asClient(),
      provider: 'google',
      organizationId: ORG,
    });

    expect(result).toEqual({ connectionId: null });
    expect(broker.revokeCalls).toHaveLength(0);
  });
});
