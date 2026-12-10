import type {
  AudioSource,
  TranscriptionProvider,
  TranscriptionResult,
} from '@tugpt/ai-providers';

/**
 * @file meeting-intelligence-worker.ts
 * @description SPIKE (2026-12-09, BUSINESS-PRODUCTS-ROADMAP §4 Option A):
 * the meeting-intelligence pipeline at the point where it can be unit
 * tested end to end with every external system behind a port.
 *
 * The shape: a recording the user uploaded to a Library collection
 * becomes (1) a transcript, via the SAME Gladia-backed
 * TranscriptionProvider the WhatsApp voice-note pipeline already uses —
 * no new vendor, no meeting bot — and then (2) a summary with action
 * items, produced by an injected summarizer port whose production
 * implementation is an ordinary tool-capable chat turn over the
 * transcript. Both results are handed to an injected store port; the
 * production store writes them as Library documents beside the
 * recording.
 *
 * WHAT THIS FILE IS NOT
 *
 *   * Not wired. Nothing constructs this worker yet: there is no
 *     meeting_intelligence queue, no jobs table, and no Library upload
 *     surface for recordings. The queue adapter beside this file names
 *     the RPCs a substrate migration would provide, in the exact shape
 *     of transcription-queue-adapter.ts. Wiring is the follow-up slice,
 *     and it is deliberately a separate decision from proving the
 *     pipeline's logic here.
 *   * Not live. The Gladia port is the real interface; every test
 *     injects a mock. No credential is read anywhere in this file.
 *
 * THE DISCIPLINE IT INHERITS FROM THE TRANSCRIPTION WORKER
 *
 * Gladia bills on submission, so the provider job reference is
 * persisted through the store port BEFORE any waiting, and a job that
 * already carries a reference is resumed — never resubmitted. An empty
 * transcript is a completed transcription of a silent recording, not
 * an error and not an invitation to invent a summary: the job
 * completes with an explicit empty marker and the summarizer is never
 * called.
 *
 * CONTENT PRIVACY (same rules as the transcription worker): never
 * logged — the transcript, the summary, the audio URL. Logged/returned:
 * job id, provider name, stage, error category.
 */

export interface MeetingIntelligenceJob {
  jobId: string;
  organizationId: string;
  /** The Library document the user uploaded the recording as. */
  recordingDocumentId: string;
  /** Set once the provider has accepted (and billed) a submission. */
  providerJobReference: string | null;
  requestId: string | null;
}

export interface MeetingSummary {
  summary: string;
  actionItems: string[];
}

/** Resolves a job's recording to something the transcription provider
 *  can read. Production: a short-lived signed URL for the Library
 *  object in Supabase Storage, minted by the composition root. */
export interface MeetingMediaPort {
  resolveAudioSource(job: MeetingIntelligenceJob): Promise<AudioSource>;
}

/** Produces the summary + action items from a transcript. Production:
 *  one tool-capable chat turn (apps/web chat runtime pattern) run
 *  server-side; the port exists so the pipeline never depends on a
 *  model being reachable to be testable. */
export interface MeetingSummarizerPort {
  summarize(input: {
    transcript: string;
    organizationId: string;
    requestId: string | null;
  }): Promise<MeetingSummary>;
}

export interface MeetingCompletion {
  transcriptText: string;
  transcriptProvider: string;
  transcriptProviderJobId: string;
  /** Null exactly when the transcript was empty (silent recording). */
  summary: MeetingSummary | null;
}

export type MeetingFailureStage = 'media' | 'transcription' | 'summary' | 'store';

/** Persistence for the pipeline. Production: rows + Library documents
 *  written through service-role RPCs, in the transcription worker's
 *  style. The two write points the pipeline depends on are the
 *  reference write (before waiting) and the completion write. */
