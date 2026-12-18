'use client';
/**
 * The Dashboard business overview: what is happening in this organization —
 * recent conversations, connected integrations, active agents, usage,
 * recent activity and quick actions (the panels in OverviewPanels, passed
 * in as `extras`), with the Workspace as the front door and anything waiting
 * on a person raised at the top.
 *
 * This surface deliberately does NOT carry the feature-availability
 * inventory. That readiness report lives in Settings as FeatureStatusPanel
 * (/dashboard/settings#features), reached from the link at the foot of this
 * page; this component renders no feature rows of its own. The `statuses`
 * prop is used only for the Workspace front door (is the Workspace ready,
 * and which of its ready sections can be linked), never as an inventory.
 */
import Link from 'next/link';
import { useTransition, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { useT } from '@/i18n/provider';
import type { ProductView } from '@/lib/hub/products';
import { sectionOf, stateLabel, type FeatureStatus } from '@/lib/hub/features';
import s from './control.module.css';
import r from './reference.module.css';

export interface OverviewProps {
  readonly statuses: readonly FeatureStatus[];
  readonly products: readonly ProductView[];
  readonly hasOrganization: boolean;
  /** Server-rendered business panels (conversations, integrations, agents, usage, activity) shown as the body of the overview. */
  readonly extras?: ReactNode;
  readonly organizationName?: string | null;
  readonly firstName?: string | null;
}

export function Overview({ statuses, products, hasOrganization, organizationName = null, firstName = null, extras = null }: OverviewProps) {
  const t = useT();
  const [pending, startTransition] = useTransition();
  const router = useRouter();
  const workspace = statuses.find((f) => f.key === 'chat');
  const workspaceReady = workspace ? sectionOf(workspace.state) === 'ready' : false;
  const waiting = products.filter((p) => p.state === 'attention' && p.href && (!p.featureAccess || p.featureAccess === 'enabled'));

  return <div className={s.cc}>
    <header className={s.head}>
      <div>
        <p className={r.eyebrow}>{t('cc.eyebrow')}{organizationName ? <> · <span data-testid="cc-org">{organizationName}</span></> : null}</p>
        <h1>{firstName ? t('cc.title', { name: firstName }) : t('cc.titleNoName')}</h1>
        <p className={s.lead}>{organizationName ? t('cc.lead', { org: organizationName }) : t('cc.leadNoOrg')}</p>
      </div>
      <div className={s.headActions}>
        <button className={s.ghost} type="button" disabled={pending} onClick={() => startTransition(() => router.refresh())}>{pending ? t('cc.refreshing') : t('cc.refresh')}</button>
        <span className={r.sr} role="status">{pending ? t('cc.refreshingSr') : ''}</span>
      </div>
    </header>

    {!hasOrganization && <p className={s.notice} role="status">{t('cc.noOrg')}</p>}

    {workspace && <section className={s.front} aria-labelledby="cc-workspace" data-testid="cc-workspace" data-state={workspace.state}>
      <div className={s.frontCopy}>
        <h2 id="cc-workspace">{t('shell.section.workspace')}</h2>
        <p>{workspaceReady ? t('cc.workspaceLead') : workspace.detail}</p>
        {!workspaceReady && workspace.who && <p className={s.who}>{workspace.who}</p>}
      </div>
      <div className={s.frontActions}>
        {workspaceReady
          ? <Link href="/workspace" prefetch={false} className={s.cta}>{t('cc.openWorkspace')} <span aria-hidden="true">→</span></Link>
          : <span className={`${s.badge} ${s.off}`}>{workspace.state === 'partial' ? t('cc.partly') : stateLabel(workspace.state, t)}</span>}
        {workspaceReady && <ul className={s.jump} aria-label={t('shell.nav.workspaceAria')}>
          {statuses.filter((f) => f.group === 'workspace' && f.key !== 'chat' && f.href && sectionOf(f.state) === 'ready').map((f) => <li key={f.key}><Link href={f.href!} prefetch={false}>{f.name}</Link></li>)}
        </ul>}
      </div>
    </section>}

    {waiting.length > 0 && <div className={s.attention} role="status">
      <strong>{t('overview.attention')}</strong>
      <span>{t('overview.att.waiting')}</span>
      {waiting.map((p) => <Link key={p.id} href={p.href!} prefetch={false}>{t(p.titleKey)}{p.metric !== null && p.metricKey ? ` · ${p.metric} ${t(p.metricKey)}` : ''}</Link>)}
    </div>}

    <div className={s.sections}>
      {extras}
      <section aria-labelledby="cc-feature-status" data-section="feature-status">
        <div className={s.secHead}>
          <h2 id="cc-feature-status">{t('cc.statusTitle')}</h2>
          <p>{t('cc.statusLead')}</p>
        </div>
        <p><Link href="/dashboard/settings#features" prefetch={false} className={s.action}>{t('cc.statusPage')} <span aria-hidden="true">→</span></Link></p>
      </section>
    </div>

    <p className={s.foot}><Link href="/dashboard/settings#features" prefetch={false}>{t('cc.statusPage')}</Link> · {t('cc.checked')}</p>
  </div>;
}
