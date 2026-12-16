import React from "react";
import { createRoot } from "react-dom/client";

/**
 * Offline / startup fallback page. Shown by the main process when the
 * TuGPT web app cannot be reached (e.g. staging still starting). It has
 * no bridge access requirements and no actions of its own — the main
 * process retries the load automatically.
 */
function FallbackApp(): React.JSX.Element {
  const params = new URLSearchParams(window.location.search);
  const target = params.get("target") ?? "the TuGPT server";
  return (
    <div className="card">
      <span className="mark">TuGPT</span>
      <p className="brandline">TuGPT Desktop</p>
      <h1>Connecting to TuGPT…</h1>
      <p>
        The desktop app could not reach <code>{target}</code> just now. It
        will keep retrying automatically — if the server was still
        starting, the Workspace will appear on its own.
      </p>
      <p>
        If this persists, check that the TuGPT web app is running and
        reachable, then restart TuGPT Desktop.
      </p>
    </div>
  );
}

const rootElement = document.getElementById("root");
if (rootElement) {
  createRoot(rootElement).render(<FallbackApp />);
}
