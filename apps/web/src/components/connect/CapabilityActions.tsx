'use client';

import { capabilityStartUrl, usable, type ConnectProvider, type RouteState } from '@/lib/connect-ui/contract';
import { useT } from '@/i18n/provider';
import s from './connect.module.css';

export interface CapabilityActionsProps {
  provider: ConnectProvider;
  capabilityKey: string;
  state: 'connected' | 'requires_connection' | 'disabled_by_policy' | 'not_available';
  canManage: boolean;
  /** A live connection already exists for this provider (this capability needs wider consent). */
  hasConnection: boolean;
  start: RouteState;
}

/**
 * Per-capability Connect / Reconnect for one catalogue row. Rendered only
 * where the provider's start route understands ?capability= (Microsoft
 * and, since wave 4, Google): it makes a scope upgrade reachable by
 * button instead of by URL alone.
 * The link names a capability key, never a scope; the server resolves the
 * consent set from the registry. A real top-level navigation, like the
 * provider-level Connect, because the consent page must load top-level.
 */
export function CapabilityActions({ provider, capabilityKey, state, canManage, hasConnection, start }: CapabilityActionsProps) {
  const t = useT();
  if (state !== 'requires_connection' || !canManage || !usable(start)) return null;
  return (
    <a
      className={s.secondary}
      href={capabilityStartUrl(provider, capabilityKey)}
      data-capability-action={capabilityKey}
    >
      {hasConnection ? t('connect.action.reconnectCapability') : t('connect.action.connectCapability')}
    </a>
  );
}
