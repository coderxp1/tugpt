/**
 * The Dashboard Overview's organization panels (paul §3, 2026-12-09):
 * organization facts, connected integrations, AI agents, team, usage, access
 * & plan, and security & administration links — each rendered from the real
 * read behind it (lib/hub/overview-data), with an honest "couldn't check" or
 * empty state when the data is not there. Nothing here invents a figure:
 * usage shows the customer usage report's quantities, and costs are stated
 * as not available because no customer-facing cost source exists.
 */

import Link from 'next/link';
import { createTranslator, type Locale } from '@/i18n';
import type { Translator } from '@/i18n/types';
import { getSessionContext } from '@/lib/tenant/server';
import { loadOverviewData } from '@/lib/hub/overview-data';
import {
  summarizeEntitlements, type OverviewData,
} from '@/lib/hub/overview-summary';
import type { FeatureStatus } from '@/lib/hub/features';
import { roleLabel } from '@/lib/team/roles';
import s from './control.module.css';

export async function OverviewPanels({ locale, statuses }: { locale: Locale; statuses: readonly FeatureStatus[] }) {
  const session = await getSessionContext();
  if (!session?.tenant) return null;
  const facts = await loadOverviewData(session);
  const t = createTranslator(locale);
  return <OverviewPanelsView data={{ ...facts, entitlements: summarizeEntitlements(statuses) }} t={t} locale={locale} />;
}

