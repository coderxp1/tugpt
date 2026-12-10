'use client';

/**
 * CompaniesManager — the CRM company list, with create.
 *
 * Unlike contacts, a company exists because someone in the
 * organization says it does, so this screen is its birthplace:
 * POST /api/v1/crm/companies (owner/admin by RLS; a member's attempt
 * comes back 403 and the server's sentence is shown). Search is
 * server-side via ?q= over name and email.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useT } from '@/i18n/provider';
import { apiErrorText } from '@/lib/draft-api/error-text';
import { sendJson, type CrmCompany } from './api';
import s from './crm.module.css';

export function CompaniesManager() {
  const t = useT();
  const [companies, setCompanies] = useState<CrmCompany[]>([]);
  const [query, setQuery] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [notes, setNotes] = useState('');

  const load = useCallback(
    async (q: string) => {
      try {
        const url = q.trim()
          ? `/api/v1/crm/companies?q=${encodeURIComponent(q.trim())}`
          : '/api/v1/crm/companies';
        const res = await fetch(url);
        const body = await res.json();
        if (!res.ok) {
          setLoadError(apiErrorText(t, body) || t('crm.loadError'));
          return;
        }
        setCompanies(body.companies as CrmCompany[]);
        setLoadError(null);
      } catch {
        setLoadError(t('crm.loadError'));
      } finally {
        setLoading(false);
      }
    },
    [t]
  );

  useEffect(() => {
    void load('');
  }, [load]);

  function onSearch(value: string) {
    setQuery(value);
    if (debounce.current) clearTimeout(debounce.current);
    debounce.current = setTimeout(() => void load(value), 300);
  }

  async function create() {
    if (!name.trim()) return;
    const { ok, body } = await sendJson('POST', '/api/v1/crm/companies', {
      name: name.trim(),
      email: email.trim() ? email.trim() : null,
      notes: notes.trim() ? notes.trim() : null,
    });
    if (!ok) {
      setActionError(apiErrorText(t, body) || t('crm.loadError'));
      return;
    }
    setActionError(null);
    setName('');
    setEmail('');
    setNotes('');
    await load(query);
  }

  return (
    <>
      <section className={s.panel}>
        <h2>{t('crm.companies.title')}</h2>
        <div className={s.searchRow}>
          <label>
            {t('crm.search')}
            <input
              type="search"
              value={query}
              onChange={(e) => onSearch(e.target.value)}
              placeholder={t('crm.search.companiesPlaceholder')}
            />
          </label>
        </div>
        {loadError ? (
          <p className={s.alert} role="alert">
            {loadError}
          </p>
        ) : loading ? (
          <p>{t('org.loading')}</p>
        ) : companies.length === 0 ? (
          <p>{query.trim() ? t('crm.companies.emptySearch') : t('crm.companies.empty')}</p>
        ) : (
          <ul className={s.list}>
            {companies.map((company) => (
              <li key={company.id}>
                <Link
                  className={s.rowLink}
                  href={`/dashboard/crm/companies/${company.id}`}
                  prefetch={false}
                >
                  {company.name}
                </Link>
                <div className={s.meta}>{company.email ?? ''}</div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className={s.panel}>
        <h2>{t('crm.company.new')}</h2>
        {actionError ? (
          <p className={s.alert} role="alert">
            {actionError}
          </p>
        ) : null}
        <label>
          {t('crm.company.name')}
          <input value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          {t('crm.company.email')}
          <input value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          {t('crm.company.notes')}
          <textarea value={notes} onChange={(e) => setNotes(e.target.value)} />
        </label>
        <button type="button" className={s.btn} disabled={!name.trim()} onClick={() => void create()}>
          {t('crm.create')}
        </button>
      </section>
    </>
  );
}
