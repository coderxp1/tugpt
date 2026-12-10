'use client';

/**
 * ContactsManager — the CRM contact list.
 *
 * Contacts are born from the ingest path (a customer messages the
 * business), never created here — the API deliberately has no POST
 * for contacts, and the screen says so instead of offering a create
 * form that could not work. Search is server-side: the input drives
 * ?q= on GET /api/v1/crm/contacts, the same ilike semantics the
 * crm.search_contacts agent tool uses. Rows link to the detail
 * screen, where email, notes and the company link are edited.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useT } from '@/i18n/provider';
import { apiErrorText } from '@/lib/draft-api/error-text';
import { contactLabel, type CrmContact } from './api';
import s from './crm.module.css';

export function ContactsManager() {
  const t = useT();
  const [contacts, setContacts] = useState<CrmContact[]>([]);
  const [query, setQuery] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(
    async (q: string) => {
      try {
        const url = q.trim()
          ? `/api/v1/crm/contacts?q=${encodeURIComponent(q.trim())}`
          : '/api/v1/crm/contacts';
        const res = await fetch(url);
        const body = await res.json();
        if (!res.ok) {
          setLoadError(apiErrorText(t, body) || t('crm.loadError'));
          return;
        }
        setContacts(body.contacts as CrmContact[]);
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

  return (
    <section className={s.panel}>
      <h2>{t('crm.contacts.title')}</h2>
      <p className={s.lead}>{t('crm.contacts.ingestNote')}</p>
      <div className={s.searchRow}>
        <label>
          {t('crm.search')}
          <input
            type="search"
            value={query}
            onChange={(e) => onSearch(e.target.value)}
            placeholder={t('crm.search.contactsPlaceholder')}
          />
        </label>
      </div>
      {loadError ? (
        <p className={s.alert} role="alert">
          {loadError}
        </p>
      ) : loading ? (
        <p>{t('org.loading')}</p>
      ) : contacts.length === 0 ? (
        <p>{query.trim() ? t('crm.contacts.emptySearch') : t('crm.contacts.empty')}</p>
      ) : (
        <ul className={s.list}>
          {contacts.map((contact) => (
            <li key={contact.id}>
              <Link className={s.rowLink} href={`/dashboard/crm/contacts/${contact.id}`} prefetch={false}>
                {contactLabel(contact)}
              </Link>
              <div className={s.meta}>
                {contact.phone}
                {contact.email ? ` · ${contact.email}` : ''}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
