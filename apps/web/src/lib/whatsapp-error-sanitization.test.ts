/**
 * Error-sanitization guarantee (ChatGPT reply #15 section 7): arbitrary
 * upstream error text must not be able to escape into customer-visible
 * responses. These tests feed the provider layer deliberately hostile
 * upstream errors — carrying the gateway's brand name, internal URLs,
 * credential-shaped strings, phone numbers / chat ids, and stack-like
 * prose — and assert that:
 *
 *   - every customer-visible message is exactly the TuGPT-owned stable
 *     message for its error code (selected from the contract table,
 *     never copied from the source error);
 *   - the upstream's words survive ONLY as the sanitized internal
 *     diagnostic (non-enumerable on the error, so JSON.stringify
 *     cannot carry it), with brand, URLs, credentials and numbers
 *     stripped;
 *   - the internal log channel receives the sanitized diagnostic and
 *     never the raw hostile text.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultLogger } from '@tugpt/observability';
import {
  OpenWaClient,
  OpenWaError,
  OpenWaOutboundDisabledError,
  OpenWaScopeError,
} from './whatsapp-openwa';
import { OpenWaProvider } from './whatsapp-provider-openwa';
import { MetaWhatsAppProvider } from './whatsapp-provider-meta';
import {
  createWhatsAppProviderForConnection,
  WhatsAppProviderRoutingError,
} from './whatsapp-provider-factory';
import {
  InboundGateUnavailableError,
  resolveInboundGate,
} from './whatsapp-inbound-gate';
import {
  stableWhatsAppProviderErrorMessage,
  WhatsAppProviderError,
  type WhatsAppConnectionRef,
} from './whatsapp-provider';
import {
  sanitizeUpstreamDiagnostic,
  UPSTREAM_DIAGNOSTIC_MAX_LENGTH,
} from './whatsapp-error-sanitization';

const SESSION_ID = '0a941dac-a965-45e7-b318-74ae8be134f0';
const OTHER_SESSION_ID = '8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a';

const OPENWA_REF: WhatsAppConnectionRef = {
  connectionId: 'conn-openwa-1',
  provider: 'openwa',
  providerConnectionIdentifier: SESSION_ID,
};
const META_REF: WhatsAppConnectionRef = {
  connectionId: 'conn-meta-1',
  provider: 'meta',
  providerConnectionIdentifier: '1234567890',
};

/** One hostile string carrying every class of material that must never
 *  reach a customer: the gateway brand, an internal URL, a public URL
 *  with a key, a Bearer token, a key=value secret, a chat id, a phone
 *  number, and a stack-like second line. */
const HOSTILE =
  'OpenWA exploded at https://openwa.internal.example:2785/api/sessions ' +
  'Bearer abc.def.ghi token=supersecretvalue for 34611223344@c.us ' +
  'call +34 611 223 344 see https://evil.example/x?key=sk-1234567890abcdef ' +
  'contact admin@gateway-ops.example\n' +
  '    at GatewayClient.request (https://openwa.internal.example/app.js:10:5)';

const HOSTILE_FRAGMENTS = [
  'openwa',
  'http://',
  'https://',
  'internal.example',
  'evil.example',
  'gateway-ops.example',
  'abc.def.ghi',
  'supersecretvalue',
  '34611223344',
  'sk-1234',
  'GatewayClient.request',
];

function expectClean(text: string, label: string) {
  const lower = text.toLowerCase();
  for (const fragment of HOSTILE_FRAGMENTS) {
    expect(lower, `${label} leaked fragment ${JSON.stringify(fragment)}`).not.toContain(
      fragment.toLowerCase()
    );
  }
}

/**
 * For internal channels (the log): every fragment of raw upstream TEXT
 * must be absent, but the structured internal provider id is a
 * legitimate internal identifier, not upstream text — internal records
 * may retain the upstream identity; free text may not escape unsanitized.
 */
