import { describe, expect, it, vi } from "vitest";
import {
  AUTH_STATE_TTL_MS,
  AuthFlow,
  buildCallbackCompletionUrl,
  buildSignInUrl,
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
    const flow = new AuthFlow(fixedRandom);
    const state = flow.begin(1_000);
    expect(flow.consume(callback(state), 2_000)).toEqual({ ok: true, code: CODE });
  });

  it("rejects a callback with no sign-in in progress", () => {
    const flow = new AuthFlow(fixedRandom);
    expect(flow.consume(callback("anything"), 0).ok).toBe(false);
  });

  it("rejects a state mismatch — and consumes the pending state doing so", () => {
    const flow = new AuthFlow(fixedRandom);
    flow.begin(0);
    expect(flow.consume(callback("forged-state"), 1).ok).toBe(false);
    // The genuine callback arriving second must ALSO fail: single-use.
    const state = new AuthFlow(fixedRandom).begin(0);
    expect(flow.consume(callback(state), 2).ok).toBe(false);
  });

  it("rejects an expired state", () => {
    const flow = new AuthFlow(fixedRandom);
    const state = flow.begin(0);
    expect(flow.consume(callback(state), AUTH_STATE_TTL_MS + 1).ok).toBe(false);
  });

  it("a new begin() invalidates the previous state", () => {
    let fill = 1;
    const flow = new AuthFlow((n) => new Uint8Array(n).fill(fill));
    const first = flow.begin(0);
    fill = 2;
    const second = flow.begin(0);
    expect(first).not.toBe(second);
    expect(flow.consume(callback(first), 1).ok).toBe(false);
  });

  it("an error callback consumes the pending state", () => {
    const flow = new AuthFlow(fixedRandom);
    const state = flow.begin(0);
    const res = flow.consume("tugpt://auth/callback?error=access_denied", 1);
    expect(res.ok).toBe(false);
    expect(flow.consume(callback(state), 2).ok).toBe(false);
  });
});

describe("URL builders", () => {
  it("builds the sign-in URL on the app origin", () => {
    const url = buildSignInUrl("http://127.0.0.1:3002/", "st");
    expect(url).toBe("http://127.0.0.1:3002/auth/desktop?state=st");
  });

  it("builds the completion URL on the app origin", () => {
    const url = buildCallbackCompletionUrl("https://staging.tugpt.pro/", CODE);
    expect(url).toBe(`https://staging.tugpt.pro/auth/desktop-callback?code=${CODE}`);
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
    const controller = createAuthController({
      config: resolveConfig({ TUGPT_DESKTOP_APP_URL: "http://127.0.0.1:3002" }),
      openExternal: async (url) => {
        opened.push(url);
      },
      loadInWindow: (url) => {
        loaded.push(url);
      },
      randomBytes: fixedRandom,
      now: () => 1_000,
      log: (m) => logs.push(m),
    });
    return { controller, opened, loaded, logs };
  }

  it("beginSignIn opens the constructed sign-in URL in the system browser", async () => {
    const { controller, opened } = setup();
    expect(await controller.beginSignIn()).toBe(true);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatch(/^http:\/\/127\.0\.0\.1:3002\/auth\/desktop\?state=/);
    expect(controller.hasPending()).toBe(true);
  });

  it("a valid callback completes sign-in by navigating the window — code never logged", async () => {
    const { controller, opened, loaded, logs } = setup();
    await controller.beginSignIn();
    const state = new URL(opened[0]).searchParams.get("state")!;
    controller.handleDeepLink(callback(state));
    expect(loaded).toEqual([`http://127.0.0.1:3002/auth/desktop-callback?code=${CODE}`]);
    expect(logs.join("\n")).not.toContain(CODE);
    expect(logs.join("\n")).not.toContain(state);
    expect(controller.hasPending()).toBe(false);
  });

  it("a forged callback navigates nowhere", async () => {
    const { controller, loaded } = setup();
    await controller.beginSignIn();
    controller.handleDeepLink(callback("forged-state-value"));
    expect(loaded).toEqual([]);
  });

  it("beginSignIn reports failure when the browser cannot open", async () => {
    const controller = createAuthController({
      config: resolveConfig({}),
      openExternal: async () => {
        throw new Error("no browser");
      },
      loadInWindow: () => undefined,
      randomBytes: fixedRandom,
    });
    expect(await controller.beginSignIn()).toBe(false);
    expect(controller.hasPending()).toBe(false);
  });
});
