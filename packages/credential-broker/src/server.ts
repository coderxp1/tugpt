/**
 * HTTP surface of the broker. Bind it ONLY to an internal Docker network
 * (no published port). Every request: verify signature → check capability →
 * validate body → run operation → audit. Responses never echo inputs or vendor
 * messages.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { isAllowed, type Operation } from './authz.js';
import type { AuditOutcome, AuditSink } from './audit.js';
import { BrokerError, type BrokerService, type TokenSet } from './service.js';
import { PLATFORM_SCOPE_ID } from './platform-store.js';
import { HEADER_NONCE, NonceCache, verifySignature, type Caller } from './signing.js';
import { InMemoryNonceStore, type NonceStore } from './nonce-store.js';

const ROUTES: Readonly<Record<string, Operation>> = {
  '/v1/oauth-result': 'store_oauth_result',
  '/v1/status': 'connection_status',
  '/v1/access-token': 'get_access_token',
  '/v1/revoke': 'revoke',
  '/v1/static-secret': 'store_static_secret',
  '/v1/static-secret/read': 'get_static_secret',
};

/** Platform namespace (ADR-022 D2): distinct routes, the 'platform' caller
 * only, bodies carry a connection id and NO organization id. */
const PLATFORM_ROUTES: Readonly<Record<string, Operation>> = {
  '/v1/platform/oauth-result': 'store_oauth_result',
  '/v1/platform/status': 'connection_status',
  '/v1/platform/access-token': 'get_access_token',
  '/v1/platform/revoke': 'revoke',
};
const MAX_BODY_BYTES = 16 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface BrokerServerOptions {
  readonly service: BrokerService;
  /** Platform-scope service (platform store). Without it, platform routes 404. */
  readonly platformService?: BrokerService;
  readonly callerKeys: ReadonlyMap<Caller, readonly Buffer[]>;
  readonly audit: AuditSink;
  /**
   * Replay-protection nonce store. Defaults to the in-memory cache
   * (sound only for a single broker instance). The broker process wires
   * PostgresNonceStore, which makes consumption atomic across processes
   * (nonce-store.ts). A store failure fails the request closed with
   * 503 NONCE_STORE_UNAVAILABLE.
   */
  readonly nonceStore?: NonceStore;
  readonly now?: () => number;
  readonly maxSkewSeconds?: number;
}

const STATUS_FOR: Readonly<Record<string, [number, AuditOutcome]>> = {
  NOT_FOUND: [404, 'not_found'],
  NOT_CONNECTED: [409, 'not_connected'],
  REQUIRES_AUTHORIZATION: [409, 'not_connected'],
  REFRESH_FAILED: [502, 'refresh_failed'],
  PERSIST_FAILED: [503, 'persist_failed'],
  BAD_REQUEST: [400, 'bad_request'],
};

function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(null));
  });
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(json);
}

