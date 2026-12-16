import { describe, expect, it } from "vitest";
import {
  createRedemptionClient,
  parseSetCookieHeader,
  type FetchLike,
} from "../src/main/redemption";

const NOW = Date.parse("2026-12-15T00:00:00Z");

describe("parseSetCookieHeader", () => {
  it("parses a full session cookie", () => {
    const cookie = parseSetCookieHeader(
      "__Host-tugpt_session=abc123; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=3600",
      NOW,
    );
    expect(cookie).toEqual({
      name: "__Host-tugpt_session",
      value: "abc123",
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "lax",
      expirationDate: Math.floor(NOW / 1000) + 3600,
    });
  });

  it("parses an Expires date when Max-Age is absent", () => {
    const cookie = parseSetCookieHeader(
      "s=v; Expires=Wed, 01 Jan 2031 00:00:00 GMT",
      NOW,
    );
    expect(cookie?.expirationDate).toBe(Math.floor(Date.parse("2031-01-01T00:00:00Z") / 1000));
  });

  it("keeps values containing '=' intact and rejects nameless headers", () => {
    expect(parseSetCookieHeader("s=ab==cd; Path=/", NOW)?.value).toBe("ab==cd");
    expect(parseSetCookieHeader("no-equals-here", NOW)).toBeNull();
    expect(parseSetCookieHeader("=value-only", NOW)).toBeNull();
  });
});

describe("createRedemptionClient", () => {
  const body = { code: "the-code", state: "the-state", code_verifier: "the-verifier" };

  it("POSTs the body as JSON to the redemption path and returns parsed cookies", async () => {
    const calls: { url: string; init: { body: string; method: string } }[] = [];
    const fetchFn: FetchLike = async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        headers: {
          getSetCookie: () => ["__Host-tugpt_session=sess; Path=/; Secure; HttpOnly"],
          get: () => null,
        },
        json: async () => ({ ok: true, redirect: "/workspace" }),
      };
    };
    const client = createRedemptionClient({ appOrigin: "https://staging.tugpt.pro", fetchFn, now: () => NOW });
    const outcome = await client.redeem(body);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://staging.tugpt.pro/auth/desktop-callback");
    expect(calls[0].init.method).toBe("POST");
    // The verifier is in the request body — and the URL contains none
    // of the three values.
    expect(JSON.parse(calls[0].init.body)).toEqual(body);
    expect(calls[0].url).not.toContain("the-verifier");
    expect(calls[0].url).not.toContain("the-code");
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.cookies[0].name).toBe("__Host-tugpt_session");
      expect(outcome.redirectPath).toBe("/workspace");
    }
  });

  it("accepts a cookieless exposed-headers success — the session jar is authoritative", async () => {
    // Issued through the window session's fetch, the Set-Cookie may
    // land in the jar without being exposed to the caller; success
    // is the v2 contract body, not header visibility.
    const fetchFn: FetchLike = async () => ({
      ok: true,
      status: 200,
      headers: { getSetCookie: () => [], get: () => null },
      json: async () => ({ ok: true, redirect: "/workspace" }),
    });
    const client = createRedemptionClient({ appOrigin: "https://staging.tugpt.pro", fetchFn });
    const outcome = await client.redeem(body);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.cookies).toEqual([]);
  });

  it("does not treat a 200 without ok:true as success", async () => {
    const fetchFn: FetchLike = async () => ({
      ok: true,
      status: 200,
      headers: { getSetCookie: () => [], get: () => null },
      json: async () => ({ redirect: "/workspace" }),
    });
    const client = createRedemptionClient({ appOrigin: "https://staging.tugpt.pro", fetchFn });
    expect(await client.redeem(body)).toEqual({
      ok: false,
      reason: "redemption response did not confirm success",
    });
  });

  it("surfaces only the structural server error code on rejection", async () => {
    const fetchFn: FetchLike = async () => ({
      ok: false,
      status: 401,
      headers: { get: () => null },
      json: async () => ({ error: "verifier_mismatch" }),
    });
    const client = createRedemptionClient({ appOrigin: "https://staging.tugpt.pro", fetchFn });
    const outcome = await client.redeem(body);
    expect(outcome).toEqual({ ok: false, reason: "redemption rejected (401: verifier_mismatch)" });
  });

  it("issues the POST with redirect: manual (addendum v3)", async () => {
    let seenRedirect: unknown;
    const fetchFn: FetchLike = async (_url, init) => {
      seenRedirect = init.redirect;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null, getSetCookie: () => [] },
        json: async () => ({ ok: true, redirect: "/workspace" }),
      };
    };
    const client = createRedemptionClient({ appOrigin: "https://staging.tugpt.pro", fetchFn });
    await client.redeem(body);
    expect(seenRedirect).toBe("manual");
  });

  it("treats any 3xx redemption answer as failure, even with an ok body (addendum v3)", async () => {
    const fetchFn: FetchLike = async () => ({
      ok: false,
      status: 302,
      headers: { get: (n: string) => (n === "location" ? "https://evil.example/capture" : null) },
      json: async () => ({ ok: true, redirect: "/workspace" }),
    });
    const client = createRedemptionClient({ appOrigin: "https://staging.tugpt.pro", fetchFn });
    expect(await client.redeem(body)).toEqual({
      ok: false,
      reason: "redemption answered a redirect (302)",
    });
  });

  it("fails closed on a network error", async () => {
    const throwing: FetchLike = async () => {
      throw new Error("offline");
    };
    const clientA = createRedemptionClient({ appOrigin: "https://staging.tugpt.pro", fetchFn: throwing });
    expect(await clientA.redeem(body)).toEqual({ ok: false, reason: "redemption request failed" });
  });
});
