import { describe, expect, it } from 'vitest';
import type { ResolvedEntitlement } from '@tugpt/database';
import {
  checkOrgEntitlement,
  decideEntitlement,
  entitlementEnforcementMode,
  loadOrgEntitlements,
} from './entitlements';

const ROWS: readonly ResolvedEntitlement[] = [
  { metric: 'seats', kind: 'limit', unit: 'seat', granted: true, allowance: 5, used: 4, source: 'plan' },
  { metric: 'whatsapp_numbers', kind: 'limit', unit: 'number', granted: true, allowance: null, used: 2, source: 'override' },
  { metric: 'ai_drafts', kind: 'meter', unit: 'draft', granted: false, allowance: 0, used: 0, source: 'none' },
];

describe('entitlementEnforcementMode', () => {
  it('defaults to off and only the exact value enforce enables enforcement', () => {
    expect(entitlementEnforcementMode({})).toBe('off');
    expect(entitlementEnforcementMode({ TUGPT_ENTITLEMENT_ENFORCEMENT: 'off' })).toBe('off');
    expect(entitlementEnforcementMode({ TUGPT_ENTITLEMENT_ENFORCEMENT: 'yes' })).toBe('off');
    expect(entitlementEnforcementMode({ TUGPT_ENTITLEMENT_ENFORCEMENT: 'enforce' })).toBe('enforce');
  });
});

describe('decideEntitlement — permissive default (mode off)', () => {
  it('allows a granted metric within allowance and reports the facts', () => {
    const d = decideEntitlement(ROWS, 'seats', 1, 'off');
    expect(d).toMatchObject({ granted: true, allowance: 5, used: 4, remaining: 1, source: 'plan', allowed: true, denialReason: null });
  });

  it('allows even when the allowance is already exceeded — enforcement is off', () => {
    const d = decideEntitlement(ROWS, 'seats', 2, 'off');
    expect(d.allowed).toBe(true);
    expect(d.denialReason).toBe(null);
    expect(d.remaining).toBe(1);
  });

  it('allows a metric that is not granted at all — the empty-catalogue state', () => {
    const d = decideEntitlement(ROWS, 'ai_drafts', 1, 'off');
    expect(d).toMatchObject({ granted: false, source: 'none', allowed: true, denialReason: null });
  });

  it('treats an unknown metric as not granted but still allowed while off', () => {
    const d = decideEntitlement(ROWS, 'video_minutes', 1, 'off');
    expect(d).toMatchObject({ granted: false, source: 'none', allowed: true });
  });

  it('reports unlimited as remaining null, never a sentinel number', () => {
    const d = decideEntitlement(ROWS, 'whatsapp_numbers', 1, 'off');
    expect(d).toMatchObject({ granted: true, allowance: null, remaining: null, source: 'override', allowed: true });
  });

  it('allows when the resolution itself failed', () => {
    const d = decideEntitlement(null, 'seats', 1, 'off');
    expect(d).toMatchObject({ granted: false, allowed: true, denialReason: null });
  });
});

describe('decideEntitlement — enforce mode', () => {
  it('allows within the allowance, counting the additional units', () => {
    expect(decideEntitlement(ROWS, 'seats', 1, 'enforce').allowed).toBe(true);
  });

  it('denies the unit that crosses the allowance (used + additional)', () => {
    const d = decideEntitlement(ROWS, 'seats', 2, 'enforce');
    expect(d).toMatchObject({ allowed: false, denialReason: 'exceeded' });
  });

  it('denies a metric that is not granted', () => {
    const d = decideEntitlement(ROWS, 'ai_drafts', 1, 'enforce');
    expect(d).toMatchObject({ allowed: false, denialReason: 'not_granted' });
  });

  it('allows unlimited grants without a ceiling', () => {
    expect(decideEntitlement(ROWS, 'whatsapp_numbers', 100000, 'enforce').allowed).toBe(true);
  });

  it('denies when the resolution could not be read', () => {
    const d = decideEntitlement(null, 'seats', 1, 'enforce');
    expect(d).toMatchObject({ allowed: false, denialReason: 'resolution_unavailable' });
  });

  it('rejects a negative additional instead of widening the allowance', () => {
    expect(() => decideEntitlement(ROWS, 'seats', -1, 'enforce')).toThrow(/negative/);
  });
});

describe('loadOrgEntitlements / checkOrgEntitlement', () => {
  const okClient = {
    rpc: async (fn: string) => {
      expect(fn).toBe('organization_entitlements');
      return { data: ROWS, error: null };
    },
  };

  it('returns the rows when the RPC answers with the contract shape', async () => {
    await expect(loadOrgEntitlements(okClient, 'org-1')).resolves.toEqual(ROWS);
  });

  it('returns null on an RPC error instead of an empty plan', async () => {
    const errClient = { rpc: async () => ({ data: null, error: { code: 'P3F04' } }) };
    await expect(loadOrgEntitlements(errClient, 'org-1')).resolves.toBeNull();
  });

  it('returns null when a row breaks the contract shape', async () => {
    const badClient = {
      rpc: async () => ({ data: [{ metric: 'seats', granted: 'yes' }], error: null }),
    };
    await expect(loadOrgEntitlements(badClient, 'org-1')).resolves.toBeNull();
  });

  it('checkOrgEntitlement composes load + decide', async () => {
    const d = await checkOrgEntitlement(okClient, 'org-1', 'seats', 2, 'enforce');
    expect(d).toMatchObject({ allowed: false, denialReason: 'exceeded' });
  });
});
