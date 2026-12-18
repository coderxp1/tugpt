// @vitest-environment jsdom
/**
 * The fan-out load contract of the four CRM screens that fetch a
 * primary record plus secondary lists together (CompanyDetail,
 * ContactDetail, PipelineBoard, CrmOverview), in the Spanish fixture
 * locale, per the legacy suites' convention.
 *
 * The response classes, per screen:
 *
 * - successful: everything renders, no alert anywhere.
 * - malformed secondary: the secondary endpoint answers ok with an
 *   unparseable body. The primary data that loaded fine MUST stay on
 *   screen, and the affected secondary section shows its own error.
 *   (On the pre-correction tree these tests fail: one bad secondary
 *   body discarded the whole screen behind the generic error panel.)
 * - HTTP-error primary: the primary endpoint answers non-ok; the
 *   screen shows the server's sentence and no data.
 * - partial failure: a secondary endpoint answers non-ok. That is
 *   the long-standing semantics — the section renders as it does for
 *   an empty list and NO error is shown for it — while the rest of
 *   the screen loads normally.
 * - 404 primary: the detail screens show their not-found state;
 *   on the board and overview a 404 is a non-ok response like any
 *   other and fails the load with the server's sentence.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { screen, waitFor, cleanup, within } from '@testing-library/react';
import { render } from '../../../tests/support/render-spanish';
import { CompanyDetail } from './CompanyDetail';
import { ContactDetail } from './ContactDetail';
import { CrmOverview } from './CrmOverview';
import { PipelineBoard } from './PipelineBoard';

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

const LOAD_ERROR = 'No se pudieron cargar los datos del CRM.';
const SERVER_ERROR = 'Error del servidor';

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

function deal(id: string, title: string, stage: string) {
  return {
    id,
    organization_id: ORG,
    contact_id: CONTACT_ID,
    title,
    amount_cents: 10000,
    currency: 'EUR',
    stage,
    expected_close_on: null,
    owner_user_id: null,
    company_id: COMPANY_ID,
    created_at: '2026-12-01T10:00:00Z',
    updated_at: '2026-12-01T10:00:00Z',
  };
}

const DEALS = [
  deal('d1111111-0000-0000-0000-000000000001', 'Operación Alfa', 'lead'),
  deal('d2222222-0000-0000-0000-000000000002', 'Operación Beta', 'qualified'),
];

const ACTIVITY = {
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
};

type Route = () => Promise<unknown>;

function jsonResponse(body: unknown, status = 200): Promise<unknown> {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  });
}

/** An ok response whose body is not parseable JSON (a proxy error page, a truncated payload…). */
function malformedResponse(): Promise<unknown> {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.reject(new SyntaxError("Unexpected token '<' in JSON")),
  });
}

function errorResponse(status: number, message: string): Promise<unknown> {
  return jsonResponse({ error: { message } }, status);
}

const URLS = {
  company: `/api/v1/crm/companies/${COMPANY_ID}`,
  contact: `/api/v1/crm/contacts/${CONTACT_ID}`,
  contacts: '/api/v1/crm/contacts',
  companies: '/api/v1/crm/companies',
  deals: '/api/v1/crm/deals',
  contactDeals: `/api/v1/crm/deals?contactId=${CONTACT_ID}`,
  companyActivities: `/api/v1/crm/companies/${COMPANY_ID}/activities`,
  contactActivities: `/api/v1/crm/contacts/${CONTACT_ID}/activities`,
} as const;

function goodRoutes(): Map<string, Route> {
  return new Map<string, Route>([
    [URLS.company, () => jsonResponse({ company: COMPANY })],
    [URLS.contact, () => jsonResponse({ contact: CONTACT })],
    [URLS.contacts, () => jsonResponse({ contacts: [CONTACT] })],
    [URLS.companies, () => jsonResponse({ companies: [COMPANY] })],
    [URLS.deals, () => jsonResponse({ deals: DEALS })],
    [URLS.contactDeals, () => jsonResponse({ deals: DEALS })],
    [URLS.companyActivities, () => jsonResponse({ activities: [ACTIVITY] })],
    [URLS.contactActivities, () => jsonResponse({ activities: [ACTIVITY] })],
  ]);
}

let routes: Map<string, Route>;

beforeEach(() => {
  vi.clearAllMocks();
  routes = goodRoutes();
  mockFetch.mockImplementation((url: string) => {
    const route = routes.get(String(url));
    return route ? route() : jsonResponse({});
  });
});

afterEach(() => {
  cleanup();
});

/** The <section> panel that owns the given heading. */
function sectionFor(heading: string): HTMLElement {
  const el = screen.getByRole('heading', { name: heading }).closest('section');
  if (!el) throw new Error(`no section owns heading ${heading}`);
  return el as HTMLElement;
}

