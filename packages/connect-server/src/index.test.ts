/**
 * @file index.test.ts
 * @description Export smoke test for @tugpt/connect-server. The web app
 * imports this package's built entry — including `BrokerClient`, which is
 * deliberately re-exported from @tugpt/credential-broker so route code
 * constructs the CLIENT build. If the re-export ever resolved to the
 * broker server (or to nothing), the web bundle would break or, worse,
 * bundle server-only code; this test pins the identity.
 */

import { describe, it, expect } from 'vitest';
import { BrokerClient as DirectBrokerClient } from '@tugpt/credential-broker';
import * as pkg from './index.js';

describe('connect-server exports (smoke)', () => {
  it('exposes the OAuth, disconnect, MCP execution, and audit-sink surface', () => {
    expect(typeof pkg.startGoogleConnectOAuth).toBe('function');
    expect(typeof pkg.completeGoogleConnectOAuth).toBe('function');
    expect(typeof pkg.startMicrosoftConnectOAuth).toBe('function');
    expect(typeof pkg.completeMicrosoftConnectOAuth).toBe('function');
    expect(typeof pkg.disconnectProvider).toBe('function');
    expect(typeof pkg.listActiveMcpTools).toBe('function');
    expect(typeof pkg.resolveMcpExecution).toBe('function');
    expect(typeof pkg.mcpConnectionDirectory).toBe('function');
    expect(typeof pkg.createMcpAuditSink).toBe('function');
    expect(pkg.OUTLOOK_FREEBUSY_SCOPE).toBe('Calendars.ReadBasic');
  });

  it('BrokerClient is the credential-broker client build, re-exported by identity', () => {
    expect(pkg.BrokerClient).toBe(DirectBrokerClient);
    // It is the client: construction validates a base URL and a caller key,
    // and a valid construction performs no I/O.
    const client = new pkg.BrokerClient({
      baseUrl: 'http://credential-broker:8080',
      caller: 'web',
      key: Buffer.alloc(32, 1),
    });
    expect(client).toBeInstanceOf(DirectBrokerClient);
    expect(() => new pkg.BrokerClient({ baseUrl: 'ftp://nope', caller: 'web', key: Buffer.alloc(32, 1) })).toThrow();
  });
});
