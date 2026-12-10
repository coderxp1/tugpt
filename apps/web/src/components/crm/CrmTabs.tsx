'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useT } from '@/i18n/provider';
import type { MessageKey } from '@/i18n/types';
import s from './crm.module.css';

const TABS: ReadonlyArray<{ href: string; labelKey: MessageKey; exact?: boolean }> = [
  { href: '/dashboard/crm', labelKey: 'crm.tab.overview', exact: true },
  { href: '/dashboard/crm/contacts', labelKey: 'crm.tab.contacts' },
  { href: '/dashboard/crm/companies', labelKey: 'crm.tab.companies' },
  { href: '/dashboard/crm/pipeline', labelKey: 'crm.tab.pipeline' },
];

/** Section navigation inside /dashboard/crm. */
export function CrmTabs() {
  const t = useT();
  const pathname = usePathname();
  return (
    <nav className={s.tabs} aria-label={t('crm.title')}>
      {TABS.map((tab) => {
        const active = tab.exact
          ? pathname === tab.href
          : pathname === tab.href || pathname.startsWith(`${tab.href}/`);
        return (
          <Link key={tab.href} href={tab.href} prefetch={false} aria-current={active ? 'page' : undefined}>
            {t(tab.labelKey)}
          </Link>
        );
      })}
    </nav>
  );
}
