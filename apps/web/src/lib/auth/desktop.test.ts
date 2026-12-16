/**
 * Desktop sign-in, server side (Wave 3, Part B2; PKCE transport corrected
 * 2026-12-15): the full begin → issue → redeem flow against the in-memory
 * store port, with the production session loader replaced by a fake. The
 * security cases are the point: an intercepted code alone must not be
 * redeemable, and the verifier must never travel in a URL.
 */
import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { SESSION_COOKIE, opaque, type AppSession } from '@/lib/sso/core';
import {
  CODE_TTL_MS, DESKTOP_COOKIE, createMemoryDesktopStore, desktopBegin, desktopRedeem, pkceChallenge,
  type DesktopDeps,
} from './desktop';

const DASH = 'https://dashboard.tugpt.pro';
const INGRESS = { host: 'dashboard.tugpt.pro', 'x-forwarded-proto': 'https' };
const SUBJECT = '11111111-1111-4111-8111-111111111111';
const AUTH_SESSION = '22222222-2222-4222-8222-222222222222';
const VERIFIER = 'desktop-instance-secret-verifier-0123456789abcdef';
const WRONG_VERIFIER = 'some-other-verifier-that-an-attacker-might-try-00';

function harness(startSignedIn: boolean) {
  let now = Date.parse('2026-12-15T12:00:00Z');
  let signedIn = startSignedIn;
  const store = createMemoryDesktopStore();
  const session: AppSession = {
    subject: SUBJECT, auth_session: AUTH_SESSION, exp: 9_999_999_999, iat: 1,
    hash: 'authorizing-session-hash', expires_at: new Date(now + 3_600_000).toISOString(), mapped: true,
  };
  const deps: DesktopDeps = {
    store,
    loadSession: async () => (signedIn ? session : null),
    now: () => now,
    limit: async () => true,
    dashboardOrigin: DASH,
    siteOrigin: 'https://tugpt.pro',
  };
  return {
    deps, store,
    setSignedIn: (v: boolean) => { signedIn = v; },
    advance: (ms: number) => { now += ms; },
  };
}

function beginUrl(state: string, verifier = VERIFIER): string {
  return `${DASH}/auth/desktop?state=${state}&code_challenge=${pkceChallenge(verifier)}&code_challenge_method=S256`;
}

function get(url: string, headers: Record<string, string> = {}): Request {
  return new Request(url, { headers: { ...INGRESS, ...headers } });
}

function codeFrom(location: string | null): { state: string; code: string } {
  const u = new URL(location!);
  expect(u.protocol).toBe('tugpt:');
  return { state: u.searchParams.get('state')!, code: u.searchParams.get('code')! };
}

