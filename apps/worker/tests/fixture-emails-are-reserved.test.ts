/**
 * @file fixture-emails-are-reserved.test.ts
 * @description Test fixtures may only use email domains that are reserved for
 * exactly this, by RFC 2606.
 *
 * WHY THIS EXISTS
 *
 * Until 2026-08-31 the test suites used `owner@tugpt.ai`, `invitee_c@tugpt.ai`,
 * `test@test.com` and thirty-odd others — 43 addresses at two domains nobody
 * here controls. `tugpt.ai` was lost to someone else on 2026-08-28, and
 * `test.com` has always belonged to a stranger.
 *
 * Nothing in this repository sends mail, so no message was ever going to arrive
 * at either. The cost is subtler and it is real: a fixture address is the
 * example everyone copies. It travels from a pgTAP file into a seed script,
 * from a seed script into a demo tenant, and from a demo tenant into a real
 * invitation — and the first thing that actually sends is the first thing that
 * discovers the domain is a stranger's. The `tugpt.ai` migration is what a
 * cheap version of that lesson looks like.
 *
 * RFC 2606 exists so that this question has an answer: `example.com`,
 * `example.net`, `example.org`, and the `.test`, `.example`, `.invalid` and
 * `.localhost` TLDs are permanently reserved and can never be registered by
 * anyone. An address at one of them cannot become someone's mailbox later.
 *
 * WHY IT IS NOT `tugpt.app`
 *
 * That was the tempting fix in August and it is the wrong one. A real domain in
 * a fixture is the defect; swapping one real domain for another repeats it,
 * with a domain we would then also have to keep.
 *
 * SCOPE
 *
 * Test files only. Product copy is not a fixture — `auth.login.emailPlaceholder`
 * shows the reviewer what an address looks like, and that is a design decision
 * about the dictionaries, not a data-hygiene rule.
 *
 * WHATSAPP JIDS ARE NOT ADDRESSES (exception added 2026-12-17, Batch 17 fix pass)
 *
 * The extractor below is deliberately dumb: anything shaped like
 * `local@domain.tld` matches. WhatsApp identifiers match that shape without
 * being email addresses. A JID — `34600111222@c.us` for an individual chat,
 * `120363012345678901@g.us` for a group, the `@s.whatsapp.net` and `@lid`
 * forms, and message ids built on them (`true_34611223344@c.us`) — is a
 * protocol identifier in WhatsApp's own namespace. It cannot receive mail,
 * it cannot be registered by a stranger as a mail domain, and the hazard
 * this file exists to prevent (a fixture address copied into a real mail
 * flow) cannot occur with one.
 *
 * The OpenWA/WhatsApp suites cannot use reserved stand-ins instead: the
 * code under test branches on the exact JID domain (individual vs group)
 * and parses the numeric local part as the phone or group id. Rewriting
 * the fixtures to `@example.com` would stop exercising the parsing paths
 * the suites exist to cover, so the guard — not the fixtures — carries
 * the correction. The exception is as narrow as that reasoning allows:
 * the domain must be exactly one of the four WhatsApp server domains
 * (no subdomains, no suffix tricks) and the local part must be a JID
 * local part (digits, hyphens and underscores, containing at least one
 * digit — never a human-chosen name). T8 pins both halves, and T9 pins
 * that a real-domain email address is still an offender under the exact
 * predicate T7 applies, so the exception cannot quietly widen into a
 * hole.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const ROOTS = ['apps', 'packages', 'supabase/tests'];
const SKIP_DIRS = new Set(['node_modules', 'dist', '.next', '.turbo', '.git', 'coverage']);

/**
 * The two files whose subject is the bad domains, so they must contain them.
 *
 * Exempted by exact path rather than by a `*.test.ts` rule, because the point
 * is that every other test file is checked. `no-dead-domain.test.ts` asserts
 * `DEAD_DOMAIN.test('owner@tugpt.ai')` as a positive control, and this file
 * asserts that `tugpt.ai` and `test.com` are not reserved; each is the other's
 * mirror image, and each guards the other everywhere else.
 */
const EXEMPT = new Set([
  'apps/worker/tests/fixture-emails-are-reserved.test.ts',
  'apps/worker/tests/no-dead-domain.test.ts',
]);

