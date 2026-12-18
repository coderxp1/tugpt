import { describe, expect, it } from "vitest";
import {
  MAX_AUTO_RETRY_ATTEMPTS,
  RETRY_BASE_DELAY_MS,
  RETRY_MAX_DELAY_MS,
  classifyLoadFailure,
  fallbackViewState,
  fallbackViewStateFromParams,
  resolveRetryTarget,
  retryDelayMs,
} from "../src/shared/loadRecovery";

describe("retryDelayMs", () => {
  it("backs off exponentially from the base delay", () => {
    expect(retryDelayMs(1)).toBe(5_000);
    expect(retryDelayMs(2)).toBe(10_000);
    expect(retryDelayMs(3)).toBe(20_000);
    expect(retryDelayMs(4)).toBe(40_000);
  });

  it("caps the delay at the maximum", () => {
    expect(retryDelayMs(5)).toBe(RETRY_MAX_DELAY_MS);
    expect(retryDelayMs(MAX_AUTO_RETRY_ATTEMPTS)).toBe(RETRY_MAX_DELAY_MS);
  });

  it("stops automatic retry after the maximum attempts", () => {
    expect(retryDelayMs(MAX_AUTO_RETRY_ATTEMPTS + 1)).toBeNull();
    expect(retryDelayMs(100)).toBeNull();
  });

  it("treats a non-positive attempt as the first attempt", () => {
    expect(retryDelayMs(0)).toBe(RETRY_BASE_DELAY_MS);
    expect(retryDelayMs(-3)).toBe(RETRY_BASE_DELAY_MS);
  });
});

describe("classifyLoadFailure", () => {
  it("classifies offline failures", () => {
    expect(classifyLoadFailure(-106)).toBe("offline"); // ERR_INTERNET_DISCONNECTED
    expect(classifyLoadFailure(-21)).toBe("offline"); // ERR_NETWORK_CHANGED
  });

  it("classifies DNS failures", () => {
    expect(classifyLoadFailure(-105)).toBe("dns"); // ERR_NAME_NOT_RESOLVED
    expect(classifyLoadFailure(-137)).toBe("dns"); // ERR_NAME_RESOLUTION_FAILED
  });

  it("classifies unreachable-server failures", () => {
    expect(classifyLoadFailure(-102)).toBe("unreachable"); // ERR_CONNECTION_REFUSED
    expect(classifyLoadFailure(-118)).toBe("unreachable"); // ERR_CONNECTION_TIMED_OUT
    expect(classifyLoadFailure(-100)).toBe("unreachable"); // ERR_CONNECTION_CLOSED
    expect(classifyLoadFailure(-101)).toBe("unreachable"); // ERR_CONNECTION_RESET
    expect(classifyLoadFailure(-104)).toBe("unreachable"); // ERR_CONNECTION_FAILED
    expect(classifyLoadFailure(-109)).toBe("unreachable"); // ERR_ADDRESS_UNREACHABLE
  });

  it("classifies certificate and TLS failures, which are never bypassed", () => {
    expect(classifyLoadFailure(-200)).toBe("tls"); // ERR_CERT_COMMON_NAME_INVALID
    expect(classifyLoadFailure(-202)).toBe("tls"); // ERR_CERT_AUTHORITY_INVALID
    expect(classifyLoadFailure(-218)).toBe("tls"); // ERR_CERT_END
    expect(classifyLoadFailure(-107)).toBe("tls"); // ERR_SSL_PROTOCOL_ERROR
  });

  it("classifies an empty response as a server failure", () => {
    expect(classifyLoadFailure(-324)).toBe("server"); // ERR_EMPTY_RESPONSE
  });

  it("leaves unlisted codes honestly unknown", () => {
    expect(classifyLoadFailure(-999)).toBe("unknown");
    expect(classifyLoadFailure(0)).toBe("unknown");
    expect(classifyLoadFailure(-199)).toBe("unknown"); // just outside the cert range
  });
});

describe("fallbackViewState", () => {
  it("gives a first connection refusal an automatic retry and a manual action", () => {
    const state = fallbackViewState(-102, 1);
    expect(state.category).toBe("unreachable");
    expect(state.attempt).toBe(1);
    expect(state.autoRetryDelayMs).toBe(5_000);
    expect(state.showManualRetry).toBe(true);
    expect(state.heading).toBe("Can't reach TuGPT");
  });

  it("switches to the manual state once automatic retry is exhausted", () => {
    const state = fallbackViewState(-106, MAX_AUTO_RETRY_ATTEMPTS + 1);
    expect(state.category).toBe("offline");
    expect(state.autoRetryDelayMs).toBeNull();
    expect(state.showManualRetry).toBe(true);
  });

  it("tells the user a TLS failure is never bypassed", () => {
    const state = fallbackViewState(-202, 1);
    expect(state.category).toBe("tls");
    expect(state.guidance).toContain("never bypasses");
  });

  it("degrades a missing error code to an actionable unknown state", () => {
    const state = fallbackViewState(null, Number.NaN);
    expect(state.category).toBe("unknown");
    expect(state.errorCode).toBeNull();
    expect(state.attempt).toBe(1);
    expect(state.autoRetryDelayMs).toBe(5_000);
  });
});

describe("fallbackViewStateFromParams", () => {
  it("parses the parameters the main process passes", () => {
    const state = fallbackViewStateFromParams({ error: "-105", attempt: "3" });
    expect(state.category).toBe("dns");
    expect(state.errorCode).toBe(-105);
    expect(state.attempt).toBe(3);
    expect(state.autoRetryDelayMs).toBe(20_000);
  });

  it("degrades missing or malformed parameters to a complete first-attempt state", () => {
    for (const params of [{}, { error: "x", attempt: "y" }, { error: null, attempt: null }]) {
      const state = fallbackViewStateFromParams(params);
      expect(state.category).toBe("unknown");
      expect(state.attempt).toBe(1);
      expect(state.autoRetryDelayMs).toBe(5_000);
      expect(state.showManualRetry).toBe(true);
    }
  });
});

describe("resolveRetryTarget", () => {
  it("accepts absolute http(s) URLs", () => {
    expect(resolveRetryTarget("https://staging.tugpt.pro")).toBe("https://staging.tugpt.pro/");
    expect(resolveRetryTarget("http://127.0.0.1:3002")).toBe("http://127.0.0.1:3002/");
  });

  it("refuses anything that is not an absolute http(s) URL", () => {
    expect(resolveRetryTarget("javascript:alert(1)")).toBeNull();
    expect(resolveRetryTarget("file:///etc/passwd")).toBeNull();
    expect(resolveRetryTarget("tugpt://auth/callback?code=x")).toBeNull();
    expect(resolveRetryTarget("/workspace")).toBeNull();
    expect(resolveRetryTarget("not a url")).toBeNull();
    expect(resolveRetryTarget("")).toBeNull();
    expect(resolveRetryTarget(null)).toBeNull();
    expect(resolveRetryTarget(undefined)).toBeNull();
  });
});