/** The redemption request exactly as the desktop main process issues it. */
function redeemRequest(code: string, state: string, verifier?: string): Request {
  const body: Record<string, string> = { code, state };
  if (verifier !== undefined) body.code_verifier = verifier;
  return new Request(`${DASH}/auth/desktop-callback`, {
    method: 'POST',
    headers: { ...INGRESS, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function issuedCode(h: ReturnType<typeof harness>) {
  const state = opaque();
  const begin = await desktopBegin(get(beginUrl(state)), h.deps);
  return codeFrom(begin.headers.get('location'));
}

describe('happy path', () => {
  it('signed-in begin issues a code; redemption with the verifier in the POST body sets the session cookie', async () => {
    const h = harness(true);
    const state = opaque();
    const begin = await desktopBegin(get(beginUrl(state)), h.deps);
    expect(begin.status).toBe(303);
    const { code } = codeFrom(begin.headers.get('location'));
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const redeemed = await desktopRedeem(redeemRequest(code, state, VERIFIER), h.deps);
    expect(redeemed.status).toBe(200);
    expect(await redeemed.json()).toEqual({ ok: true, redirect: '/workspace' });
    // No navigation is issued by the redemption: the shell navigates itself.
    expect(redeemed.headers.get('location')).toBeNull();
    const cookies = redeemed.headers.get('set-cookie') ?? '';
    expect(cookies).toContain(`${SESSION_COOKIE}=`);
    // The session was created for exactly the identity the code was issued to.
    expect(h.store.sessions.size).toBe(1);
    const created = [...h.store.sessions.values()][0];
    expect(created.subject).toBe(SUBJECT);
    expect(created.authSession).toBe(AUTH_SESSION);
    // Neither the code nor the verifier is the session value.
    const sessionValue = new RegExp(`${SESSION_COOKIE}=([A-Za-z0-9_-]{43})`).exec(cookies)?.[1];
    expect(sessionValue).toBeTruthy();
    expect(sessionValue).not.toBe(code);
    expect(sessionValue).not.toBe(VERIFIER);
  });

  it('full round trip through sign-in: park, resume after login, redeem', async () => {
    const h = harness(false);
    const state = opaque();
    const begin = await desktopBegin(get(beginUrl(state)), h.deps);
    expect(begin.status).toBe(303);
    expect(begin.headers.get('location')).toBe('https://tugpt.pro/login.html?dashboard=1');
    expect(begin.headers.get('set-cookie')).toContain(`${DESKTOP_COOKIE}=${state}`);

    // Sign-in completes; /auth/complete lands the browser back on /auth/desktop
    // with only the pending cookie (no query parameters).
    h.setSignedIn(true);
    const resume = await desktopBegin(get(`${DASH}/auth/desktop`, { cookie: `${DESKTOP_COOKIE}=${state}` }), h.deps);
    expect(resume.status).toBe(303);
    const { code } = codeFrom(resume.headers.get('location'));
    // The pending cookie is cleared once the code is issued.
    expect(resume.headers.get('set-cookie')).toContain(`${DESKTOP_COOKIE}=;`);

    const redeemed = await desktopRedeem(redeemRequest(code, state, VERIFIER), h.deps);
    expect(redeemed.status).toBe(200);
    expect(redeemed.headers.get('set-cookie')).toContain(`${SESSION_COOKIE}=`);
  });
});

describe('proof of possession: an intercepted code alone is worthless', () => {
  it('redemption without the verifier fails, the code survives, and the legitimate redemption then succeeds', async () => {
    const h = harness(true);
    const { state, code } = await issuedCode(h);
    const noVerifier = await desktopRedeem(redeemRequest(code, state), h.deps);
    expect(noVerifier.status).toBe(401);
    expect(await noVerifier.json()).toEqual({ error: 'verifier_mismatch' });
    expect(h.store.sessions.size).toBe(0);
    // Migration 044: the failed attempt is counted against the code, not
    // fatal to it — the legitimate holder's redemption still succeeds.
    const redeemed = await desktopRedeem(redeemRequest(code, state, VERIFIER), h.deps);
    expect(redeemed.status).toBe(200);
    expect(h.store.sessions.size).toBe(1);
  });

  it('redemption with a wrong verifier fails, the code survives, and the legitimate redemption then succeeds (interception replay)', async () => {
    const h = harness(true);
    const { state, code } = await issuedCode(h);
    const r = await desktopRedeem(redeemRequest(code, state, WRONG_VERIFIER), h.deps);
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: 'verifier_mismatch' });
    expect(h.store.sessions.size).toBe(0);
    // The attacker's guess did not burn the code: the real redemption works.
    const redeemed = await desktopRedeem(redeemRequest(code, state, VERIFIER), h.deps);
    expect(redeemed.status).toBe(200);
    expect(h.store.sessions.size).toBe(1);
  });

  it('five failed attempts burn the code, and the burn is reported as the same mismatch (no lockout oracle)', async () => {
    const h = harness(true);
    const { state, code } = await issuedCode(h);
    for (let i = 0; i < 5; i++) {
      const r = await desktopRedeem(redeemRequest(code, state, WRONG_VERIFIER), h.deps);
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ error: 'verifier_mismatch' });
    }
    expect(h.store.sessions.size).toBe(0);
    // At the threshold the code is gone — even for the legitimate verifier.
    const after = await desktopRedeem(redeemRequest(code, state, VERIFIER), h.deps);
    expect(after.status).toBe(401);
    expect(await after.json()).toEqual({ error: 'code_invalid' });
    expect(h.store.sessions.size).toBe(0);
  });

  it('the challenge on the wire is the SHA-256 of the verifier, never the verifier', () => {
    expect(pkceChallenge(VERIFIER)).toBe(createHash('sha256').update(VERIFIER).digest('base64url'));
    expect(pkceChallenge(VERIFIER)).not.toContain(VERIFIER);
  });
});

