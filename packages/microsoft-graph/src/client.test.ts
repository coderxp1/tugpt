/**
 * MicrosoftGraphClient — mocked fetch only; no network.
 * Pins: the v1.0 base + bearer header, and the §5 error classification
 * (401/403/404/429/other) the Connect runtime maps onto tool error codes.
 */
import { describe, it, expect } from 'vitest';
import { GraphError, MicrosoftGraphClient, type GraphFetch } from './client.js';

function stubFetch(status: number, body: unknown, headers: Record<string, string> = {}): GraphFetch {
  return async () => ({
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
  });
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'NO_ERROR';
  } catch (e) {
    return e instanceof GraphError ? e.code : `WRONG_TYPE:${String(e)}`;
  }
}

describe('MicrosoftGraphClient', () => {
  it('pins the v1.0 base URL and sends the bearer token', async () => {
    let seenUrl = '';
    let seenAuth = '';
    const fetchFn: GraphFetch = async (url, init) => {
      seenUrl = url;
      seenAuth = init.headers?.authorization ?? '';
      return { status: 200, json: async () => ({ value: [] }), text: async () => '' };
    };
    const client = new MicrosoftGraphClient({ accessToken: 'tok-123', fetchFn });
    await client.getJson('/me/joinedTeams');
    expect(seenUrl).toBe('https://graph.microsoft.com/v1.0/me/joinedTeams');
    expect(seenAuth).toBe('Bearer tok-123');
  });

  it('returns raw text for content downloads', async () => {
    const client = new MicrosoftGraphClient({ accessToken: 't', fetchFn: stubFetch(200, 'file body') });
    await expect(client.getText('/me/drive/items/abc/content')).resolves.toBe('file body');
  });

  it('maps 401 to REAUTHORIZATION_REQUIRED', async () => {
    const client = new MicrosoftGraphClient({ accessToken: 't', fetchFn: stubFetch(401, {}) });
    await expect(codeOf(client.getJson('/me/messages'))).resolves.toBe('REAUTHORIZATION_REQUIRED');
  });

  it('maps 403 to PROVIDER_UNAVAILABLE without leaking the Graph error body', async () => {
    const client = new MicrosoftGraphClient({
      accessToken: 't',
      fetchFn: stubFetch(403, { error: { message: 'secret tenant detail' } }),
    });
    const err = await client.getJson('/me/messages').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GraphError);
    expect((err as GraphError).code).toBe('PROVIDER_UNAVAILABLE');
    expect((err as GraphError).message).not.toContain('secret tenant detail');
  });

  it('maps 404 to NOT_FOUND', async () => {
    const client = new MicrosoftGraphClient({ accessToken: 't', fetchFn: stubFetch(404, {}) });
    await expect(codeOf(client.getJson('/me/messages/nope'))).resolves.toBe('NOT_FOUND');
  });

  it('maps 429 to PROVIDER_UNAVAILABLE and surfaces Retry-After', async () => {
    const client = new MicrosoftGraphClient({
      accessToken: 't',
      fetchFn: stubFetch(429, {}, { 'retry-after': '17' }),
    });
    const err = await client.getJson('/me/messages').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GraphError);
    expect((err as GraphError).code).toBe('PROVIDER_UNAVAILABLE');
    expect((err as GraphError).retryAfterSeconds).toBe(17);
  });

  it('maps a network throw to PROVIDER_UNAVAILABLE', async () => {
    const fetchFn: GraphFetch = async () => {
      throw new Error('socket hangup');
    };
    const client = new MicrosoftGraphClient({ accessToken: 't', fetchFn });
    await expect(codeOf(client.getJson('/me/messages'))).resolves.toBe('PROVIDER_UNAVAILABLE');
  });

  it('maps an unparseable 200 body to MALFORMED_RESPONSE', async () => {
    const fetchFn: GraphFetch = async () => ({
      status: 200,
      json: async () => {
        throw new SyntaxError('bad json');
      },
      text: async () => 'not json',
    });
    const client = new MicrosoftGraphClient({ accessToken: 't', fetchFn });
    await expect(codeOf(client.getJson('/me/messages'))).resolves.toBe('MALFORMED_RESPONSE');
  });

  it('refuses absolute or host-relative paths (token can never leave the pinned host)', async () => {
    const client = new MicrosoftGraphClient({ accessToken: 't', fetchFn: stubFetch(200, {}) });
    await expect(codeOf(client.getJson('https://evil.example/x'))).resolves.toBe('MALFORMED_RESPONSE');
    await expect(codeOf(client.getJson('//evil.example/x'))).resolves.toBe('MALFORMED_RESPONSE');
  });
});
