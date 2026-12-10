import type { Metadata } from 'next';
import { createTranslator } from '@/i18n';
import { getRequestLocale } from '@/i18n/server';
import { ContactDetail } from '@/components/crm/ContactDetail';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  return { title: createTranslator(await getRequestLocale())('crm.meta.title') };
}

export default async function CrmContactPage({
  params,
}: {
  params: Promise<{ contactId: string }>;
}) {
  const { contactId } = await params;
  return <ContactDetail contactId={contactId} />;
}
