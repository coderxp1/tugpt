/**
 * @file mcp-audit-sink.test.ts
 * @description Unit tests for the production MCP audit sink. The sink's
 * contract is fail-closed: it writes through `record_mcp_tool_call` and
 * THROWS when the insert fails, because the chat layer's audit
 * withholding (a failed audit means the tool result never reaches the
 * model) depends on seeing the failure. A sink that swallowed errors
 * would silently void that property, so propagation is the headline
 * case here.
 */

import { describe, it, expect } from 'vitest';
import { createMcpAuditSink, type McpAuditEvent } from './mcp-audit-sink.js';
import { FakeSupabase } from '../tests/fake-supabase.js';

const ORG = '11111111-2222-3333-4444-555555555555';
const USER = '99999999-8888-7777-6666-555555555555';

function event(overrides: Partial<McpAuditEvent> = {}): McpAuditEvent {
  return {
    at: '2026-01-15T12:00:00.000Z',
    requestId: 'req-1',
    organizationId: ORG,
    actorUserId: USER,
    agentId: null,
    connectionId: 'endpoint-1',
    toolCallId: 'call-1',
    endpointId: 'endpoint-1',
    capability: 'lookup_order',
    outcome: 'ok',
    durationMs: 42.4,
    argumentsSha256: 'a'.repeat(64),
    ...overrides,
  };
}

describe('createMcpAuditSink', () => {
  it('writes the classified outcome through record_mcp_tool_call', async () => {
    const db = new FakeSupabase();
    db.stubRpc('record_mcp_tool_call', { data: null });
    const sink = createMcpAuditSink(db.asClient());

    await sink.record(event());

    expect(db.rpcCalls).toHaveLength(1);
    expect(db.rpcCalls[0]?.fn).toBe('record_mcp_tool_call');
    expect(db.rpcCalls[0]?.args).toEqual({
      p_organization_id: ORG,
      p_endpoint_id: 'endpoint-1',
      p_actor_user_id: USER,
      p_capability: 'lookup_order',
      p_outcome: 'ok',
      p_error_code: null, // an ok outcome carries no error code
      p_duration_ms: 42, // rounded
      p_arguments_sha256: 'a'.repeat(64),
    });
  });

  it('records a failed outcome with the outcome as its error code, and clamps negative durations', async () => {
    const db = new FakeSupabase();
    db.stubRpc('record_mcp_tool_call', { data: null });
    const sink = createMcpAuditSink(db.asClient());

    await sink.record(event({ outcome: 'POLICY_DISABLED', durationMs: -5 }));

    expect(db.rpcCalls[0]?.args).toMatchObject({
      p_outcome: 'POLICY_DISABLED',
      p_error_code: 'POLICY_DISABLED',
      p_duration_ms: 0,
    });
  });

  it('a missing capability is recorded as an empty string, not null', async () => {
    const db = new FakeSupabase();
    db.stubRpc('record_mcp_tool_call', { data: null });
    const sink = createMcpAuditSink(db.asClient());

    await sink.record(event({ capability: null }));

    expect(db.rpcCalls[0]?.args).toMatchObject({ p_capability: '' });
  });

  it('forwards DEADLINE_EXCEEDED verbatim as outcome and error code (migration 20261129000010 vocabulary)', async () => {
    const db = new FakeSupabase();
    db.stubRpc('record_mcp_tool_call', { data: null });
    const sink = createMcpAuditSink(db.asClient());

    await sink.record(event({ outcome: 'DEADLINE_EXCEEDED' }));

    expect(db.rpcCalls[0]?.args).toMatchObject({
      p_outcome: 'DEADLINE_EXCEEDED',
      p_error_code: 'DEADLINE_EXCEEDED',
    });
  });

  it('sink failure propagates to the caller as AUDIT_UNAVAILABLE (never swallowed)', async () => {
    const db = new FakeSupabase();
    db.stubRpc('record_mcp_tool_call', { error: { message: 'insert failed' } });
    const sink = createMcpAuditSink(db.asClient());

    await expect(sink.record(event())).rejects.toThrow('AUDIT_UNAVAILABLE');
  });
});
