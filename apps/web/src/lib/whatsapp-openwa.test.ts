import { createHmac } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import {
  InMemoryOpenWaDedupeStore,
  OpenWaClient,
  OpenWaOutboundDisabledError,
  OpenWaProvisioningClient,
  OpenWaScopeError,
  OpenWaWebhookIngestor,
  normalizeOpenWaWebhook,
  verifyOpenWaWebhookSignature,
} from './whatsapp-openwa';

/**
 * These tests run against a MOCKED OpenWA HTTP API (a stubbed fetch).
 * No OpenWA deployment was reachable when they were written and no real
 * WhatsApp connection exists. They pin the adapter's wire contract with
 * the gateway (paths, X-API-Key header, request bodies), its scope and
 * kill-switch behaviour, and the webhook ingestion rules — not any live
 * gateway behaviour.
 */

const SESSION_ID = '0a941dac-a965-45e7-b318-74ae8be134f0';
const OTHER_SESSION_ID = '8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a';

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function clientWith(fetchImpl: unknown, extra: Record<string, unknown> = {}) {
  return new OpenWaClient({
    baseUrl: 'http://127.0.0.1:2785',
    apiKey: 'scoped-key',
    allowedSessionIds: [SESSION_ID],
    fetchImpl: fetchImpl as never,
    ...extra,
  });
}

describe('OpenWaClient scope enforcement', () => {
  it('refuses construction with an empty session scope', () => {
    expect(
      () =>
        new OpenWaClient({
          baseUrl: 'http://127.0.0.1:2785',
          apiKey: 'k',
          allowedSessionIds: [],
          fetchImpl: vi.fn() as never,
        })
    ).toThrow(OpenWaScopeError);
  });

  it('refuses a session outside its scope before any HTTP call', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, {}));
    const client = clientWith(fetchImpl);
    await expect(client.getSession(OTHER_SESSION_ID)).rejects.toThrow(OpenWaScopeError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('OpenWaClient session and QR calls', () => {
  it('reads session status with the X-API-Key header', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, { id: SESSION_ID, name: 'org-a', status: 'ready', phone: '34600111222' })
    );
    const session = await clientWith(fetchImpl).getSession(SESSION_ID);
    expect(session).toEqual({
      id: SESSION_ID,
      name: 'org-a',
      status: 'ready',
      phone: '34600111222',
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      { method: string; headers: Record<string, string> },
    ];
    expect(url).toBe(`http://127.0.0.1:2785/api/sessions/${SESSION_ID}`);
    expect(init.method).toBe('GET');
    expect(init.headers['X-API-Key']).toBe('scoped-key');
  });

  it('fetches the QR code data URL for a session in qr_ready', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, { qrCode: 'data:image/png;base64,iVBOR', status: 'qr_ready' })
    );
    const qr = await clientWith(fetchImpl).getQrCode(SESSION_ID);
    expect(qr.qrCode).toBe('data:image/png;base64,iVBOR');
    expect(qr.status).toBe('qr_ready');
    const [url] = fetchImpl.mock.calls[0] as unknown as [string];
    expect(url).toBe(`http://127.0.0.1:2785/api/sessions/${SESSION_ID}/qr`);
  });

  it('classifies a 403 (key not authorized for the session) as permanent', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(403, { message: 'forbidden' }));
    await expect(clientWith(fetchImpl).getSession(SESSION_ID)).rejects.toMatchObject({
      name: 'OpenWaError',
      kind: 'permanent',
      status: 403,
    });
  });

  it('classifies a network failure as transient', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    });
    await expect(clientWith(fetchImpl).getSession(SESSION_ID)).rejects.toMatchObject({
      name: 'OpenWaError',
      kind: 'transient',
    });
  });
});

describe('OpenWaClient sendText and the outbound kill switch', () => {
  const SEND = { sessionId: SESSION_ID, chatId: '34611223344@c.us', body: 'Hola' };

  it('is disabled by default: throws before any HTTP call while the kill switch is off', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(201, { messageId: 'x' }));
    // No outboundGate seam: the real featureFlagService answers, and the
    // whatsapp_integration switch is hardcoded false.
    const client = clientWith(fetchImpl);
    await expect(client.sendText(SEND)).rejects.toThrow(OpenWaOutboundDisabledError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('posts the send-text body and returns the provider message id when the gate is open (test seam)', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(201, { messageId: 'true_34611223344@c.us_3EB0ABCD', timestamp: 1719312000 })
    );
    const client = clientWith(fetchImpl, { outboundGate: () => true });
    const result = await client.sendText({ ...SEND, idempotencyKey: 'draft-123' });
    expect(result.providerMessageId).toBe('true_34611223344@c.us_3EB0ABCD');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      { method: string; headers: Record<string, string>; body: string },
    ];
    expect(url).toBe(
      `http://127.0.0.1:2785/api/sessions/${SESSION_ID}/messages/send-text`
    );
    expect(init.method).toBe('POST');
    expect(init.headers['Idempotency-Key']).toBe('draft-123');
    expect(JSON.parse(init.body)).toEqual({ chatId: '34611223344@c.us', text: 'Hola' });
  });
});

