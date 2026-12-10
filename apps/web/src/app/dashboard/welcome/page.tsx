import type { Metadata } from 'next';
import { createTranslator } from '@/i18n';
import { getRequestLocale } from '@/i18n/server';
import { CreateOrganizationForm } from '@/components/onboarding/CreateOrganizationForm';
import s from '@/components/connect/connect.module.css';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  return { title: createTranslator(await getRequestLocale())('onboarding.meta.title') };
}

/**
 * /dashboard/welcome — create an organization (F-4).
 *
 * The first-run surface for a signed-in person with no organization, and the
 * "create another organization" target from Settings. Tenant-less sessions
 * are redirected here by the dashboard hub and the (tools) layout instead of
 * being dead-ended; this page sits outside the (tools) shell on purpose —
 * there is no active organization to frame it with yet. The parent dashboard
 * layout has already refused anyone who is signed out.
 */
export default async function WelcomePage() {
  const t = createTranslator(await getRequestLocale());
  return (
    <div className={s.page}>
      <header className={s.head}>
        <p className={s.eyebrow}>{t('onboarding.eyebrow')}</p>
        <h1>{t('onboarding.title')}</h1>
        <p>{t('onboarding.lead')}</p>
      </header>
      <section className={s.card}>
        <CreateOrganizationForm />
      </section>
    </div>
  );
}
