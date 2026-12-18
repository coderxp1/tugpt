'use client';

/**
 * ContactDetail — one CRM contact: identity, edit, activity, deals.
 *
 * Notes are shown and edited here in full: the minimization rule
 * binds the agent tools, not the human surface. Phone is shown but
 * never editable — it is the contact's identity and the API refuses
 * the change. Writes go through PATCH /api/v1/crm/contacts/:id; when
 * the server refuses (a member's write comes back 403 from RLS), its
 * sentence is shown as-is. The activity timeline is the append-only
 * log; the only kind a person can add here is a note, which is all
 * the API accepts.
 */

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useT } from '@/i18n/provider';
import { apiErrorText } from '@/lib/draft-api/error-text';
import {
  contactLabel,
  formatMoney,
  readSubList,
  sendJson,
  STAGE_KEYS,
  type DealStage,
  type CrmActivity,
  type CrmCompany,
  type CrmContact,
  type CrmDeal,
  type SubListResult,
} from './api';
import { ActivityTimeline } from './ActivityTimeline';
import { ResearchPanel } from './ResearchPanel';
import s from './crm.module.css';

type ContactLoadResult =
  | { kind: 'not-found' }
  | { kind: 'error'; message: string }
  | {
      kind: 'ok';
      contact: CrmContact;
      companies: SubListResult<CrmCompany>;
      activities: SubListResult<CrmActivity>;
      deals: SubListResult<CrmDeal>;
    };

