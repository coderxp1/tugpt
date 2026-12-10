import Link from 'next/link';
import { createTranslator } from '@/i18n';
import { getRequestLocale } from '@/i18n/server';
import type { CrmAccess } from '@/lib/crm-api/access';
import s from './crm.module.css';

/**
 * The CRM section's honest not-enabled state. Rendered by the section
 * layout whenever the first-party availability gate (lib/crm-api/
 * access.ts) is not 'enabled': no CRM data is fetched or shown, and
 * the copy says which of the two real reasons applies — the platform
 * has not enabled CRM yet, or this organization has not been granted
 * access — instead of dressing either up as an empty CRM.
 */
export async function CrmNotEnabled({ access }: { access: Exclude<CrmAccess, 'enabled'> }) {
  const t = createTranslator(await getRequestLocale());
  const title =
    access === 'unavailable'
      ? t('crm.off.unavailableTitle')
      : access === 'not_granted'
        ? t('crm.off.notGrantedTitle')
        : t('crm.off.unknownTitle');
  const body =
    access === 'unavailable'
      ? t('crm.off.unavailableBody')
      : access === 'not_granted'
        ? t('crm.off.notGrantedBody')
        : t('crm.off.unknownBody');
  return (
    <div className={s.wrap}>
      <h1>{t('crm.title')}</h1>
      <section className={s.panel}>
        <h2>{title}</h2>
        <p>{body}</p>
        <p>
          <Link href="/workspace" prefetch={false}>
            {t('crm.openWorkspace')}
          </Link>
        </p>
      </section>
    </div>
  );
}
