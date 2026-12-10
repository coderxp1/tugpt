import type { Metadata } from 'next';
import { createTranslator } from '@/i18n';
import { getRequestLocale } from '@/i18n/server';
import { ContactsManager } from '@/components/crm/ContactsManager';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  return { title: createTranslator(await getRequestLocale())('crm.meta.title') };
}

export default function CrmContactsPage() {
  return <ContactsManager />;
}
