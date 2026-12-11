// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { HubCapabilities } from './HubCapabilities';

const caps = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('@/lib/supabase/server', () => ({ createSsoControlClient: async () => ({}) }));
vi.mock('@/lib/platform/platform-repo', () => ({ createPlatformRepository: () => ({}) }));
vi.mock('@/lib/platform/capabilities', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/lib/platform/capabilities')>();
  return { ...orig, listEntitledCapabilities: caps.list };
});
vi.mock('next/link', () => ({ default: ({ children, href, prefetch, ...rest }: { children: React.ReactNode; href: string; prefetch?: boolean }) => <a href={href} data-prefetch={String(prefetch)} {...rest}>{children}</a> }));

afterEach(() => { cleanup(); caps.list.mockReset(); });

describe('HubCapabilities', () => {
  it('shows video generation as available only when the entitlement check returns it', async () => {
    caps.list.mockResolvedValue([{ capabilityKey: 'video.generate' }]);
    render(await HubCapabilities({ organizationId: 'org-1', locale: 'en' }));
    expect(screen.getByRole('heading', { name: 'TuGPT capabilities' })).toBeTruthy();
    const card = document.querySelector('[data-capability="video.generate"]');
    expect(card?.getAttribute('data-state')).toBe('available');
    expect(screen.getByText('Available')).toBeTruthy();
    expect(screen.getByText('Video generation')).toBeTruthy();
    expect(caps.list).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'org-1');
    // Provider-neutral surface: no provider name, endpoint or credential hints.
    expect(document.body.textContent).not.toMatch(/heygen|https?:\/\/|api[-_ ]?key/i);
    const link = screen.getByRole('link', { name: /View in Integrations/ });
    expect(link.getAttribute('href')).toBe('/dashboard/connect');
  });

  it('fails closed to "Not available yet" when the org is not entitled', async () => {
    caps.list.mockResolvedValue([]);
    render(await HubCapabilities({ organizationId: 'org-1', locale: 'en' }));
    const card = document.querySelector('[data-capability="video.generate"]');
    expect(card?.getAttribute('data-state')).toBe('not_available');
    // Scoped to the card: the catalog carries more than one capability,
    // and every unentitled one renders the same badge.
    expect(within(card as HTMLElement).getByText('Not available yet')).toBeTruthy();
    expect(screen.queryByText('Available', { exact: true })).toBeNull();
  });

  it('fails closed to "Not available yet" when the entitlement check itself fails', async () => {
    caps.list.mockRejectedValue(new Error('platform read failed'));
    render(await HubCapabilities({ organizationId: 'org-1', locale: 'en' }));
    const card = document.querySelector('[data-capability="video.generate"]');
    expect(card?.getAttribute('data-state')).toBe('not_available');
    expect(within(card as HTMLElement).getByText('Not available yet')).toBeTruthy();
  });
});
