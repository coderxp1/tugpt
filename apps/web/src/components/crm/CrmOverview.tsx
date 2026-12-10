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
  STAGE_KEYS,
  totalsByCurrency,
  type CrmCompany,
  type CrmContact,
  type CrmDeal,
} from './api';
import s from './crm.module.css';

export function CrmOverview() {
  const t = useT();
  const locale = t.locale;
  const [contacts, setContacts] = useState<CrmContact[]>([]);
  const [companies, setCompanies] = useState<CrmCompany[]>([]);
  const [deals, setDeals] = useState<CrmDeal[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    try {
      const [contactsRes, companiesRes, dealsRes] = await Promise.all([
        fetch('/api/v1/crm/contacts'),
        fetch('/api/v1/crm/companies'),
        fetch('/api/v1/crm/deals'),
      ]);
      if (!contactsRes.ok || !companiesRes.ok || !dealsRes.ok) {
        const bad = !contactsRes.ok ? contactsRes : !companiesRes.ok ? companiesRes : dealsRes;
        setLoadError(apiErrorText(t, await bad.json().catch(() => undefined)) || t('crm.loadError'));
        return;
      }
      setContacts((await contactsRes.json()).contacts as CrmContact[]);
      setCompanies((await companiesRes.json()).companies as CrmCompany[]);
      setDeals((await dealsRes.json()).deals as CrmDeal[]);
      setLoadError(null);
    } catch {
      setLoadError(t('crm.loadError'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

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
              <strong>{contacts.length}</strong>
              <Link href="/dashboard/crm/contacts" prefetch={false}>
                {t('crm.overview.contactsLabel')}
              </Link>
            </div>
            <div className={s.stat}>
              <strong>{companies.length}</strong>
              <Link href="/dashboard/crm/companies" prefetch={false}>
                {t('crm.overview.companiesLabel')}
              </Link>
            </div>
            <div className={s.stat}>
              <strong>{openDeals.length}</strong>
              <Link href="/dashboard/crm/pipeline" prefetch={false}>
                {t('crm.overview.dealsLabel')}
              </Link>
            </div>
          </div>
        )}
      </section>

      {!loading && !loadError ? (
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
