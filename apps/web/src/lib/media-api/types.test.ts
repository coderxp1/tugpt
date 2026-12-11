/**
 * MediaJob DTO projection: the progress and ingest-verification fields
 * (migration 20261129000015) cross into the customer DTO, and stay null
 * — never defaulted into a fabricated value — when the row has none.
 */
import { describe, expect, it } from 'vitest';
import { toMediaJob } from './types';

const BASE_ROW = {
  id: 'job-1', kind: 'video', status: 'processing', prompt: 'x', params: {},
  prompt_id: 'sess-1', attempts: 1, idempotency_key: null, error_code: null,
  error_reason: null, cancel_reason: null, result_path: null, gpu_seconds: null,
  created_at: '2026-12-10T00:00:00Z', updated_at: '2026-12-10T00:00:00Z',
  started_at: null, finished_at: null,
};

describe('toMediaJob progress + metadata projection', () => {
  it('projects provider progress, stage and verified metadata when the row carries them', () => {
    const job = toMediaJob({
      ...BASE_ROW,
      progress_percent: 42, progress_stage: 'generating',
      result_metadata: { durationSeconds: 30.04, width: 1080, height: 1920, hasAudio: true },
    });
    expect(job.progressPercent).toBe(42);
    expect(job.progressStage).toBe('generating');
    expect(job.resultMetadata).toEqual({ durationSeconds: 30.04, width: 1080, height: 1920, hasAudio: true });
  });

  it('keeps all three null when the row has none (no invented progress)', () => {
    const job = toMediaJob(BASE_ROW);
    expect(job.progressPercent).toBeNull();
    expect(job.progressStage).toBeNull();
    expect(job.resultMetadata).toBeNull();
  });
});
