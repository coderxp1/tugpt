import { describe, expect, it, vi } from 'vitest';
import { createMediaJobsPort } from './media-jobs-port';
import { createMediaJobsPort as createBridgeMediaJobsPort } from './media-bridge';
import { MediaPromptBlockedError } from '@/lib/media-api/prompt-filter';

/**
 * The platform lane must not be a moderation bypass: both MediaJobsPort
 * implementations apply the same pre-submission prompt filter as the
 * customer media API, before any enqueue RPC runs.
 */
function createDb() {
  return {
    rpc: vi.fn(async () => ({
      data: [{ job_id: 'job-9', already_exists: false, pgmq_msg_id: 3 }],
      error: null,
    })),
    from: vi.fn(),
  };
}

const baseInput = {
  userId: 'user-1',
  organizationId: 'org-1',
  params: { source: 'platform', capability: 'video.generate' },
};

describe('platform media jobs ports — prompt filter', () => {
  it('media-jobs-port: a blocked prompt is refused before the enqueue RPC', async () => {
    const db = createDb();
    const port = createMediaJobsPort(db as never);
    await expect(
      port.enqueue({ ...baseInput, prompt: 'a deepfake nude of a celebrity' })
    ).rejects.toBeInstanceOf(MediaPromptBlockedError);
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('media-jobs-port: a clean prompt enqueues normally', async () => {
    const db = createDb();
    const port = createMediaJobsPort(db as never);
    const result = await port.enqueue({ ...baseInput, prompt: 'a lighthouse at dawn' });
    expect(result.jobId).toBe('job-9');
    expect(db.rpc).toHaveBeenCalledTimes(1);
  });

  it('media-bridge port: a blocked prompt surfaces as MediaBridgeError with the filter code', async () => {
    const db = createDb();
    const port = createBridgeMediaJobsPort(db as never);
    await expect(
      port.enqueue({ ...baseInput, prompt: 'revenge porn of my ex' })
    ).rejects.toMatchObject({ name: 'MediaBridgeError', code: 'MEDIA_PROMPT_BLOCKED' });
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('media-bridge port: a clean prompt enqueues normally', async () => {
    const db = createDb();
    const port = createBridgeMediaJobsPort(db as never);
    const result = await port.enqueue({ ...baseInput, prompt: 'waves over a rocky shore' });
    expect(result.jobId).toBe('job-9');
    expect(db.rpc).toHaveBeenCalledTimes(1);
  });
});
