import type { Metadata } from 'next';
import { createTranslator } from '@/i18n';
import { getRequestLocale } from '@/i18n/server';
import { PipelineBoard } from '@/components/crm/PipelineBoard';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  return { title: createTranslator(await getRequestLocale())('crm.meta.title') };
}

export default function CrmPipelinePage() {
  return <PipelineBoard />;
}
