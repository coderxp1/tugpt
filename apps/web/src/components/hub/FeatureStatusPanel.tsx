'use client';

import Link from 'next/link';
import { stateLabel, type FeatureState, type FeatureStatus } from '@/lib/hub/features';
import { useT } from '@/i18n/provider';
import s from '@/components/connect/connect.module.css';

const TONE: Record<FeatureState, string> = { available: s.ok, partial: s.idle, setup_required: s.idle, disabled: s.off, under_review: s.off, not_implemented: s.off, unknown: s.off };

/**
 * What this organization can use now — the full feature-availability
 * inventory. It lives here in Settings, NOT on the Dashboard business
 * overview (ChatGPT tenth-update review, 2026-12-16); the overview links
 * here and this panel links back. Read from the real gates; nothing here
 * can be toggled.
 */
export function FeatureStatusPanel({ features }: { features: readonly FeatureStatus[] }) {
  const t = useT();
  return (
    <section className={s.section} aria-labelledby="features-h" id="features">
      <h2 id="features-h">{t('feature.title')}</h2>
      <p className={s.lead}>{t('feature.lead')}</p>
      <div className={s.tableWrap}><table className={`${s.table} ${s.stack}`}>
        <caption className={s.sr}>{t('feature.caption')}</caption>
        <thead><tr><th scope="col">{t('feature.col.feature')}</th><th scope="col">{t('feature.col.status')}</th><th scope="col">{t('feature.col.meaning')}</th></tr></thead>
        <tbody>{features.map((f) => (
          <tr key={f.key} data-feature={f.key} data-state={f.state}>
            <th scope="row">{f.href ? <Link href={f.href} prefetch={false}>{f.name}</Link> : f.name}</th>
            <td data-label={t('feature.col.status')}><span className={`${s.badge} ${TONE[f.state]}`}>{stateLabel(f.state, t)}</span></td>
            <td data-label={t('feature.col.meaning')}>{f.detail}{f.who && <><br /><small>{f.who}</small></>}</td>
          </tr>))}
        </tbody>
      </table></div>
      <p><Link href="/dashboard" prefetch={false}>{t('feature.backToOverview')}</Link></p>
    </section>
  );
}
