/**
 * @file broker-config.test.ts
 * @description Fail-closed validation for the credential-broker bootstrap
 * configuration (src/broker-config.ts). The broker must refuse to start —
 * with a message that names the setting and never a value — when anything
 * it needs is missing or malformed.
 */

import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  BrokerConfigError,
  loadBrokerConfig,
} from '../src/broker-config.js';

const RING_KEY_B64 = randomBytes(32).toString('base64');
const CALLER_HEX = randomBytes(32).toString('hex');
const CALLER_HEX_2 = randomBytes(32).toString('hex');

const noFile = (): string => {
  throw new Error('ENOENT');
};

function validEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    CONNECT_EGRESS_PROXY: 'http://egress-proxy:3128',
    TUGPT_BROKER_DATABASE_URL: 'postgres://tugpt_broker_staging@db.invalid:5432/tugpt',
    NEXT_PUBLIC_SUPABASE_URL: 'https://staging-project.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    TUGPT_SECRET_KEY_PLATFORM_V1: RING_KEY_B64,
    TUGPT_SECRET_WRITE_KEY_ID: 'platform.v1',
    TUGPT_BROKER_CALLER_KEY: CALLER_HEX,
    TUGPT_BROKER_WORKER_KEY: CALLER_HEX,
    TUGPT_BROKER_EXECUTOR_KEY: CALLER_HEX,
    TUGPT_BROKER_PLATFORM_KEY: CALLER_HEX,
    ...overrides,
  };
}

describe('loadBrokerConfig', () => {
  it('accepts a complete env configuration (env key ring)', () => {
    const config = loadBrokerConfig(validEnv(), { readFile: noFile });
    expect(config.port).toBe(8080);
    expect(config.keyRingSource).toBe('env');
    expect(config.writeKeyId).toBe('platform.v1');
    expect(config.keyRing.get('platform.v1')).toHaveLength(32);
    for (const caller of ['web', 'worker', 'executor', 'platform'] as const) {
      const keys = config.callerKeys.get(caller);
      expect(keys).toHaveLength(1);
      expect(keys?.[0]).toHaveLength(32);
    }
  });

  it('refuses to start when CONNECT_EGRESS_PROXY is unset', () => {
    const env = validEnv();
    delete env.CONNECT_EGRESS_PROXY;
    expect(() => loadBrokerConfig(env, { readFile: noFile })).toThrowError(
      /CONNECT_EGRESS_PROXY/
    );
    expect(() => loadBrokerConfig(env, { readFile: noFile })).toThrowError(
      BrokerConfigError
    );
  });

  it('refuses a malformed CONNECT_EGRESS_PROXY', () => {
    expect(() =>
      loadBrokerConfig(validEnv({ CONNECT_EGRESS_PROXY: 'not a url' }), { readFile: noFile })
    ).toThrowError(/CONNECT_EGRESS_PROXY/);
    expect(() =>
      loadBrokerConfig(validEnv({ CONNECT_EGRESS_PROXY: 'ftp://proxy:21' }), { readFile: noFile })
    ).toThrowError(/CONNECT_EGRESS_PROXY/);
  });

  it('refuses when the database URL is missing', () => {
    const env = validEnv();
    delete env.TUGPT_BROKER_DATABASE_URL;
    expect(() => loadBrokerConfig(env, { readFile: noFile })).toThrowError(
      /TUGPT_BROKER_DATABASE_URL/
    );
  });

  it('prefers the key ring file when one is mounted', () => {
    const fileKey = randomBytes(32).toString('base64');
    const config = loadBrokerConfig(
      validEnv({
        TUGPT_BROKER_KEYRING_FILE: '/run/secrets/tugpt_keyring',
        TUGPT_BROKER_WRITE_KEY_ID: 'k2026q4',
      }),
      { readFile: () => `# staging ring\nk2026q4=${fileKey}\n` }
    );
    expect(config.keyRingSource).toBe('file');
    expect(config.writeKeyId).toBe('k2026q4');
    expect(config.keyRing.get('k2026q4')).toHaveLength(32);
  });

  it('refuses when an explicitly named key ring file cannot be read', () => {
    expect(() =>
      loadBrokerConfig(validEnv({ TUGPT_BROKER_KEYRING_FILE: '/run/secrets/tugpt_keyring' }), {
        readFile: noFile,
      })
    ).toThrowError(/TUGPT_BROKER_KEYRING_FILE/);
  });

  it('refuses when the write key id is not in the ring', () => {
    expect(() =>
      loadBrokerConfig(validEnv({ TUGPT_SECRET_WRITE_KEY_ID: 'platform.v9' }), {
        readFile: noFile,
      })
    ).toThrowError(/write key id "platform\.v9" is not in the loaded key ring/);
  });

  it('refuses when no write key id is configured at all', () => {
    const env = validEnv();
    delete env.TUGPT_SECRET_WRITE_KEY_ID;
    expect(() => loadBrokerConfig(env, { readFile: noFile })).toThrowError(
      /TUGPT_BROKER_WRITE_KEY_ID/
    );
  });

  it('refuses a caller key that is too short', () => {
    expect(() =>
      loadBrokerConfig(
        validEnv({ TUGPT_BROKER_WORKER_KEY: randomBytes(16).toString('hex') }),
        { readFile: noFile }
      )
    ).toThrowError(/TUGPT_BROKER_WORKER_KEY is malformed/);
  });

  it('refuses a caller key that is not hex', () => {
    expect(() =>
      loadBrokerConfig(validEnv({ TUGPT_BROKER_CALLER_KEY: 'z'.repeat(64) }), {
        readFile: noFile,
      })
    ).toThrowError(/TUGPT_BROKER_CALLER_KEY is malformed/);
  });

  it('refuses when a caller key is missing entirely', () => {
    const env = validEnv();
    delete env.TUGPT_BROKER_PLATFORM_KEY;
    expect(() => loadBrokerConfig(env, { readFile: noFile })).toThrowError(
      /TUGPT_BROKER_PLATFORM_KEY must be set/
    );
  });

  it('accepts a rotation key as a second key for a caller', () => {
    const config = loadBrokerConfig(
      validEnv({ TUGPT_BROKER_CALLER_KEY_2: CALLER_HEX_2 }),
      { readFile: noFile }
    );
    expect(config.callerKeys.get('web')).toHaveLength(2);
    expect(config.callerKeys.get('worker')).toHaveLength(1);
  });

  it('refuses a malformed rotation key', () => {
    expect(() =>
      loadBrokerConfig(validEnv({ TUGPT_BROKER_EXECUTOR_KEY_2: 'abcd' }), {
        readFile: noFile,
      })
    ).toThrowError(/TUGPT_BROKER_EXECUTOR_KEY_2 is malformed/);
  });

  it('refuses a bad port', () => {
    expect(() =>
      loadBrokerConfig(validEnv({ TUGPT_BROKER_PORT: '99999' }), { readFile: noFile })
    ).toThrowError(/TUGPT_BROKER_PORT/);
  });

  it('never puts a configured secret value in an error message', () => {
    const env = validEnv({ TUGPT_BROKER_PORT: 'nope' });
    try {
      loadBrokerConfig(env, { readFile: noFile });
      expect.unreachable();
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      expect(message).not.toContain(CALLER_HEX);
      expect(message).not.toContain(RING_KEY_B64);
      expect(message).not.toContain('service-role-key');
    }
  });
});
