import type { Metadata } from 'next';
import { UsageAnalytics } from '@/components/analytics/UsageAnalytics';
import { createTranslator } from '@/i18n';
import { getRequestLocale } from '@/i18n/server';
import s from '@/components/connect/connect.module.css';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  const t = createTranslator(await getRequestLocale());
  return { title: t('usage.metaTitle') };
}

/**
 * This page sums only the provider usage ledger (org_usage_report: chat, agents,
 * drafts, transcription, images). Media generation jobs and tool/integration calls
 * are recorded in their own ledgers and surfaces, not in these totals, so the page
 * says so up front instead of letting an empty total read as "nothing used".
 * (Corrected 2026-12-15: chat IS metered via record_chat_usage — the previous
 * "not tracked yet" copy predated the chat usage meter and understated coverage.)
 */
export default async function AnalyticsPage() {
  const t = createTranslator(await getRequestLocale());
  return <UsageAnalytics intro={
    <section className={s.coverage} aria-labelledby="coverage-h" data-testid="analytics-partial">
      <h2 id="coverage-h"><span className={`${s.badge} ${s.idle}`}>{t('usage.partly')}</span> {t('usage.counts')}</h2>
      <div className={s.coverageGrid}>
        <div data-coverage="recorded"><h3>{t('usage.recorded')}</h3>
          <p>{t('usage.recordedBody')}</p></div>
        <div data-coverage="untracked"><h3>{t('usage.untracked')}</h3>
          <ul><li>{t('usage.untracked.media')}</li><li>{t('usage.untracked.mcp')}</li></ul>
          <p>{t('usage.untrackedNote')}</p></div>
      </div>
    </section>} />;
}
