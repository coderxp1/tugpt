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

  // The request itself is state-free: it fetches and reports the
  // outcome as a value. Callers apply that value to state, which
  // keeps the effect below free of synchronous setState — the load
  // it runs applies results only from the fetch continuation, and
  // drops them if the effect has been cleaned up in the meantime.
  const requestContacts = useCallback(
    async (q: string): Promise<{ contacts: CrmContact[] } | { error: string }> => {
      try {
        const url = q.trim()
          ? `/api/v1/crm/contacts?q=${encodeURIComponent(q.trim())}`
          : '/api/v1/crm/contacts';
        const res = await fetch(url);
        const body = await res.json();
        if (!res.ok) {
          return { error: apiErrorText(t, body) || t('crm.loadError') };
        }
        return { contacts: body.contacts as CrmContact[] };
      } catch {
        return { error: t('crm.loadError') };
      }
    },
    [t]
  );

  const applyContactsLoad = (result: { contacts: CrmContact[] } | { error: string }) => {
    if ('error' in result) {
      setLoadError(result.error);
    } else {
      setContacts(result.contacts);
      setLoadError(null);
    }
    setLoading(false);
  };

  const load = useCallback(
    async (q: string) => {
      applyContactsLoad(await requestContacts(q));
    },
    [requestContacts]
  );

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      const result = await requestContacts('');
      if (!cancelled) applyContactsLoad(result);
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [requestContacts]);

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
