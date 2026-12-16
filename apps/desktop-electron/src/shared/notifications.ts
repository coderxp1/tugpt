/**
 * TuGPT Desktop — notification request sanitization (pure, unit-tested).
 *
 * The existing show-notification IPC channel accepts only a title and a
 * body. This module is the one place that decides what a renderer
 * supplied request may become: plain text, whitespace-normalized and
 * length-capped. Markup is never interpreted by the shell; Electron
 * notifications render these fields as text.
 */

export const MAX_NOTIFICATION_TITLE = 120;
export const MAX_NOTIFICATION_BODY = 400;

export interface SanitizedNotification {
  title: string;
  body: string;
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function capText(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Return a safe notification, or null when the request is malformed.
 * A present but non-string body is malformed rather than silently
 * dropped: accepting half a request would hide renderer bugs.
 */
export function sanitizeNotificationRequest(value: unknown): SanitizedNotification | null {
  if (!value || typeof value !== "object") return null;
  const request = value as { title?: unknown; body?: unknown };
  if (typeof request.title !== "string") return null;
  if (request.body !== undefined && typeof request.body !== "string") return null;

  const title = capText(normalizeText(request.title), MAX_NOTIFICATION_TITLE);
  if (!title) return null;
  const body = capText(normalizeText(request.body ?? ""), MAX_NOTIFICATION_BODY);
  return { title, body };
}
