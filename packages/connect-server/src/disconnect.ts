/**
 * Disconnect a provider (Google/Microsoft): revoke the credential through the
 * broker and mark the connected_accounts row disconnected so the runtime stops
 * exposing it. Fails closed — a broker revoke failure throws and leaves the
 * connection untouched.
 *
 * The schema's vocabulary for a revoked connection is status 'disconnected'
 * with revoked_at set (20261112000001_connect_registry.sql: the status CHECK
 * has no 'revoked' value, and connected_accounts_revoked_is_disconnected
 * requires exactly that pairing; the broker's own revoke writes the same
 * state). Writing status 'revoked' here violated the CHECK on a real
 * database — the update errored after the broker had already revoked, so
 * every disconnect surfaced as a failure. The unit tests missed it because
 * the fake database enforces no CHECK constraint.
 *
 * Target selection: the row the runtime treats as live wins — the newest
 * 'connected' row; failing that, the newest row that may still hold a
 * credential ('expired' / 'error' / 'requires_authorization', e.g. an
 * abandoned reconnect attempt). A row already 'disconnected' is terminal
 * and is never re-revoked.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { BrokerClient } from '@tugpt/credential-broker';

export type ConnectProvider = 'google' | 'microsoft';

const TARGET_RANK: Readonly<Record<string, number>> = {
  connected: 0,
  expired: 1,
  error: 1,
  requires_authorization: 1,
  disconnected: 2,
};

export async function disconnectProvider(opts: {
  readonly db: SupabaseClient;
  readonly broker: BrokerClient;
  readonly provider: ConnectProvider;
  readonly organizationId: string;
}): Promise<{ connectionId: string | null }> {
  const { data, error } = await opts.db
    .from('connected_accounts')
    .select('id, status')
    .eq('organization_id', opts.organizationId)
    .eq('provider_key', opts.provider)
    .eq('owner_type', 'organization')
    .order('created_at', { ascending: false })
    .limit(10);
  if (error || !data || data.length === 0) return { connectionId: null };
  // Rows arrive newest-first; a stable rank sort keeps recency within a rank.
  const ranked = [...(data as { id: string; status: string }[])].sort(
    (a, b) => (TARGET_RANK[a.status] ?? 1) - (TARGET_RANK[b.status] ?? 1),
  );
  const target = ranked[0];
  if (!target || target.status === 'disconnected') return { connectionId: null };
  const connectionId = target.id;

  const revoked = await opts.broker.revoke({ organizationId: opts.organizationId, connectionId });
  if (!revoked.ok) throw new Error('the credential broker could not revoke the credential');

  const { error: updErr } = await opts.db
    .from('connected_accounts')
    .update({ status: 'disconnected', revoked_at: new Date().toISOString() })
    .eq('id', connectionId)
    .eq('organization_id', opts.organizationId);
  if (updErr) throw new Error('failed to mark the connection disconnected');

  return { connectionId };
}