describe('OpenWaProvisioningClient', () => {
  it('creates a session with the deployment key', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(201, { id: SESSION_ID, name: 'org-a', status: 'created', phone: null })
    );
    const provisioning = new OpenWaProvisioningClient({
      baseUrl: 'http://127.0.0.1:2785',
      apiKey: 'deployment-key',
      fetchImpl: fetchImpl as never,
    });
    const session = await provisioning.createSession('org-a');
    expect(session.id).toBe(SESSION_ID);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      { headers: Record<string, string>; body: string },
    ];
    expect(url).toBe('http://127.0.0.1:2785/api/sessions');
    expect(init.headers['X-API-Key']).toBe('deployment-key');
    expect(JSON.parse(init.body)).toEqual({ name: 'org-a' });
  });

  it('refuses to mint a key with an empty session scope', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(201, {}));
    const provisioning = new OpenWaProvisioningClient({
      baseUrl: 'http://127.0.0.1:2785',
      apiKey: 'deployment-key',
      fetchImpl: fetchImpl as never,
    });
    await expect(
      provisioning.createSessionScopedKey({ name: 'org-a-runtime', sessionIds: [] })
    ).rejects.toThrow(OpenWaScopeError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('mints an OPERATOR key scoped to exactly the given sessions', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(201, { id: 'key-1', key: 'owa_plaintext_once' })
    );
    const provisioning = new OpenWaProvisioningClient({
      baseUrl: 'http://127.0.0.1:2785',
      apiKey: 'deployment-key',
      fetchImpl: fetchImpl as never,
    });
    const minted = await provisioning.createSessionScopedKey({
      name: 'org-a-runtime',
      sessionIds: [SESSION_ID],
    });
    expect(minted).toEqual({ apiKeyId: 'key-1', plaintextKey: 'owa_plaintext_once' });
    const [, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      { body: string },
    ];
    expect(JSON.parse(init.body)).toEqual({
      name: 'org-a-runtime',
      role: 'OPERATOR',
      allowedSessions: [SESSION_ID],
    });
  });
});

const SECRET = 'webhook-secret-for-tests';

