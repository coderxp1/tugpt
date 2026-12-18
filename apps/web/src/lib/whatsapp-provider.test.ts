import { createHmac } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import { WhatsAppSender } from '../../../worker/src/whatsapp-send';
import {
  OpenWaClient,
  OpenWaProvisioningClient,
} from './whatsapp-openwa';
import {
  WhatsAppProviderError,
  type WhatsAppConnectionRef,
  type WhatsAppProvider,
} from './whatsapp-provider';
import { MetaWhatsAppProvider } from './whatsapp-provider-meta';
import { OpenWaProvider } from './whatsapp-provider-openwa';

/**
 * Provider contract conformance tests (migration 20261129000049).
 *
 * The same contract assertions run against BOTH implementations of
 * whatsapp-provider.ts. Where the providers genuinely differ, the
 * difference is itself the assertion: the per-provider describes pin
 * each side's explicit `unsupported` / capability answers, and the
 * cross-provider describe pins that the two do not converge.
 *
 * TRANSPORT IS MOCKED for both providers: the OpenWA gateway is a
 * stubbed fetch (no OpenWA deployment exists in this environment), and
 * the Meta send port is the REAL WhatsAppSender class driven by a
 * stubbed fetch (no Meta API is called). Webhook normalization and
 * signature verification run the real production code on both sides.
 */

const SECRET = 'contract-test-secret';
const GATEWAY_KEY = 'gw-' + 'test-key';

