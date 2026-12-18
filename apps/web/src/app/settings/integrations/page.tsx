/**
 * Held integration entry point: no provider/vault/status reads or OAuth actions.
 *
 * Exception: the Connect OAuth callbacks redirect here with
 * ?google|microsoft=connected|revoked|error&reason=…. Those returns are
 * forwarded to /dashboard/connect, where status is read fresh. Only
 * whitelisted values are forwarded (oauthReturnQuery).
 */
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { createTranslator } from '@/i18n';
import { getRequestLocale } from '@/i18n/server';
import { oauthReturnQuery } from '@/lib/connect-ui/contract';

type Search = Promise<Record<string, string | string[] | undefined>>;

export default async function IntegrationsPage({ searchParams }: { searchParams: Search }) {
  const forward = oauthReturnQuery(await searchParams);
  if (forward) redirect(`/dashboard/connect${forward}`);
  const t = createTranslator(await getRequestLocale());
  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-6 px-6 py-10">
      <h1 className="font-display text-2xl font-semibold text-ink">{t('integrations.title')}</h1>
      <section className="flex flex-col gap-4 rounded-card border border-line-card p-6">
        <h2 className="font-display text-lg font-medium text-ink">{t('hub.state.held')}</h2>
        <p className="text-secondary">{t('integrations.reconciliationHold')}</p>
        <p>
          <Link href="/dashboard/connect" className="font-medium text-ink underline">
            {t('chat.openConnect')}
          </Link>
        </p>
      </section>
    </div>
  );
}
