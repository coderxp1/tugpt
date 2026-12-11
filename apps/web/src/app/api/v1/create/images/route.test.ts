import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';

const ORG = '7d1c2b3a-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const OTHER_ORG = '11111111-2222-4333-8444-555555555555';
const USER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ID = '0b8f6f4e-2a43-4c1b-9d55-3f1f2a6b7c8d';

const ctx = vi.fn();
vi.mock('@/lib/chat/request', async (orig) => ({ ...(await orig<typeof import('@/lib/chat/request')>()), chatContext: (...a: unknown[]) => ctx(...a) }));

// The studio runs on the platform media lane now: stub only the client
// factory, keep the real projection/availability logic, and drive a fake
// MediaApiService + a fake admin client (the feature gate reads it).
const service = {
  listMediaJobs: vi.fn(),
  getMediaJob: vi.fn(),
  submitMediaJob: vi.fn(),
  cancelMediaJob: vi.fn(),
  createResultSignedUrl: vi.fn(),
  hasExplicitMediaLimits: vi.fn(),
};
const admin = { rpc: vi.fn() };
let laneUp = true;
vi.mock('@/lib/create/media-studio', async (orig) => ({
  ...(await orig<typeof import('@/lib/create/media-studio')>()),
  studioClients: async () => (laneUp ? { service, admin } : null),
}));

import { GET as list, POST as submit } from './route';
import { GET as status } from './[imageId]/route';
import { POST as cancel } from './[imageId]/cancel/route';
import { GET as file } from './[imageId]/file/route';
import type { MediaJob } from '@/lib/media-api/types';

const ORIGIN = 'https://localhost:3443';
const job = (over: Partial<MediaJob> = {}): MediaJob => ({
  id: ID,
  kind: 'image',
  status: 'queued',
  prompt: 'a cat',
  params: { width: 1024, height: 1024, seed: 7 },
  promptId: null,
  attempts: 0,
  idempotencyKey: null,
  errorCode: null,
  errorReason: null,
  cancelReason: null,
  screeningOutcome: null,
  screeningBand: null,
  screeningScore: null,
  resultPath: null,
  progressPercent: null,
  progressStage: null,
  resultMetadata: null,
  submissionUncertainAt: null,
  gpuSeconds: null,
  createdAt: '2026-12-10T10:00:00Z',
  updatedAt: '2026-12-10T10:00:00Z',
  startedAt: null,
  finishedAt: null,
  ...over,
});
const params = (imageId = ID) => ({ params: Promise.resolve({ imageId }) });
function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(url, { method: 'POST', body: JSON.stringify(body), headers: { origin: ORIGIN, 'x-tugpt-csrf': '1', 'content-type': 'application/json', ...headers } });
}
const get = (url: string) => new Request(url, { method: 'GET' });

beforeEach(() => {
  vi.clearAllMocks();
  process.env.TUGPT_APP_ORIGIN = ORIGIN;
  laneUp = true;
  ctx.mockResolvedValue({ db: {}, userId: USER, tenant: { organizationId: ORG } });
  // Feature gate on, explicit limits present: the studio is available.
  admin.rpc.mockResolvedValue({ data: true, error: null });
  service.hasExplicitMediaLimits.mockResolvedValue(true);
});

