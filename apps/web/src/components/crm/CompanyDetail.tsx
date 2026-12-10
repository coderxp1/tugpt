'use client';

/**
 * CompanyDetail — one CRM company: edit, linked contacts, deals, and
 * the activity rollup.
 *
 * The timeline is the API's rollup (GET .../companies/:id/activities):
 * rows tagged with this company plus the rows on its contacts'
 * timelines, merged and de-duplicated server-side — the activity log
 * is per-contact by design, so a company has no log of its own. The
 * linked contacts and deals are read from the org-scoped list APIs
 * and filtered by company_id here; every list the API returns is
 * already confined to the caller's organization.
 */

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useT } from '@/i18n/provider';
import { apiErrorText } from '@/lib/draft-api/error-text';
import {
  contactLabel,
  formatMoney,
  sendJson,
  STAGE_KEYS,
  type CrmActivity,
  type CrmCompany,
  type CrmContact,
  type CrmDeal,
  type DealStage,
} from './api';
import { ActivityTimeline } from './ActivityTimeline';
import { ResearchPanel } from './ResearchPanel';
import s from './crm.module.css';

export function CompanyDetail({ companyId }: { companyId: string }) {
  const t = useT();
  const locale = t.locale;
  const [company, setCompany] = useState<CrmCompany | null>(null);
  const [contacts, setContacts] = useState<CrmContact[]>([]);
  const [deals, setDeals] = useState<CrmDeal[]>([]);
  const [activities, setActivities] = useState<CrmActivity[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [notes, setNotes] = useState('');

  const load = useCallback(async () => {
    try {
      const [companyRes, contactsRes, dealsRes, activitiesRes] = await Promise.all([
        fetch(`/api/v1/crm/companies/${companyId}`),
        fetch('/api/v1/crm/contacts'),
        fetch('/api/v1/crm/deals'),
        fetch(`/api/v1/crm/companies/${companyId}/activities`),
      ]);
      if (companyRes.status === 404) {
        setNotFound(true);
        return;
      }
      const companyBody = await companyRes.json();
      if (!companyRes.ok) {
        setLoadError(apiErrorText(t, companyBody) || t('crm.loadError'));
        return;
      }
      setCompany(companyBody.company as CrmCompany);
      if (contactsRes.ok) {
        const all = (await contactsRes.json()).contacts as CrmContact[];
        setContacts(all.filter((c) => c.company_id === companyId));
      }
      if (dealsRes.ok) {
        const all = (await dealsRes.json()).deals as CrmDeal[];
        setDeals(all.filter((d) => d.company_id === companyId));
      }
      if (activitiesRes.ok) {
        setActivities((await activitiesRes.json()).activities as CrmActivity[]);
      }
      setLoadError(null);
    } catch {
      setLoadError(t('crm.loadError'));
    }
  }, [companyId, t]);

  useEffect(() => {
    void load();
  }, [load]);

  function startEdit() {
    if (!company) return;
    setName(company.name);
    setEmail(company.email ?? '');
    setNotes(company.notes ?? '');
    setActionError(null);
    setEditing(true);
  }

  async function save() {
    const { ok, body } = await sendJson('PATCH', `/api/v1/crm/companies/${companyId}`, {
      name: name.trim(),
      email: email.trim() ? email.trim() : null,
      notes: notes.trim() ? notes.trim() : null,
    });
    if (!ok) {
      setActionError(apiErrorText(t, body) || t('crm.loadError'));
      return;
    }
    setEditing(false);
    await load();
  }

  if (notFound) {
    return (
      <section className={s.panel}>
        <p>{t('crm.company.notFound')}</p>
        <p>
          <Link href="/dashboard/crm/companies" prefetch={false}>
            {t('crm.back.companies')}
          </Link>
        </p>
      </section>
    );
  }
  if (!company) {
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

  return (
    <>
      <section className={s.panel}>
        <p>
          <Link href="/dashboard/crm/companies" prefetch={false}>
            ← {t('crm.back.companies')}
          </Link>
        </p>
        <h2>{company.name}</h2>
        {actionError ? (
          <p className={s.alert} role="alert">
            {actionError}
          </p>
        ) : null}
        {editing ? (
          <>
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
            <button type="button" className={s.btn} disabled={!name.trim()} onClick={() => void save()}>
              {t('crm.save')}
            </button>{' '}
            <button type="button" className={s.btnSecondary} onClick={() => setEditing(false)}>
              {t('crm.cancel')}
            </button>
          </>
        ) : (
          <>
            <dl>
              <dt>{t('crm.company.email')}</dt>
              <dd>{company.email ?? '—'}</dd>
              <dt>{t('crm.company.notes')}</dt>
              <dd className={s.notes}>{company.notes ?? '—'}</dd>
            </dl>
            <button type="button" className={s.btn} onClick={startEdit}>
              {t('crm.edit')}
            </button>
          </>
        )}
      </section>

      <section className={s.panel}>
        <h2>{t('crm.company.contacts')}</h2>
        {contacts.length === 0 ? (
          <p>{t('crm.company.contactsEmpty')}</p>
        ) : (
          <ul className={s.list}>
            {contacts.map((contact) => (
              <li key={contact.id}>
                <Link
                  className={s.rowLink}
                  href={`/dashboard/crm/contacts/${contact.id}`}
                  prefetch={false}
                >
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

      <section className={s.panel}>
        <h2>{t('crm.company.deals')}</h2>
        {deals.length === 0 ? (
          <p>{t('crm.deals.empty')}</p>
        ) : (
          <ul className={s.list}>
            {deals.map((deal) => (
              <li key={deal.id}>
                <Link className={s.rowLink} href="/dashboard/crm/pipeline" prefetch={false}>
                  {deal.title}
                </Link>
                <div className={s.meta}>
                  {t(STAGE_KEYS[deal.stage as DealStage])}
                  {deal.amount_cents !== null
                    ? ` · ${formatMoney(deal.amount_cents, deal.currency, locale)}`
                    : ''}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className={s.panel}>
        <h2>{t('crm.activities.title')}</h2>
        <ActivityTimeline activities={activities} locale={locale} />
      </section>

      <ResearchPanel />
    </>
  );
}