function sign(body: string, secret: string = SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

const MESSAGE_PAYLOAD = {
  event: 'message.received',
  sessionId: SESSION_ID,
  data: {
    id: '3EB0MESSAGEID',
    from: '34611223344@c.us',
    chatId: '34611223344@c.us',
    body: 'Hola, quiero una cita',
    type: 'text',
    timestamp: 1750000000,
    fromMe: false,
  },
};

describe('verifyOpenWaWebhookSignature', () => {
  it('accepts a correctly signed body', () => {
    const body = JSON.stringify(MESSAGE_PAYLOAD);
    expect(verifyOpenWaWebhookSignature(Buffer.from(body), sign(body), SECRET)).toBe(true);
  });

  it('rejects a tampered body and a blank secret', () => {
    const body = JSON.stringify(MESSAGE_PAYLOAD);
    expect(
      verifyOpenWaWebhookSignature(Buffer.from(body + ' '), sign(body), SECRET)
    ).toBe(false);
    expect(verifyOpenWaWebhookSignature(Buffer.from(body), sign(body), '')).toBe(false);
    expect(verifyOpenWaWebhookSignature(Buffer.from(body), null, SECRET)).toBe(false);
  });
});

describe('normalizeOpenWaWebhook', () => {
  it('maps message.received into the shared normalized shape', () => {
    const { messages, sessionEvents } = normalizeOpenWaWebhook(MESSAGE_PAYLOAD);
    expect(sessionEvents).toEqual([]);
    expect(messages).toEqual([
      {
        providerConnectionIdentifier: SESSION_ID,
        providerMessageId: '3EB0MESSAGEID',
        contactIdentifier: '34611223344',
        messageKind: 'text',
        bodyText: 'Hola, quiero una cita',
        providerTimestamp: '1750000000',
        mediaReference: null,
        mediaMimeType: null,
      },
    ]);
  });

  it('drops the gateway echo of our own sends', () => {
    const echo = { ...MESSAGE_PAYLOAD, data: { ...MESSAGE_PAYLOAD.data, fromMe: true } };
    expect(normalizeOpenWaWebhook(echo).messages).toEqual([]);
  });

  it('surfaces session lifecycle events separately, including the QR payload', () => {
    const { messages, sessionEvents } = normalizeOpenWaWebhook({
      event: 'session.qr',
      sessionId: SESSION_ID,
      data: { sessionId: SESSION_ID, qr: 'data:image/png;base64,iVBOR' },
    });
    expect(messages).toEqual([]);
    expect(sessionEvents).toEqual([
      { event: 'session.qr', sessionId: SESSION_ID, status: null, qr: 'data:image/png;base64,iVBOR' },
    ]);
  });

  it('carries a media reference (never inline bytes) for media messages', () => {
    const { messages } = normalizeOpenWaWebhook({
      event: 'message.received',
      sessionId: SESSION_ID,
      data: {
        id: '3EB0MEDIA',
        from: '34611223344@c.us',
        chatId: '34611223344@c.us',
        body: null,
        type: 'audio',
        timestamp: 1750000001,
        media: { mimetype: 'audio/ogg', data: 'base64bytes' },
      },
    });
    expect(messages[0].messageKind).toBe('audio');
    expect(messages[0].mediaReference).toBe('3EB0MEDIA');
    expect(messages[0].mediaMimeType).toBe('audio/ogg');
    expect(messages[0].bodyText).toBeNull();
  });
});

describe('OpenWaWebhookIngestor', () => {
  function ingestor(store = new InMemoryOpenWaDedupeStore()) {
    return new OpenWaWebhookIngestor({ webhookSecret: SECRET, dedupeStore: store });
  }

  function delivery(payload: unknown, idempotencyKey: string) {
    const rawBody = Buffer.from(JSON.stringify(payload));
    return {
      rawBody,
      signatureHeader: sign(rawBody.toString('utf-8')),
      idempotencyKey,
      deliveryId: 'dlv_1',
    };
  }

  it('accepts a signed delivery and returns the normalized message', async () => {
    const outcome = await ingestor().ingest(delivery(MESSAGE_PAYLOAD, 'key-1'));
    expect(outcome.status).toBe('accepted');
    if (outcome.status === 'accepted') {
      expect(outcome.messages).toHaveLength(1);
      expect(outcome.messages[0].providerMessageId).toBe('3EB0MESSAGEID');
    }
  });

  it('rejects a forged signature without touching the dedupe store', async () => {
    const store = new InMemoryOpenWaDedupeStore();
    const rawBody = Buffer.from(JSON.stringify(MESSAGE_PAYLOAD));
    const outcome = await ingestor(store).ingest({
      rawBody,
      signatureHeader: sign(rawBody.toString('utf-8'), 'the-wrong-secret'),
      idempotencyKey: 'key-1',
      deliveryId: 'dlv_1',
    });
    expect(outcome.status).toBe('invalid_signature');
    expect(await store.has('delivery:key-1')).toBe(false);
  });

  it('treats a redelivery with the same idempotency key as a duplicate (replay protection)', async () => {
    const ing = ingestor();
    const first = await ing.ingest(delivery(MESSAGE_PAYLOAD, 'key-1'));
    const second = await ing.ingest(delivery(MESSAGE_PAYLOAD, 'key-1'));
    expect(first.status).toBe('accepted');
    expect(second.status).toBe('duplicate');
  });

  it('treats the same message under a new delivery key as a duplicate (message-level dedupe)', async () => {
    const ing = ingestor();
    const first = await ing.ingest(delivery(MESSAGE_PAYLOAD, 'key-1'));
    const second = await ing.ingest(delivery(MESSAGE_PAYLOAD, 'key-2'));
    expect(first.status).toBe('accepted');
    expect(second.status).toBe('duplicate');
  });

  it('fails closed when no webhook secret is configured', async () => {
    const ing = new OpenWaWebhookIngestor({
      webhookSecret: '',
      dedupeStore: new InMemoryOpenWaDedupeStore(),
    });
    const outcome = await ing.ingest(delivery(MESSAGE_PAYLOAD, 'key-1'));
    expect(outcome.status).toBe('unconfigured');
  });
});