export interface MeetingStorePort {
  recordProviderJobReference(jobId: string, providerJobReference: string): Promise<void>;
  completeJob(jobId: string, completion: MeetingCompletion): Promise<void>;
  failJob(jobId: string, stage: MeetingFailureStage, errorCode: string): Promise<void>;
}

export interface MeetingIntelligenceDeps {
  media: MeetingMediaPort;
  transcription: Pick<TranscriptionProvider, 'submit' | 'awaitResult'>;
  summarizer: MeetingSummarizerPort;
  store: MeetingStorePort;
}

export interface MeetingJobOutcome {
  jobId: string;
  outcome: 'completed' | 'failed';
  stage?: MeetingFailureStage;
  /** True when the provider job was resumed rather than submitted. */
  resumed: boolean;
}

function errorCode(err: unknown): string {
  if (err instanceof Error && err.name) return err.name;
  return 'UnknownError';
}

export class MeetingIntelligenceWorker {
  constructor(private deps: MeetingIntelligenceDeps) {}

  async processJob(job: MeetingIntelligenceJob): Promise<MeetingJobOutcome> {
    const resumed = job.providerJobReference !== null;

    let audio: AudioSource | null = null;
    if (!resumed) {
      try {
        audio = await this.deps.media.resolveAudioSource(job);
      } catch (err) {
        await this.deps.store.failJob(job.jobId, 'media', errorCode(err));
        return { jobId: job.jobId, outcome: 'failed', stage: 'media', resumed };
      }
    }

    let result: TranscriptionResult;
    try {
      result = await this.transcribe(job, audio, resumed);
    } catch (err) {
      await this.deps.store.failJob(job.jobId, 'transcription', errorCode(err));
      return { jobId: job.jobId, outcome: 'failed', stage: 'transcription', resumed };
    }

    // A silent recording transcribes to nothing. That is a fact to
    // record, not a summary to invent.
    if (result.text.trim().length === 0) {
      await this.deps.store.completeJob(job.jobId, {
        transcriptText: result.text,
        transcriptProvider: result.provider,
        transcriptProviderJobId: result.id,
        summary: null,
      });
      return { jobId: job.jobId, outcome: 'completed', resumed };
    }

    let summary: MeetingSummary;
    try {
      summary = await this.deps.summarizer.summarize({
        transcript: result.text,
        organizationId: job.organizationId,
        requestId: job.requestId,
      });
    } catch (err) {
      await this.deps.store.failJob(job.jobId, 'summary', errorCode(err));
      return { jobId: job.jobId, outcome: 'failed', stage: 'summary', resumed };
    }

    try {
      await this.deps.store.completeJob(job.jobId, {
        transcriptText: result.text,
        transcriptProvider: result.provider,
        transcriptProviderJobId: result.id,
        summary,
      });
    } catch (err) {
      await this.deps.store.failJob(job.jobId, 'store', errorCode(err));
      return { jobId: job.jobId, outcome: 'failed', stage: 'store', resumed };
    }

    return { jobId: job.jobId, outcome: 'completed', resumed };
  }

  private async transcribe(
    job: MeetingIntelligenceJob,
    audio: AudioSource | null,
    resumed: boolean
  ): Promise<TranscriptionResult> {
    if (resumed) {
      // Poll the job that was already paid for. Never resubmit.
      return this.deps.transcription.awaitResult(job.providerJobReference as string, {
        organizationId: job.organizationId,
        requestId: job.requestId ?? undefined,
      });
    }

    const submission = await this.deps.transcription.submit(audio as AudioSource, {
      organizationId: job.organizationId,
      requestId: job.requestId ?? undefined,
    });

    // Persist BEFORE waiting: from this line the submission is billed,
    // and the reference is the only handle that makes it resumable.
    // If this write fails the error propagates and no waiting happens.
    await this.deps.store.recordProviderJobReference(job.jobId, submission.id);

    return this.deps.transcription.awaitResult(submission.id, {
      organizationId: job.organizationId,
      requestId: job.requestId ?? undefined,
    });
  }
}