/**
 * RFC 2606 §2 and §3. Reserved in perpetuity, registrable by nobody.
 *
 * Subdomains count: `internal-e2e-test.invalid` is as safe as `.invalid`
 * itself, and the e2e harness uses one to make its addresses self-describing.
 */
const RESERVED_TLDS = ['test', 'example', 'invalid', 'localhost'];
const RESERVED_DOMAINS = ['example.com', 'example.net', 'example.org'];

export function isReservedEmailDomain(domain: string): boolean {
  const d = domain.toLowerCase();
  if (RESERVED_DOMAINS.some((r) => d === r || d.endsWith(`.${r}`))) return true;
  return RESERVED_TLDS.some((t) => d === t || d.endsWith(`.${t}`));
}

/**
 * WhatsApp server domains. A JID's domain is always exactly one of these:
 * `c.us` (individual chats), `g.us` (groups), `s.whatsapp.net` (the
 * canonical user domain) and `lid` (linked-identity ids). Exact match
 * only — `mail.c.us` and `c.us.attacker.net` are not JID domains.
 */
const WHATSAPP_JID_DOMAINS = ['c.us', 'g.us', 's.whatsapp.net', 'lid'];

/**
 * Is this extracted string a WhatsApp JID rather than an email address?
 *
 * The local part is constrained to the forms WhatsApp actually produces:
 * a phone number or group id (digits, with hyphens in some group ids),
 * or a message id built on one (`true_34611223344@c.us`). Letters alone
 * never make a JID local part, so a human-named fixture at one of these
 * domains (`owner@c.us`) still counts as an address and still fails.
 */
export function isWhatsAppJid(value: string): boolean {
  const at = value.lastIndexOf('@');
  if (at < 1) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1).toLowerCase();
  if (!WHATSAPP_JID_DOMAINS.includes(domain)) return false;
  return /^[0-9_-]+$/.test(local.replace(/^(?:true|false)_/, '')) && /[0-9]/.test(local);
}

/**
 * The single predicate T7 applies to every extracted string: permitted
 * in a fixture when it is not an address at all (a WhatsApp JID) or when
 * its domain is RFC 2606 reserved. T9 exercises this same function with
 * real-domain addresses, so the negative control cannot drift away from
 * the scan it guards.
 */
export function isPermittedFixtureAddress(value: string): boolean {
  if (isWhatsAppJid(value)) return true;
  return isReservedEmailDomain(value.slice(value.lastIndexOf('@') + 1));
}

/**
 * Addresses in a source file.
 *
 * Requires a local part, so npm scopes (`@tugpt/auth`) do not match, and a
 * dotted TLD of letters, so version specifiers (`pnpm@10.34.1`) do not either.
 * T1 and T2 are what keep that claim honest.
 */
export function emailsIn(source: string): string[] {
  return source.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g) ?? [];
}

function walk(dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = path.join(dir, entry);
    let isDir: boolean;
    try {
      isDir = statSync(full).isDirectory();
    } catch {
      continue;
    }
    if (isDir) walk(full, out);
    else out.push(path.relative(REPO_ROOT, full));
  }
}

function testFiles(): string[] {
  const out: string[] = [];
  for (const root of ROOTS) walk(path.join(REPO_ROOT, root), out);
  return out.filter((f) => /\.test\.(ts|tsx|sql)$/.test(f)).filter((f) => !EXEMPT.has(f));
}

describe('the extractor', () => {
  it('T1: finds addresses, and only addresses', () => {
    expect(emailsIn("email: 'owner@example.com',")).toEqual(['owner@example.com']);
    expect(emailsIn("INSERT INTO users VALUES ('a@example.org');")).toEqual(['a@example.org']);
    expect(emailsIn('x@internal-e2e-test.invalid')).toEqual(['x@internal-e2e-test.invalid']);
  });

  it('T2: is not fooled by the things that look like addresses', () => {
    // Every one of these appears in this repository. A guard that flagged them
    // would be turned off within a week.
    expect(emailsIn("import { AuthService } from '@tugpt/auth';")).toEqual([]);
    expect(emailsIn('"packageManager": "pnpm@10.34.1"')).toEqual([]);
    expect(emailsIn("import x from '@testing-library/react';")).toEqual([]);
    expect(emailsIn('// @vitest-environment jsdom')).toEqual([]);
  });
});

