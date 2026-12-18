'use client';

import { useT } from '@/i18n/provider';
import s from '@/components/connect/connect.module.css';
import w from './whatsapp.module.css';

/**
 * WhatsApp usage and conversation analytics.
 *
 * Honest empty state only: there is no live WhatsApp usage yet, so
 * this shows NO figures at all — invented statistics would be a lie
 * the first customer could not tell apart from real accounting. When
 * real conversations exist, this panel reads TuGPT's existing usage
 * record (per organization, per number), never a parallel counter.
 */
export function WhatsAppAnalytics() {
  const t = useT();
  return (
    <section aria-labelledby="wa-analytics-h" data-testid="wa-analytics">
      <h2 id="wa-analytics-h" className={w.sectionTitle} style={{ margin: '0 0 10px' }}>
        {t('wa.analytics.title')}
      </h2>
      <p className={s.emptyUsage} data-testid="wa-analytics-empty">{t('wa.analytics.empty')}</p>
      <p className={s.muted} style={{ marginTop: 10 }}>{t('wa.analytics.note')}</p>
    </section>
  );
}
