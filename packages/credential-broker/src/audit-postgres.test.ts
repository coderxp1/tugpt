import { describe, expect, it, vi } from 'vitest';
import { PostgresAuditSink, type CredentialAuditEvent } from './audit.js';
import type { PgQueryable } from './postgres-store.js';

const event: CredentialAuditEvent = {
  at: '2026-11-28T12:00:00.000Z',
  requestId: '00000000-0000-4000-8000-000000000001',
  caller: 'worker',
  operation: 'get_access_token',
  organizationId: '00000000-0000-4000-8000-000000000002',
  connectionId: '00000000-0000-4000-8000-000000000003',
  outcome: 'ok',
};

describe('PostgresAuditSink', () => {
  it('writes only the allowlisted audit fields using parameters', async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 1 }));
    const sink = new PostgresAuditSink({ query } as unknown as PgQueryable);
    await sink.record(event);
    expect(query).toHaveBeenCalledOnce();
    const [sql, values] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain('INSERT INTO public.credential_access_log');
    expect(sql).not.toMatch(/access_token|refresh_token|secret/i);
    expect(values).toEqual([
      event.at, event.requestId, event.caller, event.operation,
      event.organizationId, event.connectionId, event.outcome, null,
    ]);
  });

  it('propagates database failures so the HTTP layer can fail closed', async () => {
    const query = vi.fn(async () => { throw new Error('database unavailable'); });
    const sink = new PostgresAuditSink({ query } as unknown as PgQueryable);
    await expect(sink.record(event)).rejects.toThrow('database unavailable');
  });
});
