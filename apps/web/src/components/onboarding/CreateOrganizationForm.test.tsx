// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n/provider';
import { CreateOrganizationForm, slugify } from './CreateOrganizationForm';

const fetcher = vi.fn();
const assign = vi.fn();

function renderForm(locale: 'en' | 'es' = 'en') {
  return render(
    <I18nProvider locale={locale}>
      <CreateOrganizationForm />
    </I18nProvider>,
  );
}

beforeEach(() => {
  fetcher.mockReset();
  assign.mockReset();
  vi.stubGlobal('fetch', fetcher);
  Object.defineProperty(window, 'location', { value: { assign }, configurable: true });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('slugify', () => {
  it('derives a valid slug from a display name', () => {
    expect(slugify('Acme Corp')).toBe('acme-corp');
    expect(slugify('Crème Brûlée SL')).toBe('creme-brulee-sl');
    expect(slugify('  --Foo & Bar-- ')).toBe('foo-bar');
    expect(slugify('')).toBe('');
  });
});

describe('CreateOrganizationForm', () => {
  it('auto-derives the slug from the name until the slug is edited by hand', () => {
    renderForm();
    fireEvent.change(screen.getByTestId('onboarding-name'), { target: { value: 'Acme Corp' } });
    expect((screen.getByTestId('onboarding-slug') as HTMLInputElement).value).toBe('acme-corp');
    fireEvent.change(screen.getByTestId('onboarding-slug'), { target: { value: 'acme-custom' } });
    fireEvent.change(screen.getByTestId('onboarding-name'), { target: { value: 'Acme Corporation' } });
    expect((screen.getByTestId('onboarding-slug') as HTMLInputElement).value).toBe('acme-custom');
  });

  it('creates, selects the new organization as active, then navigates to the Workspace', async () => {
    fetcher
      .mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, organization: { id: 'org-9', name: 'Acme Corp', slug: 'acme-corp' } }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({}) });
    renderForm();
    fireEvent.change(screen.getByTestId('onboarding-name'), { target: { value: 'Acme Corp' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create organization' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/workspace'));
    expect(fetcher.mock.calls[0][0]).toBe('/api/v1/organizations');
    const sent = JSON.parse(fetcher.mock.calls[0][1].body);
    expect(sent.name).toBe('Acme Corp');
    expect(sent.slug).toBe('acme-corp');
    expect(sent.idempotencyKey).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(fetcher.mock.calls[0][1].headers).toMatchObject({ 'x-tugpt-csrf': '1' });
    expect(fetcher.mock.calls[1][0]).toBe('/api/v1/organizations/active');
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ organizationId: 'org-9' });
  });

  it('maps SLUG_TAKEN to the slug-specific error and does not navigate', async () => {
    fetcher.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: 'Organization slug is already taken', code: 'SLUG_TAKEN' }) });
    renderForm();
    fireEvent.change(screen.getByTestId('onboarding-name'), { target: { value: 'Acme Corp' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create organization' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/already in use/);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(assign).not.toHaveBeenCalled();
  });

  it('blocks an invalid slug client-side without calling the API', async () => {
    renderForm();
    fireEvent.change(screen.getByTestId('onboarding-name'), { target: { value: 'Ab' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create organization' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/not in a valid format/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('previews the short address live as the name is typed', () => {
    renderForm();
    expect(screen.getByTestId('onboarding-slug-preview').textContent).toBe('—');
    fireEvent.change(screen.getByTestId('onboarding-name'), { target: { value: 'Crème Brûlée SL' } });
    expect(screen.getByTestId('onboarding-slug-preview').textContent).toBe('creme-brulee-sl');
    fireEvent.change(screen.getByTestId('onboarding-slug'), { target: { value: 'brulee-custom' } });
    expect(screen.getByTestId('onboarding-slug-preview').textContent).toBe('brulee-custom');
  });

  it('flags an invalid hand-edited slug live, without submitting', async () => {
    renderForm();
    fireEvent.change(screen.getByTestId('onboarding-name'), { target: { value: 'Acme Corp' } });
    fireEvent.change(screen.getByTestId('onboarding-slug'), { target: { value: 'Acme Corp!' } });
    expect((await screen.findByRole('alert')).textContent).toMatch(/not in a valid format/);
    expect(fetcher).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('onboarding-slug'), { target: { value: 'acme-corp' } });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('clears the taken error as soon as the slug is edited', async () => {
    fetcher.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: 'Organization slug is already taken', code: 'SLUG_TAKEN' }) });
    renderForm();
    fireEvent.change(screen.getByTestId('onboarding-name'), { target: { value: 'Acme Corp' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create organization' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/already in use/);
    fireEvent.change(screen.getByTestId('onboarding-slug'), { target: { value: 'acme-corp-2' } });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the generic error when creation fails without a code', async () => {
    fetcher.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: 'Failed to create organization' }) });
    renderForm('es');
    fireEvent.change(screen.getByTestId('onboarding-name'), { target: { value: 'Acme Corp' } });
    fireEvent.click(screen.getByRole('button', { name: 'Crear organización' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/No se pudo crear la organización/);
    expect(assign).not.toHaveBeenCalled();
  });

  it('reuses the same idempotency key when a submit is retried on the same form', async () => {
    // First submit fails (e.g. the response was lost); the person edits the
    // slug and submits again from the SAME form instance. Both requests are
    // one onboarding attempt and must carry the same key, so the API returns
    // the organization the attempt created instead of a second one (G-6).
    fetcher
      .mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: 'Failed to create organization' }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, organization: { id: 'org-9', name: 'Acme Corp', slug: 'acme-corp-2' } }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({}) });
    renderForm();
    fireEvent.change(screen.getByTestId('onboarding-name'), { target: { value: 'Acme Corp' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create organization' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/could not be created/i);
    fireEvent.change(screen.getByTestId('onboarding-slug'), { target: { value: 'acme-corp-2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create organization' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/workspace'));
    const creates = fetcher.mock.calls.filter(([url]) => url === '/api/v1/organizations');
    expect(creates).toHaveLength(2);
    const firstKey = JSON.parse(creates[0][1].body).idempotencyKey;
    const secondKey = JSON.parse(creates[1][1].body).idempotencyKey;
    expect(firstKey).toBeTruthy();
    expect(secondKey).toBe(firstKey);
  });

  it('mints a fresh idempotency key for a new form instance, so a deliberate second organization stays possible', async () => {
    const keys: string[] = [];
    fetcher.mockImplementation(async (url: string, init?: { body?: string }) => {
      if (url === '/api/v1/organizations') {
        keys.push(JSON.parse(init?.body ?? '{}').idempotencyKey);
        return { ok: true, json: async () => ({ success: true, organization: { id: 'org-9', name: 'Acme Corp', slug: 'acme-corp' } }) };
      }
      return { ok: true, json: async () => ({}) };
    });
    const first = renderForm();
    fireEvent.change(screen.getByTestId('onboarding-name'), { target: { value: 'Acme Corp' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create organization' }));
    await waitFor(() => expect(keys).toHaveLength(1));
    first.unmount();
    renderForm();
    fireEvent.change(screen.getByTestId('onboarding-name'), { target: { value: 'Acme Corp' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create organization' }));
    await waitFor(() => expect(keys).toHaveLength(2));
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBeTruthy();
    expect(keys[1]).not.toBe(keys[0]);
  });
});
