import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { createUploadGatewayServer, type UploadGatewayDeps } from './media-upload-gateway.js';

const TOKEN = 'b'.repeat(64);
const PATH = 'org-1/job-1.png';

describe('media upload gateway', () => {
  let server: Server;
  let base: string;
  let deps: UploadGatewayDeps & {
    redeemUploadGrant: ReturnType<typeof vi.fn>;
    putObject: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    deps = {
      redeemUploadGrant: vi.fn().mockResolvedValue(PATH),
      putObject: vi.fn().mockResolvedValue(undefined),
      maxBytes: 1024,
    };
    server = createUploadGatewayServer(deps);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('redeems the token and stores the bytes at exactly the granted path', async () => {
    const res = await fetch(`${base}/upload/${TOKEN}`, {
      method: 'PUT',
      body: new Uint8Array([9, 8, 7]),
      headers: { 'content-type': 'image/png' },
    });
    expect(res.status).toBe(204);
    expect(deps.redeemUploadGrant).toHaveBeenCalledWith(TOKEN);
    expect(deps.putObject).toHaveBeenCalledTimes(1);
    const [path, bytes, contentType] = deps.putObject.mock.calls[0];
    expect(path).toBe(PATH);
    expect(Array.from(bytes as Uint8Array)).toEqual([9, 8, 7]);
    expect(contentType).toBe('image/png');
  });

  it('refuses an unknown or expired grant without storing anything', async () => {
    deps.redeemUploadGrant.mockResolvedValue(null);
    const res = await fetch(`${base}/upload/${TOKEN}`, {
      method: 'PUT',
      body: new Uint8Array([1]),
    });
    expect(res.status).toBe(403);
    expect(deps.putObject).not.toHaveBeenCalled();
  });

  it('answers 404 for malformed tokens, wrong paths and wrong methods', async () => {
    expect((await fetch(`${base}/upload/not-a-token`, { method: 'PUT', body: 'x' })).status).toBe(404);
    expect((await fetch(`${base}/other/${TOKEN}`, { method: 'PUT', body: 'x' })).status).toBe(404);
    expect((await fetch(`${base}/upload/${TOKEN}`, { method: 'GET' })).status).toBe(404);
    expect(deps.redeemUploadGrant).not.toHaveBeenCalled();
  });

  it('refuses oversized uploads before redemption', async () => {
    const res = await fetch(`${base}/upload/${TOKEN}`, {
      method: 'PUT',
      body: new Uint8Array(2048),
    });
    expect(res.status).toBe(413);
    expect(deps.redeemUploadGrant).not.toHaveBeenCalled();
    expect(deps.putObject).not.toHaveBeenCalled();
  });

  it('answers a generic 500 when the storage write fails, leaking no detail', async () => {
    deps.putObject.mockRejectedValue(new Error('s3 secret internals'));
    const res = await fetch(`${base}/upload/${TOKEN}`, {
      method: 'PUT',
      body: new Uint8Array([1]),
    });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain('s3');
    expect(text).not.toContain('secret');
  });
});