describe('CompanyDetail fan-out load', () => {
  it('successful: company, contacts, deals and activities all render, no alert', async () => {
    render(<CompanyDetail companyId={COMPANY_ID} />);
    expect(await screen.findByRole('heading', { name: 'García SL' })).toBeTruthy();
    expect(within(sectionFor('Contactos de la empresa')).getByText('María García')).toBeTruthy();
    expect(within(sectionFor('Operaciones de la empresa')).getByText('Operación Alfa')).toBeTruthy();
    expect(await screen.findByText('Primera llamada: pidió presupuesto.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('malformed deals body: the company and the other sections stay, the deals section shows its own error', async () => {
    routes.set(URLS.deals, malformedResponse);
    render(<CompanyDetail companyId={COMPANY_ID} />);
    // Primary data retained.
    expect(await screen.findByRole('heading', { name: 'García SL' })).toBeTruthy();
    expect(within(sectionFor('Contactos de la empresa')).getByText('María García')).toBeTruthy();
    expect(await screen.findByText('Primera llamada: pidió presupuesto.')).toBeTruthy();
    // The affected section carries the only alert.
    const dealsSection = sectionFor('Operaciones de la empresa');
    expect(within(dealsSection).getByRole('alert').textContent).toBe(LOAD_ERROR);
    expect(within(dealsSection).queryByText('Operación Alfa')).toBeNull();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('malformed contacts body: the company stays, the contacts section shows its own error', async () => {
    routes.set(URLS.contacts, malformedResponse);
    render(<CompanyDetail companyId={COMPANY_ID} />);
    expect(await screen.findByRole('heading', { name: 'García SL' })).toBeTruthy();
    expect(within(sectionFor('Operaciones de la empresa')).getByText('Operación Alfa')).toBeTruthy();
    const contactsSection = sectionFor('Contactos de la empresa');
    expect(within(contactsSection).getByRole('alert').textContent).toBe(LOAD_ERROR);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('HTTP-error primary: the server sentence is shown and no company data renders', async () => {
    routes.set(URLS.company, () => errorResponse(500, SERVER_ERROR));
    render(<CompanyDetail companyId={COMPANY_ID} />);
    expect((await screen.findByRole('alert')).textContent).toBe(SERVER_ERROR);
    expect(screen.queryByText('García SL')).toBeNull();
  });

  it('partial failure: a non-ok deals response leaves the section empty with no error, the rest loads', async () => {
    routes.set(URLS.deals, () => errorResponse(500, SERVER_ERROR));
    render(<CompanyDetail companyId={COMPANY_ID} />);
    expect(await screen.findByRole('heading', { name: 'García SL' })).toBeTruthy();
    expect(within(sectionFor('Contactos de la empresa')).getByText('María García')).toBeTruthy();
    expect(
      within(sectionFor('Operaciones de la empresa')).getByText('Todavía no hay operaciones.')
    ).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('404 primary: the not-found state is shown', async () => {
    routes.set(URLS.company, () => jsonResponse({}, 404));
    render(<CompanyDetail companyId={COMPANY_ID} />);
    expect(await screen.findByText('Empresa no encontrada.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('ContactDetail fan-out load', () => {
  it('successful: contact, company, deals and activities all render, no alert', async () => {
    render(<ContactDetail contactId={CONTACT_ID} />);
    expect(await screen.findByText('María García')).toBeTruthy();
    expect(
      screen.getByText('Prefiere que le escriban por WhatsApp por la mañana.')
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: 'García SL' })).toBeTruthy();
    expect(within(sectionFor('Operaciones del contacto')).getByText('Operación Alfa')).toBeTruthy();
    expect(await screen.findByText('Primera llamada: pidió presupuesto.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('malformed deals body: the contact stays, the deals section shows its own error', async () => {
    routes.set(URLS.contactDeals, malformedResponse);
    render(<ContactDetail contactId={CONTACT_ID} />);
    expect(await screen.findByText('María García')).toBeTruthy();
    expect(await screen.findByText('Primera llamada: pidió presupuesto.')).toBeTruthy();
    const dealsSection = sectionFor('Operaciones del contacto');
    expect(within(dealsSection).getByRole('alert').textContent).toBe(LOAD_ERROR);
    expect(within(dealsSection).queryByText('Operación Alfa')).toBeNull();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('malformed companies body: the contact stays and the panel shows the error', async () => {
    routes.set(URLS.companies, malformedResponse);
    render(<ContactDetail contactId={CONTACT_ID} />);
    expect(await screen.findByText('María García')).toBeTruthy();
    expect(within(sectionFor('Operaciones del contacto')).getByText('Operación Alfa')).toBeTruthy();
    expect((await screen.findByRole('alert')).textContent).toBe(LOAD_ERROR);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('HTTP-error primary: the server sentence is shown and no contact data renders', async () => {
    routes.set(URLS.contact, () => errorResponse(500, SERVER_ERROR));
    render(<ContactDetail contactId={CONTACT_ID} />);
    expect((await screen.findByRole('alert')).textContent).toBe(SERVER_ERROR);
    expect(screen.queryByText('María García')).toBeNull();
  });

  it('partial failure: a non-ok activities response leaves the section empty with no error, the rest loads', async () => {
    routes.set(URLS.contactActivities, () => errorResponse(500, SERVER_ERROR));
    render(<ContactDetail contactId={CONTACT_ID} />);
    expect(await screen.findByText('María García')).toBeTruthy();
    expect(within(sectionFor('Operaciones del contacto')).getByText('Operación Alfa')).toBeTruthy();
    expect(
      within(sectionFor('Historial de actividad')).getByText(
        'Todavía no hay actividad registrada.'
      )
    ).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('404 primary: the not-found state is shown', async () => {
    routes.set(URLS.contact, () => jsonResponse({}, 404));
    render(<ContactDetail contactId={CONTACT_ID} />);
    expect(await screen.findByText('Contacto no encontrado.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('PipelineBoard fan-out load', () => {
  it('successful: deals render with their contact names, no alert', async () => {
    render(<PipelineBoard />);
    const board = sectionFor('Embudo de ventas');
    expect(await within(board).findByText('Operación Alfa')).toBeTruthy();
    // Both cards carry the shared contact's name.
    expect(within(board).getAllByText('María García')).toHaveLength(2);
    expect(screen.getByRole('option', { name: 'María García' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('malformed contacts body: the deals stay on the board, the contacts section shows its own error', async () => {
    routes.set(URLS.contacts, malformedResponse);
    render(<PipelineBoard />);
    const board = sectionFor('Embudo de ventas');
    expect(await within(board).findByText('Operación Alfa')).toBeTruthy();
    const form = sectionFor('Nueva operación');
    expect(within(form).getByRole('alert').textContent).toBe(LOAD_ERROR);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('HTTP-error primary: the server sentence is shown and no deals render', async () => {
    routes.set(URLS.deals, () => errorResponse(500, SERVER_ERROR));
    render(<PipelineBoard />);
    expect((await screen.findByRole('alert')).textContent).toBe(SERVER_ERROR);
    expect(screen.queryByText('Operación Alfa')).toBeNull();
  });

  it('partial failure: a non-ok contacts response loads the board with no error', async () => {
    routes.set(URLS.contacts, () => errorResponse(500, SERVER_ERROR));
    render(<PipelineBoard />);
    const board = sectionFor('Embudo de ventas');
    expect(await within(board).findByText('Operación Alfa')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('option', { name: 'María García' })).toBeNull();
  });

  it('404 primary: a non-ok deals response fails the load with the server sentence', async () => {
    routes.set(URLS.deals, () => errorResponse(404, 'Recurso no encontrado'));
    render(<PipelineBoard />);
    expect((await screen.findByRole('alert')).textContent).toBe('Recurso no encontrado');
    expect(screen.queryByText('Operación Alfa')).toBeNull();
  });
});

describe('CrmOverview fan-out load', () => {
  function statFor(label: string): HTMLElement {
    const el = screen.getByRole('link', { name: label }).parentElement;
    if (!el) throw new Error(`no stat owns label ${label}`);
    return el as HTMLElement;
  }

  it('successful: all three counts and the pipeline panel render, no alert', async () => {
    render(<CrmOverview />);
    expect(await screen.findByRole('link', { name: 'Contactos' })).toBeTruthy();
    expect(statFor('Contactos').textContent).toContain('1');
    expect(statFor('Empresas').textContent).toContain('1');
    expect(statFor('Operaciones abiertas').textContent).toContain('2');
    expect(screen.getByRole('heading', { name: 'Su embudo de ventas' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('malformed deals body: contacts and companies counts stay, the deals stat shows its own error', async () => {
    routes.set(URLS.deals, malformedResponse);
    render(<CrmOverview />);
    expect(await screen.findByRole('link', { name: 'Contactos' })).toBeTruthy();
    expect(statFor('Contactos').textContent).toContain('1');
    expect(statFor('Empresas').textContent).toContain('1');
    expect(within(statFor('Operaciones abiertas')).getByRole('alert').textContent).toBe(LOAD_ERROR);
    expect(screen.queryByRole('heading', { name: 'Su embudo de ventas' })).toBeNull();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('malformed contacts body: the other counts and the pipeline panel stay, the contacts stat shows its own error', async () => {
    routes.set(URLS.contacts, malformedResponse);
    render(<CrmOverview />);
    expect(await screen.findByRole('link', { name: 'Empresas' })).toBeTruthy();
    expect(statFor('Empresas').textContent).toContain('1');
    expect(statFor('Operaciones abiertas').textContent).toContain('2');
    expect(screen.getByRole('heading', { name: 'Su embudo de ventas' })).toBeTruthy();
    expect(within(statFor('Contactos')).getByRole('alert').textContent).toBe(LOAD_ERROR);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('HTTP-error: a non-ok list fails the whole load with the server sentence, as before', async () => {
    routes.set(URLS.companies, () => errorResponse(500, SERVER_ERROR));
    render(<CrmOverview />);
    expect((await screen.findByRole('alert')).textContent).toBe(SERVER_ERROR);
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: 'Contactos' })).toBeNull();
    });
  });

  it('404: a non-ok list fails the whole load, as before', async () => {
    routes.set(URLS.contacts, () => errorResponse(404, 'Recurso no encontrado'));
    render(<CrmOverview />);
    expect((await screen.findByRole('alert')).textContent).toBe('Recurso no encontrado');
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: 'Empresas' })).toBeNull();
    });
  });
});
