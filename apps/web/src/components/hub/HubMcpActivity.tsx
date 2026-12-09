import Link from 'next/link';
import { createTranslator, type Locale } from '@/i18n';
import { createAuthenticatedServerClient } from '@/lib/supabase/server';
import { createExternalMcpRepository, type McpToolCallActivity } from '@/lib/connect/external-mcp-repo';
import { StatusFreshness } from '@/components/connect/StatusFreshness';
import s from './control.module.css';

const FETCH_LIMIT = 10;
const SHOWN = 4;

/**
 * "MCP activity" on the Dashboard Overview: a summary of the organization's
 * recent MCP tool calls, read from the mcp_tool_calls audit table through
 * the caller's RLS-bound client via the same repository read path as the
 * Integrations Recent activity section (listRecentToolCalls). The heading
 * carries the total read; the list shows only the latest few entries. Only
 * customer-safe fields cross into this panel — app label, tool name,
 * success/failure and when it happened; call arguments exist solely as a
 * hash in the audit row and are never read.
 *
 * States are honest: no calls yet renders the empty state; a failed read
 * renders the error state with the same Check-again retry the Integrations
 * error state carries (StatusFreshness) — an error never renders as an
 * empty feed.
 */
export async function HubMcpActivity({ organizationId, locale }: { organizationId: string; locale: Locale }) {
  const t = createTranslator(locale);
  let rows: McpToolCallActivity[] | null = null;
  try {
    const db = await createAuthenticatedServerClient();
    rows = await createExternalMcpRepository(db).listRecentToolCalls(organizationId, FETCH_LIMIT);
  } catch {
    rows = null;
  }
  const when = new Intl.DateTimeFormat(locale === 'es' ? 'es-EC' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <section aria-labelledby="hub-mcp-activity">
      <div className={s.secHead}>
        <h2 id="hub-mcp-activity">
          {t('hub.activity.title')}
          {rows !== null && rows.length > 0 && <> <span className={s.count}>{rows.length}</span></>}
        </h2>
        <p>{t('hub.activity.lead')}</p>
      </div>
      {rows === null ? (
        <>
          <StatusFreshness checkedAt={new Date().toISOString()} />
          <p className={s.notice} role="alert">{t('connect.activity.loadFailed')}</p>
        </>
      ) : rows.length === 0 ? (
        <p className={s.empty}>{t('connect.activity.empty')}</p>
      ) : (
        <>
          <ul className={s.rows}>
            {rows.slice(0, SHOWN).map((r, i) => {
              const ok = r.outcome === 'ok';
              return (
                <li key={`${r.createdAt}-${i}`} className={s.row}>
                  <div className={s.rowName}>
                    <h3>{r.appLabel ? `${r.appLabel} · ${r.toolName}` : r.toolName}</h3>
                    <span className={`${s.badge} ${ok ? s.ready : s.off}`}>
                      {ok ? t('connect.activity.succeeded') : t('connect.activity.failed')}
                    </span>
                  </div>
                  <div className={s.rowBody}>
                    <p><time dateTime={r.createdAt}>{when.format(new Date(r.createdAt))}</time></p>
                  </div>
                </li>
              );
            })}
          </ul>
          <p>
            <Link href="/dashboard/connect" prefetch={false} className={s.action}>
              {t('hub.activity.viewAll')} <span aria-hidden="true">→</span>
            </Link>
          </p>
        </>
      )}
    </section>
  );
}