describe('POST /api/v1/create/images', () => {
  it('rejects cross-site and header-less requests before touching the session or the lane', async () => {
    const variants: Record<string, string>[] = [{ origin: 'https://evil.example' }, { 'x-tugpt-csrf': '' }, { 'content-type': 'text/plain' }];
    for (const h of variants) {
      const res = await submit(post('https://localhost:3443/api/v1/create/images', { prompt: 'x', size: 'square' }, h));
      expect(res.status).toBe(403);
    }
    expect(ctx).not.toHaveBeenCalled();
    expect(service.submitMediaJob).not.toHaveBeenCalled();
  });

  it('validates the body strictly (no organization override, prompt and size rules)', async () => {
    const bad = [
      { prompt: 'x', size: 'square', organizationId: OTHER_ORG },
      { prompt: '   ', size: 'square' },
      { prompt: 'x'.repeat(1001), size: 'square' },
      { prompt: 'bad\u0000byte', size: 'square' },
      { prompt: 'x', size: '4k' },
      { prompt: 'x', size: 'square', seed: -1 },
      { prompt: 'x', size: 'square', seed: 1.5 },
    ];
    for (const body of bad) expect((await submit(post('https://localhost:3443/api/v1/create/images', body))).status).toBe(400);
    expect(service.submitMediaJob).not.toHaveBeenCalled();
  });

  it('submits through the media lane with the session organization and returns no tenant ids', async () => {
    service.submitMediaJob.mockResolvedValue(job({ params: { width: 1280, height: 720, seed: 7 } }));
    const res = await submit(post('https://localhost:3443/api/v1/create/images', { prompt: '  a cat  ', size: 'landscape', seed: 7 }));
    expect(res.status).toBe(202);
    expect(service.submitMediaJob).toHaveBeenCalledWith(ORG, USER, {
      kind: 'image',
      prompt: 'a cat',
      params: { width: 1280, height: 720, seed: 7 },
    });
    const body = await res.json();
    expect(body.image).toMatchObject({ id: ID, width: 1280, height: 720, seed: 7, status: 'queued', fileUrl: null });
    const text = JSON.stringify(body);
    expect(text).not.toContain(ORG);
    expect(text).not.toContain(USER);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('answers NOT_CONFIGURED when the media_generation flag is off for the org', async () => {
    admin.rpc.mockResolvedValue({ data: false, error: null });
    const res = await submit(post('https://localhost:3443/api/v1/create/images', { prompt: 'a cat', size: 'square' }));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('NOT_CONFIGURED');
    expect(service.submitMediaJob).not.toHaveBeenCalled();
  });

  it('answers NOT_CONFIGURED when the lane is not wired in this deployment', async () => {
    laneUp = false;
    const res = await submit(post('https://localhost:3443/api/v1/create/images', { prompt: 'a cat', size: 'square' }));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('NOT_CONFIGURED');
  });

  it('explains a busy organization (P3M09) and quota exhaustion (P3M16)', async () => {
    service.submitMediaJob.mockRejectedValueOnce({ code: 'P3M09' });
    const busy = await submit(post('https://localhost:3443/api/v1/create/images', { prompt: 'a cat', size: 'square' }));
    expect(busy.status).toBe(429);
    const busyBody = await busy.json();
    expect(busyBody.error).toBe('ORGANIZATION_BUSY');
    expect(busyBody.message).toMatch(/still being generated/);

    service.submitMediaJob.mockRejectedValueOnce({ code: 'P3M16', details: 'lane=image' });
    const quota = await submit(post('https://localhost:3443/api/v1/create/images', { prompt: 'a cat', size: 'square' }));
    expect(quota.status).toBe(429);
    expect((await quota.json()).error).toBe('QUOTA_EXCEEDED');
  });

  it('refuses a prompt the media prompt filter blocks (422)', async () => {
    service.submitMediaJob.mockRejectedValueOnce({ code: 'MEDIA_PROMPT_BLOCKED' });
    const res = await submit(post('https://localhost:3443/api/v1/create/images', { prompt: 'a cat', size: 'square' }));
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe('MEDIA_PROMPT_BLOCKED');
  });

  it('passes through the session refusal', async () => {
    ctx.mockResolvedValue(NextResponse.json({ error: 'Unauthenticated' }, { status: 401 }));
    expect((await submit(post('https://localhost:3443/api/v1/create/images', { prompt: 'a cat', size: 'square' }))).status).toBe(401);
  });
});

describe('GET /api/v1/create/images', () => {
  it('lists only the caller\'s own image jobs, creator-scoped, with availability', async () => {
    service.listMediaJobs.mockResolvedValue({
      jobs: [job({ status: 'completed', resultPath: `${ORG}/${ID}.png`, gpuSeconds: 9.5 })],
      total: 1,
    });
    const res = await list(get('https://localhost:3443/api/v1/create/images'));
    expect(res.status).toBe(200);
    expect(service.listMediaJobs).toHaveBeenCalledWith(ORG, 'all', 1, 24, { kind: 'image', createdBy: USER });
    const body = await res.json();
    expect(body.service).toEqual({ configured: true, available: true });
    expect(body.sizes).toMatchObject({ square: { width: 1024, height: 1024 }, landscape: { width: 1280, height: 720 }, portrait: { width: 720, height: 1280 } });
    expect(body.images).toHaveLength(1);
    expect(body.images[0]).toMatchObject({ status: 'completed', progress: 100, seconds: 9.5, fileUrl: `/api/v1/create/images/${ID}/file` });
    // CONF-1/N2: no tenant ids and no model identity in the customer response.
    expect(JSON.stringify(body)).not.toContain(ORG);
    expect(JSON.stringify(body)).not.toContain(USER);
    expect(JSON.stringify(body)).not.toMatch(/flux|schnell/i);
  });

  it('reports configured-but-unavailable when limits are missing, and off when the flag is off', async () => {
    service.listMediaJobs.mockResolvedValue({ jobs: [], total: 0 });
    service.hasExplicitMediaLimits.mockResolvedValue(false);
    let body = await (await list(get('https://localhost:3443/api/v1/create/images'))).json();
    expect(body.service).toEqual({ configured: true, available: false });

    admin.rpc.mockResolvedValue({ data: false, error: null });
    body = await (await list(get('https://localhost:3443/api/v1/create/images'))).json();
    expect(body.service).toEqual({ configured: false, available: false });
  });

  it('answers an empty, unconfigured studio when the lane is not wired', async () => {
    laneUp = false;
    const body = await (await list(get('https://localhost:3443/api/v1/create/images'))).json();
    expect(body.service).toEqual({ configured: false, available: false });
    expect(body.images).toEqual([]);
    expect(service.listMediaJobs).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/create/images/[imageId]', () => {
  it('projects the live job state, creator-scoped', async () => {
    service.getMediaJob.mockResolvedValue(job({ status: 'processing' }));
    const res = await status(get(`https://localhost:3443/api/v1/create/images/${ID}`), params());
    expect(res.status).toBe(200);
    expect(service.getMediaJob).toHaveBeenCalledWith(ORG, ID, { createdBy: USER });
    expect((await res.json()).image).toMatchObject({ status: 'processing', progress: 50 });
  });

  it('answers 404 for another member\'s job and for a malformed id', async () => {
    service.getMediaJob.mockResolvedValue(null);
    expect((await status(get(`https://localhost:3443/api/v1/create/images/${ID}`), params())).status).toBe(404);
    expect((await status(get('https://localhost:3443/api/v1/create/images/nope'), params('nope'))).status).toBe(404);
  });

  it('neutralizes media error codes on failed jobs (IMAGES-NEUTRAL)', async () => {
    service.getMediaJob.mockResolvedValue(job({ status: 'dead_lettered', errorCode: 'MEDIA_TIMEOUT' }));
    const res = await status(get(`https://localhost:3443/api/v1/create/images/${ID}`), params());
    const text = await res.text();
    expect(JSON.parse(text).image).toMatchObject({ status: 'failed', errorCode: 'GENERATION_FAILED' });
    expect(text).not.toMatch(/GPU|CUDA|VRAM|inference/i);
  });
});

describe('POST /api/v1/create/images/[imageId]/cancel', () => {
  it('requires the CSRF header before touching the session', async () => {
    expect((await cancel(post(`https://localhost:3443/api/v1/create/images/${ID}/cancel`, {}, { 'x-tugpt-csrf': '' }), params())).status).toBe(403);
    expect(ctx).not.toHaveBeenCalled();
  });

  it('returns a terminal job as it is, without calling the cancel RPC path', async () => {
    service.getMediaJob.mockResolvedValue(job({ status: 'completed', resultPath: `${ORG}/${ID}.png` }));
    const res = await cancel(post(`https://localhost:3443/api/v1/create/images/${ID}/cancel`, {}), params());
    expect(res.status).toBe(200);
    expect((await res.json()).image.status).toBe('completed');
    expect(service.cancelMediaJob).not.toHaveBeenCalled();
  });

  it('cancels an active job through the lane, creator-scoped', async () => {
    service.getMediaJob.mockResolvedValue(job({ status: 'processing' }));
    service.cancelMediaJob.mockResolvedValue(job({ status: 'cancelled', cancelReason: 'Cancelled by user' }));
    const res = await cancel(post(`https://localhost:3443/api/v1/create/images/${ID}/cancel`, {}), params());
    expect(res.status).toBe(200);
    expect(service.cancelMediaJob).toHaveBeenCalledWith(ORG, USER, ID, 'Cancelled by user', { createdBy: USER });
    expect((await res.json()).image.status).toBe('cancelled');
  });

  it('answers with the final state when the job finishes mid-cancel (P3M11 race)', async () => {
    service.getMediaJob
      .mockResolvedValueOnce(job({ status: 'processing' }))
      .mockResolvedValueOnce(job({ status: 'completed', resultPath: `${ORG}/${ID}.png` }));
    service.cancelMediaJob.mockRejectedValue({ code: 'P3M11' });
    const res = await cancel(post(`https://localhost:3443/api/v1/create/images/${ID}/cancel`, {}), params());
    expect(res.status).toBe(200);
    expect((await res.json()).image.status).toBe('completed');
  });
});

describe('GET /api/v1/create/images/[imageId]/file', () => {
  it('redirects to a signed Storage URL for a completed image', async () => {
    service.getMediaJob.mockResolvedValue(job({ status: 'completed', resultPath: `${ORG}/${ID}.png` }));
    service.createResultSignedUrl.mockResolvedValue('https://storage.example/signed?token=x');
    const res = await file(get(`https://localhost:3443/api/v1/create/images/${ID}/file`), params());
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://storage.example/signed?token=x');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(service.createResultSignedUrl).toHaveBeenCalledWith(`${ORG}/${ID}.png`, undefined);
  });

  it('requests a download-named URL when ?download=1', async () => {
    service.getMediaJob.mockResolvedValue(job({ status: 'completed', resultPath: `${ORG}/${ID}.png` }));
    service.createResultSignedUrl.mockResolvedValue('https://storage.example/signed?token=y');
    const res = await file(get(`https://localhost:3443/api/v1/create/images/${ID}/file?download=1`), params());
    expect(res.status).toBe(302);
    expect(service.createResultSignedUrl).toHaveBeenCalledWith(`${ORG}/${ID}.png`, {
      downloadFileName: `tugpt-image-${ID.slice(0, 8)}.png`,
    });
  });

  it('answers 409 while the image is unfinished and 404 for unknown jobs', async () => {
    service.getMediaJob.mockResolvedValue(job({ status: 'processing' }));
    const early = await file(get(`https://localhost:3443/api/v1/create/images/${ID}/file`), params());
    expect(early.status).toBe(409);
    expect((await early.json()).error).toBe('RESULT_NOT_READY');

    service.getMediaJob.mockResolvedValue(null);
    expect((await file(get(`https://localhost:3443/api/v1/create/images/${ID}/file`), params())).status).toBe(404);
  });
});