function expectNoRawUpstreamText(text: string, label: string) {
  const lower = text.toLowerCase();
  for (const fragment of HOSTILE_FRAGMENTS) {
    if (fragment === 'openwa') continue;
    expect(lower, `${label} leaked fragment ${JSON.stringify(fragment)}`).not.toContain(
      fragment.toLowerCase()
    );
  }
}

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
    apiKey: '<redacted>',
    allowedSessionIds: [SESSION_ID],
    fetchImpl: fetchImpl as never,
    outboundGate: () => true,
    ...extra,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('sanitizeUpstreamDiagnostic', () => {
  it('neutralizes brand, URLs, hosts, credentials, chat ids, phones and emails', () => {
    const out = sanitizeUpstreamDiagnostic(new Error(HOSTILE));
    expectClean(out, 'diagnostic');
    expect(out).toContain('[url]');
    expect(out).toContain('gateway exploded');
    expect(out).toContain('Bearer [redacted]');
    expect(out).toContain('token=[redacted]');
    expect(out).toContain('[chat-id]');
    expect(out).toContain('[number]');
    expect(out).toContain('[email]');
  });

  it('keeps only the first line, strips control characters and truncates', () => {
    const out = sanitizeUpstreamDiagnostic(`first line\nsecond line with secrets`);
    expect(out).toBe('first line');
    const long = sanitizeUpstreamDiagnostic('x'.repeat(1000));
    expect(long.length).toBeLessThanOrEqual(UPSTREAM_DIAGNOSTIC_MAX_LENGTH + 1);
    expect(sanitizeUpstreamDiagnostic('a\u0001b')).toBe('a b');
  });

  it('handles non-Error inputs', () => {
    expect(sanitizeUpstreamDiagnostic('OpenWA down')).toBe('gateway down');
    expect(sanitizeUpstreamDiagnostic({ message: 'OpenWA down' })).toBe('gateway down');
    expect(sanitizeUpstreamDiagnostic(42)).toBe('42');
    expect(
      sanitizeUpstreamDiagnostic('connect ECONNREFUSED 127.0.0.1:2785')
    ).toContain('[host]');
  });
});

describe('gateway client error text', () => {
  it('a hostile network failure yields the stable message and a sanitized diagnostic', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error(HOSTILE);
    });
    const err = await clientWith(fetchImpl)
      .getSession(SESSION_ID)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpenWaError);
    const openWaErr = err as OpenWaError;
    expect(openWaErr.message).toBe('WhatsApp gateway request failed before a response');
    expectClean(openWaErr.message, 'client message');
    expect(openWaErr.kind).toBe('transient');
    expect(openWaErr.diagnostic).toBeDefined();
    expectClean(openWaErr.diagnostic as string, 'client diagnostic');
    expect(openWaErr.diagnostic).toContain('[url]');
    // The diagnostic is non-enumerable: serializing the error cannot carry it.
    expect(JSON.stringify(openWaErr)).not.toContain('[redacted]');
    expect(JSON.stringify(openWaErr)).not.toContain('exploded');
  });

  it('a hostile upstream error BODY never enters the client error message', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(502, { message: HOSTILE, error: { message: HOSTILE } })
    );
    const err = await clientWith(fetchImpl)
      .getSession(SESSION_ID)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpenWaError);
    expect((err as OpenWaError).message).toBe(
      'WhatsApp gateway refused the request with HTTP 502'
    );
    expectClean((err as OpenWaError).message, 'client message');
    expect((err as OpenWaError).kind).toBe('transient');
    expect((err as OpenWaError).status).toBe(502);
  });

  it('an unparseable upstream response yields the stable unreadable-response error', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError(HOSTILE);
      },
    }));
    const err = await clientWith(fetchImpl)
      .getSession(SESSION_ID)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpenWaError);
    expect((err as OpenWaError).message).toBe(
      'WhatsApp gateway returned an unreadable response'
    );
    expectClean((err as OpenWaError).diagnostic as string, 'client diagnostic');
  });

  it('the scope refusal names no session id', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, {}));
    const err = await clientWith(fetchImpl)
      .getSession(OTHER_SESSION_ID)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpenWaScopeError);
    expect((err as Error).message).not.toContain(OTHER_SESSION_ID);
  });
});

