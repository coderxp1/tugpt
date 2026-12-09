/** Append-only access log. Holds no token material, by type: there is no field for it. */
import type { Caller } from './signing.js';
import type { Operation } from './authz.js';
import type { PgQueryable } from './postgres-store.js';

export type AuditOutcome =
  | 'ok'
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'not_connected'
  | 'refresh_failed'
  | 'persist_failed'
  | 'bad_request'
  | 'error';

export interface CredentialAuditEvent {
  readonly at: string;
  readonly requestId: string;
  readonly caller: Caller | null;
  readonly operation: Operation | null;
  readonly organizationId: string | null;
  readonly connectionId: string | null;
  readonly outcome: AuditOutcome;
  /** Short machine code, never a vendor message or secret. */
  readonly detail?: string;
}

export interface AuditSink {
  record(event: CredentialAuditEvent): Promise<void>;
}

export class MemoryAuditSink implements AuditSink {
  readonly events: CredentialAuditEvent[] = [];
  async record(event: CredentialAuditEvent): Promise<void> {
    this.events.push(Object.freeze({ ...event }));
  }
}


/** Durable append-only audit sink. The broker DB role receives INSERT only. */
export class PostgresAuditSink implements AuditSink {
  constructor(private readonly db: PgQueryable) {}

  async record(event: CredentialAuditEvent): Promise<void> {
    await this.db.query(
      `INSERT INTO public.credential_access_log
        (at, request_id, caller, operation, organization_id, connection_id, outcome, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [event.at, event.requestId, event.caller, event.operation, event.organizationId, event.connectionId, event.outcome, event.detail ?? null],
    );
  }
}
