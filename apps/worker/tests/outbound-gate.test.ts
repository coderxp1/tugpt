import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { GladiaAdapter } from '@tugpt/ai-providers';
import { WhatsAppMediaClient } from '../src/whatsapp-media';
import { TranscriptionWorker } from '../src/transcription-worker';
import {
  createMockClient,
  MOCK_JOB_ROW,
  MOCK_QUEUE_MESSAGE,
} from './fixtures/transcription-fixtures';

/**
 * ===========================================================================
 * THE SENTENCE THIS FILE MAKES MECHANICAL
 * ===========================================================================
 *
 * The 2026-09-04 media-fetch approval was explicit and narrow: the
 * transcription worker may call Meta's Graph media endpoint to download
 * inbound audio — read-only, download-only, using existing credentials — and
 * **this does not open outbound messaging**. The `whatsapp_integration` gate
 * is untouched.
 *
 * "It currently only reads" is a property a later edit removes without anyone
 * noticing, and the worker now holds a Graph access token, which is exactly
 * the credential a send would need. So the constraint is asserted twice, in
 * two different ways, because neither alone is enough.
 *
 * AMENDMENT (2026-10-22, owner's product mandate): the delivery path
 * for human-approved drafts now exists (migration 20261022000001,
 * src/whatsapp-send.ts, src/outbound-*.ts). The sentence above is
 * therefore amended, not repealed:
 *
 *   * The TRANSCRIPTION path still cannot send. whatsapp-media.ts
 *     remains GET-only and the runtime half below still runs the real
 *     transcription client and worker against a stubbed fetch.
 *   * A send endpoint may be referenced, and a Graph POST issued,
 *     ONLY from src/whatsapp-send.ts — the one module whose entire
 *     purpose is sending, reached only through OutboundWorker.
 *   * OutboundWorker claims and sends nothing while the
 *     `whatsapp_integration` kill switch is off — its production
 *     state, hardcoded `false` in @tugpt/feature-flags (ADR-010
 *     amendment 2). outbound-worker.test.ts asserts that behavior;
 *     the switch itself is NOT changed by the amendment.
 *
 * A grep-based guard has one failure mode worth more than the guard itself:
 * matching nothing, forever, while reading as protection. The first test below
 * is the control for that — it asserts the scan actually found the files it is
 * supposed to be scanning, and that a known string in them is detectable.
 *
 * SECOND, AGAINST WHAT ACTUALLY HAPPENS (the describe block after it): the real
 * client and the real worker are run against a stubbed `fetch`, and every
 * request that reached a Meta host is inspected. That is the half that survives
 * a POST arriving through a helper or a library, which no grep models.
 */

const SRC = path.resolve(__dirname, '..', 'src');
const MEDIA_FILE = path.join(SRC, 'whatsapp-media.ts');

function sourceFiles(dir: string = SRC): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...sourceFiles(full));
    } else if (entry.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

function read(file: string): string {
  return readFileSync(file, 'utf8');
}

/** Strip block and line comments, so prose about POSTing is not a finding. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

describe('the transcription path cannot send a WhatsApp message', () => {
  /**
   * The control. Without it, a scan that walked the wrong directory would
   * report "no violations" forever.
   */
  it('is actually scanning the worker source', () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThan(5);
    expect(files.map((f) => path.basename(f))).toContain('whatsapp-media.ts');
    // A string that is definitely present, so a broken reader fails here
    // rather than passing every assertion below.
    expect(code(read(MEDIA_FILE))).toContain('graph.facebook.com');
  });

  it('references the Meta send endpoint only from the gated sender module', () => {
    const offenders = sourceFiles().filter((f) => /\/messages\b/.test(code(read(f))));
    expect(
      offenders.map((f) => path.relative(SRC, f)),
      'a Graph /messages reference appeared outside src/whatsapp-send.ts'
    ).toEqual(['whatsapp-send.ts']);
  });

  it('issues a POST to a Graph host only from the gated sender module', () => {
    const offenders = sourceFiles().filter((f) => {
      const body = code(read(f));
      if (!/graph\.facebook\.com|fbcdn|fbsbx|whatsapp\.net/.test(body)) return false;
      return /method:\s*'(POST|PUT|PATCH|DELETE)'/.test(body);
    });
    expect(offenders.map((f) => path.relative(SRC, f))).toEqual(['whatsapp-send.ts']);
  });

  /**
   * The strictest of the three, aimed at the one file that holds the token:
   * every HTTP method it names must be GET. Not "no POST" — any method that is
   * not GET, so a future PUT or DELETE is caught by the same line.
   */
  it('uses only GET in the file that holds the Graph access token', () => {
    const methods = [...code(read(MEDIA_FILE)).matchAll(/method:\s*'([A-Z]+)'/g)].map((m) => m[1]);

    expect(methods.length, 'no HTTP method found — has the file moved or changed shape?').toBeGreaterThan(0);
    expect([...new Set(methods)]).toEqual(['GET']);
  });

});

