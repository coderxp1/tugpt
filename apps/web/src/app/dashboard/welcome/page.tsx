import type { Metadata } from 'next';
import { createTranslator } from '@/i18n';
import { getRequestLocale } from '@/i18n/server';
import { TuGPTMark } from '@/components/hub/glyphs';
import { CreateOrganizationForm } from '@/components/onboarding/CreateOrganizationForm';
import s from '@/components/onboarding/onboarding.module.css';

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
 *
 * Presentation (paul, 2026-12-09): a branded welcome card — TuGPT mark and
 * wordmark, one clear form — not a bare administration form.
 */
export default async function WelcomePage() {
  const t = createTranslator(await getRequestLocale());
  return (
    <div className={s.wrap}>
      <p className={s.brand}><TuGPTMark size={34} /><span className={s.word}>tugpt</span></p>
      <section className={s.card}>
        <p className={s.eyebrow}>{t('onboarding.eyebrow')}</p>
        <h1 className={s.title}>{t('onboarding.title')}</h1>
        <p className={s.lead}>{t('onboarding.lead')}</p>
        <CreateOrganizationForm />
      </section>
    </div>
  );
}