describe('the reserved-domain rule', () => {
  it('T3: accepts every RFC 2606 form', () => {
    for (const d of ['example.com', 'example.net', 'example.org', 'mail.example.com']) {
      expect(isReservedEmailDomain(d), d).toBe(true);
    }
    for (const d of ['foo.test', 'foo.example', 'internal-e2e-test.invalid', 'localhost']) {
      expect(isReservedEmailDomain(d), d).toBe(true);
    }
  });

  it('T4: rejects the two domains that were actually in use here', () => {
    // Positive control, and the reason this file exists. Both of these were
    // fixture domains in this repository until 2026-08-31.
    expect(isReservedEmailDomain('tugpt.ai')).toBe(false);
    expect(isReservedEmailDomain('test.com')).toBe(false);
  });

  it('T5: rejects the tempting wrong fix', () => {
    // Real, resolving domains are never fixtures: neither the canonical
    // tugpt.pro nor tugpt.app (not part of the TuGPT setup since 2026-11-01).
    expect(isReservedEmailDomain('tugpt.pro')).toBe(false);
    expect(isReservedEmailDomain('tugpt.app')).toBe(false);
    // And a domain that merely contains a reserved word is not reserved.
    expect(isReservedEmailDomain('example.com.attacker.net')).toBe(false);
    expect(isReservedEmailDomain('nottest.io')).toBe(false);
  });
});

describe('the WhatsApp JID exception', () => {
  it('T8: recognises JIDs in their true forms, and only those', () => {
    // The forms the OpenWA/WhatsApp suites actually use.
    for (const jid of [
      '34600111222@c.us',
      '120363012345678901@g.us',
      '4915112345678@s.whatsapp.net',
      '123456789012345@lid',
      'true_34611223344@c.us',
      'false_34611223344@c.us',
    ]) {
      expect(isWhatsAppJid(jid), jid).toBe(true);
      expect(isPermittedFixtureAddress(jid), jid).toBe(true);
    }
    // The exception is exact-domain and JID-shaped local parts only:
    // subdomains, suffix tricks and human-named local parts are addresses.
    for (const notJid of [
      'owner@c.us',
      '34600111222@mail.c.us',
      '34600111222@c.us.attacker.net',
      '34600111222@sub.g.us',
      'owner@example.com',
    ]) {
      expect(isWhatsAppJid(notJid), notJid).toBe(false);
    }
  });

  it('T9: a real-domain email fixture is still an offender', () => {
    // Negative control, run through the exact predicate T7 applies to
    // every fixture in the suite: the JID exception must not become a
    // hole an actual address can walk through.
    for (const addr of ['owner@gmail.com', 'invitee@tugpt.ai', 'test@test.com', 'owner@c.us']) {
      expect(isPermittedFixtureAddress(addr), addr).toBe(false);
    }
    // And the reserved forms still pass through the same predicate.
    for (const addr of ['owner@example.com', 'a@internal-e2e-test.invalid']) {
      expect(isPermittedFixtureAddress(addr), addr).toBe(true);
    }
  });
});

describe('every fixture address in the suite', () => {
  const files = testFiles();

  it('T6: found the test files it is checking', () => {
    // A moved root, or a changed test-file convention, must fail here rather
    // than quietly turn this into an assertion about nothing.
    expect(files.length, 'test file set looks empty — check ROOTS').toBeGreaterThan(20);
    expect(files.some((f) => f.endsWith('.sql')), 'no pgTAP files found').toBe(true);
  });

  it('T7: uses a domain reserved by RFC 2606', () => {
    const offenders: string[] = [];
    for (const rel of files) {
      let source: string;
      try {
        source = readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      } catch {
        continue;
      }
      for (const addr of new Set(emailsIn(source))) {
        if (!isPermittedFixtureAddress(addr)) offenders.push(`${rel}: ${addr}`);
      }
    }

    expect(
      offenders,
      `Test fixtures must use RFC 2606 reserved domains — example.com/.net/.org, ` +
        `or a .test/.example/.invalid/.localhost name.\n  ${offenders.join('\n  ')}\n\n` +
        `Not tugpt.app: a real domain in a fixture is the defect, and swapping one ` +
        `real domain for another repeats it.`
    ).toEqual([]);
  });
});