export function ContactDetail({ contactId }: { contactId: string }) {
  const t = useT();
  const locale = t.locale;
  const [contact, setContact] = useState<CrmContact | null>(null);
  const [companies, setCompanies] = useState<CrmCompany[]>([]);
  const [activities, setActivities] = useState<CrmActivity[]>([]);
  const [deals, setDeals] = useState<CrmDeal[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [companiesError, setCompaniesError] = useState(false);
  const [activitiesError, setActivitiesError] = useState(false);
  const [dealsError, setDealsError] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [notes, setNotes] = useState('');
  const [companyId, setCompanyId] = useState('');
  const [noteBody, setNoteBody] = useState('');

  // The request itself is state-free: it fetches and reports the
  // outcome as a value. Callers apply that value to state, which
  // keeps the effect below free of synchronous setState — the load
  // it runs applies results only from the fetch continuation, and
  // drops them if the effect has been cleaned up in the meantime.
  // Each sub-list arrives as a SubListResult: a not-ok response
  // leaves the corresponding state untouched, exactly as before,
  // and an ok response with an unparseable body does the same but
  // also flags that section as failed, so the contact itself —
  // which loaded fine — stays on screen with the error shown inside
  // the affected section rather than replacing the whole screen.
  const requestContact = useCallback(async (): Promise<ContactLoadResult> => {
    try {
      const [contactRes, companiesRes, activitiesRes, dealsRes] = await Promise.all([
        fetch(`/api/v1/crm/contacts/${contactId}`),
        fetch('/api/v1/crm/companies'),
        fetch(`/api/v1/crm/contacts/${contactId}/activities`),
        fetch(`/api/v1/crm/deals?contactId=${contactId}`),
      ]);
      if (contactRes.status === 404) {
        return { kind: 'not-found' };
      }
      const contactBody = await contactRes.json();
      if (!contactRes.ok) {
        return {
          kind: 'error',
          message: apiErrorText(t, contactBody) || t('crm.loadError'),
        };
      }
      const companies = await readSubList(
        companiesRes,
        (body) => (body as { companies: CrmCompany[] }).companies
      );
      const activities = await readSubList(
        activitiesRes,
        (body) => (body as { activities: CrmActivity[] }).activities
      );
      const deals = await readSubList(dealsRes, (body) => (body as { deals: CrmDeal[] }).deals);
      return {
        kind: 'ok',
        contact: contactBody.contact as CrmContact,
        companies,
        activities,
        deals,
      };
    } catch {
      return { kind: 'error', message: t('crm.loadError') };
    }
  }, [contactId, t]);

  const applyContactLoad = (result: ContactLoadResult) => {
    if (result.kind === 'not-found') {
      setNotFound(true);
      return;
    }
    if (result.kind === 'error') {
      setLoadError(result.message);
      return;
    }
    setContact(result.contact);
    if (result.companies.status === 'loaded') setCompanies(result.companies.rows);
    setCompaniesError(result.companies.status === 'malformed');
    if (result.activities.status === 'loaded') setActivities(result.activities.rows);
    setActivitiesError(result.activities.status === 'malformed');
    if (result.deals.status === 'loaded') setDeals(result.deals.rows);
    setDealsError(result.deals.status === 'malformed');
    setLoadError(null);
  };

  const load = useCallback(async () => {
    applyContactLoad(await requestContact());
  }, [requestContact]);

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      const result = await requestContact();
      if (!cancelled) applyContactLoad(result);
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [requestContact]);

  function startEdit() {
    if (!contact) return;
    setName(contact.display_name ?? '');
    setEmail(contact.email ?? '');
    setNotes(contact.notes ?? '');
    setCompanyId(contact.company_id ?? '');
    setActionError(null);
    setEditing(true);
  }

  async function save() {
    const { ok, body } = await sendJson('PATCH', `/api/v1/crm/contacts/${contactId}`, {
      display_name: name.trim() ? name.trim() : null,
      email: email.trim() ? email.trim() : null,
      notes: notes.trim() ? notes.trim() : null,
      companyId: companyId ? companyId : null,
    });
    if (!ok) {
      setActionError(apiErrorText(t, body) || t('crm.loadError'));
      return;
    }
    setEditing(false);
    await load();
  }

  async function addNote() {
    if (!noteBody.trim()) return;
    const { ok, body } = await sendJson('POST', `/api/v1/crm/contacts/${contactId}/activities`, {
      body: noteBody.trim(),
    });
    if (!ok) {
      setActionError(apiErrorText(t, body) || t('crm.loadError'));
      return;
    }
    setNoteBody('');
    await load();
  }

  if (notFound) {
    return (
      <section className={s.panel}>
        <p>{t('crm.contact.notFound')}</p>
        <p>
          <Link href="/dashboard/crm/contacts" prefetch={false}>
            {t('crm.back.contacts')}
          </Link>
        </p>
      </section>
    );
  }
  if (!contact) {
    return (
      <section className={s.panel}>
        {loadError ? (
          <p className={s.alert} role="alert">
            {loadError}
          </p>
        ) : (
          <p>{t('org.loading')}</p>
        )}
      </section>
    );
  }

  const company = companies.find((c) => c.id === contact.company_id) ?? null;

  return (
    <>
      <section className={s.panel}>
        <p>
          <Link href="/dashboard/crm/contacts" prefetch={false}>
            ← {t('crm.back.contacts')}
          </Link>
        </p>
        <h2>{contactLabel(contact)}</h2>
        {actionError ? (
          <p className={s.alert} role="alert">
            {actionError}
          </p>
        ) : null}
        {companiesError ? (
          <p className={s.alert} role="alert">
            {t('crm.loadError')}
          </p>
        ) : null}
        {editing ? (
          <>
            <label>
              {t('crm.contact.name')}
              <input value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            <label>
              {t('crm.contact.email')}
              <input value={email} onChange={(e) => setEmail(e.target.value)} />
            </label>
            <label>
              {t('crm.contact.company')}
              <select value={companyId} onChange={(e) => setCompanyId(e.target.value)}>
                <option value="">{t('crm.contact.noCompany')}</option>
                {companies.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('crm.contact.notes')}
              <textarea value={notes} onChange={(e) => setNotes(e.target.value)} />
            </label>
            <button type="button" className={s.btn} onClick={() => void save()}>
              {t('crm.save')}
            </button>{' '}
            <button type="button" className={s.btnSecondary} onClick={() => setEditing(false)}>
              {t('crm.cancel')}
            </button>
          </>
        ) : (
          <>
            <dl>
              <dt>{t('crm.contact.phone')}</dt>
              <dd>{contact.phone}</dd>
              <dt>{t('crm.contact.email')}</dt>
              <dd>{contact.email ?? '—'}</dd>
              <dt>{t('crm.contact.company')}</dt>
              <dd>
                {company ? (
                  <Link href={`/dashboard/crm/companies/${company.id}`} prefetch={false}>
                    {company.name}
                  </Link>
                ) : (
                  t('crm.contact.noCompany')
                )}
              </dd>
              <dt>{t('crm.contact.notes')}</dt>
              <dd className={s.notes}>{contact.notes ?? '—'}</dd>
            </dl>
            <button type="button" className={s.btn} onClick={startEdit}>
              {t('crm.edit')}
            </button>
          </>
        )}
      </section>

      <section className={s.panel}>
        <h2>{t('crm.contact.deals')}</h2>
        {dealsError ? (
          <p className={s.alert} role="alert">
            {t('crm.loadError')}
          </p>
        ) : null}
        {deals.length === 0 ? (
          dealsError ? null : <p>{t('crm.deals.empty')}</p>
        ) : (
          <ul className={s.list}>
            {deals.map((deal) => (
              <li key={deal.id}>
                <Link className={s.rowLink} href="/dashboard/crm/pipeline" prefetch={false}>
                  {deal.title}
                </Link>
                <div className={s.meta}>
                  {t(STAGE_KEYS[deal.stage as DealStage])}{' '}
                  {deal.amount_cents !== null
                    ? `· ${formatMoney(deal.amount_cents, deal.currency, locale)}`
                    : ''}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className={s.panel}>
        <h2>{t('crm.activities.title')}</h2>
        {activitiesError ? (
          <p className={s.alert} role="alert">
            {t('crm.loadError')}
          </p>
        ) : null}
        {activitiesError && activities.length === 0 ? null : (
          <ActivityTimeline activities={activities} locale={locale} />
        )}
        <label>
          {t('crm.activities.addNote')}
          <textarea
            value={noteBody}
            onChange={(e) => setNoteBody(e.target.value)}
            placeholder={t('crm.activities.notePlaceholder')}
          />
        </label>
        <button
          type="button"
          className={s.btn}
          disabled={!noteBody.trim()}
          onClick={() => void addNote()}
        >
          {t('crm.activities.add')}
        </button>
      </section>

      <ResearchPanel />
    </>
  );
}
