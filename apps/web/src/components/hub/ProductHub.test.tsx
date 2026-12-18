// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createTranslator } from '@/i18n';
import { resolveProducts } from '@/lib/hub/products';
import { UNAVAILABLE_SIGNALS, type HubSignals } from '@/lib/hub/signals';
import { describeFeatures, featureMap, type FeatureFacts } from '@/lib/hub/features';
import { ProductHub } from './ProductHub';

vi.mock('@/lib/supabase/server', () => ({ createFeatureServerClient: vi.fn() }));
const refresh = vi.fn();
vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard', useRouter: () => ({ refresh }) }));
vi.mock('next/link', () => ({ default: ({ children, href, prefetch, ...rest }: { children: React.ReactNode; href: string; prefetch?: boolean }) => <a href={href} data-prefetch={String(prefetch)} {...rest}>{children}</a> }));
const lang = vi.hoisted(() => ({ locale: 'en' as 'en' | 'es' }));
vi.mock('@/i18n/provider', async () => { const { createTranslator } = await import('@/i18n'); return { useT: () => createTranslator(lang.locale) }; });

/** Hartmann in the kit: Workspace up, MCP manageable with no active server, drafts flag off, providers not offered. */
const KIT: FeatureFacts = { draftsEnabled: false, google: 'off', microsoft: 'off', mcpManage: true, mcpActive: false, mcpChat: false, imagesConfigured: false, hasChatModel: true,
  workspaceDb: 'ok', libraryDb: 'ok', approvalsDb: 'ok', customAgents: false, canManage: true };
const signals: HubSignals = { ...UNAVAILABLE_SIGNALS };
function renderHub(f: FeatureFacts = KIT, opts: { org?: string | null; name?: string | null; locale?: 'en' | 'es' } = {}) {
  lang.locale = opts.locale ?? 'en';
  const statuses = describeFeatures(f, createTranslator(lang.locale));
  const org = opts.org === undefined ? 'Hartmann Logistik GmbH' : opts.org;
  return render(<ProductHub organizationName={org} fullName={opts.name === undefined ? 'Anna Berger' : opts.name} email="anna@example.test" role="owner" roleKey="owner" t={createTranslator(lang.locale)}
    products={resolveProducts(signals)} features={featureMap(statuses)} statuses={statuses} />);
}
const section = (c: HTMLElement, id: string) => c.querySelector(`[data-section="${id}"]`) as HTMLElement | null;
afterEach(() => { cleanup(); vi.clearAllMocks(); lang.locale = 'en'; });

describe('Dashboard business overview', () => {
  it('greets the person, names the organization and offers a re-check', () => {
    renderHub();
    expect(screen.getByRole('heading', { level: 1, name: 'Hello, Anna' })).toBeTruthy();
    expect(screen.getByTestId('cc-org').textContent).toBe('Hartmann Logistik GmbH');
    expect(screen.getByText(/Your business at a glance/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('makes the real Workspace the front door, linking only the Workspace sections that are ready', () => {
    renderHub();
    const ws = screen.getByTestId('cc-workspace');
    expect(within(ws).getByRole('link', { name: /Open Workspace/ }).getAttribute('href')).toBe('/workspace');
    const jump = within(ws).getByRole('list', { name: 'Workspace sections' });
    expect(within(jump).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/workspace/library', '/workspace/approvals']);
  });

  it('explains instead of linking when the Workspace cannot be used', () => {
    renderHub({ ...KIT, hasChatModel: false });
    const ws = screen.getByTestId('cc-workspace');
    expect(within(ws).queryByRole('link')).toBeNull();
    expect(ws.textContent).toMatch(/Not enabled/);
  });

  it('renders no feature-availability inventory sections on the business overview', () => {
    const { container } = renderHub();
    for (const id of ['ready', 'setup', 'disabled', 'review', 'unknown', 'later']) expect(section(container, id), id).toBeNull();
    expect(container.querySelectorAll('[data-feature]')).toHaveLength(0);
    expect(container.textContent).not.toMatch(/CRM integration|Workflow automation|Developer API/);
  });

  it('links to the feature-availability inventory in Settings, where it now lives', () => {
    const { container } = renderHub();
    const strip = section(container, 'feature-status');
    expect(strip).not.toBeNull();
    expect(within(strip!).getByRole('link', { name: /See every status in Settings/ }).getAttribute('href')).toBe('/dashboard/settings#features');
    expect(strip!.textContent).toMatch(/lives in Settings/);
  });

  it('shows no setup actions for features a member cannot enable, because the inventory moved to Settings', () => {
    renderHub({ ...KIT, canManage: false, microsoft: 'ready' });
    expect(screen.queryByRole('link', { name: /Add a server/ })).toBeNull();
  });

  it('never presents an unreadable Workspace gate as ready', () => {
    renderHub({ ...KIT, hasChatModel: false, libraryDb: 'unknown' });
    const ws = screen.getByTestId('cc-workspace');
    expect(within(ws).queryByRole('link', { name: /Open Workspace/ })).toBeNull();
  });

  it('makes no promotional or internal claims', () => {
    const { container } = renderHub();
    expect(container.textContent).not.toMatch(/Blueprint|feature flag|webhook|Staging|APIs exist|regardless of|coming soon|unlimited|all your tools|seamless|TUGPT_|\/api\//i);
    expect(container.textContent).not.toMatch(/\d+ (open|need)/);
  });

  it('renders in Spanish', () => {
    const { container } = renderHub(KIT, { locale: 'es' });
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Hola, Anna');
    expect(section(container, 'feature-status')!.textContent).toMatch(/Estado de las funciones/);
    expect(screen.getByTestId('cc-workspace').textContent).toMatch(/Abrir el Workspace/);
  });

  it('handles a person without a name or organization', () => {
    renderHub(KIT, { org: null, name: null });
    expect(screen.getByRole('heading', { level: 1, name: 'Hello' })).toBeTruthy();
    expect(screen.getByText(/no active organization/)).toBeTruthy();
  });
});