export function OverviewPanelsView({ data, t, locale }: { data: OverviewData; t: Translator; locale: Locale }) {
  const dates = new Intl.DateTimeFormat(locale === 'es' ? 'es-EC' : 'en-US', { dateStyle: 'medium' });
  const numbers = new Intl.NumberFormat(locale === 'es' ? 'es-EC' : 'en-US');
  const head = (id: string, title: string, lead: string, count?: number) => (
    <div className={s.secHead}>
      <h2 id={id}>{title}{count !== undefined && <> <span className={s.count}>{count}</span></>}</h2>
      <p>{lead}</p>
    </div>
  );
  const unavailable = (text: string) => <p className={s.notice} role="alert">{text}</p>;

  const org = data.org;
  const integrations = data.integrations;
  const agents = data.agents;
  const members = data.members;
  const usage = data.usage;
  const ent = data.entitlements;
  const plan = data.plan;
  const metricLabel = (metric: string) => {
    if (metric === 'seats') return t('overview.plan.metric.seats');
    if (metric === 'whatsapp_numbers') return t('overview.plan.metric.whatsapp_numbers');
    if (metric === 'ai_drafts') return t('overview.plan.metric.ai_drafts');
    return metric;
  };

  return (
    <>
      <section aria-labelledby="ov-org" data-panel="org">
        {head('ov-org', t('overview.org.title'), t('overview.org.lead'))}
        {org === null ? unavailable(t('overview.org.unavailable')) : (
          <dl className={s.facts}>
            <div className={s.fact}><dt>{t('overview.org.name')}</dt><dd>{org.name}</dd></div>
            <div className={s.fact}><dt>{t('overview.org.slug')}</dt><dd>{org.slug}</dd></div>
            <div className={s.fact}><dt>{t('overview.org.locale')}</dt><dd>{org.locale}</dd></div>
            <div className={s.fact}><dt>{t('overview.org.timezone')}</dt><dd>{org.timeZone ?? t('overview.org.timezoneNone')}</dd></div>
            <div className={s.fact}><dt>{t('overview.org.since')}</dt><dd>{dates.format(new Date(org.createdAt))}</dd></div>
            {org.yourRole && <div className={s.fact}><dt>{t('overview.org.yourRole')}</dt><dd>{roleLabel(org.yourRole, t)}</dd></div>}
          </dl>
        )}
      </section>

      <section aria-labelledby="ov-integrations" data-panel="integrations">
        {head('ov-integrations', t('overview.integrations.title'), t('overview.integrations.lead'), integrations?.connectedCount)}
        {integrations === null ? unavailable(t('overview.integrations.unavailable')) : (
          <>
            {integrations.connected.length === 0
              ? <p className={s.empty}>{t('overview.integrations.none')}</p>
              : (
                <>
                  <ul className={s.rows}>
                    {integrations.connected.map((p) => (
                      <li key={p.providerKey} className={s.row}>
                        <div className={s.rowName}><h3>{p.providerName}</h3></div>
                        <div className={s.rowBody}><p>{t('overview.integrations.capabilities', { count: p.capabilities })}</p></div>
                        <span className={`${s.badge} ${s.ready}`}>{t('overview.integrations.connected')}</span>
                      </li>
                    ))}
                  </ul>
                  <p className={s.who}>{t('overview.integrations.summary', { connected: integrations.connectedCount, available: integrations.connectableCount })}</p>
                </>
              )}
            <p><Link href="/dashboard/connect" prefetch={false} className={s.action}>{t('overview.integrations.manage')} <span aria-hidden="true">→</span></Link></p>
          </>
        )}
      </section>

      <section aria-labelledby="ov-agents" data-panel="agents">
        {head('ov-agents', t('overview.agents.title'), t('overview.agents.lead'), agents?.total)}
        {data.agentsHeld
          ? <p className={s.empty}>{t('overview.agents.held')}</p>
          : agents === null
            ? unavailable(t('overview.agents.unavailable'))
            : (
              <>
                {agents.total === 0
                  ? <p className={s.empty}>{t('overview.agents.none')}</p>
                  : <ul className={s.names}>{agents.names.map((n) => <li key={n}>{n}</li>)}</ul>}
                <p><Link href="/workspace/agents" prefetch={false} className={s.action}>{t('overview.agents.open')} <span aria-hidden="true">→</span></Link></p>
              </>
            )}
      </section>

      <section aria-labelledby="ov-team" data-panel="team">
        {head('ov-team', t('overview.team.title'), t('overview.team.lead'), members?.total)}
        {members === null ? unavailable(t('overview.team.unavailable')) : (
          <>
            <p className={s.who}>{members.roles.map((r) => `${roleLabel(r.role, t)}: ${r.count}`).join(' · ')}</p>
            {members.previewNames.length > 0 && (
              <ul className={s.names}>
                {members.previewNames.map((n) => <li key={n}>{n}</li>)}
                {members.moreCount > 0 && <li>{t('overview.team.more', { count: members.moreCount })}</li>}
              </ul>
            )}
            <p><Link href="/dashboard/settings" prefetch={false} className={s.action}>{t('overview.team.manage')} <span aria-hidden="true">→</span></Link></p>
          </>
        )}
      </section>

      <section aria-labelledby="ov-usage" data-panel="usage">
        {head('ov-usage', t('overview.usage.title'), data.usageScope === 'organization' ? t('overview.usage.leadOrg') : t('overview.usage.leadSelf'))}
        {usage === null ? unavailable(t('overview.usage.unavailable')) : usage.requests === 0 ? (
          <>
            <p className={s.empty}>{t('overview.usage.none')}</p>
            <p className={s.who}>{t('overview.usage.costsNone')}</p>
          </>
        ) : (
          <>
            <dl className={s.facts}>
              <div className={s.fact}><dt>{t('overview.usage.requests')}</dt><dd>{numbers.format(usage.requests)}</dd></div>
              <div className={s.fact}><dt>{t('overview.usage.succeeded')}</dt><dd>{numbers.format(usage.succeeded)}</dd></div>
              <div className={s.fact}><dt>{t('overview.usage.failed')}</dt><dd>{numbers.format(usage.failed)}</dd></div>
              <div className={s.fact}><dt>{t('overview.usage.tokensIn')}</dt><dd>{numbers.format(usage.input_tokens)}</dd></div>
              <div className={s.fact}><dt>{t('overview.usage.tokensOut')}</dt><dd>{numbers.format(usage.output_tokens)}</dd></div>
            </dl>
            <p className={s.who}>{t('overview.usage.costsNone')}</p>
            <p><Link href="/dashboard/analytics" prefetch={false} className={s.action}>{t('overview.usage.details')} <span aria-hidden="true">→</span></Link></p>
          </>
        )}
      </section>

      <section aria-labelledby="ov-access" data-panel="access">
        {head('ov-access', t('overview.access.title'), t('overview.access.lead'))}
        <dl className={s.facts}>
          <div className={s.fact}><dt>{t('overview.access.ready')}</dt><dd>{ent.ready}</dd></div>
          <div className={s.fact}><dt>{t('overview.access.setup')}</dt><dd>{ent.setup}</dd></div>
          <div className={s.fact}><dt>{t('overview.access.off')}</dt><dd>{ent.disabled}</dd></div>
        </dl>
        {plan === null ? unavailable(t('overview.access.planUnavailable')) : plan.assigned ? (
          <dl className={s.facts}>
            {plan.rows.map((row) => (
              <div className={s.fact} key={row.metric}>
                <dt>{metricLabel(row.metric)}</dt>
                <dd>{row.granted
                  ? `${numbers.format(row.used)} / ${row.allowance === null ? t('overview.plan.unlimited') : numbers.format(row.allowance)}`
                  : t('overview.plan.notIncluded')}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className={s.empty}>{t('overview.access.planNone')}</p>
        )}
        <p className={s.empty}>{t('overview.access.billingNone')}</p>
        <p><Link href="/dashboard/settings#features" prefetch={false} className={s.action}>{t('overview.access.details')} <span aria-hidden="true">→</span></Link></p>
      </section>

      <section aria-labelledby="ov-admin" data-panel="admin">
        {head('ov-admin', t('overview.admin.title'), t('overview.admin.lead'))}
        <ul className={s.rows}>
          <li className={s.row}>
            <div className={s.rowName}><h3>{t('overview.admin.settings')}</h3></div>
            <div className={s.rowBody}><p>{t('overview.admin.settingsDetail')}</p></div>
            <Link href="/dashboard/settings" prefetch={false} className={s.rowLink}>{t('overview.admin.settings')}</Link>
          </li>
          <li className={s.row}>
            <div className={s.rowName}><h3>{t('overview.admin.integrations')}</h3></div>
            <div className={s.rowBody}><p>{t('overview.admin.integrationsDetail')}</p></div>
            <Link href="/dashboard/connect" prefetch={false} className={s.rowLink}>{t('overview.admin.integrations')}</Link>
          </li>
          <li className={s.row}>
            <div className={s.rowName}><h3>{t('overview.admin.usage')}</h3></div>
            <div className={s.rowBody}><p>{t('overview.admin.usageDetail')}</p></div>
            <Link href="/dashboard/analytics" prefetch={false} className={s.rowLink}>{t('overview.admin.usage')}</Link>
          </li>
        </ul>
      </section>
    </>
  );
}
