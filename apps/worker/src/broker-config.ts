/**
 * @file broker-config.ts
 * @description Configuration for the credential-broker process
 * (docs/connect/BROKER-DEPLOYMENT.md §1.6, §2.4, §3.3).
 *
 * Fail closed: every required value is validated here, before any socket is
 * opened or any key is used, and every failure is a BrokerConfigError whose
 * message names the setting but never carries a value. The broker is the
 * only process that holds the key ring; a broker that starts half-configured
 * would fail later, per request, in ways that look like vendor problems.
 *
 * Key ring: the file loader is primary — `parseKeyRingFile` over
 * TUGPT_BROKER_KEYRING_FILE (default /run/secrets/tugpt_keyring, the Docker
 * secret mount the crypto module documents). When that file is absent (and
 * was not explicitly named), the env loader (`keyRingFromEnv`,
 * TUGPT_SECRET_KEY_<ID>) is the fallback, matching how web/worker read the
 * ring today. An explicitly named but unreadable file is an error, not a
 * fallback: silently switching key sources could hand the broker a different
 * ring than the operator provisioned.
 *
 * Caller keys arrive as hex in env (the format every client side in the repo
 * already uses), >= 32 bytes after decoding. Each caller may carry a second
 * key in the `<NAME>_2` variable during rotation; the server tries every
 * configured key.
 */

import { readFileSync } from 'node:fs';
import {
  CALLERS,
  parseKeyRingFile,
  type Caller,
  type KeyRing,
} from '@tugpt/credential-broker';
import { keyRingFromEnv } from '@tugpt/security';

export class BrokerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrokerConfigError';
  }
}

export const DEFAULT_KEYRING_FILE = '/run/secrets/tugpt_keyring';
export const DEFAULT_BROKER_PORT = 8080;

/** Client-side env names, reused broker-side so one value serves both. */
export const CALLER_KEY_ENV: Readonly<Record<Caller, string>> = {
  web: 'TUGPT_BROKER_CALLER_KEY',
  worker: 'TUGPT_BROKER_WORKER_KEY',
  executor: 'TUGPT_BROKER_EXECUTOR_KEY',
  platform: 'TUGPT_BROKER_PLATFORM_KEY',
};

const HEX_KEY_RE = /^(?:[0-9a-fA-F]{2}){32,}$/;

export interface BrokerConfig {
  readonly databaseUrl: string;
  readonly port: number;
  readonly host: string | undefined;
  /** Credential-encryption ring for the broker services (crypto-v2). */
  readonly keyRing: KeyRing;
  readonly keyRingSource: 'file' | 'env';
  readonly writeKeyId: string;
  readonly callerKeys: ReadonlyMap<Caller, readonly Buffer[]>;
  readonly egressProxyUrl: string;
  readonly supabaseUrl: string;
  readonly supabaseServiceRoleKey: string;
  /**
   * The @tugpt/security (v1) ring, from TUGPT_SECRET_KEY_<ID>. The token
   * refresher reads platform client credentials with it, exactly as
   * packages/connect-server does; it is a separate secret domain from the
   * broker's credential ring.
   */
  readonly vaultKeyRing: KeyRing;
}

export interface BrokerConfigDeps {
  /** File read seam for tests; defaults to fs.readFileSync (utf8). */
  readonly readFile?: (path: string) => string;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new BrokerConfigError(`${name} must be set`);
  }
  return value;
}

function decodeCallerKey(envName: string, raw: string): Buffer {
  if (!HEX_KEY_RE.test(raw.trim())) {
    throw new BrokerConfigError(
      `${envName} is malformed: expected hex encoding of at least 32 bytes`
    );
  }
  return Buffer.from(raw.trim(), 'hex');
}

function loadCallerKeys(env: NodeJS.ProcessEnv): ReadonlyMap<Caller, readonly Buffer[]> {
  const map = new Map<Caller, readonly Buffer[]>();
  for (const caller of CALLERS) {
    const envName = CALLER_KEY_ENV[caller];
    const keys = [decodeCallerKey(envName, required(env, envName))];
    const rotation = env[`${envName}_2`];
    if (typeof rotation === 'string' && rotation.trim() !== '') {
      keys.push(decodeCallerKey(`${envName}_2`, rotation));
    }
    map.set(caller, keys);
  }
  return map;
}

