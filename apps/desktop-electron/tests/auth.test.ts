import { describe, expect, it, vi } from "vitest";
import {
  AuthFlow,
  buildRedemptionBody,
  buildSignInUrl,
  buildWorkspaceUrl,
  findDeepLink,
  parseAuthCallback,
} from "../src/shared/auth";
import { createAuthController } from "../src/main/auth";
import { resolveConfig } from "../src/main/config";

const CODE = "Ab3dEf6hIjKlMnOpQrStUvWx"; // 24 chars, allowed charset
const callback = (state: string, code: string = CODE) =>
  `tugpt://auth/callback?state=${encodeURIComponent(state)}&code=${code}`;

// Deterministic "random" bytes so states are stable per test run.
const fixedRandom = (n: number) => new Uint8Array(n).fill(7);
// Fake SHA-256 for the PKCE challenge: deterministic and inspectable.
const fakeSha256 = (input: string) => `digest<${input}>`;

describe("parseAuthCallback", () => {
  it("accepts a well-formed callback", () => {
    expect(parseAuthCallback(callback("state-1"))).toEqual({
      kind: "code",
      code: CODE,
      state: "state-1",
    });
  });

  it("rejects other schemes, hosts and paths", () => {
    expect(parseAuthCallback(`https://auth/callback?state=s&code=${CODE}`).kind).toBe("invalid");
    expect(parseAuthCallback(`tugpt://evil/callback?state=s&code=${CODE}`).kind).toBe("invalid");
    expect(parseAuthCallback(`tugpt://auth/other?state=s&code=${CODE}`).kind).toBe("invalid");
    expect(parseAuthCallback("not a url").kind).toBe("invalid");
  });

  it("rejects authority credentials and malformed codes", () => {
    expect(parseAuthCallback(`tugpt://user:pass@auth/callback?state=s&code=${CODE}`).kind).toBe(
      "invalid",
    );
    expect(parseAuthCallback(callback("s", "short")).kind).toBe("invalid");
    expect(parseAuthCallback(callback("s", "has space in it........")).kind).toBe("invalid");
    expect(parseAuthCallback(`tugpt://auth/callback?code=${CODE}`).kind).toBe("invalid");
  });

  it("surfaces a web-app error redirect", () => {
    const parsed = parseAuthCallback("tugpt://auth/callback?error=access_denied&state=s1");
    expect(parsed).toEqual({ kind: "error", error: "access_denied", state: "s1" });
  });
});

describe("AuthFlow", () => {
  it("round-trips a state it issued", () => {
    const flow = new AuthFlow(fixedRandom, fakeSha256);
    const { state, codeVerifier } = flow.begin();
    expect(flow.consume(callback(state))).toEqual({
      ok: true,
      code: CODE,
      state,
      codeVerifier,
    });
  });

  it("rejects a callback with no sign-in in progress", () => {
    const flow = new AuthFlow(fixedRandom, fakeSha256);
    expect(flow.consume(callback("anything")).ok).toBe(false);
  });

  it("rejects a state mismatch — and consumes the pending state doing so", () => {
    const flow = new AuthFlow(fixedRandom, fakeSha256);
    flow.begin();
    expect(flow.consume(callback("forged-state")).ok).toBe(false);
    // The genuine callback arriving second must ALSO fail: single-use.
    const { state } = new AuthFlow(fixedRandom, fakeSha256).begin();
    expect(flow.consume(callback(state)).ok).toBe(false);
  });

  it("does not pre-filter callbacks by age — the server enforces code expiry", () => {
    // Agent 4 shell addendum: the code TTL runs from server-side
    // issuance (after browser sign-in, which may take minutes), and
    // the exchange handler burns the code on take either way. The
    // shell forwards a state-matching callback regardless of how long
    // the attempt has been pending; it keeps no clock for this.
    const flow = new AuthFlow(fixedRandom, fakeSha256);
    const { state, codeVerifier } = flow.begin();
    expect(flow.consume(callback(state))).toEqual({
      ok: true,
      code: CODE,
      state,
      codeVerifier,
    });
  });

  it("a new begin() invalidates the previous state", () => {
    let fill = 1;
    const flow = new AuthFlow((n) => new Uint8Array(n).fill(fill), fakeSha256);
    const first = flow.begin().state;
    fill = 2;
    const second = flow.begin().state;
    expect(first).not.toBe(second);
    expect(flow.consume(callback(first)).ok).toBe(false);
  });

  it("an error callback consumes the pending state", () => {
    const flow = new AuthFlow(fixedRandom, fakeSha256);
    const { state } = flow.begin();
    const res = flow.consume("tugpt://auth/callback?error=access_denied");
    expect(res.ok).toBe(false);
    expect(flow.consume(callback(state)).ok).toBe(false);
  });
});

describe("URL builders", () => {
  it("builds the sign-in URL on the app origin, with the PKCE challenge", () => {
    const url = buildSignInUrl("http://127.0.0.1:3002/", "st", "ch123");
    expect(url).toBe(
      "http://127.0.0.1:3002/auth/desktop?state=st&code_challenge=ch123&code_challenge_method=S256",
    );
  });

  it("builds the post-redemption Workspace URL carrying no values at all", () => {
    const url = buildWorkspaceUrl("https://staging.tugpt.pro/");
    expect(url).toBe("https://staging.tugpt.pro/workspace");
    expect(url).not.toContain("?");
  });

  it("puts the verifier ONLY in the redemption body, never in a URL", () => {
    const body = buildRedemptionBody(CODE, "st", "ver456");
    expect(body).toEqual({ code: CODE, state: "st", code_verifier: "ver456" });
    // Neither URL the shell ever constructs may contain the verifier.
    expect(buildSignInUrl("http://127.0.0.1:3002/", "st", "ch123")).not.toContain("ver456");
    expect(buildWorkspaceUrl("http://127.0.0.1:3002/")).not.toContain("ver456");
  });

  it("begin() derives the challenge from the verifier and keeps them distinct values", () => {
    let fill = 0;
    const flow = new AuthFlow((n) => new Uint8Array(n).fill(++fill), fakeSha256);
    const begin = flow.begin();
    expect(begin.codeVerifier).not.toBe(begin.state);
    expect(begin.codeChallenge).toBe(`digest<${begin.codeVerifier}>`);
    expect(begin.codeChallenge).not.toBe(begin.codeVerifier);
  });
});

