/**
 * White-label guard (paul's standing directive, 2026-12-17): the WhatsApp
 * gateway behind the WhatsApp Business Suite is an invisible implementation
 * detail. Its upstream name must never appear on any customer-facing
 * surface — rendered UI, page/route content, i18n copy, or the text of an
 * error a customer client can receive. Everything is branded TuGPT /
 * WhatsApp Business Suite only.
 *
 * Two mechanical rules:
 *
 * A. The customer-reachable source trees (app routes and pages,
 *    components, i18n dictionaries) contain no occurrence of the gateway
 *    name at all, in any case — not in copy, not in comments, not in
 *    identifiers. If it is in these trees, it can ship to a customer.
 *
 * B. In lib/, where the internal provider implementation legitimately
 *    names the gateway in identifiers and comments, no STRING LITERAL's
 *    static text may contain the name — string literals are what become
 *    error messages, record fields and response text when the provider
 *    layer is wired to a route. The only exceptions are the exact
 *    internal values allowlisted below, each verified to never be
 *    serialized into a customer response:
 *      - 'openwa' — the provider discriminator value (migration
 *        20261129000049). Read server-side for routing only; no API
 *        response, suite state or export carries it.
 *      - 'whatsapp_openwa_provider' — the internal feature-flag key,
 *        passed server-side as an RPC argument, never returned.
 *      - the gateway error class names mirrored into Error.name
 *        ('OpenWaError', 'OpenWaOutboundDisabledError', 'OpenWaScopeError')
 *        — internal identifiers; customer errors are classified into the
 *        provider contract's generic codes before any response is built.
 *      - 'openwa-vision:' — the static prefix of an internal correlation
 *        id for vision usage recording; the usage API returns aggregates
 *        only, never request ids.
 *      - module specifiers ('./whatsapp-openwa', ...) — import paths.
 *    Adding a new exception requires the same never-serialized proof.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(__dirname, '..');
const BRAND = /openwa/i;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : sources(p);
    return /\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [p] : [];
  });
}

const ALLOWED_LITERALS: ReadonlySet<string> = new Set([
  'openwa',
  'whatsapp_openwa_provider',
  'OpenWaError',
  'OpenWaOutboundDisabledError',
  'OpenWaScopeError',
  'openwa-vision:',
]);

function stringLiterals(source: string): string[] {
  const withoutBlocks = source.replace(/\/\*[\s\S]*?\*\//g, '');
  const withoutComments = withoutBlocks.replace(/^\s*\/\/.*$/gm, '');
  const literals: string[] = [];
  const re = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g;
  for (const match of withoutComments.matchAll(re)) {
    // For template literals only the static text is copy; interpolations
    // are expressions (identifiers), judged under the internal rules.
    const staticText = match[0].slice(1, -1).replace(/\$\{[^}]*\}/g, '');
    literals.push(staticText);
  }
  return literals;
}

describe('WhatsApp white-label guard', () => {
  it('the gateway name appears nowhere in app, components or i18n sources', () => {
    const files = [
      ...sources(path.join(SRC, 'app')),
      ...sources(path.join(SRC, 'components')),
      ...sources(path.join(SRC, 'i18n')),
    ];
    expect(files.length).toBeGreaterThan(50);
    const offenders = files
      .filter((f) => BRAND.test(readFileSync(f, 'utf8')))
      .map((f) => path.relative(SRC, f));
    expect(offenders).toEqual([]);
  });

  it('no string literal in lib carries the gateway name into copy, messages or records', () => {
    const files = sources(path.join(SRC, 'lib'));
    expect(files.length).toBeGreaterThan(50);
    const offenders: string[] = [];
    for (const f of files) {
      for (const literal of stringLiterals(readFileSync(f, 'utf8'))) {
        if (!BRAND.test(literal)) continue;
        if (ALLOWED_LITERALS.has(literal)) continue;
        if (/^\.{1,2}\//.test(literal)) continue; // module specifier
        offenders.push(`${path.relative(SRC, f)}: ${JSON.stringify(literal.slice(0, 80))}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