/**
 * ===========================================================================
 * THE RUNTIME HALF
 * ===========================================================================
 *
 * Everything above reads source. Source scans catch a POST somebody types, and
 * they cannot catch one that arrives through a helper, a library, or a code
 * path a grep does not model — and the first draft of this file proved the
 * weakness from the other side: an assertion that no line matched `body:`
 * failed on `let body: Record<string, unknown>`, a local variable holding a
 * parsed RESPONSE. A regex cannot tell a request body from a response one.
 *
 * So the claim is made the other way as well: run the real client and the real
 * worker against a stubbed `fetch`, and assert on what was actually attempted.
 * Every request that reached a Meta host is inspected, not just the ones this
 * file expected to see.
 *
 * Gladia legitimately receives a POST (the audio upload), so the assertion is
 * host-scoped rather than global — which is the honest shape of the rule:
 * *nothing is sent to Meta*, not *nothing is ever posted*.
 */

const META_HOST = /(^|\.)(facebook\.com|fbcdn\.net|fbsbx\.com|whatsapp\.net)$/;

interface Attempt {
  url: string;
  method: string;
  hasBody: boolean;
  host: string;
}

function recordedAttempts(fetchMock: ReturnType<typeof vi.fn>): Attempt[] {
  return fetchMock.mock.calls.map(([url, init]) => {
    const u = new URL(String(url));
    return {
      url: String(url),
      method: (init?.method as string) ?? 'GET',
      hasBody: init?.body !== undefined && init?.body !== null,
      host: u.hostname,
    };
  });
}

const metaAttempts = (a: Attempt[]): Attempt[] => a.filter((x) => META_HOST.test(x.host));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const VOICE_BYTES = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x01, 0x02]);
const VOICE_SHA = createHash('sha256').update(VOICE_BYTES).digest('hex');

