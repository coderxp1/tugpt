/**
 * The CRM section's frame — and its availability gate.
 *
 * Every page under /dashboard/crm renders inside this layout, so the
 * first-party gate lives here and nowhere else: loadCrmAccess reads
 * the tugpt_crm capability rows for the active organization (the same
 * registry state that enables the crm.* agent tools). Until the
 * provider is made available AND the organization is granted access,
 * the section renders the honest not-enabled state and no CRM page —
 * and therefore no CRM data fetch — is ever reached. Enabling one
 * isolated staging organization later is the availability flip plus
 * set_crm_agent_access; no code change here.
 */

import { createTranslator } from '@/i18n';
import { getRequestLocale } from '@/i18n/server';
import { getSessionContext } from '@/lib/tenant/server';
import { loadCrmAccess } from '@/lib/crm-api/access.server';
import { CrmNotEnabled } from '@/components/crm/CrmNotEnabled';
import { CrmTabs } from '@/components/crm/CrmTabs';
import s from '@/components/crm/crm.module.css';

export const dynamic = 'force-dynamic';

export default async function CrmLayout({ children }: { children: React.ReactNode }) {
  const session = await getSessionContext();
  const organizationId = session?.tenant?.organizationId ?? null;
  const access = organizationId ? await loadCrmAccess(organizationId) : 'unknown';

  if (access !== 'enabled') {
    return <CrmNotEnabled access={access} />;
  }

  const t = createTranslator(await getRequestLocale());
  return (
    <div className={s.wrap}>
      <header>
        <h1>{t('crm.title')}</h1>
        <p className={s.lead}>{t('crm.lead')}</p>
      </header>
      <CrmTabs />
      {children}
    </div>
  );
}
