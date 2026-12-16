import type { Metadata } from 'next';
import { getSessionContext } from '@/lib/tenant/server';
import { createAuthenticatedServerClient } from '@/lib/supabase/server';
import { asChatDb, listCapabilities, type CapabilityRow, type CapabilityState } from '@/lib/chat/store';
import { hasRegisteredTool } from '@/lib/chat/connect';
import { canManageConnections, isConnectProvider, oauthBanner, parseOAuthReturn, PROVIDER_NAME } from '@/lib/connect-ui/contract';
import { createTranslator } from '@/i18n';
import { getRequestLocale } from '@/i18n/server';
import { customerMcpEnabled } from '@/lib/connect-ui/flags.server';
import { CHAT_MCP_EXECUTION_ENV } from '@/lib/chat/mcp';
import { routeAvailability } from '@/lib/connect-ui/routes.server';
import { CatalogueEmptyState } from '@/components/connect/CatalogueEmptyState';
import { Marketplace } from '@/components/connect/Marketplace';
import { PROVIDER_BRAND, PROVIDER_CATEGORY } from '@/lib/connect-ui/catalogue';
import { McpPanel } from '@/components/connect/McpPanel';
import { PlatformCapabilities } from '@/components/connect/PlatformCapabilities';
import { RecentActivity } from '@/components/connect/RecentActivity';
import { OAuthBanner } from '@/components/connect/OAuthBanner';
import { ProviderActions } from '@/components/connect/ProviderActions';
import { CapabilityActions } from '@/components/connect/CapabilityActions';
import { StatusFreshness } from '@/components/connect/StatusFreshness';
import s from '@/components/connect/connect.module.css';

export const dynamic = 'force-dynamic';
export async function generateMetadata(): Promise<Metadata> {
  return { title: createTranslator(await getRequestLocale())('connect.meta.title') };
}

const TONE: Record<CapabilityState, string> = { connected: s.ok, requires_connection: s.idle, disabled_by_policy: s.off, not_available: s.off };
const RANK: CapabilityState[] = ['connected', 'requires_connection', 'disabled_by_policy', 'not_available'];

/** Provider cards. Customer MCP rows (providerKey 'mcp') are managed in the MCP section, not as a provider card. */
function group(rows: readonly CapabilityRow[]) {
  const by = new Map<string, CapabilityRow[]>();
  for (const r of rows) if (r.providerKey !== 'mcp') by.set(r.providerKey, [...(by.get(r.providerKey) ?? []), r]);
  return [...by.entries()].map(([key, caps]) => ({
    key, name: caps[0].providerName, caps,
    state: RANK.find((st) => caps.some((c) => c.state === st)) ?? 'not_available',
  }));
}

type Search = Promise<Record<string, string | string[] | undefined>>;

