// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { createTranslator } from '@/i18n';
import { describeFeatures, type FeatureFacts } from '@/lib/hub/features';
import { FeatureStatusPanel } from './FeatureStatusPanel';

vi.mock('next/link', () => ({ default: ({ children, href, prefetch, ...rest }: { children: ReactNode; href: string; prefetch?: boolean }) => <a href={href} data-prefetch={String(prefetch)} {...rest}>{children}</a> }));
vi.mock('@/i18n/provider', async () => { const { createTranslator } = await import('@/i18n'); return { useT: () => createTranslator('en') }; });

afterEach(cleanup);

const KIT: FeatureFacts = { draftsEnabled: false, google: 'off', microsoft: 'off', mcpManage: true, mcpActive: false, mcpChat: false, imagesConfigured: false, hasChatModel: true,
  workspaceDb: 'ok', libraryDb: 'ok', approvalsDb: 'ok', customAgents: false, canManage: true };

describe('FeatureStatusPanel — the feature-availability inventory in Settings', () => {
  it('renders every feature status row at the #features anchor', () => {
    const statuses = describeFeatures(KIT, createTranslator('en'));
    const { container } = render(<FeatureStatusPanel features={statuses} />);
    const panel = container.querySelector('#features') as HTMLElement;
    expect(panel).not.toBeNull();
    const rows = panel.querySelectorAll('[data-feature]');
    expect(rows.length).toBe(statuses.length);
    expect(rows.length).toBeGreaterThan(0);
    expect(within(panel).getByText('Features for your organization')).toBeTruthy();
  });

  it('links back to the Dashboard business overview', () => {
    const statuses = describeFeatures(KIT, createTranslator('en'));
    render(<FeatureStatusPanel features={statuses} />);
    expect(screen.getByRole('link', { name: 'Back to the business overview' }).getAttribute('href')).toBe('/dashboard');
  });
});
