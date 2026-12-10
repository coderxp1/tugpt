// @vitest-environment jsdom
/**
 * The Dashboard CRM section as the customer sees it (Spanish fixture
 * locale, per the legacy suites' convention).
 *
 * The route tests prove the API's authorization and shaping. These
 * prove the screens wire them together: the contact list searches
 * server-side, a contact's notes are visible and editable on the
 * human surface (the minimization rule binds the agent tools, not
 * this screen), the pipeline groups deals by stage with totals kept
 * apart per currency, the leads view is a stage filter rather than a
 * separate list, and the not-enabled state explains itself without
 * showing any CRM data.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { screen, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ContactsManager } from './ContactsManager';
import { ContactDetail } from './ContactDetail';
import { PipelineBoard } from './PipelineBoard';
import { CrmNotEnabled } from './CrmNotEnabled';

vi.mock('@/i18n/server', () => ({ getRequestLocale: vi.fn(async () => 'es') }));
vi.mock('next/link', () => ({
  default: ({
    children,
    href,
    prefetch,
    ...rest
  }: {
    children: React.ReactNode;
    href: string;
    prefetch?: boolean;
  }) => (
    <a href={href} data-prefetch={String(prefetch)} {...rest}>
      {children}
    </a>
  ),
}));

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

const ORG = 'aaaaaaaa-0000-0000-0000-0000000000a1';
const CONTACT_ID = '11111111-2222-3333-4444-555555555555';
const COMPANY_ID = '22222222-3333-4444-5555-666666666666';

const CONTACT = {
  id: CONTACT_ID,
  organization_id: ORG,
  phone: '34611223344',
  display_name: 'María García',
  email: 'maria@example.com',
  notes: 'Prefiere que le escriban por WhatsApp por la mañana.',
  company_id: COMPANY_ID,
  created_at: '2026-12-01T10:00:00Z',
  updated_at: '2026-12-01T10:00:00Z',
};

const COMPANY = {
  id: COMPANY_ID,
  organization_id: ORG,
  name: 'García SL',
  email: null,
  notes: null,
  created_at: '2026-12-01T10:00:00Z',
  updated_at: '2026-12-01T10:00:00Z',
};

function deal(id: string, stage: string, amount_cents: number | null, currency: string | null) {
  return {
    id,
    organization_id: ORG,
    contact_id: CONTACT_ID,
    title: `Operación ${id.slice(0, 4)}`,
    amount_cents,
    currency,
    stage,
    expected_close_on: null,
    owner_user_id: null,
    company_id: null,
    created_at: '2026-12-01T10:00:00Z',
    updated_at: '2026-12-01T10:00:00Z',
  };
}

const DEALS = [
  deal('d1111111-0000-0000-0000-000000000001', 'lead', 10000, 'EUR'),
  deal('d2222222-0000-0000-0000-000000000002', 'lead', 5000, 'USD'),
  deal('d3333333-0000-0000-0000-000000000003', 'qualified', 7000, 'EUR'),
];

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockFetch.mockImplementation((url: string, init?: RequestInit) => {
    if (url.startsWith('/api/v1/crm/contacts?')) return jsonResponse({ contacts: [CONTACT] });
    if (url === '/api/v1/crm/contacts') return jsonResponse({ contacts: [CONTACT] });
    if (url === `/api/v1/crm/contacts/${CONTACT_ID}`) {
      if (init?.method === 'PATCH') return jsonResponse({ contact: CONTACT });
      return jsonResponse({ contact: CONTACT });
    }
    if (url === `/api/v1/crm/contacts/${CONTACT_ID}/activities`) {
      if (init?.method === 'POST') return jsonResponse({ activity: {} }, 201);
      return jsonResponse({
        activities: [
          {
            id: 'a1',
            organization_id: ORG,
            contact_id: CONTACT_ID,
            kind: 'note',
            body: 'Primera llamada: pidió presupuesto.',
            actor_user_id: null,
            source_ref: null,
            company_id: null,
            deal_id: null,
            created_at: '2026-12-02T09:00:00Z',
          },
        ],
      });
    }
    if (url === '/api/v1/crm/companies') return jsonResponse({ companies: [COMPANY] });
    if (url.startsWith('/api/v1/crm/deals')) return jsonResponse({ deals: DEALS });
    return jsonResponse({});
  });
});

afterEach(() => {
  cleanup();
});

describe('ContactsManager', () => {
  it('lists the organization contacts and links to their detail', async () => {
    render(<ContactsManager />);
    expect(await screen.findByText('María García')).toBeTruthy();
    const link = screen.getByRole('link', { name: 'María García' });
    expect(link.getAttribute('href')).toBe(`/dashboard/crm/contacts/${CONTACT_ID}`);
  });

  it('searches server-side: typing drives ?q= on the contacts API', async () => {
    render(<ContactsManager />);
    await screen.findByText('María García');
    const user = userEvent.setup();
    await user.type(screen.getByRole('searchbox'), 'garcia');
    await waitFor(
      () => {
        expect(
          mockFetch.mock.calls.some(([url]) => String(url).includes('/api/v1/crm/contacts?q=garcia'))
        ).toBe(true);
      },
      { timeout: 3000 }
    );
  });
});

describe('ContactDetail', () => {
  it('shows the contact notes in full on the human surface, plus activity and deals', async () => {
    render(<ContactDetail contactId={CONTACT_ID} />);
    expect(
      await screen.findByText('Prefiere que le escriban por WhatsApp por la mañana.')
    ).toBeTruthy();
    expect(await screen.findByText('Primera llamada: pidió presupuesto.')).toBeTruthy();
    // The research panel is honest: a real link into the Workspace,
    // not a fabricated inline result.
    const research = screen.getByRole('link', { name: 'Investigar en el Workspace' });
    expect(research.getAttribute('href')).toBe('/workspace');
  });

  it('edits the contact through the PATCH API, notes included', async () => {
    render(<ContactDetail contactId={CONTACT_ID} />);
    await screen.findByText('María García');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Editar' }));
    const notesBox = screen.getByLabelText('Notas');
    await user.clear(notesBox);
    await user.type(notesBox, 'Nota actualizada.');
    await user.click(screen.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => {
      const patch = mockFetch.mock.calls.find(
        ([url, init]) => url === `/api/v1/crm/contacts/${CONTACT_ID}` && init?.method === 'PATCH'
      );
      expect(patch).toBeTruthy();
      expect(JSON.parse(String(patch?.[1]?.body))).toMatchObject({ notes: 'Nota actualizada.' });
    });
  });
});

describe('PipelineBoard', () => {
  it('groups deals by stage and never merges currencies in a total', async () => {
    render(<PipelineBoard />);
    expect(await screen.findByText('Operación d111')).toBeTruthy();
    const leadColumn = document.querySelector('[data-stage="lead"]');
    expect(leadColumn?.textContent).toContain('100,00');
    expect(leadColumn?.textContent).toContain('50,00');
    // A merged EUR+USD total (150) would be a fabrication; it must not appear.
    expect(leadColumn?.textContent).not.toContain('150');
    const qualifiedColumn = document.querySelector('[data-stage="qualified"]');
    expect(qualifiedColumn?.textContent).toContain('70,00');
  });

  it('the leads view is a stage filter: only the lead column remains', async () => {
    render(<PipelineBoard />);
    await screen.findByText('Operación d111');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Prospectos' }));
    expect(document.querySelector('[data-stage="lead"]')).toBeTruthy();
    expect(document.querySelector('[data-stage="qualified"]')).toBeNull();
    expect(document.querySelector('[data-stage="won"]')).toBeNull();
    // And the opportunities view is the qualified+proposal stages.
    await user.click(screen.getByRole('button', { name: 'Oportunidades' }));
    expect(document.querySelector('[data-stage="qualified"]')).toBeTruthy();
    expect(document.querySelector('[data-stage="proposal"]')).toBeTruthy();
    expect(document.querySelector('[data-stage="lead"]')).toBeNull();
  });
});

describe('CrmNotEnabled', () => {
  it('explains the shipped state without rendering any CRM data or fetch', async () => {
    render(await CrmNotEnabled({ access: 'unavailable' }));
    expect(screen.getByText('El CRM aún no está disponible')).toBeTruthy();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('distinguishes an organization that has not been granted access', async () => {
    render(await CrmNotEnabled({ access: 'not_granted' }));
    expect(screen.getByText('El CRM no está activado para su organización')).toBeTruthy();
  });
});

import { render } from '../../../tests/support/render-spanish';
