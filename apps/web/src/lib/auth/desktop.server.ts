/**
 * Production binding for the desktop sign-in handlers (lib/auth/desktop.ts):
 * the store is the sso schema, reached only through the control bridge, using
 * the RPCs specced in WAVE3-DESKTOP-AUTH-AGENT4.md (desktop_auth_begin,
 * desktop_auth_take_pending, desktop_auth_issue_code; migration 038) and the
 * atomic redemption RPC desktop_auth_redeem_code (migration 044). Migration
 * 038's desktop_auth_take_code / desktop_auth_create_session remain in the
 * database, retained deliberately, but are no longer called from here.
 * Until those migrations land, control() throws and the handlers answer
 * 503 — fail closed, no fallback store.
 */
import { control, loadSession, origins } from '@/lib/sso/core';
import {
  desktopBegin, desktopRedeem,
  type DesktopAuthStore, type DesktopCodeRecord, type DesktopDeps, type DesktopRedeemResult,
} from './desktop';

interface PendingRow { challenge: string; expires_at: string }
interface RedeemRow { outcome: string; mismatch_kind?: unknown; failed_attempts?: unknown; expires_at?: unknown }

const store: DesktopAuthStore = {
  async putPending(stateHash, pending) {
    return control<boolean>('desktop_auth_begin', {
      p_state_hash: stateHash, p_challenge: pending.challenge,
      p_expires_at: new Date(pending.expiresAt).toISOString(),
    });
  },
  async takePending(stateHash) {
    const row = await control<PendingRow | null>('desktop_auth_take_pending', { p_state_hash: stateHash });
    return row ? { challenge: row.challenge, expiresAt: Date.parse(row.expires_at) } : null;
  },
  async putCode(codeHash, record: DesktopCodeRecord) {
    await control<boolean>('desktop_auth_issue_code', {
      p_code_hash: codeHash, p_state_hash: record.stateHash, p_challenge: record.challenge,
      p_subject: record.subject, p_auth_session: record.authSession,
      p_session_deadline: record.sessionDeadline, p_expires_at: new Date(record.expiresAt).toISOString(),
    });
  },
  async redeemCode(input): Promise<DesktopRedeemResult> {
    const row = await control<RedeemRow>('desktop_auth_redeem_code', {
      p_code_hash: input.codeHash, p_state_hash: input.stateHash,
      p_challenge: input.challenge, p_session_hash: input.sessionHash,
    });
    // The RPC's jsonb outcome is validated field by field; anything
    // unexpected throws, and the handlers answer 503 — fail closed.
    switch (row?.outcome) {
      case 'redeemed':
        if (typeof row.expires_at !== 'string') throw new Error('desktop_auth_redeem_code: redeemed without expires_at');
        return { outcome: 'redeemed', expiresAt: row.expires_at };
      case 'not_found': return { outcome: 'not_found' };
      case 'expired': return { outcome: 'expired' };
      case 'mismatch': {
        if ((row.mismatch_kind !== 'state' && row.mismatch_kind !== 'verifier') || typeof row.failed_attempts !== 'number') {
          throw new Error('desktop_auth_redeem_code: malformed mismatch outcome');
        }
        return { outcome: 'mismatch', mismatchKind: row.mismatch_kind, failedAttempts: row.failed_attempts };
      }
      case 'session_expired': return { outcome: 'session_expired' };
      case 'session_invalid': return { outcome: 'session_invalid' };
      default: throw new Error('desktop_auth_redeem_code: unexpected outcome');
    }
  },
};

function deps(): DesktopDeps {
  const o = origins();
  return {
    store,
    loadSession,
    now: () => Date.now(),
    limit: (bucket, max) => control<boolean>('limit_request', { p_bucket: bucket, p_limit: max }),
    dashboardOrigin: o.dashboard,
    siteOrigin: o.site,
  };
}

export function desktop(request: Request): Promise<Response> { return desktopBegin(request, deps()); }
export function desktopCallback(request: Request): Promise<Response> { return desktopRedeem(request, deps()); }
