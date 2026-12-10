import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  MeetingIntelligenceWorker,
  type MeetingIntelligenceJob,
} from '../src/meeting-intelligence-worker';
import { MeetingIntelligencePgmqAdapter } from '../src/meeting-intelligence-queue-adapter';

/**
 * The meeting-intelligence spike's contract (roadmap §4, Option A):
 *
 *   1. A fresh job resolves its recording, submits ONCE, persists the
 *      provider reference BEFORE waiting, then summarizes and completes.
 *   2. A job that already carries a reference resumes polling and never
 *      resubmits — Gladia bills on submission.
 *   3. A silent recording completes with a null summary; the summarizer
 *      is never asked to invent content from an empty transcript.
 *   4. A failure is recorded against the stage that failed, exactly
 *      once.
 *
 * Every port is a mock. No Gladia call, no network, no credential.
 */

const JOB: MeetingIntelligenceJob = {
  jobId: 'job-1',
  organizationId: 'org-1',
  recordingDocumentId: 'doc-1',
  providerJobReference: null,
  requestId: 'req-1',
};

const RESULT = {
  id: 'gladia-job-1',
  provider: 'gladia',
  model: null,
  text: 'We agreed to ship on Friday. Ana owns the checklist.',
  usage: { billedSeconds: 183 },
  latencyMs: 4200,
};

