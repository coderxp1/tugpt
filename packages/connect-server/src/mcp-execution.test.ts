/**
 * @file mcp-execution.test.ts
 * @description Unit tests for the customer-MCP execution boundary (B-9).
 * The contract is trusted-boundary: execution URL resolution goes through
 * the service-only `resolve_mcp_execution` RPC, so a caller whose client
 * cannot run that RPC (a member RLS client, for which the database
 * refuses) resolves NOTHING — the function returns null on any RPC error
 * rather than falling back to a member-readable path. A successful
 * resolution carries only the auth connection's ID, never a secret: the
 * credential is read per call from the broker by the runtime.
 */

import { describe, it, expect } from 'vitest';
import {
  listActiveMcpTools,
  mcpConnectionDirectory,
  resolveMcpExecution,
} from './mcp-execution.js';
import { FakeSupabase } from '../tests/fake-supabase.js';

const ORG = '11111111-2222-3333-4444-555555555555';
const OTHER_ORG = '22222222-3333-4444-5555-666666666666';
const ENDPOINT = 'endpoint-1';

const TOOL = {
  endpointId: ENDPOINT,
  name: 'lookup_order',
  description: 'Look up an order',
  inputSchema: { type: 'object' },
  permissionClass: 'read' as const,
};

describe('listActiveMcpTools (member-facing discovery)', () => {
  it('returns the active tools from the discovery RPC, with org binding', async () => {
    const db = new FakeSupabase();
    db.stubRpc('list_mcp_capabilities', { data: [TOOL] });

    const tools = await listActiveMcpTools(db.asClient(), ORG);

    expect(tools).toEqual([TOOL]);
    expect(db.rpcCalls).toEqual([{ fn: 'list_mcp_capabilities', args: { p_organization_id: ORG } }]);
  });

  it('returns an empty list on RPC error or a non-array payload', async () => {
    const dbErr = new FakeSupabase();
    dbErr.stubRpc('list_mcp_capabilities', { error: { message: 'denied' } });
    await expect(listActiveMcpTools(dbErr.asClient(), ORG)).resolves.toEqual([]);

    const dbBad = new FakeSupabase();
    dbBad.stubRpc('list_mcp_capabilities', { data: { nope: true } });
    await expect(listActiveMcpTools(dbBad.asClient(), ORG)).resolves.toEqual([]);
  });
});

describe('resolveMcpExecution (trusted boundary)', () => {
  it('a member-RLS client context resolves nothing: RPC refusal maps to null', async () => {
    const db = new FakeSupabase();
    // The database refuses resolve_mcp_execution for non-service callers.
    db.stubRpc('resolve_mcp_execution', { error: { message: 'permission denied for function' } });

    await expect(resolveMcpExecution(db.asClient(), ORG, ENDPOINT)).resolves.toBeNull();
  });

  it('anonymous endpoint: resolves with null auth and the endpoint tools', async () => {
    const db = new FakeSupabase();
    db.stubRpc('resolve_mcp_execution', {
      data: { endpointId: ENDPOINT, url: 'https://mcp.example.com/rpc', tools: [TOOL] },
    });

    const resolution = await resolveMcpExecution(db.asClient(), ORG, ENDPOINT);

    expect(resolution).not.toBeNull();
    expect(resolution?.endpointId).toBe(ENDPOINT);
    expect(resolution?.url).toBe('https://mcp.example.com/rpc');
    expect(resolution?.authConnectionId).toBeNull();
    expect(resolution?.authKind).toBeNull();
    expect(resolution?.tools).toEqual([TOOL]);
    expect(db.rpcCalls[0]?.args).toEqual({ p_organization_id: ORG, p_endpoint_id: ENDPOINT });
  });

  it('static-bearer endpoint: returns only the connection id, never a secret', async () => {
    const db = new FakeSupabase();
    db.stubRpc('resolve_mcp_execution', {
      data: {
        endpointId: ENDPOINT,
        url: 'https://mcp.example.com/rpc',
        authConnectionId: 'conn-9',
        authKind: 'static_bearer',
        tools: [TOOL],
      },
    });

    const resolution = await resolveMcpExecution(db.asClient(), ORG, ENDPOINT);

    expect(resolution?.authConnectionId).toBe('conn-9');
    expect(resolution?.authKind).toBe('static_bearer');
    // No field of the resolution can carry credential material.
    const serialized = JSON.stringify(resolution);
    expect(serialized).not.toMatch(/secret|token|bearer [a-z0-9]/i);
    expect(Object.keys(resolution ?? {}).sort()).toEqual(
      ['authConnectionId', 'authKind', 'endpointId', 'tools', 'url'].sort(),
    );
  });

  it('malformed auth fields in the RPC payload refuse the resolution', async () => {
    const dbBadId = new FakeSupabase();
    dbBadId.stubRpc('resolve_mcp_execution', {
      data: { endpointId: ENDPOINT, url: 'https://mcp.example.com/rpc', authConnectionId: 42, tools: [] },
    });
    await expect(resolveMcpExecution(dbBadId.asClient(), ORG, ENDPOINT)).resolves.toBeNull();

    const dbBadKind = new FakeSupabase();
    dbBadKind.stubRpc('resolve_mcp_execution', {
      data: {
        endpointId: ENDPOINT,
        url: 'https://mcp.example.com/rpc',
        authConnectionId: 'conn-9',
        authKind: 'api_key',
        tools: [],
      },
    });
    await expect(resolveMcpExecution(dbBadKind.asClient(), ORG, ENDPOINT)).resolves.toBeNull();
  });

  it('a null or non-object payload resolves to null', async () => {
    const db = new FakeSupabase();
    db.stubRpc('resolve_mcp_execution', { data: null });
    await expect(resolveMcpExecution(db.asClient(), ORG, ENDPOINT)).resolves.toBeNull();
  });
});

describe('mcpConnectionDirectory', () => {
  it('refuses a foreign organization without touching the database', async () => {
    const db = new FakeSupabase();
    const directory = mcpConnectionDirectory(db.asClient(), ORG);

    await expect(directory.getConnection(OTHER_ORG, ENDPOINT)).resolves.toBeNull();
    expect(db.calls).toHaveLength(0);
  });

  it('maps an active endpoint to a connected mcp connection record', async () => {
    const db = new FakeSupabase();
    db.seed('external_tool_endpoints', [{ id: ENDPOINT, organization_id: ORG, status: 'active' }]);
    const directory = mcpConnectionDirectory(db.asClient(), ORG);

    const record = await directory.getConnection(ORG, ENDPOINT);

    expect(record).toEqual({
      id: ENDPOINT,
      organizationId: ORG,
      ownerUserId: null,
      provider: 'mcp',
      status: 'connected',
      grantedScopes: [],
      // M365 identity wiring: MCP endpoints have no vendor account identity;
      // the directory reports it as null (Batch 02 integration fix).
      externalAccountId: null,
    });
  });

  it('maps a non-active endpoint to disconnected and a missing one to null', async () => {
    const db = new FakeSupabase();
    db.seed('external_tool_endpoints', [{ id: ENDPOINT, organization_id: ORG, status: 'suspended' }]);
    const directory = mcpConnectionDirectory(db.asClient(), ORG);

    await expect(directory.getConnection(ORG, ENDPOINT)).resolves.toMatchObject({ status: 'disconnected' });
    await expect(directory.getConnection(ORG, 'missing')).resolves.toBeNull();
  });
});
