import { describe, expect, it, vi } from 'vitest';
import {
  mediaLaneConfigured,
  projectJob,
  studioAvailability,
  studioSubmitError,
  type StudioClients,
} from './media-studio';
import type { MediaJob } from '@/lib/media-api/types';
import { isTerminal } from './store';

const job = (over: Partial<MediaJob> = {}): MediaJob => ({
  id: '0b8f6f4e-2a43-4c1b-9d55-3f1f2a6b7c8d',
  kind: 'image',
  status: 'queued',
  prompt: 'una terraza con limoneros',
  params: { width: 1280, height: 720, seed: 7 },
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

describe('projectJob', () => {
  it('round-trips the studio params (size and seed) from the job params', () => {
    const g = projectJob(job());
    expect(g).toMatchObject({ width: 1280, height: 720, seed: 7, status: 'queued', progress: 0 });
  });

  it('falls back to square defaults for jobs without studio params', () => {
    const g = projectJob(job({ params: {} }));
    expect(g).toMatchObject({ width: 1024, height: 1024, seed: 0 });
  });

  it('maps the media status vocabulary onto the studio one', () => {
    expect(projectJob(job({ status: 'processing' })).status).toBe('processing');
    expect(projectJob(job({ status: 'processing' })).progress).toBe(50);
    expect(projectJob(job({ status: 'completed' })).progress).toBe(100);
    expect(projectJob(job({ status: 'dead_lettered' })).status).toBe('failed');
    expect(projectJob(job({ status: 'skipped' })).status).toBe('failed');
    expect(projectJob(job({ status: 'cancelled' })).status).toBe('cancelled');
  });

  it('gives submission_uncertain its own confirming presentation, not processing', () => {
    const g = projectJob(job({ status: 'submission_uncertain' }));
    expect(g.status).toBe('confirming');
    expect(g.status).not.toBe('processing');
    expect(g.status).not.toBe('failed');
    // Indeterminate midpoint, like processing: no measured percentage exists.
    expect(g.progress).toBe(50);
  });

  it('gives held its own under-review presentation, not failed', () => {
    const g = projectJob(job({ status: 'held' }));
    expect(g.status).toBe('held');
    expect(g.status).not.toBe('failed');
    expect(g.progress).toBe(0);
  });

  it('keeps confirming non-terminal and held terminal in studio terms', () => {
    expect(isTerminal(projectJob(job({ status: 'submission_uncertain' })).status)).toBe(false);
    expect(isTerminal(projectJob(job({ status: 'held' })).status)).toBe(true);
  });

  it('carries gpu seconds and the job error code, and never a model identity', () => {
    const g = projectJob(job({ status: 'completed', gpuSeconds: 9.5, errorCode: null }));
    expect(g.seconds).toBe(9.5);
    expect(g.modelKey).toBe('');
    const failed = projectJob(job({ status: 'dead_lettered', errorCode: 'MEDIA_TIMEOUT' }));
    expect(failed.errorCode).toBe('MEDIA_TIMEOUT');
  });
});

describe('studioSubmitError', () => {
  it('keeps the established busy-organization answer for P3M09', () => {
    const e = studioSubmitError({ code: 'P3M09' });
    expect(e.status).toBe(429);
    expect(e.code).toBe('ORGANIZATION_BUSY');
    expect(e.message).toMatch(/still being generated/);
  });

  it('maps quota exhaustion (P3M16) to a 429 with a studio sentence', () => {
    const e = studioSubmitError({ code: 'P3M16', details: 'lane=image' });
    expect(e.status).toBe(429);
    expect(e.code).toBe('QUOTA_EXCEEDED');
  });

  it('maps the feature guard (P3M10) to NOT_CONFIGURED', () => {
    const e = studioSubmitError({ code: 'P3M10' });
    expect(e.status).toBe(503);
    expect(e.code).toBe('NOT_CONFIGURED');
  });

  it('maps a blocked prompt to 422 MEDIA_PROMPT_BLOCKED', () => {
    const e = studioSubmitError({ code: 'MEDIA_PROMPT_BLOCKED' });
    expect(e.status).toBe(422);
    expect(e.code).toBe('MEDIA_PROMPT_BLOCKED');
  });

  it('collapses anything else to a generic 503 without leaking detail', () => {
    const e = studioSubmitError(new Error('pgmq exploded at 10.0.0.4'));
    expect(e.status).toBe(503);
    expect(e.code).toBe('UNAVAILABLE');
    expect(e.message).not.toContain('pgmq');
    expect(e.message).not.toContain('10.0.0.4');
  });
});

describe('studioAvailability', () => {
  const clients = (flagOn: boolean, limits: boolean): StudioClients =>
    ({
      admin: {
        rpc: vi.fn().mockResolvedValue(
          flagOn ? { data: true, error: null } : { data: false, error: null }
        ),
      },
      service: { hasExplicitMediaLimits: vi.fn().mockResolvedValue(limits) },
    }) as unknown as StudioClients;

  it('flag off: not configured, not available', async () => {
    await expect(studioAvailability(clients(false, true), 'org-1')).resolves.toEqual({
      configured: false,
      available: false,
    });
  });

  it('flag on without limits: configured but not available', async () => {
    await expect(studioAvailability(clients(true, false), 'org-1')).resolves.toEqual({
      configured: true,
      available: false,
    });
  });

  it('flag on with limits: configured and available', async () => {
    await expect(studioAvailability(clients(true, true), 'org-1')).resolves.toEqual({
      configured: true,
      available: true,
    });
  });
});

describe('mediaLaneConfigured', () => {
  it('requires both the Supabase URL and the service role key', () => {
    expect(
      mediaLaneConfigured({ NEXT_PUBLIC_SUPABASE_URL: 'https://x', SUPABASE_SERVICE_ROLE_KEY: 'k' })
    ).toBe(true);
    expect(mediaLaneConfigured({ NEXT_PUBLIC_SUPABASE_URL: 'https://x' })).toBe(false);
    expect(mediaLaneConfigured({ SUPABASE_SERVICE_ROLE_KEY: 'k' })).toBe(false);
    expect(mediaLaneConfigured({})).toBe(false);
  });
});
