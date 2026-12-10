'use client';

import Link from 'next/link';
import { useT } from '@/i18n/provider';
import s from './crm.module.css';

/**
 * AI-assisted customer research — prepared honestly.
 *
 * There is no dedicated research backend, and this panel does not
 * pretend otherwise: it generates nothing and shows no fabricated
 * results. The one real research path that exists today is the
 * Workspace assistant with the organization's crm.* agent tools
 * (registry-gated, org-bound, read-only), so the panel explains that
 * and links into the Workspace — the existing route, no new chat
 * plumbing. When a dedicated research backend lands, this panel is
 * where its results belong.
 */
export function ResearchPanel() {
  const t = useT();
  return (
    <section className={s.panel} aria-labelledby="crm-research">
      <h2 id="crm-research">{t('crm.research.title')}</h2>
      <p>{t('crm.research.body')}</p>
      <p>
        <Link className={s.btn} href="/workspace" prefetch={false}>
          {t('crm.research.open')}
        </Link>
      </p>
      <p className={s.meta}>{t('crm.research.note')}</p>
    </section>
  );
}
