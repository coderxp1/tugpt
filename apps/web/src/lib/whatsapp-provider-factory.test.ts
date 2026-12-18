import { describe, it, expect, vi } from 'vitest';
import {
  createWhatsAppProviderForConnection,
  WhatsAppProviderRoutingError,
  WHATSAPP_OPENWA_PROVIDER_FLAG_KEY,
  type WhatsAppProviderRegistry,
} from './whatsapp-provider-factory';
import type {
  WhatsAppConnectionRef,
  WhatsAppProvider,
  WhatsAppProviderId,
} from './whatsapp-provider';

/**
 * Provider construction / routing tests.
 *
 * The admin client is a stub shaped like the service-role Supabase
 * client the factory consumes (a whatsapp_connections lookup scoped by
 * id AND organization_id, and the is_feature_enabled RPC). No database
 * and no gateway are contacted. The builders are spies: the routing
 * rules are proven by WHICH builder ran — or, for the flag-off and
 * mismatch cases, by the fact that none did.
 */

const ORG_A = 'aaaaaaaa-0000-0000-0000-0000000000a1';
const ORG_B = 'bbbbbbbb-0000-0000-0000-0000000000b1';
const META_CONNECTION_ID = 'cccccccc-0000-0000-0000-0000000000a1';
const OPENWA_CONNECTION_ID = 'cccccccc-0000-0000-0000-0000000000a2';
const OPENWA_SESSION_ID = '0a941dac-a965-45e7-b318-74ae8be134f0';

interface ConnectionRow {
  id: string;
  organization_id: string;
  provider: string;
  provider_phone_number_id: string;
}

const ROWS: ConnectionRow[] = [
  {
    id: META_CONNECTION_ID,
    organization_id: ORG_A,
    provider: 'meta',
    provider_phone_number_id: '1234567890',
  },
  {
    id: OPENWA_CONNECTION_ID,
    organization_id: ORG_A,
    provider: 'openwa',
    provider_phone_number_id: OPENWA_SESSION_ID,
  },
];

function stubProvider(providerId: WhatsAppProviderId): WhatsAppProvider {
  return { providerId } as unknown as WhatsAppProvider;
}

function makeFactory({
  rows = ROWS,
  flagEnabled = false,
  flagError = null as { message: string } | null,
  lookupError = null as { message: string } | null,
} = {}) {
  const rpc = vi.fn(
    async (
      fn: string,
      args: Record<string, unknown>
    ): Promise<{ data: boolean | null; error: { message: string } | null }> => {
      expect(fn).toBe('is_feature_enabled');
      void args;
      if (flagError) return { data: null, error: flagError };
      return { data: flagEnabled, error: null };
    }
  );
  const adminClient = {
    from: vi.fn((table: string) => {
      expect(table).toBe('whatsapp_connections');
      const filters: Record<string, unknown> = {};
      const chain = {
        select: () => chain,
        eq: (column: string, value: unknown) => {
          filters[column] = value;
          return chain;
        },
        maybeSingle: async () => {
          if (lookupError) return { data: null, error: lookupError };
          // The stub honours the factory's own scoping: a row matches
          // only when BOTH the id and the organization filter match it,
          // exactly as the SQL the factory issues would behave.
          const row =
            rows.find(
              (r) => r.id === filters.id && r.organization_id === filters.organization_id
            ) ?? null;
          return { data: row, error: null };
        },
      };
      return chain;
    }),
    rpc,
  };
  const builders = {
    meta: vi.fn(
      async (): Promise<WhatsAppProvider> => stubProvider('meta')
    ) as unknown as (
      connection: WhatsAppConnectionRef
    ) => Promise<WhatsAppProvider>,
    openwa: vi.fn(
      async (): Promise<WhatsAppProvider> => stubProvider('openwa')
    ) as unknown as (
      connection: WhatsAppConnectionRef
    ) => Promise<WhatsAppProvider>,
  };
  const registry: WhatsAppProviderRegistry = builders;
  return { deps: { adminClient, registry }, builders, rpc };
}

async function expectRoutingError(
  promise: Promise<unknown>,
  code: string
): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(WhatsAppProviderRoutingError);
  await expect(promise).rejects.toMatchObject({ code });
}

