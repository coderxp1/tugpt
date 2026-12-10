'use client';

import { useState } from 'react';
import { useT } from '@/i18n/provider';
import c from '@/components/connect/connect.module.css';
import s from './onboarding.module.css';

/** The API's slug rule (POST /api/v1/organizations): the form enforces the same shape client-side. */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

/** Derive the editable slug suggestion from the organization name. */
export function slugify(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // strip combining diacritics after NFKD
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/g, '');
}

type FieldError = 'name' | 'slugFormat' | 'slugTaken' | null;

/**
 * Create-organization form (F-4). Posts to the existing
 * POST /api/v1/organizations, then selects the new organization through the
 * existing POST /api/v1/organizations/active and full-navigates to the
 * Workspace — the same full-navigation tenant switch the organization
 * switcher performs, so no tenant-bound state survives into the new org.
 * Errors map from the API's `code` field: SLUG_TAKEN and VALIDATION get
 * specific copy; anything else is the generic failure.
 */
export function CreateOrganizationForm() {
  const t = useT();
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [error, setError] = useState<FieldError | 'generic'>(null);
  const [busy, setBusy] = useState(false);

  function onName(value: string) {
    setName(value);
    if (!slugTouched) setSlug(slugify(value));
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 120) { setError('name'); return; }
    if (!SLUG_PATTERN.test(slug)) { setError('slugFormat'); return; }
    setError(null);
    setBusy(true);
    try {
      const res = await fetch('/api/v1/organizations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-tugpt-csrf': '1' },
        body: JSON.stringify({ name: trimmed, slug }),
      });
      const body = (await res.json().catch(() => null)) as { code?: string; organization?: { id?: string } } | null;
      if (!res.ok) {
        if (body?.code === 'SLUG_TAKEN') { setError('slugTaken'); return; }
        if (body?.code === 'VALIDATION') { setError(SLUG_PATTERN.test(slug) ? 'name' : 'slugFormat'); return; }
        setError('generic');
        return;
      }
      const organizationId = body?.organization?.id;
      if (!organizationId) { setError('generic'); return; }
      const active = await fetch('/api/v1/organizations/active', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-tugpt-csrf': '1' },
        body: JSON.stringify({ organizationId }),
      });
      if (!active.ok) { setError('generic'); return; }
      window.location.assign('/workspace');
    } catch {
      setError('generic');
    } finally {
      setBusy(false);
    }
  }

  const errorText = error === 'name' ? t('onboarding.error.name')
    : error === 'slugFormat' ? t('onboarding.error.slugFormat')
    : error === 'slugTaken' ? t('onboarding.error.slugTaken')
    : error === 'generic' ? t('onboarding.error.generic')
    : null;

  return (
    <form className={s.form} onSubmit={onSubmit} noValidate>
      <label>
        {t('onboarding.name')}
        <input
          data-testid="onboarding-name"
          value={name}
          onChange={(e) => onName(e.target.value)}
          placeholder={t('onboarding.namePlaceholder')}
          maxLength={120}
          autoComplete="organization"
          aria-invalid={error === 'name'}
          disabled={busy}
        />
      </label>
      <label>
        {t('onboarding.slug')}
        <input
          data-testid="onboarding-slug"
          value={slug}
          onChange={(e) => { setSlugTouched(true); setSlug(e.target.value); }}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={error === 'slugFormat' || error === 'slugTaken'}
          aria-describedby="onboarding-slug-hint"
          disabled={busy}
        />
      </label>
      <p className={s.hint} id="onboarding-slug-hint">{t('onboarding.slugHint')}</p>
      {errorText && (
        <p className={error === 'generic' ? c.error : s.fieldError} role="alert">{errorText}</p>
      )}
      <div>
        <button type="submit" className={c.primary} disabled={busy}>
          {t(busy ? 'onboarding.creating' : 'onboarding.create')}
        </button>
      </div>
    </form>
  );
}
