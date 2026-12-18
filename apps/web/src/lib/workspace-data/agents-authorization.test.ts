/**
 * CRUD authorization at the API layer (contract C-1): the database's RLS
 * decides visibility, and this layer must keep an agent the caller cannot
 * see (another organization's agent, or a private agent of someone else)
 * indistinguishable from one that does not exist: same 404, same code, for
 * reads, updates, deletes and thread starts. A readable agent the caller
 * may not delete is the one honest exception: 403, because its existence is
 * already known to them.
 */
import { describe, expect, it } from 'vitest';
import type { TenantContext } from '@tugpt/auth';
import { deleteAgent, getAgent, loadAgentForThread, updateAgent } from './agents';
import type { DbResult, WorkspaceDb } from './db';

const ORG = 'b4a00000-0000-4000-8000-00000000000a';
const OWNER = 'b4100000-0000-4000-8000-000000000001';
const OTHER = 'b4100000-0000-4000-8000-000000000002';
const A1 = 'b4900000-0000-4000-8000-000000000001';
const MISSING_ID = 'b4900000-0000-4000-8000-000000000099';

const agentRow = (id: string, owner: string, visibility = 'organization') => ({ id, owner_user_id: owner, name: 'Shipping helper', description: null, model_key: null,
  visibility, tools: [], conversation_starters: [], version: 1, created_at: '2026-11-20T10:00:00Z', updated_at: '2026-11-20T10:00:00Z' });

/** `visible` is what RLS lets the caller see; `deleted` is what a DELETE actually removes. */
function fakeDb(visible: unknown, deleted: unknown = []) {
  const db = {
    from() {
      let isDelete = false;
      const result = (): DbResult => ({ data: isDelete ? deleted : visible, error: null });
      const q: Record<string, unknown> = {
        select: () => q, delete: () => { isDelete = true; return q; },
        eq: () => q, in: () => q, order: () => q, limit: () => q, is: () => q,
        single: () => Promise.resolve(result()), maybeSingle: () => Promise.resolve(result()),
        then: (ok: (v: DbResult) => unknown, ko: (e: unknown) => unknown) => Promise.resolve(result()).then(ok, ko),
      };
      return q;
    },
    rpc: () => Promise.resolve({ data: [], error: null }),
  } as unknown as WorkspaceDb;
  return db;
}

const tenant = { organizationId: ORG, role: 'manager' } as unknown as TenantContext;
const shape = (e: unknown) => ({ status: (e as { status?: number }).status, code: (e as { code?: string }).code });

describe('agent CRUD authorization: invisible is indistinguishable from missing', () => {
  it('getAgent: another organization\u2019s agent and a nonexistent id give the identical 404', async () => {
    // RLS + the organization filter return no row for a foreign agent, exactly as for a missing id.
    const foreign = await getAgent(fakeDb(null), tenant, OWNER, A1).catch((e) => e);
    const missing = await getAgent(fakeDb(null), tenant, OWNER, MISSING_ID).catch((e) => e);
    expect(shape(foreign)).toEqual({ status: 404, code: 'NOT_FOUND' });
    expect(shape(missing)).toEqual(shape(foreign));
  });

  it('updateAgent: a non-owner who can read the agent still gets 404, never 403', async () => {
    const e = await updateAgent(fakeDb(agentRow(A1, OTHER)), tenant, OWNER, A1, { name: 'Renamed' }).catch((x) => x);
    expect(shape(e)).toEqual({ status: 404, code: 'NOT_FOUND' });
  });

  it('updateAgent: an invisible agent gives the same 404 as a missing one', async () => {
    const e = await updateAgent(fakeDb(null), tenant, OWNER, A1, { name: 'Renamed' }).catch((x) => x);
    expect(shape(e)).toEqual({ status: 404, code: 'NOT_FOUND' });
  });

  it('deleteAgent: deleting an invisible agent is 404; a readable but undeletable one is 403', async () => {
    const invisible = await deleteAgent(fakeDb(null), ORG, A1).catch((e) => e);
    expect(shape(invisible)).toEqual({ status: 404, code: 'NOT_FOUND' });
    // The DELETE removes nothing (RLS), the follow-up read succeeds, so the caller learns only "forbidden".
    const readable = await deleteAgent(fakeDb(agentRow(A1, OTHER)), ORG, A1).catch((e) => e);
    expect(shape(readable)).toEqual({ status: 403, code: 'FORBIDDEN' });
  });

  it('loadAgentForThread: starting a chat with an invisible agent is 404', async () => {
    const e = await loadAgentForThread(fakeDb(null), ORG, A1).catch((x) => x);
    expect(shape(e)).toEqual({ status: 404, code: 'NOT_FOUND' });
    const ok = await loadAgentForThread(fakeDb(agentRow(A1, OTHER)), ORG, A1);
    expect(ok).toMatchObject({ id: A1, name: 'Shipping helper' });
  });
});
