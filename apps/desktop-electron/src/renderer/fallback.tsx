import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  fallbackViewStateFromParams,
  resolveRetryTarget,
} from "../shared/loadRecovery";

/**
 * Offline / startup fallback page. Shown by the main process when the
 * TuGPT web app cannot be reached (e.g. staging still starting, the
 * machine offline, a DNS or TLS failure). The main process passes the
 * failure as query parameters (`target`, `error`, `attempt`); all
 * state and copy decisions live in shared/loadRecovery.ts so the page
 * and the retry scheduler can never disagree.
 *
 * The page's one action is "Retry now": it navigates the window to the
 * configured app URL, which the shell's navigation guard allows
 * because it is the app origin. The target is re-validated here
 * (absolute http(s) only) before it is ever used. Automatic retries
 * are the main process's job; this page only displays the countdown
 * the shared policy promises. Nothing on this page touches sign-in.
 */
function useCountdown(autoRetryDelayMs: number | null): number | null {
  const [secondsLeft, setSecondsLeft] = useState<number | null>(
    autoRetryDelayMs === null ? null : Math.ceil(autoRetryDelayMs / 1000),
  );
  useEffect(() => {
    if (autoRetryDelayMs === null) return;
    const deadline = Date.now() + autoRetryDelayMs;
    const timer = setInterval(() => {
      setSecondsLeft(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
    }, 250);
    return () => clearInterval(timer);
  }, [autoRetryDelayMs]);
  return secondsLeft;
}

function FallbackApp(): React.JSX.Element {
  const params = new URLSearchParams(window.location.search);
  const target = params.get("target");
  const retryTarget = resolveRetryTarget(target);
  const state = fallbackViewStateFromParams({
    error: params.get("error"),
    attempt: params.get("attempt"),
  });
  const secondsLeft = useCountdown(state.autoRetryDelayMs);

  return (
    <div className="card">
      <span className="mark">TuGPT</span>
      <p className="brandline">TuGPT Desktop</p>
      <h1>{state.heading}</h1>
      <p>
        {state.explanation} The app was trying to reach{" "}
        <code>{retryTarget ?? "the TuGPT server"}</code>.
      </p>
      <p>{state.guidance}</p>
      {state.autoRetryDelayMs !== null ? (
        <p className="status" role="status">
          Retrying automatically
          {secondsLeft !== null ? ` in ${secondsLeft}s` : ""} (attempt{" "}
          {state.attempt})…
        </p>
      ) : (
        <p className="status" role="status">
          Automatic retry has stopped after {state.attempt} attempts. Use
          Retry now, or restart TuGPT Desktop.
        </p>
      )}
      <div className="actions">
        <button
          type="button"
          className="retry-button"
          disabled={retryTarget === null}
          onClick={() => {
            if (retryTarget !== null) window.location.href = retryTarget;
          }}
        >
          Retry now
        </button>
      </div>
      {state.errorCode !== null ? (
        <p className="detail">Connection error {state.errorCode}</p>
      ) : null}
    </div>
  );
}

const rootElement = document.getElementById("root");
if (rootElement) {
  createRoot(rootElement).render(<FallbackApp />);
}