describe('verifier transport: never in a URL', () => {
  it('the verifier appears in no redirect or response URL the handlers construct', async () => {
    const h = harness(false);
    const locations: (string | null)[] = [];
    const state = opaque();
    // Park path (signed out), resume path, error path, redemption path.
    locations.push((await desktopBegin(get(beginUrl(state)), h.deps)).headers.get('location'));
    h.setSignedIn(true);
    const resume = await desktopBegin(get(`${DASH}/auth/desktop`, { cookie: `${DESKTOP_COOKIE}=${state}` }), h.deps);
    locations.push(resume.headers.get('location'));
    const { code } = codeFrom(resume.headers.get('location'));
    const redeemed = await desktopRedeem(redeemRequest(code, state, VERIFIER), h.deps);
    locations.push(redeemed.headers.get('location'));
    const badBegin = await desktopBegin(get(`${DASH}/auth/desktop?state=${opaque()}&code_challenge=${pkceChallenge(VERIFIER)}&code_challenge_method=plain`), harness(true).deps);
    locations.push(badBegin.headers.get('location'));

    for (const loc of locations) {
      if (loc === null) continue;
      expect(loc).not.toContain(VERIFIER);
      expect(loc).not.toContain('code_verifier');
    }
    // The redemption response is not a navigation and echoes no secrets.
    expect(redeemed.headers.get('location')).toBeNull();
    // The ONLY URL carrying the code is the tugpt:// issuance callback, by
    // design of the OS hand-off; it never carries the verifier.
    const codeCarriers = locations.filter((l) => l !== null && l.includes(code));
    expect(codeCarriers).toHaveLength(1);
    expect(codeCarriers[0]).toMatch(/^tugpt:\/\/auth\/callback\?/);
  });

  it('the redemption response body echoes neither the code nor the verifier', async () => {
    const h = harness(true);
    const { state, code } = await issuedCode(h);
    const redeemed = await desktopRedeem(redeemRequest(code, state, VERIFIER), h.deps);
    const text = await redeemed.text();
    expect(text).not.toContain(code);
    expect(text).not.toContain(VERIFIER);
  });

  it('a verifier presented in the query string is not a transport (ignored, code not burned)', async () => {
    const h = harness(true);
    const { state, code } = await issuedCode(h);
    // The pre-correction exchange shape: everything in the URL, empty body.
    const viaUrl = await desktopRedeem(new Request(
      `${DASH}/auth/desktop-callback?code=${code}&state=${state}&code_verifier=${encodeURIComponent(VERIFIER)}`,
      { method: 'POST', headers: { ...INGRESS, 'content-type': 'application/json' }, body: '{}' },
    ), h.deps);
    expect(viaUrl.status).toBe(400);
    expect(h.store.sessions.size).toBe(0);
    // The URL attempt did not consume the code: the real redemption still works.
    const redeemed = await desktopRedeem(redeemRequest(code, state, VERIFIER), h.deps);
    expect(redeemed.status).toBe(200);
    expect(h.store.sessions.size).toBe(1);
  });

  it('a GET navigation to the redemption path redeems nothing', async () => {
    const h = harness(true);
    const { state, code } = await issuedCode(h);
    const nav = await desktopRedeem(get(`${DASH}/auth/desktop-callback?code=${code}&state=${state}&code_verifier=${encodeURIComponent(VERIFIER)}`), h.deps);
    expect(nav.status).toBe(405);
    expect(h.store.sessions.size).toBe(0);
    // The code survives a navigation attempt: only a redemption presents it.
    const redeemed = await desktopRedeem(redeemRequest(code, state, VERIFIER), h.deps);
    expect(redeemed.status).toBe(200);
  });

  it('a non-JSON or malformed redemption body is rejected before any code is touched', async () => {
    const h = harness(true);
    const { state, code } = await issuedCode(h);
    const wrongType = await desktopRedeem(new Request(`${DASH}/auth/desktop-callback`, {
      method: 'POST', headers: { ...INGRESS, 'content-type': 'text/plain' },
      body: `code=${code}&code_verifier=${VERIFIER}`,
    }), h.deps);
    expect(wrongType.status).toBe(400);
    const malformed = await desktopRedeem(new Request(`${DASH}/auth/desktop-callback`, {
      method: 'POST', headers: { ...INGRESS, 'content-type': 'application/json' }, body: '{nope',
    }), h.deps);
    expect(malformed.status).toBe(400);
    expect(h.store.sessions.size).toBe(0);
    const redeemed = await desktopRedeem(redeemRequest(code, state, VERIFIER), h.deps);
    expect(redeemed.status).toBe(200);
  });
});

