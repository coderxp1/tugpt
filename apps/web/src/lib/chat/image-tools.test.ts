/**
 * Chat image tool (Wave 3, Agent 6): generate_image submits through a
 * fake ImageSubmitPort at the same seam the Studio lane is wired
 * through in production (MediaApiService.submitMediaJob). No GPU, no
 * provider, no database is touched here.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  buildImageToolset,
  buildStudioImageSubmitPort,
  imageSeedForIdempotencyKey,
  IMAGE_TOOL_NAME,
  type ImageSubmitPort,
  type ImageSubmitService,
} from './image-tools';

const SCOPE = { organizationId: 'org-1', userId: 'user-1', threadId: 'thread-1' };
const okPort = (): ImageSubmitPort & { submit: ReturnType<typeof vi.fn> } => ({
  submit: vi.fn(async () => ({ jobId: 'job-1', kind: 'image' as const, status: 'queued' })),
});

describe('buildImageToolset', () => {
  it('exposes one TuGPT-shaped spec with no provider or upstream model internals (CONF-1)', () => {
    const ts = buildImageToolset(SCOPE, okPort());
    expect(ts.specs).toHaveLength(1);
    expect(ts.specs[0].name).toBe(IMAGE_TOOL_NAME);
    const blob = JSON.stringify(ts.specs) + JSON.stringify(ts.labels);
    expect(blob).not.toMatch(/flux|comfy|heygen|endpoint/i);
    expect(ts.describe(IMAGE_TOOL_NAME)).toEqual({ capabilityKey: 'image.generate', providerName: 'TuGPT', providerKey: 'platform' });
    expect(ts.describe('other_tool')).toBeNull();
    expect(ts.approvalTarget(IMAGE_TOOL_NAME)).toBeNull();
  });

  it('submits with the per-call idempotency key and reports job id + kind', async () => {
    const port = okPort();
    const ts = buildImageToolset(SCOPE, port);
    const r = await ts.execute({ id: 'call-9', name: IMAGE_TOOL_NAME, arguments: { prompt: ' a red barn at dawn ', size: 'landscape' } });
    expect(r.ok).toBe(true);
    expect(port.submit).toHaveBeenCalledWith({
      prompt: 'a red barn at dawn', size: 'landscape', width: 1280, height: 720,
      idempotencyKey: 'chat:thread-1:call-9',
    });
    expect(r.mediaJobId).toBe('job-1');
    expect(r.mediaJobKind).toBe('image');
    const body = JSON.parse(r.content) as { jobId: string; kind: string; status: string };
    expect(body).toMatchObject({ jobId: 'job-1', kind: 'image', status: 'queued' });
  });

  it('defaults to the square studio size', async () => {
    const port = okPort();
    const ts = buildImageToolset(SCOPE, port);
    const r = await ts.execute({ id: 'c1', name: IMAGE_TOOL_NAME, arguments: { prompt: 'a lighthouse' } });
    expect(r.ok).toBe(true);
    expect(port.submit).toHaveBeenCalledWith(expect.objectContaining({ size: 'square', width: 1024, height: 1024 }));
  });

  it('rejects invalid arguments before submitting, with bilingual messages', async () => {
    const port = okPort();
    const ts = buildImageToolset(SCOPE, port);
    const blank = await ts.execute({ id: 'c1', name: IMAGE_TOOL_NAME, arguments: { prompt: '  ' } });
    expect(blank.code).toBe('INVALID_ARGUMENTS');
    const blankBody = JSON.parse(blank.content) as { message: string; messageEs: string };
    expect(blankBody.message).toContain('describe the image');
    expect(blankBody.messageEs).toContain('Describe la imagen');
    const badSize = await ts.execute({ id: 'c2', name: IMAGE_TOOL_NAME, arguments: { prompt: 'ok', size: '4:3' } });
    expect(badSize.code).toBe('INVALID_ARGUMENTS');
    const sizeBody = JSON.parse(badSize.content) as { message: string; messageEs: string };
    expect(sizeBody.message).toContain('landscape');
    expect(sizeBody.messageEs).toContain('horizontal');
    expect((await ts.execute({ id: 'c3', name: 'nope', arguments: {} })).code).toBe('UNKNOWN_TOOL');
    expect(port.submit).not.toHaveBeenCalled();
  });

  it('maps each aspect ratio to the studio size with that exact shape', async () => {
    const cases = [
      ['1:1', 'square', 1024, 1024],
      ['16:9', 'landscape', 1280, 720],
      ['9:16', 'portrait', 720, 1280],
    ] as const;
    for (const [aspectRatio, size, width, height] of cases) {
      const port = okPort();
      const ts = buildImageToolset(SCOPE, port);
      const r = await ts.execute({ id: `c-${aspectRatio}`, name: IMAGE_TOOL_NAME, arguments: { prompt: 'a lighthouse', aspectRatio } });
      expect(r.ok).toBe(true);
      expect(port.submit).toHaveBeenCalledWith({
        prompt: 'a lighthouse', size, width, height,
        idempotencyKey: `chat:thread-1:c-${aspectRatio}`,
      });
      const body = JSON.parse(r.content) as { size: string; aspectRatio: string };
      expect(body).toMatchObject({ size, aspectRatio });
    }
  });

  it('accepts size and aspectRatio together when they describe the same shape', async () => {
    const port = okPort();
    const ts = buildImageToolset(SCOPE, port);
    const r = await ts.execute({ id: 'c1', name: IMAGE_TOOL_NAME, arguments: { prompt: 'ok', size: 'portrait', aspectRatio: '9:16' } });
    expect(r.ok).toBe(true);
    expect(port.submit).toHaveBeenCalledWith(expect.objectContaining({ size: 'portrait', width: 720, height: 1280 }));
  });

  it('rejects an unsupported aspect ratio and a size/ratio conflict before submitting', async () => {
    const port = okPort();
    const ts = buildImageToolset(SCOPE, port);
    for (const aspectRatio of ['4:3', 'wide', '16/9', 16, null]) {
      const r = await ts.execute({ id: 'c1', name: IMAGE_TOOL_NAME, arguments: { prompt: 'ok', aspectRatio } });
      expect(r.code).toBe('INVALID_ARGUMENTS');
      const body = JSON.parse(r.content) as { message: string; messageEs: string };
      expect(body.message).toContain('16:9');
      expect(body.messageEs).toContain('9:16');
    }
    const conflict = await ts.execute({ id: 'c2', name: IMAGE_TOOL_NAME, arguments: { prompt: 'ok', size: 'square', aspectRatio: '16:9' } });
    expect(conflict.code).toBe('INVALID_ARGUMENTS');
    const conflictBody = JSON.parse(conflict.content) as { message: string; messageEs: string };
    expect(conflictBody.message).toContain('different shapes');
    expect(conflictBody.messageEs).toContain('formas distintas');
    expect(port.submit).not.toHaveBeenCalled();
  });

  it('maps the media lane typed failures to stable codes without leaking detail', async () => {
    const quota: ImageSubmitPort = { submit: vi.fn(async () => { throw { code: 'P3M16', details: 'lane=image', message: 'raw db detail' }; }) };
    const r = await buildImageToolset(SCOPE, quota).execute({ id: 'c1', name: IMAGE_TOOL_NAME, arguments: { prompt: 'x' } });
    expect(r).toMatchObject({ ok: false, code: 'QUOTA_EXCEEDED' });
    expect(r.content).not.toContain('raw db detail');

    const blocked: ImageSubmitPort = { submit: vi.fn(async () => { throw Object.assign(new Error('prompt refused by media moderation (category: secret-cat)'), { code: 'MEDIA_PROMPT_BLOCKED' }); }) };
    const r2 = await buildImageToolset(SCOPE, blocked).execute({ id: 'c1', name: IMAGE_TOOL_NAME, arguments: { prompt: 'x' } });
    expect(r2).toMatchObject({ ok: false, code: 'MEDIA_PROMPT_BLOCKED' });
    expect(r2.content).not.toContain('secret-cat');

    const busy: ImageSubmitPort = { submit: vi.fn(async () => { throw { code: 'P3M09' }; }) };
    const r3 = await buildImageToolset(SCOPE, busy).execute({ id: 'c1', name: IMAGE_TOOL_NAME, arguments: { prompt: 'x' } });
    expect(r3).toMatchObject({ ok: false, code: 'MEDIA_CONCURRENCY_EXCEEDED' });
  });

  it('derives the seed deterministically from the idempotency key (Wave 4)', () => {
    const a = imageSeedForIdempotencyKey('chat:thread-1:call-9');
    expect(a).toBe(imageSeedForIdempotencyKey('chat:thread-1:call-9'));
    expect(a).not.toBe(imageSeedForIdempotencyKey('chat:thread-1:call-10'));
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(2147483648);
  });

  it('replay through the production port returns the existing job with identical params (Wave 4)', async () => {
    // A fake service enforcing the media lane's real replay contract:
    // same key + identical params returns the existing job; same key +
    // different params raises the idempotency conflict (P3M14), exactly
    // as private.enqueue_media_job does. Before the deterministic-seed
    // fix, the production port minted a fresh random seed per submit,
    // so the second execute() below raised P3M14 instead of returning
    // job-1.
    const seen = new Map<string, { params: unknown; jobId: string }>();
    const calls: Array<{ idempotencyKey?: string; params?: Record<string, unknown> }> = [];
    const service: ImageSubmitService = {
      submitMediaJob: vi.fn(async (_org: string, _user: string, input) => {
        calls.push(input);
        const prior = seen.get(input.idempotencyKey);
        if (prior) {
          if (JSON.stringify(prior.params) !== JSON.stringify(input.params)) {
            throw Object.assign(new Error('idempotency conflict'), { code: 'P3M14' });
          }
          return { id: prior.jobId, kind: 'image', status: 'queued' };
        }
        seen.set(input.idempotencyKey, { params: input.params, jobId: 'job-1' });
        return { id: 'job-1', kind: 'image', status: 'queued' };
      }),
    };
    const ts = buildImageToolset(SCOPE, buildStudioImageSubmitPort(service, SCOPE));
    const first = await ts.execute({ id: 'call-9', name: IMAGE_TOOL_NAME, arguments: { prompt: 'a red barn' } });
    const replay = await ts.execute({ id: 'call-9', name: IMAGE_TOOL_NAME, arguments: { prompt: 'a red barn' } });
    expect(first.ok).toBe(true);
    expect(replay.ok).toBe(true);
    expect(replay.mediaJobId).toBe('job-1');
    expect(replay.mediaJobKind).toBe('image');
    expect(calls).toHaveLength(2);
    expect(calls[0].idempotencyKey).toBe('chat:thread-1:call-9');
    expect(calls[1]).toEqual(calls[0]);
    // Exactly one job exists behind the two executions: usage is the
    // job row itself, so one row means the org is charged exactly once.
    expect(seen.size).toBe(1);
  });

  it('hides unexpected errors behind UNAVAILABLE', async () => {
    const boom: ImageSubmitPort = { submit: vi.fn(async () => { throw new Error('db exploded'); }) };
    const r = await buildImageToolset(SCOPE, boom).execute({ id: 'c1', name: IMAGE_TOOL_NAME, arguments: { prompt: 'x' } });
    expect(r.code).toBe('UNAVAILABLE');
    expect(r.content).not.toContain('db exploded');
    expect(r.mediaJobId).toBeUndefined();
  });
});