describe('provider routing — Meta', () => {
  it('constructs the Meta provider from the discriminator, flag never consulted', async () => {
    const { deps, builders, rpc } = makeFactory({ flagEnabled: false });
    const { provider, connection } = await createWhatsAppProviderForConnection(deps, {
      organizationId: ORG_A,
      connectionId: META_CONNECTION_ID,
    });
    expect(provider.providerId).toBe('meta');
    expect(connection).toEqual({
      connectionId: META_CONNECTION_ID,
      provider: 'meta',
      providerConnectionIdentifier: '1234567890',
    });
    expect(builders.meta).toHaveBeenCalledTimes(1);
    expect(builders.meta).toHaveBeenCalledWith(connection);
    expect(builders.openwa).not.toHaveBeenCalled();
    // Meta is unaffected by the OpenWA flag: the RPC is not even asked.
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('provider routing — OpenWA flag', () => {
  it('flag off: refuses with provider_not_enabled and never invokes the builder', async () => {
    const { deps, builders, rpc } = makeFactory({ flagEnabled: false });
    await expectRoutingError(
      createWhatsAppProviderForConnection(deps, {
        organizationId: ORG_A,
        connectionId: OPENWA_CONNECTION_ID,
      }),
      'provider_not_enabled'
    );
    expect(builders.openwa).not.toHaveBeenCalled();
    expect(builders.meta).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledWith('is_feature_enabled', {
      p_organization_id: ORG_A,
      p_flag_key: WHATSAPP_OPENWA_PROVIDER_FLAG_KEY,
    });
  });

  it('flag on: constructs the OpenWA provider for the resolved connection', async () => {
    const { deps, builders } = makeFactory({ flagEnabled: true });
    const { provider, connection } = await createWhatsAppProviderForConnection(deps, {
      organizationId: ORG_A,
      connectionId: OPENWA_CONNECTION_ID,
    });
    expect(provider.providerId).toBe('openwa');
    expect(connection).toEqual({
      connectionId: OPENWA_CONNECTION_ID,
      provider: 'openwa',
      providerConnectionIdentifier: OPENWA_SESSION_ID,
    });
    expect(builders.openwa).toHaveBeenCalledTimes(1);
    expect(builders.openwa).toHaveBeenCalledWith(connection);
  });

  it('flag RPC failure is routing_unavailable, not a refusal, and nothing is built', async () => {
    const { deps, builders } = makeFactory({
      flagError: { message: 'rpc down' },
    });
    await expectRoutingError(
      createWhatsAppProviderForConnection(deps, {
        organizationId: ORG_A,
        connectionId: OPENWA_CONNECTION_ID,
      }),
      'routing_unavailable'
    );
    expect(builders.openwa).not.toHaveBeenCalled();
  });

  it('a non-true flag answer (null) is treated as off', async () => {
    const { deps, builders } = makeFactory({ flagEnabled: false });
    deps.adminClient.rpc.mockResolvedValue({ data: null, error: null });
    await expectRoutingError(
      createWhatsAppProviderForConnection(deps, {
        organizationId: ORG_A,
        connectionId: OPENWA_CONNECTION_ID,
      }),
      'provider_not_enabled'
    );
    expect(builders.openwa).not.toHaveBeenCalled();
  });
});

describe('provider routing — cross-provider and cross-organization refusal', () => {
  it('expectedProvider mismatch refuses before any builder or flag check', async () => {
    const { deps, builders, rpc } = makeFactory({ flagEnabled: true });
    await expectRoutingError(
      createWhatsAppProviderForConnection(deps, {
        organizationId: ORG_A,
        connectionId: META_CONNECTION_ID,
        expectedProvider: 'openwa',
      }),
      'provider_mismatch'
    );
    expect(builders.meta).not.toHaveBeenCalled();
    expect(builders.openwa).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('an OpenWA call site asking for a Meta connection is refused the same way', async () => {
    const { deps, builders } = makeFactory({ flagEnabled: true });
    await expectRoutingError(
      createWhatsAppProviderForConnection(deps, {
        organizationId: ORG_A,
        connectionId: OPENWA_CONNECTION_ID,
        expectedProvider: 'meta',
      }),
      'provider_mismatch'
    );
    expect(builders.openwa).not.toHaveBeenCalled();
  });

  it("another organization's connection is indistinguishable from a missing one", async () => {
    const { deps, builders } = makeFactory({ flagEnabled: true });
    await expectRoutingError(
      createWhatsAppProviderForConnection(deps, {
        organizationId: ORG_B,
        connectionId: OPENWA_CONNECTION_ID,
      }),
      'connection_not_found'
    );
    expect(builders.openwa).not.toHaveBeenCalled();
  });

  it('an unknown connection id is connection_not_found', async () => {
    const { deps } = makeFactory();
    await expectRoutingError(
      createWhatsAppProviderForConnection(deps, {
        organizationId: ORG_A,
        connectionId: 'cccccccc-0000-0000-0000-000000000099',
      }),
      'connection_not_found'
    );
  });

  it('a discriminator outside the closed vocabulary is unknown_provider', async () => {
    const { deps, builders } = makeFactory({
      rows: [
        {
          id: OPENWA_CONNECTION_ID,
          organization_id: ORG_A,
          provider: 'carrier-pigeon',
          provider_phone_number_id: 'coo',
        },
      ],
    });
    await expectRoutingError(
      createWhatsAppProviderForConnection(deps, {
        organizationId: ORG_A,
        connectionId: OPENWA_CONNECTION_ID,
      }),
      'unknown_provider'
    );
    expect(builders.meta).not.toHaveBeenCalled();
    expect(builders.openwa).not.toHaveBeenCalled();
  });

  it('a connection lookup failure is routing_unavailable', async () => {
    const { deps } = makeFactory({ lookupError: { message: 'db down' } });
    await expectRoutingError(
      createWhatsAppProviderForConnection(deps, {
        organizationId: ORG_A,
        connectionId: META_CONNECTION_ID,
      }),
      'routing_unavailable'
    );
  });
});
