// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, within } from '@testing-library/react';
import { createTranslator } from '@/i18n';
import type { OverviewData } from '@/lib/hub/overview-summary';
import { OverviewPanelsView } from './OverviewPanels';

vi.mock('next/link', () => ({ default: ({ children, href, prefetch, ...rest }: { children: React.ReactNode; href: string; prefetch?: boolean }) => <a href={href} data-prefetch={String(prefetch)} {...rest}>{children}</a> }));

afterEach(cleanup);
const en = createTranslator('en');
const panel = (name: string) => document.querySelector(`[data-panel="${name}"]`) as HTMLElement;

const POPULATED: OverviewData = {
  recentConversations: [
    { id: 'c1', contact_display: '+593 ••• ••• 123', status: 'needs_human', activity_at: '2026-12-10T09:30:00Z', awaiting_draft_id: 'd1', assigned_to: null },
    { id: 'c2', contact_display: '+593 ••• ••• 456', status: 'open', activity_at: '2026-12-09T15:00:00Z', awaiting_draft_id: null, assigned_to: { id: 'u2', display: 'Ben Kraus' } },
  ],
  org: { name: 'Nordwind Spedition', slug: 'nordwind', locale: 'en', timeZone: 'Europe/Berlin', createdAt: '2026-09-14T10:00:00Z', yourRole: 'owner' },
  integrations: {
    connected: [{ providerKey: 'google', providerName: 'Google', capabilities: 2 }],
    connectedCount: 1, connectableCount: 2, providerCount: 3,
  },
  agents: { total: 2, names: ['Support Assistant', 'Invoice Helper'] },
  agentsHeld: false,
  members: {
    total: 4,
    roles: [{ role: 'owner', count: 1 }, { role: 'admin', count: 1 }, { role: 'agent', count: 2 }],
    previewNames: ['Anna Berger', 'Ben Kraus', 'clara@example.test'],
    moreCount: 1,
  },
  usage: {
    requests: 128, succeeded: 120, failed: 8, cancelled: 0,
    input_tokens: 45200, output_tokens: 18900, audio_seconds: 0,
    unmetered_requests: 0, estimated_usage_requests: 3,
  },
  usageScope: 'organization',
  entitlements: { ready: 9, setup: 2, disabled: 1, review: 0, unknown: 0 },
  plan: {
    assigned: false,
    rows: [
      { metric: 'seats', kind: 'limit', unit: 'seat', granted: false, allowance: 0, used: 4, source: 'none' },
      { metric: 'whatsapp_numbers', kind: 'limit', unit: 'number', granted: false, allowance: 0, used: 0, source: 'none' },
      { metric: 'ai_drafts', kind: 'meter', unit: 'draft', granted: false, allowance: 0, used: 0, source: 'none' },
    ],
  },
};

const EMPTY: OverviewData = {
  ...POPULATED,
  recentConversations: [],
  integrations: { connected: [], connectedCount: 0, connectableCount: 1, providerCount: 1 },
  agents: { total: 0, names: [] },
  members: { total: 1, roles: [{ role: 'owner', count: 1 }], previewNames: ['Anna Berger'], moreCount: 0 },
  usage: { ...POPULATED.usage!, requests: 0, succeeded: 0, failed: 0, input_tokens: 0, output_tokens: 0 },
  entitlements: { ready: 1, setup: 0, disabled: 0, review: 0, unknown: 0 },
};

const UNAVAILABLE: OverviewData = {
  recentConversations: null, org: null, integrations: null, agents: null, agentsHeld: false, members: null,
  usage: null, usageScope: 'self',
  entitlements: { ready: 0, setup: 0, disabled: 0, review: 0, unknown: 3 },
  plan: null,
};

const PLAN_ASSIGNED: OverviewData = {
  ...POPULATED,
  plan: {
    assigned: true,
    rows: [
      { metric: 'seats', kind: 'limit', unit: 'seat', granted: true, allowance: 5, used: 4, source: 'plan' },
      { metric: 'whatsapp_numbers', kind: 'limit', unit: 'number', granted: true, allowance: null, used: 2, source: 'override' },
      { metric: 'ai_drafts', kind: 'meter', unit: 'draft', granted: false, allowance: 0, used: 0, source: 'none' },
    ],
  },
};

