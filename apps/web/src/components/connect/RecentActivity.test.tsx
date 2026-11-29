// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { RecentActivity } from './RecentActivity';

const activity = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('@/lib/supabase/server', () => ({ createAuthenticatedServerClient: async () => ({}) }));
vi.mock('@/lib/connect/external-mcp-repo', () => ({
  createExternalMcpRepository: () => ({ listRecentToolCalls: activity.list }),
}));

afterEach(() => { cleanup(); activity.list.mockReset(); });

describe('RecentActivity', () => {
  it('renders app label, tool, outcome badge and time for each call, newest first', async () => {
    activity.list.mockResolvedValue([
      { appLabel: 'Everything', toolName: 'echo', outcome: 'ok', createdAt: '2026-11-25T17:00:00Z' },
      { appLabel: null, toolName: 'get-sum', outcome: 'TOOL_ERROR', createdAt: '2026-11-25T16:00:00Z' },
    ]);
    render(await RecentActivity({ organizationId: 'org-1', locale: 'en' }));
    expect(screen.getByRole('heading', { name: 'Recent activity' })).toBeTruthy();
    expect(screen.getByText(/Everything · echo/)).toBeTruthy();
    expect(screen.getByText('Succeeded')).toBeTruthy();
    expect(screen.getByText('Failed')).toBeTruthy();
    const times = document.querySelectorAll('time');
    expect(times.length).toBe(2);
    expect(times[0].getAttribute('dateTime')).toBe('2026-11-25T17:00:00Z');
    // Customer-safe surface: no arguments, hashes, endpoint URLs or actor ids.
    expect(document.body.textContent).not.toMatch(/sha256|arguments|actor|https?:\/\//);
    expect(activity.list).toHaveBeenCalledWith('org-1', 10);
  });

  it('shows the honest empty state when the org has no calls yet', async () => {
    activity.list.mockResolvedValue([]);
    render(await RecentActivity({ organizationId: 'org-1', locale: 'en' }));
    expect(screen.getByText('No tool activity yet.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the error state — never an empty feed — when the read fails', async () => {
    activity.list.mockRejectedValue(new Error('failed to read recent tool activity'));
    render(await RecentActivity({ organizationId: 'org-1', locale: 'en' }));
    expect(screen.getByRole('alert').textContent).toContain('Recent activity could not be loaded.');
    expect(screen.queryByText('No tool activity yet.')).toBeNull();
  });
});