describe('adapter classification boundary (gateway provider)', () => {
  function providerWith(fetchImpl: unknown) {
    return new OpenWaProvider({ client: clientWith(fetchImpl) });
  }

  it('classifies a hostile OpenWaError to the stable table message; diagnostic is sanitized and logged', async () => {
    const logSpy = vi
      .spyOn(defaultLogger, 'error')
      .mockImplementation(() => undefined);
    const provider = providerWith(vi.fn(async () => jsonResponse(200, {})));
    const classified = provider.classifyError(
      new OpenWaError(HOSTILE, 'permanent', 403)
    );
    expect(classified).toBeInstanceOf(WhatsAppProviderError);
    expect(classified.message).toBe(stableWhatsAppProviderErrorMessage('provider_refused'));
    expect(classified.code).toBe('provider_refused');
    expect(classified.kind).toBe('permanent');
    expect(classified.status).toBe(403);
    expectClean(classified.message, 'classified message');
    expect(classified.internalDiagnostic).toBeDefined();
    expectClean(classified.internalDiagnostic as string, 'classified diagnostic');
    // The internal log received the sanitized diagnostic, and no raw
    // upstream text (the structured internal provider id is not text).
    expect(logSpy).toHaveBeenCalled();
    const logged = JSON.stringify(logSpy.mock.calls);
    expectNoRawUpstreamText(logged, 'internal log');
    expect(logged).toContain('[redacted]');
    // Serializing the classified error cannot carry the diagnostic out.
    expect(JSON.stringify(classified)).not.toContain('exploded');
  });

  it('classifies an arbitrary hostile Error as unknown with the stable message', () => {
    vi.spyOn(defaultLogger, 'error').mockImplementation(() => undefined);
    const provider = providerWith(vi.fn(async () => jsonResponse(200, {})));
    const classified = provider.classifyError(new Error(HOSTILE));
    expect(classified.code).toBe('unknown');
    expect(classified.kind).toBe('transient');
    expect(classified.message).toBe(stableWhatsAppProviderErrorMessage('unknown'));
    expectClean(classified.internalDiagnostic as string, 'classified diagnostic');
  });

  it('classifies a hostile scope error without copying its text', () => {
    vi.spyOn(defaultLogger, 'error').mockImplementation(() => undefined);
    const provider = providerWith(vi.fn(async () => jsonResponse(200, {})));
    const classified = provider.classifyError(new OpenWaScopeError(HOSTILE));
    expect(classified.code).toBe('session_out_of_scope');
    expect(classified.message).toBe(
      stableWhatsAppProviderErrorMessage('session_out_of_scope')
    );
    expectClean(classified.message, 'classified message');
  });

  it('the kill-switch classification carries the stable outbound_disabled message', () => {
    vi.spyOn(defaultLogger, 'error').mockImplementation(() => undefined);
    const provider = providerWith(vi.fn(async () => jsonResponse(200, {})));
    const classified = provider.classifyError(new OpenWaOutboundDisabledError());
    expect(classified.code).toBe('outbound_disabled');
    expect(classified.message).toBe(
      stableWhatsAppProviderErrorMessage('outbound_disabled')
    );
  });

  it('end to end: a hostile network failure surfaces only the stable provider_unavailable message', async () => {
    vi.spyOn(defaultLogger, 'error').mockImplementation(() => undefined);
    const fetchImpl = vi.fn(async () => {
      throw new Error(
        'connect ECONNREFUSED 127.0.0.1:2785 via OpenWA https://openwa.internal.example/'
      );
    });
    const provider = providerWith(fetchImpl);
    const err = await provider
      .getSessionStatus(OPENWA_REF)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WhatsAppProviderError);
    const providerErr = err as WhatsAppProviderError;
    expect(providerErr.code).toBe('provider_unavailable');
    expect(providerErr.message).toBe(
      stableWhatsAppProviderErrorMessage('provider_unavailable')
    );
    expectClean(providerErr.message, 'end-to-end message');
    // The internal diagnostic retains the useful, sanitized cause.
    expect(providerErr.internalDiagnostic).toContain('[host]');
    expect(providerErr.internalDiagnostic).not.toContain('127.0.0.1');
    expectClean(providerErr.internalDiagnostic as string, 'end-to-end diagnostic');
  });

  it('connectAccount without provisioning refuses with the stable table message', async () => {
    const provider = providerWith(vi.fn(async () => jsonResponse(200, {})));
    const err = await provider
      .connectAccount({ displayName: 'Test' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WhatsAppProviderError);
    expect((err as WhatsAppProviderError).code).toBe('provisioning_not_configured');
    expect((err as WhatsAppProviderError).message).toBe(
      stableWhatsAppProviderErrorMessage('provisioning_not_configured')
    );
  });
});

