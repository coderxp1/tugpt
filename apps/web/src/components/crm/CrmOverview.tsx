'use client';

/**
 * CrmOverview — the CRM section's front page: counts and the pipeline
 * at a glance, computed from the same org-scoped list APIs the other
 * screens use. Open deals = every stage except won/lost. Totals are
 * per currency, never merged (see totalsByCurrency).
 */

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useT } from '@/i18n/provider';
import { apiErrorText } from '@/lib/draft-api/error-text';
import {
  DEAL_STAGES,
  formatMoney,
  readSubList,
  STAGE_KEYS,
  totalsByCurrency,
  type CrmCompany,
  type CrmContact,
  type CrmDeal,
  type SubListResult,
} from './api';
import s from './crm.module.css';

type OverviewLoadResult =
  | { error: string }
  | {
      contacts: SubListResult<CrmContact>;
      companies: SubListResult<CrmCompany>;
      deals: SubListResult<CrmDeal>;
    };

export function CrmOverview() {
  const t = useT();
  const locale = t.locale;
  const [contacts, setContacts] = useState<CrmContact[]>([]);
  const [companies, setCompanies] = useState<CrmCompany[]>([]);
  const [deals, setDeals] = useState<CrmDeal[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [contactsError, setContactsError] = useState(false);
  const [companiesError, setCompaniesError] = useState(false);
  const [dealsError, setDealsError] = useState(false);
  const [loading, setLoading] = useState(true);

  // The request itself is state-free: it fetches and reports the
  // outcome as a value. Callers apply that value to state, which
  // keeps the effect below free of synchronous setState — the load
  // it runs applies results only from the fetch continuation, and
  // drops them if the effect has been cleaned up in the meantime.
  // A not-ok response fails the whole load, as before. Once every
  // response is ok, each list is parsed on its own as a
  // SubListResult: a body that cannot be parsed flags only its own
  // stat as failed, so one malformed list no longer discards the
  // counts that loaded fine. Only if every list is malformed does
  // the load fail as a whole — there is nothing left to retain.
  const requestOverview = useCallback(async (): Promise<OverviewLoadResult> => {
    try {
      const [contactsRes, companiesRes, dealsRes] = await Promise.all([
        fetch('/api/v1/crm/contacts'),
        fetch('/api/v1/crm/companies'),
        fetch('/api/v1/crm/deals'),
      ]);
      if (!contactsRes.ok || !companiesRes.ok || !dealsRes.ok) {
        const bad = !contactsRes.ok ? contactsRes : !companiesRes.ok ? companiesRes : dealsRes;
        return {
          error: apiErrorText(t, await bad.json().catch(() => undefined)) || t('crm.loadError'),
        };
      }
      const contacts = await readSubList(
        contactsRes,
        (body) => (body as { contacts: CrmContact[] }).contacts
      );
      const companies = await readSubList(
        companiesRes,
        (body) => (body as { companies: CrmCompany[] }).companies
      );
      const deals = await readSubList(dealsRes, (body) => (body as { deals: CrmDeal[] }).deals);
      if (
        contacts.status === 'malformed' &&
        companies.status === 'malformed' &&
        deals.status === 'malformed'
      ) {
        return { error: t('crm.loadError') };
      }
      return { contacts, companies, deals };
    } catch {
      return { error: t('crm.loadError') };
    }
  }, [t]);

  const applyOverviewLoad = (result: OverviewLoadResult) => {
    if ('error' in result) {
      setLoadError(result.error);
    } else {
      if (result.contacts.status === 'loaded') setContacts(result.contacts.rows);
      setContactsError(result.contacts.status === 'malformed');
      if (result.companies.status === 'loaded') setCompanies(result.companies.rows);
      setCompaniesError(result.companies.status === 'malformed');
      if (result.deals.status === 'loaded') setDeals(result.deals.rows);
      setDealsError(result.deals.status === 'malformed');
      setLoadError(null);
    }
    setLoading(false);
  };

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      const result = await requestOverview();
      if (!cancelled) applyOverviewLoad(result);
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [requestOverview]);

  const openDeals = deals.filter((d) => d.stage !== 'won' && d.stage !== 'lost');

  return (
    <>
      <section className={s.panel}>
        {loadError ? (
          <p className={s.alert} role="alert">
            {loadError}
          </p>
        ) : loading ? (
          <p>{t('org.loading')}</p>
        ) : (
          <div className={s.stats}>
            <div className={s.stat}>
              {contactsError ? (
                <p className={s.alert} role="alert">
                  {t('crm.loadError')}
                </p>
              ) : (
                <strong>{contacts.length}</strong>
              )}
              <Link href="/dashboard/crm/contacts" prefetch={false}>
                {t('crm.overview.contactsLabel')}
              </Link>
            </div>
            <div className={s.stat}>
              {companiesError ? (
                <p className={s.alert} role="alert">
                  {t('crm.loadError')}
                </p>
              ) : (
                <strong>{companies.length}</strong>
              )}
              <Link href="/dashboard/crm/companies" prefetch={false}>
                {t('crm.overview.companiesLabel')}
              </Link>
            </div>
            <div className={s.stat}>
              {dealsError ? (
                <p className={s.alert} role="alert">
                  {t('crm.loadError')}
                </p>
              ) : (
                <strong>{openDeals.length}</strong>
              )}
              <Link href="/dashboard/crm/pipeline" prefetch={false}>
                {t('crm.overview.dealsLabel')}
              </Link>
            </div>
          </div>
        )}
      </section>

      {!loading && !loadError && !dealsError ? (
        <section className={s.panel}>
          <h2>{t('crm.overview.pipelineTitle')}</h2>
          <p className={s.lead}>{t('crm.pipeline.explainer')}</p>
          <div className={s.board}>
            {DEAL_STAGES.map((stageKey) => {
              const stageDeals = deals.filter((d) => d.stage === stageKey);
              const totals = totalsByCurrency(stageDeals);
              return (
                <div className={s.column} key={stageKey} data-stage={stageKey}>
                  <h3>{t(STAGE_KEYS[stageKey])}</h3>
                  <div className={s.meta}>{stageDeals.length}</div>
                  {totals.map((total) => (
                    <div key={total.currency ?? 'none'}>
                      {formatMoney(total.cents, total.currency, locale)}
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
        </section>
      ) : null}
    </>
  );
}
