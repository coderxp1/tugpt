'use client';

/**
 * PipelineBoard — the sales pipeline as stage columns.
 *
 * One pipeline, fixed stages (lead → qualified → proposal → won /
 * lost). "Leads" and "Opportunities" are VIEWS over those stages —
 * the filter chips narrow the board to the lead stage, or to the
 * qualified+proposal stages — not separate lists or entities, and
 * the screen says so. Column totals are summed per currency from
 * integer cents; amounts in different currencies are never added
 * together. Moving a deal is a stage PATCH; a member's attempt comes
 * back 403 from RLS and the server's sentence is shown.
 */

import { useCallback, useEffect, useState } from 'react';
import { useT } from '@/i18n/provider';
import { apiErrorText } from '@/lib/draft-api/error-text';
import {
  contactLabel,
  DEAL_STAGES,
  DEAL_VIEWS,
  formatMoney,
  readSubList,
  sendJson,
  STAGE_KEYS,
  totalsByCurrency,
  type CrmContact,
  type CrmDeal,
  type DealStage,
  type DealView,
  type SubListResult,
} from './api';
import s from './crm.module.css';

type ViewFilter = 'all' | DealView;

export function PipelineBoard() {
  const t = useT();
  const locale = t.locale;
  const [deals, setDeals] = useState<CrmDeal[]>([]);
  const [contacts, setContacts] = useState<CrmContact[]>([]);
  const [view, setView] = useState<ViewFilter>('all');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [contactsError, setContactsError] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const [title, setTitle] = useState('');
  const [contactId, setContactId] = useState('');
  const [stage, setStage] = useState<DealStage>('lead');
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState('');
  const [expectedClose, setExpectedClose] = useState('');

  // The request itself is state-free: it fetches and reports the
  // outcome as a value. Callers apply that value to state, which
  // keeps the effect below free of synchronous setState — the load
  // it runs applies results only from the fetch continuation, and
  // drops them if the effect has been cleaned up in the meantime.
  // The contacts list arrives as a SubListResult: a not-ok response
  // leaves the contacts state untouched, exactly as before, and an
  // ok response with an unparseable body does the same but also
  // flags the contacts section as failed, so the deals — which
  // loaded fine — stay on the board with the error shown in the
  // section that presents the contacts list.
  const requestPipeline = useCallback(
    async (): Promise<
      { deals: CrmDeal[]; contacts: SubListResult<CrmContact> } | { error: string }
    > => {
      try {
        const [dealsRes, contactsRes] = await Promise.all([
          fetch('/api/v1/crm/deals'),
          fetch('/api/v1/crm/contacts'),
        ]);
        const dealsBody = await dealsRes.json();
        if (!dealsRes.ok) {
          return { error: apiErrorText(t, dealsBody) || t('crm.loadError') };
        }
        const contacts = await readSubList(
          contactsRes,
          (body) => (body as { contacts: CrmContact[] }).contacts
        );
        return { deals: dealsBody.deals as CrmDeal[], contacts };
      } catch {
        return { error: t('crm.loadError') };
      }
    },
    [t]
  );

  const applyPipelineLoad = (
    result: { deals: CrmDeal[]; contacts: SubListResult<CrmContact> } | { error: string }
  ) => {
    if ('error' in result) {
      setLoadError(result.error);
    } else {
      setDeals(result.deals);
      if (result.contacts.status === 'loaded') setContacts(result.contacts.rows);
      setContactsError(result.contacts.status === 'malformed');
      setLoadError(null);
    }
    setLoading(false);
  };

  const load = useCallback(async () => {
    applyPipelineLoad(await requestPipeline());
  }, [requestPipeline]);

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      const result = await requestPipeline();
      if (!cancelled) applyPipelineLoad(result);
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [requestPipeline]);

  const visibleStages: readonly DealStage[] =
    view === 'all' ? DEAL_STAGES : DEAL_VIEWS[view];
  const contactName = (id: string) => {
    const contact = contacts.find((c) => c.id === id);
    return contact ? contactLabel(contact) : '';
  };

  async function moveStage(deal: CrmDeal, next: DealStage) {
    if (next === deal.stage) return;
    const { ok, body } = await sendJson('PATCH', `/api/v1/crm/deals/${deal.id}`, { stage: next });
    if (!ok) {
      setActionError(apiErrorText(t, body) || t('crm.loadError'));
      return;
    }
    setActionError(null);
    await load();
  }

  async function create() {
    if (!title.trim() || !contactId) return;
    const amountCents = amount.trim() ? Math.round(Number(amount) * 100) : null;
    if (amount.trim() && (!Number.isFinite(amountCents) || (amountCents as number) < 0)) {
      setActionError(t('crm.loadError'));
      return;
    }
    const { ok, body } = await sendJson('POST', '/api/v1/crm/deals', {
      contactId,
      title: title.trim(),
      stage,
      amountCents,
      currency: currency.trim() ? currency.trim().toUpperCase() : null,
      expectedCloseOn: expectedClose ? expectedClose : null,
    });
    if (!ok) {
      setActionError(apiErrorText(t, body) || t('crm.loadError'));
      return;
    }
    setActionError(null);
    setTitle('');
    setAmount('');
    setExpectedClose('');
    await load();
  }

  return (
    <>
      <section className={s.panel}>
        <h2>{t('crm.pipeline.title')}</h2>
        <p className={s.lead}>{t('crm.pipeline.explainer')}</p>
        <div className={s.chips} role="group" aria-label={t('crm.pipeline.title')}>
          {(
            [
              ['all', 'crm.view.all'],
              ['leads', 'crm.view.leads'],
              ['opportunities', 'crm.view.opportunities'],
            ] as const
          ).map(([value, key]) => (
            <button
              key={value}
              type="button"
              className={s.chip}
              aria-pressed={view === value}
              onClick={() => setView(value)}
            >
              {t(key)}
            </button>
          ))}
        </div>
        {actionError ? (
          <p className={s.alert} role="alert">
            {actionError}
          </p>
        ) : null}
        {loadError ? (
          <p className={s.alert} role="alert">
            {loadError}
          </p>
        ) : loading ? (
          <p>{t('org.loading')}</p>
        ) : deals.length === 0 ? (
          <p>{t('crm.deals.empty')}</p>
        ) : (
          <div className={s.board}>
            {visibleStages.map((stageKey) => {
              const stageDeals = deals.filter((d) => d.stage === stageKey);
              const totals = totalsByCurrency(stageDeals);
              return (
                <div className={s.column} key={stageKey} data-stage={stageKey}>
                  <h3>{t(STAGE_KEYS[stageKey])}</h3>
                  {totals.map((total) => (
                    <div className={s.meta} key={total.currency ?? 'none'}>
                      {t('crm.deal.total')}: {formatMoney(total.cents, total.currency, locale)}
                    </div>
                  ))}
                  {stageDeals.length === 0 ? (
                    <p className={s.meta}>{t('crm.deals.emptyStage')}</p>
                  ) : (
                    stageDeals.map((deal) => (
                      <div className={s.card} key={deal.id}>
                        <strong>{deal.title}</strong>
                        <span className={s.meta}>{contactName(deal.contact_id)}</span>
                        <span>
                          {deal.amount_cents !== null
                            ? formatMoney(deal.amount_cents, deal.currency, locale)
                            : t('crm.deal.noAmount')}
                        </span>
                        <label>
                          {t('crm.deal.stage')}
                          <select
                            value={deal.stage}
                            onChange={(e) => void moveStage(deal, e.target.value as DealStage)}
                          >
                            {DEAL_STAGES.map((option) => (
                              <option key={option} value={option}>
                                {t(STAGE_KEYS[option])}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                    ))
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className={s.panel}>
        <h2>{t('crm.deal.new')}</h2>
        {contactsError ? (
          <p className={s.alert} role="alert">
            {t('crm.loadError')}
          </p>
        ) : null}
        <label>
          {t('crm.deal.title')}
          <input value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label>
          {t('crm.deal.contact')}
          <select value={contactId} onChange={(e) => setContactId(e.target.value)}>
            <option value="">—</option>
            {contacts.map((contact) => (
              <option key={contact.id} value={contact.id}>
                {contactLabel(contact)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('crm.deal.stage')}
          <select value={stage} onChange={(e) => setStage(e.target.value as DealStage)}>
            {DEAL_STAGES.map((option) => (
              <option key={option} value={option}>
                {t(STAGE_KEYS[option])}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('crm.deal.amount')}
          <input
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            inputMode="decimal"
            placeholder="0.00"
          />
        </label>
        <label>
          {t('crm.deal.expectedClose')}
          <input
            type="date"
            value={expectedClose}
            onChange={(e) => setExpectedClose(e.target.value)}
          />
        </label>
        <label>
          {t('crm.deal.currency')}
          <input
            value={currency}
            onChange={(e) => setCurrency(e.target.value)}
            maxLength={3}
            placeholder="EUR"
          />
        </label>
        <button
          type="button"
          className={s.btn}
          disabled={!title.trim() || !contactId}
          onClick={() => void create()}
        >
          {t('crm.create')}
        </button>
      </section>
    </>
  );
}
