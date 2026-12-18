'use client';

import { useState } from 'react';
import { useT } from '@/i18n/provider';
import type { MessageKey } from '@/i18n/types';
import type { WhatsAppAccount, WhatsAppAccountConfig, WhatsAppConfigOptions } from '@/lib/whatsapp-suite/contract';
import s from '@/components/connect/connect.module.css';
import w from './whatsapp.module.css';

const DAY_KEYS: readonly MessageKey[] = [
  'wa.config.day.0', 'wa.config.day.1', 'wa.config.day.2', 'wa.config.day.3',
  'wa.config.day.4', 'wa.config.day.5', 'wa.config.day.6',
];

/**
 * Per-account configuration, organized into clear sections:
 * Account, AI Configuration, Knowledge, Automation and Business Hours.
 * Automatic responses are OFF by default and only the organization can
 * enable them, per account. Human takeover is preserved in Automation.
 */
export function AccountConfig({
  account,
  options,
  onSave,
}: {
  account: WhatsAppAccount;
  options: WhatsAppConfigOptions;
  onSave: (accountId: string, config: WhatsAppAccountConfig) => void;
}) {
  const t = useT();
  const [cfg, setCfg] = useState<WhatsAppAccountConfig>(account.config);
  const [saved, setSaved] = useState(false);
  const set = <K extends keyof WhatsAppAccountConfig>(key: K, value: WhatsAppAccountConfig[K]) => {
    setCfg((c) => ({ ...c, [key]: value }));
    setSaved(false);
  };
  const toggleDay = (day: number, on: boolean) =>
    set('workingDays', on ? [...cfg.workingDays, day].sort((a, b) => a - b) : cfg.workingDays.filter((d) => d !== day));

  return (
    <form
      className={w.configForm}
      data-testid={`wa-config-${account.id}`}
      onSubmit={(e) => {
        e.preventDefault();
        onSave(account.id, cfg);
        setSaved(true);
      }}
    >
      <p className={s.muted}>{t('wa.config.sampleNote')}</p>

      <fieldset className={w.configSection} data-testid="wa-config-section-account">
        <legend>{t('wa.config.section.account')}</legend>
        <dl className={w.accountFacts}>
          <div><dt>{t('wa.config.account.label')}</dt><dd>{account.label}</dd></div>
          <div><dt>{t('wa.config.account.number')}</dt><dd>{account.phoneNumber}</dd></div>
        </dl>
        <label>
          {t('wa.config.language')}
          <select value={cfg.language} onChange={(e) => set('language', e.target.value)}>
            {options.languages.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        </label>
      </fieldset>

      <fieldset className={w.configSection} data-testid="wa-config-section-ai">
        <legend>{t('wa.config.section.ai')}</legend>
        <label>
          {t('wa.config.model')}
          <select value={cfg.modelId} onChange={(e) => set('modelId', e.target.value)}>
            {options.models.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        </label>
        <label>
          {t('wa.config.agent')}
          <select value={cfg.agentId ?? ''} onChange={(e) => set('agentId', e.target.value || null)}>
            <option value="">—</option>
            {options.agents.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        </label>
      </fieldset>

      <fieldset className={w.configSection} data-testid="wa-config-section-knowledge">
        <legend>{t('wa.config.section.knowledge')}</legend>
        <label>
          {t('wa.config.knowledge')}
          <select
            value={cfg.knowledgeIds[0] ?? ''}
            onChange={(e) => set('knowledgeIds', e.target.value ? [e.target.value] : [])}
          >
            <option value="">{t('wa.config.knowledge.none')}</option>
            {options.knowledge.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        </label>
      </fieldset>

      <fieldset className={w.configSection} data-testid="wa-config-section-automation">
        <legend>{t('wa.config.section.automation')}</legend>
        <div className={w.checkRow}>
          <input
            id={`wa-auto-${account.id}`}
            type="checkbox"
            checked={cfg.autoResponses}
            onChange={(e) => set('autoResponses', e.target.checked)}
          />
          <label htmlFor={`wa-auto-${account.id}`}>
            {t('wa.config.auto')}
            <small>{t('wa.config.auto.help')}</small>
          </label>
        </div>
        <div className={w.checkRow}>
          <input
            id={`wa-takeover-${account.id}`}
            type="checkbox"
            checked={cfg.humanTakeover}
            onChange={(e) => set('humanTakeover', e.target.checked)}
          />
          <label htmlFor={`wa-takeover-${account.id}`}>
            {t('wa.config.takeover')}
            <small>{t('wa.config.takeover.help')}</small>
          </label>
        </div>
      </fieldset>

      <fieldset className={w.configSection} data-testid="wa-config-section-hours">
        <legend>{t('wa.config.section.hours')}</legend>
        <div className={w.hoursRow}>
          <label>
            {t('wa.config.hours.from')}
            <input type="time" value={cfg.hoursFrom} onChange={(e) => set('hoursFrom', e.target.value)} />
          </label>
          <label>
            {t('wa.config.hours.to')}
            <input type="time" value={cfg.hoursTo} onChange={(e) => set('hoursTo', e.target.value)} />
          </label>
        </div>
        <label>
          {t('wa.config.timezone')}
          <select value={cfg.timezone} onChange={(e) => set('timezone', e.target.value)} aria-label={t('wa.config.timezone')}>
            {options.timezones.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        </label>
        <small>{t('wa.config.timezone.help')}</small>
        <div>
          <span className={w.fieldLabel} id={`wa-days-${account.id}`}>{t('wa.config.workingDays')}</span>
          <div className={w.daysRow} role="group" aria-labelledby={`wa-days-${account.id}`}>
            {DAY_KEYS.map((key, day) => (
              <span key={key} className={w.dayToggle}>
                <input
                  id={`wa-day-${account.id}-${day}`}
                  type="checkbox"
                  checked={cfg.workingDays.includes(day)}
                  onChange={(e) => toggleDay(day, e.target.checked)}
                />
                <label htmlFor={`wa-day-${account.id}-${day}`}>{t(key)}</label>
              </span>
            ))}
          </div>
          <small>{t('wa.config.workingDays.help')}</small>
        </div>
        <small>{t('wa.config.hours.help')}</small>
      </fieldset>

      <div>
        <button type="submit" className={s.primary}>{t('wa.config.save')}</button>
      </div>
      {saved && <p className={s.okNote} role="status">{t('wa.config.saved')}</p>}
    </form>
  );
}
