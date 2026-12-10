import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  resolveInboundGate,
  InboundGateUnavailableError,
  WHATSAPP_INBOUND_FLAG_KEY,
} from './whatsapp-inbound-gate';

/**
 * The inbound gate's contract:
 *   - an organization is asked about once, however many connections it owns;
 *   - a connection that does not exist is a drop, never an error;
 *   - a database that cannot answer is an error, never a drop.
 */

const ORG_A = 'aaaaaaaa-0000-0000-0000-000000000001';
const ORG_B = 'bbbbbbbb-0000-0000-0000-000000000002';

let orgByPhoneId: Record<string, string>;
let lookupError: { message: string } | null;
let enabledByOrg: Record<string, boolean>;
let rpcError: { message: string } | null;
const mockRpc = vi.fn();
const mockFrom = vi.fn();

function makeClient() {
  mockFrom.mockImplementation(() => {
    const filters: Record<string, unknown> = {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const builder: any = {
      select: () => builder,
      eq: (column: string, value: unknown) => {
        filters[column] = value;
        return builder;
      },
      maybeSingle: async () => {
        if (lookupError) return { data: null, error: lookupError };
        const org = orgByPhoneId[String(filters['provider_phone_number_id'])];
        return { data: org ? { organization_id: org } : null, error: null };
      },
    };
    return builder;
  });
  mockRpc.mockImplementation(async (name: string, args: Record<string, unknown>) => {
    if (name !== 'is_feature_enabled') throw new Error(`unexpected RPC ${name}`);
    if (rpcError) return { data: null, error: rpcError };
    return { data: enabledByOrg[String(args.p_organization_id)] === true, error: null };
  });
  return { from: mockFrom, rpc: mockRpc };
}

beforeEach(() => {
  vi.clearAllMocks();
  orgByPhoneId = { '111': ORG_A, '222': ORG_A, '333': ORG_B };
  lookupError = null;
  enabledByOrg = { [ORG_A]: true, [ORG_B]: false };
  rpcError = null;
});

describe('resolveInboundGate', () => {
  it('uses the whatsapp_inbound flag key', () => {
    expect(WHATSAPP_INBOUND_FLAG_KEY).toBe('whatsapp_inbound');
  });

  it('resolves enabled per organization and shares the answer across its connections', async () => {
    const gate = await resolveInboundGate(makeClient(), ['111', '222', '333'], null);

    expect(gate.get('111')).toEqual({ organizationId: ORG_A, enabled: true });
    expect(gate.get('222')).toEqual({ organizationId: ORG_A, enabled: true });
    expect(gate.get('333')).toEqual({ organizationId: ORG_B, enabled: false });
    // Two organizations → two RPC calls, not three.
    expect(mockRpc).toHaveBeenCalledTimes(2);
    expect(mockRpc).toHaveBeenCalledWith('is_feature_enabled', {
      p_organization_id: ORG_A,
      p_flag_key: 'whatsapp_inbound',
    });
  });

  it('treats an unknown connection as a drop and never asks the RPC about it', async () => {
    const gate = await resolveInboundGate(makeClient(), ['999'], null);

    expect(gate.get('999')).toEqual({ organizationId: null, enabled: false });
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it('deduplicates repeated identifiers', async () => {
    const gate = await resolveInboundGate(makeClient(), ['111', '111'], null);
    expect(gate.get('111')?.enabled).toBe(true);
    expect(mockRpc).toHaveBeenCalledTimes(1);
  });

  it('throws InboundGateUnavailableError when the connection lookup fails', async () => {
    lookupError = { message: 'connection reset' };
    await expect(resolveInboundGate(makeClient(), ['111'], null)).rejects.toBeInstanceOf(
      InboundGateUnavailableError
    );
  });

  it('throws InboundGateUnavailableError when the flag RPC fails', async () => {
    rpcError = { message: 'connection reset' };
    await expect(resolveInboundGate(makeClient(), ['111'], null)).rejects.toBeInstanceOf(
      InboundGateUnavailableError
    );
  });

  it('answers an empty envelope without touching the database', async () => {
    const gate = await resolveInboundGate(makeClient(), [], null);
    expect(gate.size).toBe(0);
    expect(mockFrom).not.toHaveBeenCalled();
    expect(mockRpc).not.toHaveBeenCalled();
  });
});