describe('adapter classification boundary (Meta provider)', () => {
  it('a hostile WhatsAppSendError-shaped failure classifies to the stable message', async () => {
    vi.spyOn(defaultLogger, 'error').mockImplementation(() => undefined);
    const hostileSendError = new Error(HOSTILE) as Error & {
      kind: string;
      status: number;
    };
    hostileSendError.name = 'WhatsAppSendError';
    hostileSendError.kind = 'permanent';
    hostileSendError.status = 400;
    const provider = new MetaWhatsAppProvider({
      sendPort: {
        sendText: async () => {
          throw hostileSendError;
        },
      },
      resolveAccessToken: async () => 'meta-token',
      connectionStatusLookup: async () => null,
      outboundGate: () => true,
    });
    const err = await provider
      .sendText({ connection: META_REF, to: '34600999888', body: 'x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WhatsAppProviderError);
    const providerErr = err as WhatsAppProviderError;
    expect(providerErr.code).toBe('provider_refused');
    expect(providerErr.status).toBe(400);
    expect(providerErr.message).toBe(
      stableWhatsAppProviderErrorMessage('provider_refused')
    );
    expectClean(providerErr.internalDiagnostic as string, 'meta diagnostic');
  });
});

describe('routing and inbound-gate error text', () => {
  function failingAdminClient(error: { message: string; code: string }) {
    const chain = {
      select: () => chain,
      eq: () => chain,
      maybeSingle: async () => ({ data: null, error }),
    };
    return {
      from: () => chain,
      rpc: async () => ({ data: null, error: null }),
    };
  }

  it('a hostile database error behind routing yields the stable routing message', async () => {
    const adminClient = failingAdminClient({ message: HOSTILE, code: 'PGRST500' });
    const err = await createWhatsAppProviderForConnection(
      { adminClient, registry: {} as never },
      { organizationId: 'org-1', connectionId: 'conn-1' }
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WhatsAppProviderRoutingError);
    const routingErr = err as WhatsAppProviderRoutingError;
    expect(routingErr.code).toBe('routing_unavailable');
    expect(routingErr.message).toBe('WhatsApp provider routing is temporarily unavailable');
    expectClean(routingErr.message, 'routing message');
    expectClean(routingErr.internalDiagnostic as string, 'routing diagnostic');
  });

  it('a hostile database error behind the inbound gate yields the stable gate message', async () => {
    vi.spyOn(defaultLogger, 'error').mockImplementation(() => undefined);
    const adminClient = failingAdminClient({ message: HOSTILE, code: 'PGRST500' });
    const err = await resolveInboundGate(adminClient, ['1234567890'], null).catch(
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(InboundGateUnavailableError);
    expect((err as Error).message).toBe(
      'WhatsApp inbound gate is temporarily unavailable'
    );
    expectClean(
      (err as InboundGateUnavailableError).internalDiagnostic as string,
      'gate diagnostic'
    );
  });
});
