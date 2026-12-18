import type { Metadata } from 'next';
import { createTranslator } from '@/i18n';
import { getRequestLocale } from '@/i18n/server';
import { getSessionContext } from '@/lib/tenant/server';
import { getWhatsAppSuiteState } from '@/lib/whatsapp-suite/gateway.server';
import { WhatsAppSuite } from '@/components/whatsapp/WhatsAppSuite';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  return { title: createTranslator(await getRequestLocale())('wa.meta.title') };
}

/**
 * The WhatsApp Business Suite.
 *
 * The state comes from the provider-adapter boundary
 * (lib/whatsapp-suite): no real gateway is configured yet, so outside
 * the labelled local development preview this page shows the honest
 * in-development state — no accounts, nothing connected, nothing that
 * can send. WhatsApp only becomes a connectable integration when a
 * real gateway connection is verified live.
 */
export default async function WhatsAppPage() {
  const [session, state] = await Promise.all([getSessionContext(), getWhatsAppSuiteState()]);
  return <WhatsAppSuite state={state} role={session?.tenant?.role ?? null} />;
}
