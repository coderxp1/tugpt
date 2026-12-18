import { describe, expect, it } from 'vitest';
import { workspaceAgentsEnabled } from './agent-release-gate';
describe('Workspace custom-agents kill switch', () => {
  it.each([undefined, 'true', '1', 'TRUE', '', 'staging', 'production'])('is enabled unless explicitly switched off: %s', (value) => {
    expect(workspaceAgentsEnabled(value)).toBe(true);
  });
  it('fails closed only on the exact explicit opt-out', () => {
    expect(workspaceAgentsEnabled('false')).toBe(false);
  });
});