function sign(body: string): string {
  return `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
}

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

// --- Meta fixtures -----------------------------------------------------------

const META_REF: WhatsAppConnectionRef = {
  connectionId: 'cccccccc-0000-0000-0000-0000000000a1',
  provider: 'meta',
  providerConnectionIdentifier: '1234567890',
};

const META_PAYLOAD = {
  object: 'whatsapp_business_account',
  entry: [
    {
      changes: [
        {
          field: 'messages',
          value: {
            metadata: { phone_number_id: '1234567890' },
            messages: [
              {
                id: 'wamid.1',
                from: '34600111222',
                timestamp: '1700000000',
                type: 'text',
                text: { body: 'hola' },
              },
            ],
            statuses: [
              { id: 'wamid.0', status: 'delivered', timestamp: '1700000001' },
            ],
          },
        },
      ],
    },
  ],
};

function makeMetaProvider(outboundGate: () => boolean = () => true) {
  const fetchImpl = vi.fn(async () =>
    jsonResponse(200, { messages: [{ id: 'wamid.sent.1' }] })
  );
  const sender = new WhatsAppSender({ fetchImpl: fetchImpl as never });
  const provider: WhatsAppProvider = new MetaWhatsAppProvider({
    sendPort: sender,
    resolveAccessToken: async () => 'meta-token',
    connectionStatusLookup: async () => ({
      status: 'active',
      phoneNumber: '+34600111222',
    }),
    outboundGate,
  });
  return { provider, fetchImpl };
}

// --- OpenWA fixtures ---------------------------------------------------------

const OPENWA_SESSION_ID = '0a941dac-a965-45e7-b318-74ae8be134f0';

const OPENWA_REF: WhatsAppConnectionRef = {
  connectionId: 'cccccccc-0000-0000-0000-0000000000a2',
  provider: 'openwa',
  providerConnectionIdentifier: OPENWA_SESSION_ID,
};

const OPENWA_PAYLOAD = {
  event: 'message.received',
  sessionId: OPENWA_SESSION_ID,
  data: {
    id: 'ow-msg-1',
    from: '34600111222@c.us',
    chatId: '34600111222@c.us',
    type: 'text',
    body: 'hola',
    timestamp: 1700000000,
  },
};

function openWaFetch(routes: Record<string, () => unknown>) {
  return vi.fn(async (url: string, init: { method: string }) => {
    const path = new URL(url).pathname;
    const handler = routes[`${init.method} ${path}`];
    if (!handler) return jsonResponse(404, { message: 'not found' });
    const result = handler();
    if (result instanceof Error) throw result;
    if (typeof result === 'object' && result !== null && 'httpStatus' in result) {
      const r = result as { httpStatus: number; body: unknown };
      return jsonResponse(r.httpStatus, r.body);
    }
    return jsonResponse(200, result);
  });
}

function makeOpenWaProvider(
  fetchImpl: ReturnType<typeof openWaFetch>,
  outboundGate: () => boolean = () => true
) {
  const client = new OpenWaClient({
    baseUrl: 'http://127.0.0.1:2785',
    apiKey: GATEWAY_KEY,
    allowedSessionIds: [OPENWA_SESSION_ID],
    fetchImpl: fetchImpl as never,
    outboundGate,
  });
  const provisioning = new OpenWaProvisioningClient({
    baseUrl: 'http://127.0.0.1:2785',
    apiKey: GATEWAY_KEY,
    fetchImpl: fetchImpl as never,
  });
  return new OpenWaProvider({ client, provisioning });
}

const OPENWA_ROUTES = {
  [`GET /api/sessions/${OPENWA_SESSION_ID}`]: () => ({
    id: OPENWA_SESSION_ID,
    name: 'org-a',
    status: 'ready',
    phone: '34600111222',
  }),
  [`GET /api/sessions/${OPENWA_SESSION_ID}/qr`]: () => ({
    qrCode: 'data:image/png;base64,AAAA',
    status: 'qr_ready',
  }),
  [`POST /api/sessions/${OPENWA_SESSION_ID}/start`]: () => ({}),
  [`POST /api/sessions/${OPENWA_SESSION_ID}/logout`]: () => ({}),
  [`POST /api/sessions/${OPENWA_SESSION_ID}/messages/send-text`]: () => ({
    messageId: 'ow-sent-1',
  }),
  'POST /api/sessions': () => ({
    id: OPENWA_SESSION_ID,
    name: 'org-a',
    status: 'created',
    phone: null,
  }),
};

// --- The shared contract -----------------------------------------------------

describe.each([
  {
    name: 'meta',
    ref: META_REF,
    payload: META_PAYLOAD,
    make: () => makeMetaProvider().provider,
    makeGateOff: () => makeMetaProvider(() => false).provider,
  },
  {
    name: 'openwa',
    ref: OPENWA_REF,
    payload: OPENWA_PAYLOAD,
    make: () => makeOpenWaProvider(openWaFetch({ ...OPENWA_ROUTES })),
    makeGateOff: () =>
      makeOpenWaProvider(openWaFetch({ ...OPENWA_ROUTES }), () => false),
  },
])('WhatsApp provider contract — $name', ({ ref, payload, make, makeGateOff }) => {
  it('verifies a correctly signed webhook and refuses tampering and blank secrets', () => {
    const provider: WhatsAppProvider = make();
    const body = Buffer.from(JSON.stringify(payload));
    expect(provider.verifyWebhookSignature(body, sign(body.toString()), SECRET)).toBe(true);
    expect(provider.verifyWebhookSignature(body, sign('other'), SECRET)).toBe(false);
    expect(provider.verifyWebhookSignature(body, sign(body.toString()), '')).toBe(false);
  });

  it('normalizes an inbound text message into the shared shape', () => {
    const provider = make();
    const inbound = provider.normalizeInboundWebhook(payload);
    expect(inbound.messages).toHaveLength(1);
    expect(inbound.messages[0]).toMatchObject({
      providerConnectionIdentifier: ref.providerConnectionIdentifier,
      contactIdentifier: '34600111222',
      messageKind: 'text',
      bodyText: 'hola',
    });
  });

  it('normalizes malformed payloads to empty, never throws', () => {
    const provider = make();
    expect(provider.normalizeInboundWebhook(null)).toEqual({
      messages: [],
      statuses: [],
      deliveryStatuses: [],
      sessionEvents: [],
    });
    expect(provider.normalizeInboundWebhook('junk')).toEqual({
      messages: [],
      statuses: [],
      deliveryStatuses: [],
      sessionEvents: [],
    });
  });

  it('sends a text message and returns the provider message id', async () => {
    const provider = make();
    const result = await provider.sendText({
      connection: ref,
      to: ref.provider === 'meta' ? '34600999888' : '34600999888@c.us',
      body: 'respuesta',
    });
    expect(typeof result.providerMessageId).toBe('string');
    expect(result.providerMessageId.length).toBeGreaterThan(0);
  });

  it('refuses to send while the kill switch is off, before any provider call', async () => {
    const provider = makeGateOff();
    await expect(
      provider.sendText({
        connection: ref,
        to: ref.provider === 'meta' ? '34600999888' : '34600999888@c.us',
        body: 'respuesta',
      })
    ).rejects.toMatchObject({
      name: 'WhatsAppProviderError',
      kind: 'permanent',
      code: 'outbound_disabled',
    });
  });

  it('refuses a connection belonging to the other provider', async () => {
    const provider = make();
    const foreign: WhatsAppConnectionRef = {
      ...ref,
      provider: ref.provider === 'meta' ? 'openwa' : 'meta',
    };
    await expect(provider.getSessionStatus(foreign)).rejects.toMatchObject({
      name: 'WhatsAppProviderError',
      code: 'provider_mismatch',
    });
  });

  it('classifies unknown errors as transient/unknown', () => {
    const provider = make();
    const classified = provider.classifyError(new Error('boom'));
    expect(classified).toBeInstanceOf(WhatsAppProviderError);
    expect(classified.kind).toBe('transient');
    expect(classified.code).toBe('unknown');
    expect(classified.providerId).toBe(provider.providerId);
  });
});

// --- Meta-specific contract answers ------------------------------------------

describe('Meta provider — explicit differences', () => {
  it('reports the registration connection model and webhook statuses', () => {
    const { provider } = makeMetaProvider();
    expect(provider.capabilities).toEqual({
      provisionableConnections: false,
      qrConnection: false,
      sessionLifecycle: false,
      deliveryStatuses: 'webhook_statuses',
      sendIdempotencyKey: false,
      connectionModel: 'registration',
    });
  });

  it('answers unsupported, with reasons, for provisioning, QR and lifecycle', async () => {
    const { provider } = makeMetaProvider();
    await expect(provider.connectAccount({ displayName: 'Org' })).resolves.toEqual({
      kind: 'unsupported',
      reason: 'meta_connections_are_registered_not_provisioned',
    });
    await expect(provider.getQrCode(META_REF)).resolves.toEqual({
      kind: 'unsupported',
      reason: 'meta_connections_do_not_use_qr',
    });
    await expect(provider.reconnect(META_REF)).resolves.toEqual({
      kind: 'unsupported',
      reason: 'meta_has_no_gateway_session_to_restart',
    });
    await expect(provider.disconnect(META_REF)).resolves.toEqual({
      kind: 'unsupported',
      reason: 'meta_disconnect_is_a_connection_record_change',
    });
  });

  it('reads session status from the connection record, raw status preserved', async () => {
    const { provider } = makeMetaProvider();
    await expect(provider.getSessionStatus(META_REF)).resolves.toEqual({
      state: 'connected',
      providerStatus: 'active',
      phoneNumber: '+34600111222',
      source: 'connection_record',
    });
  });

  it('normalizes delivery statuses and no session events', () => {
    const { provider } = makeMetaProvider();
    const inbound = provider.normalizeInboundWebhook(META_PAYLOAD);
    expect(inbound.statuses).toEqual([
      {
        providerMessageId: 'wamid.0',
        status: 'delivered',
        providerTimestamp: '2023-11-14T22:13:21.000Z',
      },
    ]);
    expect(inbound.deliveryStatuses).toEqual([
      {
        providerMessageId: 'wamid.0',
        deliveryState: 'delivered',
        providerStatus: 'delivered',
        providerAck: null,
        providerEvent: 'statuses',
        chatId: null,
        participant: null,
        providerTimestamp: '2023-11-14T22:13:21.000Z',
      },
    ]);
    expect(inbound.sessionEvents).toEqual([]);
  });

  it('refuses to send without a provisioned token, as a permanent error', async () => {
    const provider = new MetaWhatsAppProvider({
      sendPort: new WhatsAppSender({
        fetchImpl: vi.fn(async () => jsonResponse(200, {})) as never,
      }),
      resolveAccessToken: async () => null,
      connectionStatusLookup: async () => null,
      outboundGate: () => true,
    });
    await expect(
      provider.sendText({ connection: META_REF, to: '34600999888', body: 'x' })
    ).rejects.toMatchObject({ kind: 'permanent', code: 'missing_credential' });
  });

  it('classifies a Meta 4xx refusal as permanent/provider_refused', async () => {
    const sender = new WhatsAppSender({
      fetchImpl: vi.fn(async () =>
        jsonResponse(400, { error: { message: 'bad number' } })
      ) as never,
    });
    const provider = new MetaWhatsAppProvider({
      sendPort: sender,
      resolveAccessToken: async () => 'meta-token',
      connectionStatusLookup: async () => null,
      outboundGate: () => true,
    });
    await expect(
      provider.sendText({ connection: META_REF, to: '34600999888', body: 'x' })
    ).rejects.toMatchObject({
      name: 'WhatsAppProviderError',
      kind: 'permanent',
      code: 'provider_refused',
      status: 400,
    });
  });
});

// --- OpenWA-specific contract answers -----------------------------------------

describe('OpenWA provider — explicit differences', () => {
  it('reports the gateway-session model and normalized webhook delivery statuses', () => {
    const provider = makeOpenWaProvider(openWaFetch({ ...OPENWA_ROUTES }));
    expect(provider.capabilities).toEqual({
      provisionableConnections: true,
      qrConnection: true,
      sessionLifecycle: true,
      deliveryStatuses: 'webhook_statuses',
      sendIdempotencyKey: true,
      connectionModel: 'gateway_session',
    });
  });

  it('normalizes message.ack webhooks into the shared delivery vocabulary', () => {
    const provider = makeOpenWaProvider(openWaFetch({ ...OPENWA_ROUTES }));
    const inbound = provider.normalizeInboundWebhook({
      event: 'message.ack',
      sessionId: OPENWA_SESSION_ID,
      data: {
        id: 'ow-msg-9',
        messageId: 'ow-msg-9',
        status: 'read',
        ack: 3,
        chatId: '34600111222@c.us',
      },
    });
    expect(inbound.messages).toEqual([]);
    expect(inbound.statuses).toEqual([]);
    expect(inbound.deliveryStatuses).toEqual([
      {
        providerMessageId: 'ow-msg-9',
        deliveryState: 'read',
        providerStatus: 'read',
        providerAck: 3,
        providerEvent: 'message.ack',
        chatId: '34600111222@c.us',
        participant: null,
        providerTimestamp: null,
      },
    ]);
  });

  it('provisions a session through the provisioning client', async () => {
    const provider = makeOpenWaProvider(openWaFetch({ ...OPENWA_ROUTES }));
    await expect(provider.connectAccount({ displayName: 'Org A' })).resolves.toEqual({
      kind: 'session_created',
      providerConnectionIdentifier: OPENWA_SESSION_ID,
      status: {
        state: 'pending',
        providerStatus: 'created',
        phoneNumber: null,
        source: 'provider_api',
      },
    });
  });

  it('refuses to provision without a provisioning client', async () => {
    const client = new OpenWaClient({
      baseUrl: 'http://127.0.0.1:2785',
      apiKey: GATEWAY_KEY,
      allowedSessionIds: [OPENWA_SESSION_ID],
      fetchImpl: vi.fn() as never,
    });
    const provider = new OpenWaProvider({ client });
    await expect(provider.connectAccount({ displayName: 'Org' })).rejects.toMatchObject({
      kind: 'permanent',
      code: 'provisioning_not_configured',
    });
  });

  it('returns the QR code while the session waits for a scan', async () => {
    const provider = makeOpenWaProvider(openWaFetch({ ...OPENWA_ROUTES }));
    const qr = await provider.getQrCode(OPENWA_REF);
    expect(qr.kind).toBe('qr_code');
    if (qr.kind === 'qr_code') {
      expect(qr.dataUrl).toBe('data:image/png;base64,AAAA');
      expect(qr.status.state).toBe('qr_ready');
    }
  });

  it('maps gateway session status, raw vocabulary preserved', async () => {
    const provider = makeOpenWaProvider(openWaFetch({ ...OPENWA_ROUTES }));
    await expect(provider.getSessionStatus(OPENWA_REF)).resolves.toEqual({
      state: 'connected',
      providerStatus: 'ready',
      phoneNumber: '34600111222',
      source: 'provider_api',
    });
  });

  it('applies reconnect (start) and disconnect (logout)', async () => {
    const provider = makeOpenWaProvider(openWaFetch({ ...OPENWA_ROUTES }));
    const reconnected = await provider.reconnect(OPENWA_REF);
    expect(reconnected.kind).toBe('applied');
    const disconnected = await provider.disconnect(OPENWA_REF);
    expect(disconnected.kind).toBe('applied');
  });

  it('carries session events and no delivery statuses from webhooks', () => {
    const provider = makeOpenWaProvider(openWaFetch({ ...OPENWA_ROUTES }));
    const inbound = provider.normalizeInboundWebhook({
      event: 'session.status',
      sessionId: OPENWA_SESSION_ID,
      data: { status: 'ready' },
    });
    expect(inbound.messages).toEqual([]);
    expect(inbound.statuses).toEqual([]);
    expect(inbound.sessionEvents).toEqual([
      {
        event: 'session.status',
        providerConnectionIdentifier: OPENWA_SESSION_ID,
        status: 'ready',
        qr: null,
      },
    ]);
  });

  it('classifies a gateway 4xx as permanent/provider_refused and scope errors by code', async () => {
    const refusing = makeOpenWaProvider(
      openWaFetch({
        [`GET /api/sessions/${OPENWA_SESSION_ID}`]: () => ({
          httpStatus: 403,
          body: { message: 'key not authorized for session' },
        }),
      })
    );
    await expect(refusing.getSessionStatus(OPENWA_REF)).rejects.toMatchObject({
      kind: 'permanent',
      code: 'provider_refused',
      status: 403,
    });

    const provider = makeOpenWaProvider(openWaFetch({ ...OPENWA_ROUTES }));
    const foreign: WhatsAppConnectionRef = {
      ...OPENWA_REF,
      providerConnectionIdentifier: '8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a',
    };
    await expect(provider.getSessionStatus(foreign)).rejects.toMatchObject({
      kind: 'permanent',
      code: 'session_out_of_scope',
    });
  });
});

// --- The difference itself -----------------------------------------------------

describe('cross-provider', () => {
  it('the two connection models do not converge', () => {
    const meta = makeMetaProvider().provider;
    const openwa = makeOpenWaProvider(openWaFetch({ ...OPENWA_ROUTES }));
    expect(meta.capabilities.connectionModel).not.toBe(
      openwa.capabilities.connectionModel
    );
    expect(meta.capabilities.qrConnection).not.toBe(openwa.capabilities.qrConnection);
  });
});
