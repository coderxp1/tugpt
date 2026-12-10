import { describe, expect, it } from 'vitest';
import { deriveCrmAccess } from './access';
import type { CapabilityRow } from '@/lib/chat/store';

function row(providerKey: string, state: CapabilityRow['state']): CapabilityRow {
  return {
    capabilityKey: 'crm.search_contacts',
    providerKey,
    providerName: providerKey,
    description: '',
    permissionClass: 'read',
    state,
    connectionId: state === 'connected' ? 'conn-1' : null,
  };
}

describe('deriveCrmAccess', () => {
  it('is enabled only when a crm capability is connected for the organization', () => {
    expect(deriveCrmAccess([row('tugpt_crm', 'connected')])).toBe('enabled');
    expect(
      deriveCrmAccess([row('tugpt_crm', 'not_available'), row('tugpt_crm', 'connected')])
    ).toBe('enabled');
  });

  it('is unavailable in the shipped state: provider present but not available', () => {
    expect(deriveCrmAccess([row('tugpt_crm', 'not_available')])).toBe('unavailable');
    expect(deriveCrmAccess([])).toBe('unavailable');
  });

  it('is not_granted when the platform offers CRM but the organization has no access grant', () => {
    expect(deriveCrmAccess([row('tugpt_crm', 'requires_connection')])).toBe('not_granted');
    expect(deriveCrmAccess([row('tugpt_crm', 'disabled_by_policy')])).toBe('not_granted');
  });

  it('ignores other providers entirely', () => {
    expect(deriveCrmAccess([row('google', 'connected')])).toBe('unavailable');
  });

  it('is unknown when the registry could not be read', () => {
    expect(deriveCrmAccess(null)).toBe('unknown');
  });
});