describe('single-use, TTL and state binding fail closed', () => {
  it('code replay after a successful redemption fails', async () => {
    const h = harness(true);
    const { state, code } = await issuedCode(h);
    expect((await desktopRedeem(redeemRequest(code, state, VERIFIER), h.deps)).status).toBe(200);
    const replay = await desktopRedeem(redeemRequest(code, state, VERIFIER), h.deps);
    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual({ error: 'code_invalid' });
    expect(h.store.sessions.size).toBe(1);
  });

  it('an expired code fails', async () => {
    const h = harness(true);
    const { state, code } = await issuedCode(h);
    h.advance(CODE_TTL_MS + 1);
    const r = await desktopRedeem(redeemRequest(code, state, VERIFIER), h.deps);
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: 'code_expired' });
    expect(h.store.sessions.size).toBe(0);
  });

  it('a state mismatch fails', async () => {
    const h = harness(true);
    const { code } = await issuedCode(h);
    const r = await desktopRedeem(redeemRequest(code, opaque(), VERIFIER), h.deps);
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: 'state_mismatch' });
    expect(h.store.sessions.size).toBe(0);
  });

  it('an unknown code fails', async () => {
    const h = harness(true);
    const r = await desktopRedeem(redeemRequest(opaque(), opaque(), VERIFIER), h.deps);
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: 'code_invalid' });
  });
});

describe('hardening review (2026-12-15): cache, cookie, origin, redirects, logging', () => {
  it('every desktop response is no-store: begin redirect, redemption success and failure, method refusal', async () => {
    const h = harness(true);
    const begin = await desktopBegin(get(beginUrl(opaque())), h.deps);
    expect(begin.headers.get('cache-control')).toBe('no-store');

    const h2 = harness(true);
    const { state, code } = await issuedCode(h2);
    const ok = await desktopRedeem(redeemRequest(code, state, VERIFIER), h2.deps);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');

    const h3 = harness(true);
    const bad = await issuedCode(h3);
    const failed = await desktopRedeem(redeemRequest(bad.code, bad.state, WRONG_VERIFIER), h3.deps);
    expect(failed.status).toBe(401);
    expect(failed.headers.get('cache-control')).toBe('no-store');

    const nav = await desktopRedeem(get(`${DASH}/auth/desktop-callback`), h3.deps);
    expect(nav.status).toBe(405);
    expect(nav.headers.get('cache-control')).toBe('no-store');
  });

  it('the session cookie is Secure and HttpOnly under the __Host- prefix', async () => {
    const h = harness(true);
    const { state, code } = await issuedCode(h);
    const redeemed = await desktopRedeem(redeemRequest(code, state, VERIFIER), h.deps);
    const cookies = redeemed.headers.get('set-cookie') ?? '';
    const sessionCookie = cookies.split(',').map((s) => s.trim()).find((s) => s.startsWith(`${SESSION_COOKIE}=`)) ?? '';
    expect(sessionCookie).toContain('; Secure');
    expect(sessionCookie).toContain('; HttpOnly');
    expect(sessionCookie).toContain('; Path=/');
  });

  it('a redemption carrying a foreign Origin is refused before the code is touched', async () => {
    const h = harness(true);
    const { state, code } = await issuedCode(h);
    const foreign = redeemRequest(code, state, VERIFIER);
    foreign.headers.set('origin', 'https://evil.invalid');
    const r = await desktopRedeem(foreign, h.deps);
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: 'origin_denied' });
    expect(h.store.sessions.size).toBe(0);
    // Ingress refusal is not a presentation: the code survives for the real redemption.
    const redeemed = await desktopRedeem(redeemRequest(code, state, VERIFIER), h.deps);
    expect(redeemed.status).toBe(200);
  });

  it('a redemption carrying a foreign Referer is refused; the dashboard Origin is accepted', async () => {
    const h = harness(true);
    const { state, code } = await issuedCode(h);
    const foreign = redeemRequest(code, state, VERIFIER);
    foreign.headers.set('referer', 'https://evil.invalid/phish');
    expect((await desktopRedeem(foreign, h.deps)).status).toBe(403);
    expect(h.store.sessions.size).toBe(0);

    const h2 = harness(true);
    const good = await issuedCode(h2);
    const sameOrigin = redeemRequest(good.code, good.state, VERIFIER);
    sameOrigin.headers.set('origin', DASH);
    expect((await desktopRedeem(sameOrigin, h2.deps)).status).toBe(200);
  });

  it('the redemption never answers with a redirect, on any outcome', async () => {
    const h = harness(true);
    const { state, code } = await issuedCode(h);
    const outcomes: Response[] = [];
    outcomes.push(await desktopRedeem(redeemRequest(code, state, WRONG_VERIFIER), h.deps));
    const h2 = harness(true);
    const good = await issuedCode(h2);
    outcomes.push(await desktopRedeem(redeemRequest(good.code, good.state, VERIFIER), h2.deps));
    outcomes.push(await desktopRedeem(get(`${DASH}/auth/desktop-callback`), h2.deps));
    outcomes.push(await desktopRedeem(new Request(`${DASH}/auth/desktop-callback`, {
      method: 'POST', headers: { ...INGRESS, 'content-type': 'application/json' }, body: '{nope',
    }), h2.deps));
    for (const r of outcomes) {
      expect(r.status < 300 || r.status >= 400).toBe(true);
      expect(r.headers.get('location')).toBeNull();
    }
  });

  it('nothing is logged during redemption: no console output at all, so no body, code or verifier', async () => {
    const spies = (['log', 'warn', 'error', 'debug', 'info'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    try {
      const h = harness(true);
      const { state, code } = await issuedCode(h);
      await desktopRedeem(redeemRequest(code, state, WRONG_VERIFIER), h.deps);
      const h2 = harness(true);
      const good = await issuedCode(h2);
      await desktopRedeem(redeemRequest(good.code, good.state, VERIFIER), h2.deps);
      for (const s of spies) expect(s).not.toHaveBeenCalled();
    } finally { for (const s of spies) s.mockRestore(); }
  });

  it('the per-code attempt throttle refuses before the redemption reaches the store, so a throttled code is not burned or counted', async () => {
    const h = harness(true);
    const { state, code } = await issuedCode(h);
    const throttled: DesktopDeps = { ...h.deps, limit: async (bucket) => !bucket.startsWith('desktop-redeem:code:') };
    const r = await desktopRedeem(redeemRequest(code, state, VERIFIER), throttled);
    expect(r.status).toBe(429);
    expect(await r.json()).toEqual({ error: 'rate_limited' });
    expect(h.store.sessions.size).toBe(0);
    const redeemed = await desktopRedeem(redeemRequest(code, state, VERIFIER), h.deps);
    expect(redeemed.status).toBe(200);
  });
});