function loadKeyRing(
  env: NodeJS.ProcessEnv,
  readFile: (path: string) => string
): { ring: KeyRing; source: 'file' | 'env' } {
  const explicit = typeof env.TUGPT_BROKER_KEYRING_FILE === 'string' && env.TUGPT_BROKER_KEYRING_FILE !== '';
  const path = explicit ? (env.TUGPT_BROKER_KEYRING_FILE as string) : DEFAULT_KEYRING_FILE;
  let contents: string | null = null;
  try {
    contents = readFile(path);
  } catch {
    if (explicit) {
      throw new BrokerConfigError(
        `TUGPT_BROKER_KEYRING_FILE names ${path}, which could not be read`
      );
    }
    contents = null;
  }
  if (contents !== null) {
    try {
      const ring = parseKeyRingFile(contents);
      if (ring.size === 0) {
        throw new BrokerConfigError(`the key ring file at ${path} contains no keys`);
      }
      return { ring, source: 'file' };
    } catch (err) {
      if (err instanceof BrokerConfigError) throw err;
      // parseKeyRingFile messages name key ids and lengths only — safe.
      throw new BrokerConfigError(
        `the key ring file at ${path} is invalid: ${err instanceof Error ? err.message : 'unparseable'}`
      );
    }
  }
  let ring: KeyRing;
  try {
    ring = keyRingFromEnv(env);
  } catch (err) {
    throw new BrokerConfigError(
      `the env key ring is invalid: ${err instanceof Error ? err.message : 'unparseable'}`
    );
  }
  if (ring.size === 0) {
    throw new BrokerConfigError(
      `no key ring available: ${path} is absent and no TUGPT_SECRET_KEY_<ID> variables are set`
    );
  }
  return { ring, source: 'env' };
}

export function loadBrokerConfig(
  env: NodeJS.ProcessEnv = process.env,
  deps: BrokerConfigDeps = {}
): BrokerConfig {
  const readFile = deps.readFile ?? ((path: string) => readFileSync(path, 'utf8'));

  // Egress first: broker-egress.md makes this refusal a startup behaviour,
  // not a per-request surprise. The broker must never attempt direct egress.
  const egressProxyUrl = required(env, 'CONNECT_EGRESS_PROXY');
  let proxy: URL;
  try {
    proxy = new URL(egressProxyUrl);
  } catch {
    throw new BrokerConfigError('CONNECT_EGRESS_PROXY is not a valid URL');
  }
  if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
    throw new BrokerConfigError('CONNECT_EGRESS_PROXY must be an http(s) proxy URL');
  }

  const databaseUrl = required(env, 'TUGPT_BROKER_DATABASE_URL');
  const supabaseUrl = required(env, 'NEXT_PUBLIC_SUPABASE_URL');
  const supabaseServiceRoleKey = required(env, 'SUPABASE_SERVICE_ROLE_KEY');

  const { ring, source } = loadKeyRing(env, readFile);

  const writeKeyId =
    env.TUGPT_BROKER_WRITE_KEY_ID ?? env.TUGPT_SECRET_WRITE_KEY_ID;
  if (typeof writeKeyId !== 'string' || writeKeyId === '') {
    throw new BrokerConfigError(
      'no write key id configured: set TUGPT_BROKER_WRITE_KEY_ID (or TUGPT_SECRET_WRITE_KEY_ID)'
    );
  }
  if (!ring.has(writeKeyId)) {
    throw new BrokerConfigError(
      `the write key id "${writeKeyId}" is not in the loaded key ring`
    );
  }

  let vaultKeyRing: KeyRing;
  try {
    vaultKeyRing = keyRingFromEnv(env);
  } catch (err) {
    throw new BrokerConfigError(
      `the env key ring is invalid: ${err instanceof Error ? err.message : 'unparseable'}`
    );
  }
  if (vaultKeyRing.size === 0) {
    throw new BrokerConfigError(
      'no TUGPT_SECRET_KEY_<ID> variables are set: token refresh cannot read the platform OAuth client credentials'
    );
  }

  const portRaw = env.TUGPT_BROKER_PORT ?? String(DEFAULT_BROKER_PORT);
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new BrokerConfigError('TUGPT_BROKER_PORT must be an integer between 1 and 65535');
  }

  return {
    databaseUrl,
    port,
    host: env.TUGPT_BROKER_HOST ? env.TUGPT_BROKER_HOST : undefined,
    keyRing: ring,
    keyRingSource: source,
    writeKeyId,
    callerKeys: loadCallerKeys(env),
    egressProxyUrl,
    supabaseUrl,
    supabaseServiceRoleKey,
    vaultKeyRing,
  };
}
