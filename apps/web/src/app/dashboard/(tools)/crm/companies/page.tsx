import type { Metadata } from 'next';
import { createTranslator } from '@/i18n';
import { getRequestLocale } from '@/i18n/server';
import { CompaniesManager } from '@/components/crm/CompaniesManager';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  return { title: createTranslator(await getRequestLocale())('crm.meta.title') };
}

export default function CrmCompaniesPage() {
  return <CompaniesManager />;
}
