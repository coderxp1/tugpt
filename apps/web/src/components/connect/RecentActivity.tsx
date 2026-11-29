import { createTranslator, type Locale } from '@/i18n';
import { createAuthenticatedServerClient } from '@/lib/supabase/server';
import { createExternalMcpRepository, type McpToolCallActivity } from '@/lib/connect/external-mcp-repo';
import s from './connect.module.css';

const ACTIVITY_LIMIT = 10;

/**
 * Recent MCP tool activity for the customer's own organization, read from the
 * mcp_tool_calls audit table through the caller's RLS-bound client (the read
 * policy admits org members only, and the query is scoped to the active
 * organization). Only customer-safe fields cross into this section: the app
 * label, the tool name, success/failure and when it happened — never call
 * arguments (the audit stores only their hash), credentials, endpoint URLs or
 * actor identity. A failed read renders the error state, never an empty feed.
 */
export async function RecentActivity({ organizationId, locale }: { organizationId: string; locale: Locale }) {
  const t = createTranslator(locale);
  let rows: McpToolCallActivity[] | null = null;
  try {
    const db = await createAuthenticatedServerClient();
    rows = await createExternalMcpRepository(db).listRecentToolCalls(organizationId, ACTIVITY_LIMIT);
  } catch {
    rows = null;
  }
  const when = new Intl.DateTimeFormat(locale === 'es' ? 'es-EC' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <section className={s.section} aria-labelledby="connect-activity-title">
      <h2 id="connect-activity-title">{t('connect.activity.title')}</h2>
      <p className={s.lead}>{t('connect.activity.lead')}</p>
      {rows === null
        ? <p className={s.error} role="alert">{t('connect.activity.loadFailed')}</p>
        : rows.length === 0
          ? <p className={s.muted}>{t('connect.activity.empty')}</p>
          : (
            <ul className={s.caps}>
              {rows.map((r, i) => {
                const ok = r.outcome === 'ok';
                return (
                  <li key={`${r.createdAt}-${i}`}>
                    <span>
                      {r.appLabel ? `${r.appLabel} · ${r.toolName}` : r.toolName}{' '}
                      <span className={`${s.badge} ${ok ? s.ok : s.off}`}>{ok ? t('connect.activity.succeeded') : t('connect.activity.failed')}</span>
                    </span>
                    <small><time dateTime={r.createdAt}>{when.format(new Date(r.createdAt))}</time></small>
                  </li>
                );
              })}
            </ul>
          )}
    </section>
  );
}
