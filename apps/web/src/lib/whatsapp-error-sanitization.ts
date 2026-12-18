/**
 * @file whatsapp-error-sanitization.ts
 * @description The error-text boundary for the WhatsApp provider layer
 * (ChatGPT reply #15 section 7): arbitrary upstream error text must
 * never reach a customer-visible response. Customer-facing errors are
 * produced ONLY from TuGPT-owned stable messages, selected by error
 * code (see WHATSAPP_PROVIDER_ERROR_MESSAGES in whatsapp-provider.ts).
 * The upstream's own words survive in exactly one place: a sanitized
 * diagnostic, attached to the classified error as a non-enumerable
 * internal field and emitted to the internal log — never into the
 * error's `message`.
 *
 * WHAT THE SANITIZER DOES to a diagnostic before it may be logged:
 *   - keeps only the first line (stack traces and multi-line upstream
 *     prose are cut at the first newline);
 *   - replaces the gateway's brand name with the neutral word
 *     'gateway' (internal records may retain the upstream identity in
 *     code and configuration, but a diagnostic string is free text and
 *     gets the neutral treatment);
 *   - replaces URLs and IP addresses with '[url]' / '[host]';
 *   - redacts credential-shaped material: Bearer tokens, well-known
 *     key prefixes, `key=value` secret assignments, and long
 *     token-shaped runs;
 *   - replaces chat ids (JIDs), email addresses, and long digit runs
 *     (phone numbers) with placeholders;
 *   - strips control characters, collapses whitespace, and truncates
 *     to UPSTREAM_DIAGNOSTIC_MAX_LENGTH characters.
 *
 * Sanitization is a bound on damage, not a secrecy proof: diagnostics
 * belong in restricted internal logs only, and this function is the
 * only sanctioned way to put upstream error text there from the
 * provider layer.
 */

import { defaultLogger } from '@tugpt/observability';

export const UPSTREAM_DIAGNOSTIC_MAX_LENGTH = 300;

function rawDiagnosticText(input: unknown): string {
  if (input instanceof Error) return input.message;
  if (typeof input === 'string') return input;
  if (
    input &&
    typeof input === 'object' &&
    'message' in input &&
    typeof (input as { message: unknown }).message === 'string'
  ) {
    return (input as { message: string }).message;
  }
  return String(input);
}

/**
 * Reduce arbitrary upstream error text (an Error, a string, a provider
 * error object, anything) to a bounded, sanitized diagnostic string
 * safe for restricted internal logs. Never returns customer copy: the
 * result is diagnostic material, not a message.
 */
export function sanitizeUpstreamDiagnostic(input: unknown): string {
  const firstLine = rawDiagnosticText(input).split(/\r?\n/, 1)[0] ?? '';
  let out = firstLine;
  out = out.replace(/https?:\/\/\S+/gi, '[url]');
  out = out.replace(/\bwww\.\S+/gi, '[url]');
  out = out.replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b/g, '[host]');
  out = out.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  out = out.replace(
    /\b(?:sk-[A-Za-z0-9_-]{10,}|sbp_[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{10,}|AKIA[A-Z0-9]{16})\b/g,
    '[redacted]'
  );
  out = out.replace(
    /\b(api[-_]?key|apikey|access[-_]?token|token|secret|password|authorization)\s*[:=]\s*\S+/gi,
    '$1=[redacted]'
  );
  out = out.replace(/[\w.+-]+@(?:c\.us|g\.us|s\.whatsapp\.net|lid)\b/gi, '[chat-id]');
  out = out.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[email]');
  out = out.replace(/\+?\d[\d\s-]{5,}\d/g, '[number]');
  out = out.replace(/\d{7,}/g, '[number]');
  out = out.replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]');
  out = out.replace(/openwa/gi, 'gateway');
  out = out.replace(/[\u0000-\u001f\u007f]+/g, ' ');
  out = out.replace(/\s+/g, ' ').trim();
  if (out.length > UPSTREAM_DIAGNOSTIC_MAX_LENGTH) {
    out = `${out.slice(0, UPSTREAM_DIAGNOSTIC_MAX_LENGTH)}…`;
  }
  return out;
}

/**
 * Emit a classified provider error's sanitized diagnostic to the
 * internal log. This is the ONLY channel by which upstream error text
 * leaves the provider layer, and it carries the sanitized form only:
 * the raw error object is deliberately not passed to the logger, so no
 * unsanitized message or stack can ride along.
 */
export function logSanitizedProviderDiagnostic(input: {
  providerId: string;
  code: string;
  kind: string;
  diagnostic: string;
}): void {
  defaultLogger.error('WhatsApp provider error classified', undefined, {
    action: 'whatsapp_provider_error_classified',
    provider: input.providerId,
    code: input.code,
    kind: input.kind,
    diagnostic: input.diagnostic,
  });
}
