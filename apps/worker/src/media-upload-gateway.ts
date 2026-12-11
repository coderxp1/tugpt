/**
 * @file media-upload-gateway.ts
 * @description Server-side upload gateway for the scoped media worker
 * (migration 20261129000016). Runs in the staging server environment —
 * never on the GPU host — and holds the service-role client the worker
 * no longer carries.
 *
 * The worker PUTs a finished render's bytes to /upload/<token>, where
 * the token is the single-use upload grant it obtained over the job
 * channel (request_media_upload). The gateway redeems the token
 * through redeem_media_upload_grant (service_role only), which returns
 * the one object path the grant authorizes, and writes the bytes to
 * the private `media` bucket at exactly that path. The token is the
 * entire authorization: 256 bits, hashed at rest, ten-minute expiry,
 * single use — and it can only ever name the completing job's own
 * canonical object key.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export interface UploadGatewayDeps {
  /** Redeem a grant token → the authorized object path, or null. */
  redeemUploadGrant(token: string): Promise<string | null>;
  /** Write bytes to the media bucket at the authorized path. */
  putObject(objectPath: string, bytes: Uint8Array, contentType: string): Promise<void>;
  /** Upload size cap in bytes (default 256 MiB — WAN quality renders). */
  maxBytes?: number;
}

export const DEFAULT_MAX_UPLOAD_BYTES = 256 * 1024 * 1024;

const TOKEN_PATH = /^\/upload\/([0-9a-f]{64})$/;

function json(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(payload);
}

/** Read a request body under a hard cap; null when the cap is exceeded.
 * Past the cap the body is still drained (discarded) so the 413 response
 * can be delivered on an intact socket. */
async function readBody(req: IncomingMessage, maxBytes: number): Promise<Uint8Array | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  let oversized = false;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.byteLength;
    if (total > maxBytes) {
      oversized = true;
      chunks.length = 0;
      continue;
    }
    if (!oversized) chunks.push(buf);
  }
  return oversized ? null : Buffer.concat(chunks);
}

export function createUploadGatewayHandler(
  deps: UploadGatewayDeps
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const maxBytes = deps.maxBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  return async (req, res) => {
    try {
      const match = TOKEN_PATH.exec(req.url ?? '');
      if (req.method !== 'PUT' || !match) {
        json(res, 404, { error: 'not found' });
        return;
      }
      const bytes = await readBody(req, maxBytes);
      if (bytes === null) {
        json(res, 413, { error: 'upload too large' });
        return;
      }
      const objectPath = await deps.redeemUploadGrant(match[1]!);
      if (!objectPath) {
        json(res, 403, { error: 'invalid or expired upload grant' });
        return;
      }
      await deps.putObject(
        objectPath,
        bytes,
        req.headers['content-type'] ?? 'application/octet-stream'
      );
      res.writeHead(204);
      res.end();
    } catch {
      // No detail leaves the gateway: the worker records a generic
      // storage failure and the job's archive path preserves the state.
      if (!res.headersSent) {
        json(res, 500, { error: 'upload failed' });
      } else {
        res.end();
      }
    }
  };
}

export function createUploadGatewayServer(deps: UploadGatewayDeps): Server {
  return createServer((req, res) => {
    void createUploadGatewayHandler(deps)(req, res);
  });
}
