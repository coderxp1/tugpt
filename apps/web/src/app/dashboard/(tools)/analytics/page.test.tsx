// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@/i18n/server', () => ({ getRequestLocale: async () => 'en' }));

import AnalyticsPage from './page';

/**
 * Coverage-copy honesty (2026-12-15 correction): chat usage IS metered
 * (record_chat_usage / org_usage_report feature 'chat'), so the page must
 * not list chat — or anything the ledger counts — as "not tracked yet".
 * Media jobs and tool/integration calls are counted in their own ledgers;
 * the intro must say "counted elsewhere", not "not tracked".
 */
describe('/dashboard/analytics coverage intro', () => {
  it('does not claim chat is untracked, and names what is counted elsewhere', async () => {
    const el = await AnalyticsPage();
    const intro = (el as { props: { intro: React.ReactNode } }).props.intro;
    render(<>{intro}</>);
    expect(screen.getByText('Counted elsewhere')).toBeTruthy();
    expect(screen.getByText('Media generation jobs (images and videos)')).toBeTruthy();
    expect(screen.getByText('Tool and integration calls')).toBeTruthy();
    expect(screen.queryByText('Not tracked yet')).toBeNull();
    expect(screen.queryByText('Chat messages')).toBeNull();
    // The recorded-here copy must not promise cost figures: org_usage_report
    // never returns price or cost to customers.
    expect(screen.queryByText(/cost/i)).toBeNull();
  });
});