function makeWorker() {
  const callOrder: string[] = [];
  const media = {
    resolveAudioSource: vi.fn(async () => {
      callOrder.push('media');
      return { url: 'https://storage.example/recordings/doc-1.mp3' };
    }),
  };
  const transcription = {
    submit: vi.fn(async () => {
      callOrder.push('submit');
      return { id: 'gladia-job-1', provider: 'gladia' };
    }),
    awaitResult: vi.fn(async () => {
      callOrder.push('awaitResult');
      return RESULT;
    }),
  };
  const summarizer = {
    summarize: vi.fn(async () => {
      callOrder.push('summarize');
      return {
        summary: 'The team agreed to ship on Friday.',
        actionItems: ['Ana: prepare the release checklist'],
      };
    }),
  };
  const store = {
    recordProviderJobReference: vi.fn(async () => {
      callOrder.push('recordReference');
    }),
    completeJob: vi.fn(async () => {
      callOrder.push('complete');
    }),
    failJob: vi.fn(async () => {
      callOrder.push('fail');
    }),
  };
  const worker = new MeetingIntelligenceWorker({ media, transcription, summarizer, store });
  return { worker, media, transcription, summarizer, store, callOrder };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('MeetingIntelligenceWorker', () => {
  it('runs upload → transcribe → summarize → complete, persisting the reference before waiting', async () => {
    const { worker, store, callOrder } = makeWorker();

    const outcome = await worker.processJob(JOB);

    expect(outcome).toEqual({ jobId: 'job-1', outcome: 'completed', resumed: false });
    // The ordering IS the billing discipline: the reference exists
    // before any polling happens.
    expect(callOrder).toEqual([
      'media',
      'submit',
      'recordReference',
      'awaitResult',
      'summarize',
      'complete',
    ]);
    expect(store.recordProviderJobReference).toHaveBeenCalledWith('job-1', 'gladia-job-1');
    expect(store.completeJob).toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({
        transcriptText: RESULT.text,
        transcriptProviderJobId: 'gladia-job-1',
        summary: {
          summary: 'The team agreed to ship on Friday.',
          actionItems: ['Ana: prepare the release checklist'],
        },
      })
    );
  });

  it('resumes a job that already carries a reference and never resubmits', async () => {
    const { worker, media, transcription, store } = makeWorker();

    const outcome = await worker.processJob({ ...JOB, providerJobReference: 'gladia-job-1' });

    expect(outcome).toEqual({ jobId: 'job-1', outcome: 'completed', resumed: true });
    expect(media.resolveAudioSource).not.toHaveBeenCalled();
    expect(transcription.submit).not.toHaveBeenCalled();
    expect(transcription.awaitResult).toHaveBeenCalledWith('gladia-job-1', expect.anything());
    expect(store.recordProviderJobReference).not.toHaveBeenCalled();
  });

  it('completes a silent recording with a null summary and never calls the summarizer', async () => {
    const { worker, transcription, summarizer, store } = makeWorker();
    transcription.awaitResult.mockResolvedValue({ ...RESULT, text: '   ' });

    const outcome = await worker.processJob(JOB);

    expect(outcome.outcome).toBe('completed');
    expect(summarizer.summarize).not.toHaveBeenCalled();
    expect(store.completeJob).toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({ summary: null })
    );
  });

  it('records a media failure against the media stage, once', async () => {
    const { worker, media, transcription, store } = makeWorker();
    media.resolveAudioSource.mockRejectedValue(new Error('object not found'));

    const outcome = await worker.processJob(JOB);

    expect(outcome).toMatchObject({ outcome: 'failed', stage: 'media' });
    expect(transcription.submit).not.toHaveBeenCalled();
    expect(store.failJob).toHaveBeenCalledTimes(1);
    expect(store.failJob).toHaveBeenCalledWith('job-1', 'media', 'Error');
  });

  it('records a provider failure against the transcription stage', async () => {
    const { worker, transcription, store } = makeWorker();
    transcription.awaitResult.mockRejectedValue(new Error('provider timeout'));

    const outcome = await worker.processJob(JOB);

    expect(outcome).toMatchObject({ outcome: 'failed', stage: 'transcription' });
    expect(store.failJob).toHaveBeenCalledTimes(1);
    expect(store.failJob).toHaveBeenCalledWith('job-1', 'transcription', 'Error');
    expect(store.completeJob).not.toHaveBeenCalled();
  });

  it('does not wait for a result whose reference could not be persisted', async () => {
    const { worker, transcription, store } = makeWorker();
    store.recordProviderJobReference.mockRejectedValue(new Error('db down'));

    const outcome = await worker.processJob(JOB);

    expect(outcome).toMatchObject({ outcome: 'failed', stage: 'transcription' });
    expect(transcription.awaitResult).not.toHaveBeenCalled();
  });

  it('records a summarizer failure against the summary stage', async () => {
    const { worker, summarizer, store } = makeWorker();
    summarizer.summarize.mockRejectedValue(new Error('model unavailable'));

    const outcome = await worker.processJob(JOB);

    expect(outcome).toMatchObject({ outcome: 'failed', stage: 'summary' });
    expect(store.failJob).toHaveBeenCalledWith('job-1', 'summary', 'Error');
    expect(store.completeJob).not.toHaveBeenCalled();
  });
});

describe('MeetingIntelligencePgmqAdapter (contract shape)', () => {
  it('maps read rows into queue messages and throws a named error on RPC failure', async () => {
    const okClient = {
      rpc: vi.fn(async () => ({
        data: [
          {
            msg_id: '42',
            read_ct: 1,
            payload: { jobId: 'job-1' },
            enqueued_at: '2026-12-09T00:00:00Z',
            vt: '2026-12-09T00:06:00Z',
          },
        ],
        error: null,
      })),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
    const adapter = new MeetingIntelligencePgmqAdapter(okClient);

    const messages = await adapter.readJobs(1);
    expect(messages).toHaveLength(1);
    expect(messages[0].msgId).toBe(42n);
    expect(messages[0].payload).toEqual({ jobId: 'job-1' });
    expect(okClient.rpc).toHaveBeenCalledWith('read_meeting_intelligence_jobs', {
      p_visibility_timeout_seconds: 360,
      p_limit: 1,
    });

    const failingClient = {
      rpc: vi.fn(async () => ({ data: null, error: { message: 'function does not exist' } })),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
    await expect(
      new MeetingIntelligencePgmqAdapter(failingClient).readJobs(1)
    ).rejects.toThrow('function does not exist');
  });
});