describe('concurrency: legitimate redemption is exactly-once', () => {
  it('two simultaneous redemptions of one code yield exactly one session', async () => {
    const h = harness(true);
    const { state, code } = await issuedCode(h);
    const [a, b] = await Promise.all([
      desktopRedeem(redeemRequest(code, state, VERIFIER), h.deps),
      desktopRedeem(redeemRequest(code, state, VERIFIER), h.deps),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 401]);
    expect(h.store.sessions.size).toBe(1);
  });
});

describe('begin validation', () => {
  it('rejects a malformed state outright', async () => {
    const h = harness(true);
    const r = await desktopBegin(get(`${DASH}/auth/desktop?state=short&code_challenge=${pkceChallenge(VERIFIER)}`), h.deps);
    expect(r.status).toBe(400);
  });

  it('rejects a plain (non-S256) challenge method through the shell error redirect', async () => {
    const h = harness(true);
    const state = opaque();
    const r = await desktopBegin(get(`${DASH}/auth/desktop?state=${state}&code_challenge=${pkceChallenge(VERIFIER)}&code_challenge_method=plain`), h.deps);
    expect(r.status).toBe(303);
    const u = new URL(r.headers.get('location')!);
    expect(u.protocol).toBe('tugpt:');
    expect(u.searchParams.get('error')).toBe('invalid_request');
    expect(u.searchParams.get('code')).toBeNull();
  });

  it('a second begin with the same parked state is refused', async () => {
    const h = harness(false);
    const state = opaque();
    expect((await desktopBegin(get(beginUrl(state)), h.deps)).headers.get('location')).toContain('login.html');
    const again = await desktopBegin(get(beginUrl(state)), h.deps);
    const u = new URL(again.headers.get('location')!);
    expect(u.searchParams.get('error')).toBe('invalid_request');
  });

  it('resume with an expired pending pair reports expiry to the shell', async () => {
    const h = harness(false);
    const state = opaque();
    await desktopBegin(get(beginUrl(state)), h.deps);
    h.setSignedIn(true);
    h.advance(10 * 60_000 + 1);
    const r = await desktopBegin(get(`${DASH}/auth/desktop`, { cookie: `${DESKTOP_COOKIE}=${state}` }), h.deps);
    const u = new URL(r.headers.get('location')!);
    expect(u.protocol).toBe('tugpt:');
    expect(u.searchParams.get('error')).toBe('expired');
  });

  it('denies non-dashboard ingress', async () => {
    const h = harness(true);
    const r = await desktopBegin(new Request(beginUrl(opaque()), { headers: { host: 'evil.invalid', 'x-forwarded-proto': 'https' } }), h.deps);
    expect(r.status).toBe(403);
  });
});