describe("findDeepLink", () => {
  it("finds a tugpt:// argument and ignores everything else", () => {
    expect(findDeepLink(["C:\\TuGPT.exe", callback("s")])).toBe(callback("s"));
    expect(findDeepLink(["--flag", "https://example.com/"])).toBeNull();
    expect(findDeepLink([])).toBeNull();
  });
});

describe("createAuthController", () => {
  function setup() {
    const opened: string[] = [];
    const loaded: string[] = [];
    const logs: string[] = [];
    const redemptionBodies: unknown[] = [];
    const appliedCookies: unknown[] = [];
    const controller = createAuthController({
      config: resolveConfig({ TUGPT_DESKTOP_APP_URL: "http://127.0.0.1:3002" }),
      openExternal: async (url) => {
        opened.push(url);
      },
      loadInWindow: (url) => {
        loaded.push(url);
      },
      postRedemption: async (body) => {
        redemptionBodies.push(body);
        return {
          ok: true as const,
          redirectPath: "/workspace",
          cookies: [
            {
              name: "__Host-tugpt_session",
              value: "session-value",
              path: "/",
              secure: true,
              httpOnly: true,
            },
          ],
        };
      },
      applySessionCookies: async (cookies) => {
        appliedCookies.push(...cookies);
      },
      randomBytes: fixedRandom,
      sha256Base64Url: fakeSha256,
      log: (m) => logs.push(m),
    });
    return { controller, opened, loaded, logs, redemptionBodies, appliedCookies };
  }

  it("beginSignIn opens the constructed sign-in URL in the system browser", async () => {
    const { controller, opened } = setup();
    expect(await controller.beginSignIn()).toBe(true);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatch(/^http:\/\/127\.0\.0\.1:3002\/auth\/desktop\?state=/);
    expect(controller.hasPending()).toBe(true);
  });

  it("a valid callback redeems via POST body, applies cookies, then navigates to a bare Workspace URL", async () => {
    const { controller, opened, loaded, logs, redemptionBodies, appliedCookies } = setup();
    await controller.beginSignIn();
    const state = new URL(opened[0]).searchParams.get("state")!;
    await controller.handleDeepLink(callback(state));
    // fixedRandom makes the verifier byte-equal to the state in this
    // double; the shape is what is pinned. The verifier travels ONLY
    // in the redemption body:
    expect(redemptionBodies).toEqual([
      { code: CODE, state, code_verifier: state },
    ]);
    expect(appliedCookies).toHaveLength(1);
    // The window navigates to a URL with no code, state or verifier:
    expect(loaded).toEqual(["http://127.0.0.1:3002/workspace"]);
    expect(loaded[0]).not.toContain(CODE);
    expect(loaded[0]).not.toContain(state);
    expect(logs.join("\n")).not.toContain(CODE);
    expect(logs.join("\n")).not.toContain(state);
    expect(controller.hasPending()).toBe(false);
  });

  it("a forged callback triggers no redemption and navigates nowhere", async () => {
    const { controller, loaded, redemptionBodies } = setup();
    await controller.beginSignIn();
    await controller.handleDeepLink(callback("forged-state-value"));
    expect(redemptionBodies).toEqual([]);
    expect(loaded).toEqual([]);
  });

  it("a failed redemption applies no cookies and navigates nowhere", async () => {
    const opened: string[] = [];
    const loaded: string[] = [];
    const appliedCookies: unknown[] = [];
    const controller = createAuthController({
      config: resolveConfig({ TUGPT_DESKTOP_APP_URL: "http://127.0.0.1:3002" }),
      openExternal: async (url) => {
        opened.push(url);
      },
      loadInWindow: (url) => {
        loaded.push(url);
      },
      postRedemption: async () => ({ ok: false as const, reason: "redemption rejected (401: verifier_mismatch)" }),
      applySessionCookies: async (cookies) => {
        appliedCookies.push(...cookies);
      },
      randomBytes: fixedRandom,
      sha256Base64Url: fakeSha256,
    });
    await controller.beginSignIn();
    const state = new URL(opened[0]).searchParams.get("state")!;
    await controller.handleDeepLink(callback(state));
    expect(appliedCookies).toEqual([]);
    expect(loaded).toEqual([]);
  });

  it("beginSignIn reports failure when the browser cannot open", async () => {
    const controller = createAuthController({
      config: resolveConfig({}),
      openExternal: async () => {
        throw new Error("no browser");
      },
      loadInWindow: () => undefined,
      postRedemption: async () => ({ ok: false as const, reason: "unused" }),
      applySessionCookies: async () => undefined,
      randomBytes: fixedRandom,
      sha256Base64Url: fakeSha256,
    });
    expect(await controller.beginSignIn()).toBe(false);
    expect(controller.hasPending()).toBe(false);
  });
});