describe('what the transcription path actually attempts over the network', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** The two Meta responses a successful download needs. */
  function stubMetaDownload(): void {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=abc',
          mime_type: 'audio/ogg',
          sha256: VOICE_SHA,
          file_size: VOICE_BYTES.length,
        })
      )
      .mockResolvedValueOnce(new Response(VOICE_BYTES, { status: 200 }));
  }

  it('control: the run below really did reach Meta (otherwise "no POST" is vacuous)', async () => {
    stubMetaDownload();
    await new WhatsAppMediaClient({ accessToken: 'tok' }).fetchAudio('media-1');

    const attempts = recordedAttempts(fetchMock);
    expect(metaAttempts(attempts).length).toBe(2);
  });

  it('sends only GET to Meta, with no request body, on the whole download path', async () => {
    stubMetaDownload();
    await new WhatsAppMediaClient({ accessToken: 'tok' }).fetchAudio('media-1');

    for (const attempt of metaAttempts(recordedAttempts(fetchMock))) {
      expect(attempt.method, `${attempt.method} to ${attempt.host}`).toBe('GET');
      expect(attempt.hasBody, `body sent to ${attempt.host}`).toBe(false);
    }
  });

  /**
   * The same claim across the WHOLE worker, with the real media client and the
   * real Gladia adapter — the arrangement that actually runs in production,
   * and the one where an outbound call would be introduced if it ever were.
   * Gladia's POST is expected here and is exactly why the assertion is scoped
   * to Meta hosts rather than to the method alone.
   */
  it('runs a complete transcription without one non-GET request to Meta', async () => {
    stubMetaDownload();
    fetchMock
      // Gladia: upload (POST), submit (POST), poll (GET)
      .mockResolvedValueOnce(jsonResponse({ audio_url: 'https://api.gladia.io/u/x.ogg' }))
      .mockResolvedValueOnce(jsonResponse({ id: 'job-1' }, 201))
      .mockResolvedValueOnce(
        jsonResponse({
          id: 'job-1',
          status: 'done',
          result: {
            transcription: { full_transcript: 'hola', languages: ['es'] },
            metadata: { audio_duration: 3, number_of_distinct_channels: 1, billing_time: 3 },
          },
        })
      );

    const client = createMockClient({
      jobRow: MOCK_JOB_ROW,
      rpc: {
        delete_transcription_job: { data: true },
        record_transcription_submission: { data: null },
        complete_transcription_job: { data: [{ draft_enqueued: true }] },
        record_provider_usage: { data: 'usage-1' },
      },
    });

    const worker = new TranscriptionWorker(
      client,
      (async () => ({
        provider: new GladiaAdapter({ apiKey: 'gladia-key', pollIntervalMs: 250 }),
        media: new WhatsAppMediaClient({ accessToken: 'graph-token' }),
      })) as never,
      { pollIntervalMs: 10, visibilityTimeoutSeconds: 120 }
    );

    await (worker as unknown as { processJob: (j: unknown, s: AbortSignal) => Promise<void> })
      .processJob(MOCK_QUEUE_MESSAGE, new AbortController().signal);

    const attempts = recordedAttempts(fetchMock);

    // Control: the run did what it was supposed to do, so the assertions below
    // are about a real transcription and not about an early failure.
    expect(metaAttempts(attempts).length).toBe(2);
    expect(attempts.some((a) => a.method === 'POST')).toBe(true);

    for (const attempt of metaAttempts(attempts)) {
      expect(attempt.method).toBe('GET');
      expect(attempt.hasBody).toBe(false);
    }
  });

  it('never requests a /messages endpoint on any host', async () => {
    stubMetaDownload();
    await new WhatsAppMediaClient({ accessToken: 'tok' }).fetchAudio('media-1');

    for (const attempt of recordedAttempts(fetchMock)) {
      expect(attempt.url).not.toMatch(/\/messages\b/);
    }
  });
});

/**
 * ===========================================================================
 * GATE SEPARATION (2026-12-09): NO DATABASE FLAG CAN OPEN THE OUTBOUND GATE
 * ===========================================================================
 *
 * Inbound WhatsApp is now governed by the per-organization database flag
 * `whatsapp_inbound`, resolved through `is_feature_enabled`. That makes
 * this the assertion that matters: the flag that turns reception on for
 * an organization must have no path to this worker. The outbound gate is
 * the in-code kill switch and nothing else — a property of the code, so
 * it is asserted against the code: none of the outbound modules may so
 * much as name the RPC, the inbound flag key, or the flags table.
 * (Comments are stripped before scanning — prose explaining this very
 * separation is not a finding; a call would be.)
 */
describe('no database flag can open the outbound gate', () => {
  const OUTBOUND_FILES = [
    'outbound-worker.ts',
    'outbound-index.ts',
    'outbound-queue-adapter.ts',
    'whatsapp-send.ts',
  ];

  it('is actually scanning the outbound modules', () => {
    const scanned = sourceFiles().map((f) => path.basename(f));
    for (const name of OUTBOUND_FILES) {
      expect(scanned, `${name} missing from the scan`).toContain(name);
    }
    // A string definitely present in the worker, so a broken reader fails
    // here rather than passing every assertion below.
    expect(code(read(path.join(SRC, 'outbound-worker.ts')))).toContain('featureFlagService');
  });

  it.each(OUTBOUND_FILES)('%s never reads a database feature flag', (name) => {
    const body = code(read(path.join(SRC, name)));
    expect(body).not.toContain('is_feature_enabled');
    expect(body).not.toContain('whatsapp_inbound');
    expect(body).not.toContain('feature_flags');
  });

  it('the only gate the outbound worker consults is the kill switch', () => {
    const body = code(read(path.join(SRC, 'outbound-worker.ts')));
    expect(body).toContain("isEnabled('whatsapp_integration')");
  });
});