export function createBrokerServer(opts: BrokerServerOptions): Server {
  const now = opts.now ?? Date.now;
  const skew = opts.maxSkewSeconds ?? 60;
  const nonceStore = opts.nonceStore ?? new InMemoryNonceStore(new NonceCache(skew * 2 * 1000));

  return createServer(async (req, res) => {
    const requestId = randomUUID();
    const path = (req.url ?? '').split('?')[0] ?? '';
    const audit = async (outcome: AuditOutcome, extra: { caller?: Caller | null; operation?: Operation | null; organizationId?: string | null; connectionId?: string | null; detail?: string } = {}): Promise<boolean> => {
      try {
        await opts.audit.record({
          at: new Date(now()).toISOString(),
          requestId,
          caller: extra.caller ?? null,
          operation: extra.operation ?? null,
          organizationId: extra.organizationId ?? null,
          connectionId: extra.connectionId ?? null,
          outcome,
          ...(extra.detail ? { detail: extra.detail } : {}),
        });
        return true;
      } catch {
        return false;
      }
    };
    const audited = async (outcome: AuditOutcome, extra: { caller?: Caller | null; operation?: Operation | null; organizationId?: string | null; connectionId?: string | null; detail?: string } = {}): Promise<boolean> => {
      if (await audit(outcome, extra)) return true;
      send(res, 503, { error: 'AUDIT_UNAVAILABLE' });
      return false;
    };

    if (req.method === 'GET' && path === '/healthz') return send(res, 200, { ok: true });

    const platformPath = path.startsWith('/v1/platform/');
    const operation = platformPath ? PLATFORM_ROUTES[path] : ROUTES[path];
    if (req.method !== 'POST' || !operation) return send(res, 404, { error: 'NOT_FOUND' });
    if (platformPath && !opts.platformService) return send(res, 404, { error: 'NOT_FOUND' });

    const body = await readBody(req);
    if (body === null) {
      if (!(await audited('bad_request', { operation, detail: 'BODY_TOO_LARGE' }))) return;
      return send(res, 413, { error: 'BAD_REQUEST' });
    }

    const verified = verifySignature({ headers: req.headers, method: 'POST', path, body, callerKeys: opts.callerKeys, now: now(), maxSkewSeconds: skew });
    if (!verified.ok) {
      if (!(await audited('unauthenticated', { operation, detail: verified.reason }))) return;
      return send(res, 401, { error: 'UNAUTHENTICATED' });
    }
    // The signature is valid; only now is the nonce consumed (an attacker
    // cannot burn nonces with forged requests). Consumption goes through
    // the configured store — atomic across broker processes when it is
    // the Postgres store. A store failure fails closed, like the audit
    // sink: no operation is performed.
    let consumed: 'consumed' | 'replay';
    try {
      consumed = await nonceStore.consume(verified.caller, String(req.headers[HEADER_NONCE]), now());
    } catch {
      if (!(await audited('error', { caller: verified.caller, operation, detail: 'NONCE_STORE_UNAVAILABLE' }))) return;
      return send(res, 503, { error: 'NONCE_STORE_UNAVAILABLE' });
    }
    if (consumed === 'replay') {
      if (!(await audited('unauthenticated', { caller: verified.caller, operation, detail: 'REPLAY' }))) return;
      return send(res, 401, { error: 'UNAUTHENTICATED' });
    }
    const caller = verified.caller;
    // Route/caller separation for the platform namespace: the platform caller
    // serves ONLY platform routes, and platform routes serve ONLY it — the
    // capability matrix alone would let e.g. 'worker' ask for a platform
    // access token, so the boundary is enforced here as well.
    if (platformPath !== (caller === 'platform')) {
      if (!(await audited('forbidden', { caller, operation }))) return;
      return send(res, 403, { error: 'FORBIDDEN' });
    }
    if (!isAllowed(caller, operation)) {
      if (!(await audited('forbidden', { caller, operation }))) return;
      return send(res, 403, { error: 'FORBIDDEN' });
    }

    let parsed: { organizationId?: unknown; connectionId?: unknown; tokenSet?: unknown; secret?: unknown };
    try {
      parsed = JSON.parse(body) as typeof parsed;
    } catch {
      if (!(await audited('bad_request', { caller, operation, detail: 'JSON' }))) return;
      return send(res, 400, { error: 'BAD_REQUEST' });
    }
    const connectionId = typeof parsed.connectionId === 'string' && UUID_RE.test(parsed.connectionId) ? parsed.connectionId : null;
    // Platform bodies carry no organization id; the service is addressed with
    // the platform scope id and audit entries record organizationId = null.
    const organizationId = platformPath
      ? null
      : typeof parsed.organizationId === 'string' && UUID_RE.test(parsed.organizationId) ? parsed.organizationId : null;
    if (!connectionId || (!platformPath && !organizationId)) {
      if (!(await audited('bad_request', { caller, operation, detail: 'IDS' }))) return;
      return send(res, 400, { error: 'BAD_REQUEST' });
    }
    const service = platformPath ? opts.platformService! : opts.service;
    const orgArg = platformPath ? PLATFORM_SCOPE_ID : organizationId!;
    const scope = { caller, operation, organizationId, connectionId };

    try {
      let result: unknown;
      let auditDetail: string | undefined;
      switch (operation) {
        case 'connection_status':
          result = await service.connectionStatus(orgArg, connectionId);
          break;
        case 'get_access_token':
          result = await service.getAccessToken(orgArg, connectionId);
          break;
        case 'store_oauth_result':
          result = await service.storeOAuthResult(orgArg, connectionId, parsed.tokenSet as TokenSet);
          break;
        case 'store_static_secret':
          result = await service.storeStaticSecret(orgArg, connectionId, parsed.secret as string);
          break;
        case 'get_static_secret':
          result = await service.getStaticSecret(orgArg, connectionId);
          break;
        case 'revoke': {
          const r = await service.revoke(orgArg, connectionId);
          result = { revoked: true };
          // The response contract is unchanged; the upstream outcome is
          // durable in the audit log (and on the row) via its error code.
          if (r.recordedErrorCode) auditDetail = r.recordedErrorCode;
          break;
        }
      }
      if (!(await audited('ok', { ...scope, ...(auditDetail ? { detail: auditDetail } : {}) }))) return;
      return send(res, 200, result);
    } catch (err) {
      if (err instanceof BrokerError) {
        const [status, outcome] = STATUS_FOR[err.code] ?? [500, 'error'];
        if (!(await audited(outcome, { ...scope, detail: err.code }))) return;
        return send(res, status, { error: err.code, ...(err.status ? { connectionStatus: err.status } : {}) });
      }
      if (!(await audited('error', { ...scope, detail: 'INTERNAL' }))) return;
      return send(res, 500, { error: 'INTERNAL' });
    }
  });
}