describe('OverviewPanelsView — populated from real reads', () => {
  it('shows the organization facts from the organizations row', () => {
    render(<OverviewPanelsView data={POPULATED} t={en} locale="en" />);
    const org = within(panel('org'));
    expect(org.getByText('Nordwind Spedition')).toBeTruthy();
    expect(org.getByText('nordwind')).toBeTruthy();
    expect(org.getByText('Europe/Berlin')).toBeTruthy();
    expect(org.getByText('Owner')).toBeTruthy();
    expect(org.getByText(/Sep 14, 2026/)).toBeTruthy();
  });

  it('shows connected integrations with their real capability count', () => {
    render(<OverviewPanelsView data={POPULATED} t={en} locale="en" />);
    const p = within(panel('integrations'));
    expect(p.getByText('Google')).toBeTruthy();
    expect(p.getByText('2 capabilities connected')).toBeTruthy();
    expect(p.getByText('1 connected · 2 available to connect')).toBeTruthy();
    expect(p.getByRole('link', { name: /Manage integrations/ }).getAttribute('href')).toBe('/dashboard/connect');
  });

  it('shows agents, team and usage from their real sources', () => {
    render(<OverviewPanelsView data={POPULATED} t={en} locale="en" />);
    const agents = within(panel('agents'));
    expect(agents.getByText('Support Assistant')).toBeTruthy();
    expect(agents.getByText('Invoice Helper')).toBeTruthy();
    const team = within(panel('team'));
    expect(team.getByText('Owner: 1 · Administrator: 1 · Member: 2')).toBeTruthy();
    expect(team.getByText('and 1 more')).toBeTruthy();
    const usage = within(panel('usage'));
    expect(usage.getByText('128')).toBeTruthy();
    expect(usage.getByText('45,200')).toBeTruthy();
    // Costs are never invented: the panel states they are not available.
    expect(usage.getByText('Cost figures are not available in the Dashboard yet.')).toBeTruthy();
    expect(panel('usage').textContent).not.toMatch(/\$|€|EUR|USD/);
  });

  it('states the plan position honestly, without feature-availability counts', () => {
    render(<OverviewPanelsView data={POPULATED} t={en} locale="en" />);
    const plan = within(panel('plan'));
    expect(plan.getByText('No plan or billing information is available for your organization yet.')).toBeTruthy();
    // Billing itself is stated as unavailable — no plan names, prices or checkout.
    expect(plan.getByText('Billing is not available yet. There are no charges and no checkout.')).toBeTruthy();
    expect(panel('plan').textContent).not.toMatch(/\$|€|EUR|USD|Subscribe now|Buy now/);
    // The readiness inventory (ready / needs setup / switched off counts) is not on the overview.
    expect(document.querySelector('[data-panel="access"]')).toBeNull();
    expect(plan.queryByText('Available')).toBeNull();
    expect(plan.queryByText('Need setup')).toBeNull();
  });

  it('renders the resolved plan entitlements when a plan is assigned', () => {
    render(<OverviewPanelsView data={PLAN_ASSIGNED} t={en} locale="en" />);
    const access = within(panel('plan'));
    expect(access.getByText('Team seats')).toBeTruthy();
    expect(access.getByText('4 / 5')).toBeTruthy();
    expect(access.getByText('2 / Unlimited')).toBeTruthy();
    expect(access.getByText('Not included')).toBeTruthy();
    expect(access.queryByText('No plan or billing information is available for your organization yet.')).toBeNull();
  });

  it('says the plan details could not be loaded when the read failed', () => {
    render(<OverviewPanelsView data={UNAVAILABLE} t={en} locale="en" />);
    expect(within(panel('plan')).getByText('The plan details could not be loaded.')).toBeTruthy();
  });

  it('offers quick actions that link to real surfaces', () => {
    render(<OverviewPanelsView data={POPULATED} t={en} locale="en" />);
    const hrefs = within(panel('actions')).getAllByRole('link').map((a) => a.getAttribute('href'));
    expect(hrefs).toContain('/workspace');
    expect(hrefs).toContain('/dashboard/inbox');
    expect(hrefs).toContain('/dashboard/drafts');
    expect(hrefs).toContain('/dashboard/settings');
    expect(hrefs).toContain('/dashboard/connect');
    expect(hrefs).toContain('/dashboard/analytics');
  });

  it('shows recent conversations from the inbox read, masked, with their real state', () => {
    render(<OverviewPanelsView data={POPULATED} t={en} locale="en" />);
    const conv = within(panel('conversations'));
    expect(conv.getByText('+593 ••• ••• 123')).toBeTruthy();
    expect(conv.getByText('Needs a person')).toBeTruthy();
    expect(conv.getByText('Draft awaiting review')).toBeTruthy();
    expect(conv.getByText('Assigned to Ben Kraus')).toBeTruthy();
    expect(conv.getAllByRole('link', { name: /Open the inbox/ })[0]!.getAttribute('href')).toBe('/dashboard/inbox');
  });
});

describe('OverviewPanelsView — honest empty states', () => {
  it('says what is empty instead of showing zeros as if they were activity', () => {
    render(<OverviewPanelsView data={EMPTY} t={en} locale="en" />);
    expect(within(panel('integrations')).getByText(/No integrations are connected yet/)).toBeTruthy();
    expect(within(panel('agents')).getByText(/No custom agents yet/)).toBeTruthy();
    expect(within(panel('conversations')).getByText(/No conversations yet/)).toBeTruthy();
    expect(within(panel('usage')).getByText('No usage was recorded in the last 30 days.')).toBeTruthy();
    // A real zero is not dressed up as figures.
    expect(panel('usage').textContent).not.toContain('Requests');
  });

  it('shows the held state when custom agents are switched off for the environment', () => {
    render(<OverviewPanelsView data={{ ...EMPTY, agents: null, agentsHeld: true }} t={en} locale="en" />);
    expect(within(panel('agents')).getByText(/Custom agents are paused in this environment/)).toBeTruthy();
  });
});

describe('OverviewPanelsView — failed reads say so', () => {
  it('renders "couldn’t check" states, never zeros, when every read failed', () => {
    render(<OverviewPanelsView data={UNAVAILABLE} t={en} locale="en" />);
    expect(within(panel('org')).getByText(/could not be loaded/)).toBeTruthy();
    expect(within(panel('integrations')).getByText(/could not be checked/)).toBeTruthy();
    expect(within(panel('agents')).getByText(/could not be loaded/)).toBeTruthy();
    expect(within(panel('team')).getByText(/could not be loaded/)).toBeTruthy();
    expect(within(panel('usage')).getByText(/could not be loaded/)).toBeTruthy();
    expect(within(panel('conversations')).getByText(/could not be loaded/)).toBeTruthy();
    for (const name of ['conversations', 'org', 'integrations', 'agents', 'team', 'usage']) {
      expect(panel(name).querySelectorAll('[role="alert"]').length, name).toBe(1);
    }
  });
});
