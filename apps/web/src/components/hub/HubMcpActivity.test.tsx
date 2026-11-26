// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { HubMcpActivity } from './HubMcpActivity';

const activity = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('@/lib/supabase/server', () => ({ createAuthenticatedServerClient: async () => ({}) }));
vi.mock('@/lib/connect/external-mcp-repo', () => ({
  createExternalMcpRepository: () => ({ listRecentToolCalls: activity.list }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/i18n/provider', async () => { const { createTranslator } = await import('@/i18n'); return { useT: () => createTranslator('en') }; });
vi.mock('next/link', () => ({ default: ({ children, href, prefetch, ...rest }: { children: React.ReactNode; href: string; prefetch?: boolean }) => <a href={href} data-prefetch={String(prefetch)} {...rest}>{children}</a> }));

afterEach(() => { cleanup(); activity.list.mockReset(); });

const row = (n: number, outcome = 'ok') => ({
  appLabel: 'Everything', toolName: `tool-${n}`, outcome, createdAt: `2026-11-25T1${n}:00:00Z`,
});

describe('HubMcpActivity', () => {
  it('shows the total in the heading and only the latest few entries', async () => {
    activity.list.mockResolvedValue([row(6), row(5, 'TOOL_ERROR'), row(4), row(3), row(2), row(1)]);
    render(await HubMcpActivity({ organizationId: 'org-1', locale: 'en' }));
    expect(screen.getByRole('heading', { name: /MCP activity/ })).toBeTruthy();
    expect(screen.getByRole('heading', { name: /MCP activity/ }).textContent).toContain('6');
    expect(screen.getByText(/Everything · tool-6/)).toBeTruthy();
    expect(screen.getByText(/Everything · tool-3/)).toBeTruthy();
    expect(screen.queryByText(/Everything · tool-2/)).toBeNull();
    expect(screen.getAllByText('Succeeded').length).toBe(3);
    expect(screen.getByText('Failed')).toBeTruthy();
    expect(document.querySelectorAll('time').length).toBe(4);
    expect(activity.list).toHaveBeenCalledWith('org-1', 10);
    // Customer-safe surface: no arguments, hashes, endpoint URLs or actor ids.
    expect(document.body.textContent).not.toMatch(/sha256|arguments|actor|https?:\/\//);
    const link = screen.getByRole('link', { name: /View in Integrations/ });
    expect(link.getAttribute('href')).toBe('/dashboard/connect');
  });

  it('shows the honest empty state when the org has no calls yet', async () => {
    activity.list.mockResolvedValue([]);
    render(await HubMcpActivity({ organizationId: 'org-1', locale: 'en' }));
    expect(screen.getByText('No tool activity yet.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the error state with a retry — never an empty feed — when the read fails', async () => {
    activity.list.mockRejectedValue(new Error('failed to read recent tool activity'));
    render(await HubMcpActivity({ organizationId: 'org-1', locale: 'en' }));
    expect(screen.getByRole('alert').textContent).toContain('Recent activity could not be loaded.');
    expect(screen.queryByText('No tool activity yet.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeTruthy();
  });
});