export default async function ConnectPage({ searchParams }: { searchParams: Search }) {
  const [session, params, locale] = await Promise.all([getSessionContext(), searchParams, getRequestLocale()]);
  const t = createTranslator(locale);
  let rows: CapabilityRow[] | null = null;
  if (session?.tenant) {
    try { rows = await listCapabilities(asChatDb(await createAuthenticatedServerClient()), session.tenant.organizationId); } catch { rows = null; }
  }
  const checkedAt = new Date().toISOString();
  const providers = rows ? group(rows) : [];
  const canManage = canManageConnections(session?.tenant?.role);
  const routes = routeAvailability();
  const ret = parseOAuthReturn(params);
  const banner = ret ? oauthBanner(ret, t) : null;
  const capText = (c: CapabilityRow) => (c.providerKey === 'mcp' ? c.description : t.maybe(`connect.cap.${c.capabilityKey}`, c.description));
  return (
    <div className={s.page}>
      <header className={s.head}>
        <p className={s.eyebrow}>{t('connect.eyebrow')}</p>
        <h1>{t('connect.title')}</h1>
        <p>{t('connect.lead')}</p>
      </header>
      {banner && <OAuthBanner {...banner} />}
      {rows === null
        ? <>
          <StatusFreshness checkedAt={checkedAt} />
          <p className={s.error} role="alert">{t('connect.loadFailed')}</p>
        </>
        : <>
          <StatusFreshness checkedAt={checkedAt} />
          <p className={s.lead} data-testid="connect-summary" role="status">
            <strong>{t('connect.summaryLabel')}</strong>{' '}
            {RANK.map((st) => [st, providers.filter((p) => p.state === st).length] as const)
              .filter(([, n]) => n > 0).map(([st, n]) => `${n} ${t(`connect.state.${st}`).toLocaleLowerCase(locale)}`).join(' · ') || t('connect.summaryNone')}
          </p>
        </>}
      <section className={s.legendBox} aria-labelledby="connect-legend">
        <h2 id="connect-legend">{t('connect.legend.title')}</h2>
        <dl className={s.legend} data-testid="connect-legend">
          {RANK.map((st) => (
            <div key={st}><dt><span className={`${s.badge} ${TONE[st]}`}>{t(`connect.state.${st}`)}</span></dt><dd>{t(`connect.legend.${st}`)}</dd></div>
          ))}
        </dl>
      </section>
      {rows !== null && providers.length === 0 && (
        <CatalogueEmptyState title={t('connect.empty.title')} body={t('connect.empty.body')} />
      )}
      {rows !== null && (
        <Marketplace
          providers={providers.map((p) => {
            const known = isConnectProvider(p.key) ? p.key : null;
            const name = known ? PROVIDER_NAME[known] : p.name;
            const notInChat = p.caps.filter((c) => !hasRegisteredTool(c.capabilityKey, c.providerKey));
            return {
              key: p.key,
              name: p.name,
              known,
              state: p.state,
              brand: known ? PROVIDER_BRAND[known] : { wordmark: p.name, color: '#171715' },
              category: known ? PROVIDER_CATEGORY[known] : null,
              blurb: known ? t(`connect.provider.${known}.blurb`) : null,
              caps: p.caps.map((c) => ({
                capabilityKey: c.capabilityKey,
                label: capText(c),
                permissionClass: c.permissionClass,
                inChat: hasRegisteredTool(c.capabilityKey, c.providerKey),
              })),
              later: known ? t(`connect.provider.${known}.later`) : null,
              how: known && p.state !== 'connected'
                ? [
                    p.state === 'not_available' ? t('connect.provider.how1Later') : t('connect.provider.how1'),
                    t('connect.provider.how2', { provider: name }),
                    t('connect.provider.how3', { provider: name }),
                  ]
                : null,
              next: t(`connect.provider.next.${p.state}`, { provider: name }),
              noChatList: notInChat.length > 0 ? t('connect.provider.noChatTool', { list: notInChat.map(capText).join(', ') }) : null,
              actions: known ? (
                <ProviderActions
                  provider={known}
                  state={p.state}
                  canManage={canManage}
                  start={known === 'google' ? routes.googleStart : routes.microsoftStart}
                  disconnect={known === 'google' ? routes.googleDisconnect : routes.microsoftDisconnect}
                />
              ) : null,
              // Batch 03 integration: the feat/m365-tasks per-capability
              // Connect/Reconnect actions (landed in Batch 02) are wired into
              // the Marketplace details panel via its capabilityActions slot,
              // built exactly as the pre-marketplace page built them.
              capabilityActions: known
                ? Object.fromEntries(p.caps.map((c) => [c.capabilityKey, (
                    <CapabilityActions
                      key={c.capabilityKey}
                      provider={known}
                      capabilityKey={c.capabilityKey}
                      state={c.state}
                      canManage={canManage}
                      hasConnection={c.connectionId !== null || p.state === 'connected'}
                      start={known === 'google' ? routes.googleStart : routes.microsoftStart}
                    />
                  )]))
                : undefined,
            };
          })}
        />
      )}
      {session?.tenant && <PlatformCapabilities organizationId={session.tenant.organizationId} locale={locale} />}
      <McpPanel canManage={canManage} routes={routes} enabled={customerMcpEnabled()} chatEnabled={process.env[CHAT_MCP_EXECUTION_ENV]?.trim() === 'true'} />
      {session?.tenant && <RecentActivity organizationId={session.tenant.organizationId} locale={locale} />}
      <p className={s.foot}>{t('connect.foot')}</p>
    </div>
  );
}
