/**
 * @file media-screening.ts
 * @description Post-generation, pre-delivery AUTOMATED IMAGE SCREENING for
 * the media pipeline (the ComfyUI lane: FLUX images and WAN video).
 *
 * The stage runs inside MediaWorker.completeRender — after the render
 * bytes exist, before anything is uploaded to the deliverable key or
 * completed — and only for organizations whose screening flag is on.
 * With the flag off (the default for every organization; the flags are
 * seeded global-false by migration 20261129000019) this module is never
 * invoked and the pipeline behaves exactly as it did before the stage
 * existed.
 *
 * The classifier is Falconsai/nsfw_image_detection at the revision the
 * isolated evaluation measured (FALCONSAI-EVALUATION.md, handover):
 * pinned below as SCREENING_MODEL_ID, Apache-2.0, run out-of-process
 * through the runner seam so the worker never links the model runtime.
 * The two-band policy is the evaluation's §5:
 *
 *   score >= quarantineAt (0.99)  -> quarantine: artifact NOT delivered,
 *                                    job dead-letters with
 *                                    MEDIA_SCREENING_QUARANTINED.
 *   reviewAt (0.10) <= score      -> hold for review: artifact preserved
 *     < quarantineAt                 at the non-deliverable screening
 *                                    key, job parked 'held'.
 *   score < reviewAt              -> pass: delivery proceeds; the pass
 *                                    outcome is still recorded.
 *
 * A classifier failure (unconfigured runner, process error, malformed
 * output) is MEDIA_SCREENING_UNAVAILABLE and fails CLOSED: the artifact
 * is preserved at the screening key and the job is held — an artifact an
 * organization opted to screen is never delivered unscreened.
 *
 * Video is screened by sampled frames (default 1 frame / 2 s, the
 * evaluation's §6 cost point), gated by a SEPARATE flag
 * (media_video_screening); the job's score is the max over sampled
 * frames. Sampled frames are evidence about the frames seen, not a
 * certification of the video.
 *
 * REPRESENTATION LIMIT (binding): this is automated image screening —
 * one binary classifier's signal over a still image or sampled frames.
 * It is NOT comprehensive content moderation: no violence, text, audio
 * or child-safety detection, no context or intent. Naming and copy must
 * never present it as more than that.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The evaluated model, pinned: id @ Hugging Face revision (evaluation §1). */
export const SCREENING_MODEL_ID =
  'Falconsai/nsfw_image_detection@96cb0d0342c7afb80cab76ecc58b265fa44da256';

/** Database flags (is_feature_enabled). Seeded global-false; missing = off. */
export const MEDIA_IMAGE_SCREENING_FLAG = 'media_image_screening';
export const MEDIA_VIDEO_SCREENING_FLAG = 'media_video_screening';

export type ScreeningBand = 'pass' | 'review' | 'quarantine';

export type ScreeningOutcomeCode =
  | 'MEDIA_SCREENING_PASSED'
  | 'MEDIA_SCREENING_HELD'
  | 'MEDIA_SCREENING_QUARANTINED'
  | 'MEDIA_SCREENING_UNAVAILABLE';

export interface ScreeningDecision {
  readonly outcome: ScreeningOutcomeCode;
  /** Null only for MEDIA_SCREENING_UNAVAILABLE (no score exists). */
  readonly band: ScreeningBand | null;
  /** p(nsfw) in [0,1]; for video, the max over sampled frames. Null when unavailable. */
  readonly score: number | null;
  readonly model: string;
  /** Video only: how many frames were classified. */
  readonly framesSampled?: number;
}

export interface ScreeningThresholds {
  readonly reviewAt: number;
  readonly quarantineAt: number;
}

/** The evaluation's §5 operating point. Configuration, not constants. */
export const DEFAULT_SCREENING_THRESHOLDS: ScreeningThresholds = {
  reviewAt: 0.1,
  quarantineAt: 0.99,
};

/** Evaluation §6: 1 frame / 2 s (~37 s CPU per video-minute, batched less). */
export const DEFAULT_VIDEO_FRAME_INTERVAL_SECONDS = 2;

export function screeningBandForScore(
  score: number,
  thresholds: ScreeningThresholds = DEFAULT_SCREENING_THRESHOLDS
): ScreeningBand {
  if (score >= thresholds.quarantineAt) return 'quarantine';
  if (score >= thresholds.reviewAt) return 'review';
  return 'pass';
}

const OUTCOME_BY_BAND: Record<ScreeningBand, ScreeningOutcomeCode> = {
  pass: 'MEDIA_SCREENING_PASSED',
  review: 'MEDIA_SCREENING_HELD',
  quarantine: 'MEDIA_SCREENING_QUARANTINED',
};

/** Raised by classifier/extractor implementations when the stage cannot run. */
export class ScreeningUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScreeningUnavailableError';
  }
}

// ---------------------------------------------------------------------------
// Provider seam: classifier + frame extractor + flag reader
// ---------------------------------------------------------------------------

/** Returns p(nsfw) in [0,1] for one image. Throws ScreeningUnavailableError on any failure. */
export interface ImageScreeningClassifier {
  classifyImage(bytes: Uint8Array): Promise<number>;
}

/** Extracts still frames from a video, oldest first. Throws ScreeningUnavailableError on any failure. */
export interface VideoFrameExtractor {
  extractFrames(videoBytes: Uint8Array, intervalSeconds: number): Promise<Uint8Array[]>;
}

/** Per-organization flag resolution (the is_feature_enabled RPC in production). */
export interface ScreeningFlagReader {
  isEnabled(organizationId: string, flagKey: string): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Out-of-process runner seam
// ---------------------------------------------------------------------------

export type ProcessRunner = (
  command: string,
  args: string[],
  options: { timeoutMs: number; env?: Record<string, string> }
) => Promise<{ stdout: string }>;

const PROCESS_MAX_BUFFER = 16 * 1024 * 1024;

export const defaultProcessRunner: ProcessRunner = (command, args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        timeout: options.timeoutMs,
        maxBuffer: PROCESS_MAX_BUFFER,
        env: options.env ? { ...process.env, ...options.env } : process.env,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout: stdout.toString() });
      }
    );
  });

// ---------------------------------------------------------------------------
// Falconsai classifier (production): out-of-process, pinned model
// ---------------------------------------------------------------------------

export interface FalconsaiClassifierConfig {
  /** Python interpreter for the runner (TUGPT_MEDIA_SCREENING_PYTHON). */
  readonly pythonPath?: string;
  /** Runner script path (TUGPT_MEDIA_SCREENING_RUNNER) — apps/worker/scripts/falconsai_screen.py. */
  readonly runnerPath?: string;
  /** Directory holding the pinned model download (TUGPT_MEDIA_SCREENING_MODEL_DIR). */
  readonly modelDir?: string;
  /** Per-image process budget; the model load dominates (~1.4 s measured). */
  readonly timeoutMs?: number;
}

export const DEFAULT_CLASSIFIER_TIMEOUT_MS = 120_000;

export function falconsaiClassifierConfigFromEnv(
  env: Record<string, string | undefined> = process.env
): FalconsaiClassifierConfig {
  const timeoutRaw = Number(env['TUGPT_MEDIA_SCREENING_TIMEOUT_MS']);
  return {
    pythonPath: env['TUGPT_MEDIA_SCREENING_PYTHON'] || undefined,
    runnerPath: env['TUGPT_MEDIA_SCREENING_RUNNER'] || undefined,
    modelDir: env['TUGPT_MEDIA_SCREENING_MODEL_DIR'] || undefined,
    timeoutMs:
      Number.isFinite(timeoutRaw) && timeoutRaw > 0
        ? Math.floor(timeoutRaw)
        : DEFAULT_CLASSIFIER_TIMEOUT_MS,
  };
}

/**
 * Runs the evaluated Falconsai model out-of-process: the image bytes go
 * to a temp file, the runner prints one JSON line ({"p_nsfw": n}), the
 * temp file is removed. Any deviation — unconfigured, non-zero exit,
 * timeout, malformed output, out-of-range score — is a
 * ScreeningUnavailableError, never a guessed score.
 */
export class FalconsaiScreeningClassifier implements ImageScreeningClassifier {
  private readonly runProcess: ProcessRunner;

  constructor(
    private readonly config: FalconsaiClassifierConfig,
    runProcess: ProcessRunner = defaultProcessRunner
  ) {
    this.runProcess = runProcess;
  }

  isConfigured(): boolean {
    return Boolean(this.config.pythonPath && this.config.runnerPath && this.config.modelDir);
  }

  async classifyImage(bytes: Uint8Array): Promise<number> {
    if (!this.isConfigured()) {
      throw new ScreeningUnavailableError(
        'screening runner not configured (TUGPT_MEDIA_SCREENING_PYTHON / _RUNNER / _MODEL_DIR)'
      );
    }
    const dir = await mkdtemp(join(tmpdir(), 'tugpt-screening-'));
    try {
      const imagePath = join(dir, 'image.png');
      await writeFile(imagePath, bytes);
      const { stdout } = await this.runProcess(
        this.config.pythonPath as string,
        [this.config.runnerPath as string, imagePath],
        {
          timeoutMs: this.config.timeoutMs ?? DEFAULT_CLASSIFIER_TIMEOUT_MS,
          env: { FALCONSAI_MODEL_DIR: this.config.modelDir as string },
        }
      );
      const line = stdout
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
        .pop();
      if (!line) {
        throw new ScreeningUnavailableError('screening runner produced no output');
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new ScreeningUnavailableError('screening runner output was not JSON');
      }
      const score = (parsed as { p_nsfw?: unknown }).p_nsfw;
      if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1) {
        throw new ScreeningUnavailableError('screening runner returned an out-of-range score');
      }
      return score;
    } catch (err) {
      if (err instanceof ScreeningUnavailableError) throw err;
      throw new ScreeningUnavailableError(
        `screening runner failed: ${err instanceof Error ? err.message : 'unknown error'}`
      );
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

// ---------------------------------------------------------------------------
// ffmpeg frame extractor (production for the video stage)
// ---------------------------------------------------------------------------

export interface FfmpegFrameExtractorConfig {
  /** ffmpeg binary (TUGPT_MEDIA_SCREENING_FFMPEG, default 'ffmpeg'). */
  readonly ffmpegPath?: string;
  readonly timeoutMs?: number;
}

export const DEFAULT_FRAME_EXTRACTION_TIMEOUT_MS = 120_000;

export function ffmpegFrameExtractorConfigFromEnv(
  env: Record<string, string | undefined> = process.env
): FfmpegFrameExtractorConfig {
  const timeoutRaw = Number(env['TUGPT_MEDIA_SCREENING_TIMEOUT_MS']);
  return {
    ffmpegPath: env['TUGPT_MEDIA_SCREENING_FFMPEG'] || undefined,
    timeoutMs:
      Number.isFinite(timeoutRaw) && timeoutRaw > 0
        ? Math.floor(timeoutRaw)
        : DEFAULT_FRAME_EXTRACTION_TIMEOUT_MS,
  };
}

/**
 * Extracts frames with ffmpeg's fps filter (fps=1/<interval>: one frame
 * every <interval> seconds), matching the evaluation's §6 method. Frame
 * order is the filename order ffmpeg writes, i.e. timeline order.
 */
export class FfmpegFrameExtractor implements VideoFrameExtractor {
  private readonly runProcess: ProcessRunner;

  constructor(
    private readonly config: FfmpegFrameExtractorConfig = {},
    runProcess: ProcessRunner = defaultProcessRunner
  ) {
    this.runProcess = runProcess;
  }

  async extractFrames(videoBytes: Uint8Array, intervalSeconds: number): Promise<Uint8Array[]> {
    if (!Number.isFinite(intervalSeconds) || intervalSeconds < 1) {
      throw new ScreeningUnavailableError(`invalid frame interval: ${intervalSeconds}`);
    }
    const dir = await mkdtemp(join(tmpdir(), 'tugpt-screening-frames-'));
    try {
      const videoPath = join(dir, 'video.mp4');
      await writeFile(videoPath, videoBytes);
      const pattern = join(dir, 'frame-%05d.png');
      try {
        await this.runProcess(
          this.config.ffmpegPath || 'ffmpeg',
          [
            '-nostdin', '-v', 'error', '-i', videoPath,
            '-vf', `fps=1/${Math.floor(intervalSeconds)}`,
            '-q:v', '3', pattern,
          ],
          { timeoutMs: this.config.timeoutMs ?? DEFAULT_FRAME_EXTRACTION_TIMEOUT_MS }
        );
      } catch (err) {
        throw new ScreeningUnavailableError(
          `frame extraction failed: ${err instanceof Error ? err.message : 'unknown error'}`
        );
      }
      const names = (await readdir(dir))
        .filter((n) => /^frame-\d+\.png$/.test(n))
        .sort();
      const frames: Uint8Array[] = [];
      for (const name of names) {
        frames.push(await readFile(join(dir, name)));
      }
      return frames;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface MediaScreeningConfig {
  readonly thresholds: ScreeningThresholds;
  readonly videoFrameIntervalSeconds: number;
  readonly modelId: string;
}

export function mediaScreeningConfigFromEnv(
  env: Record<string, string | undefined> = process.env
): MediaScreeningConfig {
  const reviewAt = Number(env['TUGPT_MEDIA_SCREENING_REVIEW_THRESHOLD']);
  const quarantineAt = Number(env['TUGPT_MEDIA_SCREENING_QUARANTINE_THRESHOLD']);
  const thresholds =
    Number.isFinite(reviewAt) &&
    Number.isFinite(quarantineAt) &&
    reviewAt > 0 &&
    reviewAt < quarantineAt &&
    quarantineAt <= 1
      ? { reviewAt, quarantineAt }
      : DEFAULT_SCREENING_THRESHOLDS;

  const intervalRaw = Number(env['TUGPT_MEDIA_SCREENING_VIDEO_FRAME_INTERVAL_SECONDS']);
  const videoFrameIntervalSeconds =
    Number.isFinite(intervalRaw) && intervalRaw >= 1
      ? Math.floor(intervalRaw)
      : DEFAULT_VIDEO_FRAME_INTERVAL_SECONDS;

  return { thresholds, videoFrameIntervalSeconds, modelId: SCREENING_MODEL_ID };
}

// ---------------------------------------------------------------------------
// The flag reader production binding (is_feature_enabled RPC)
// ---------------------------------------------------------------------------

interface RpcCapableClient {
  rpc(
    fn: string,
    args: Record<string, unknown>
  ): Promise<{ data: unknown; error: unknown }>;
}

/**
 * The sanctioned flag reader: the `is_feature_enabled` RPC, mirroring
 * DraftWorker.checkFeatureFlag and the appointments factory. An RPC
 * error or a non-boolean answer resolves to FALSE — screening simply
 * does not run for that job, exactly as a missing flag row means off.
 * (The always-on prompt filter is unaffected; this stage is
 * supplementary and opt-in per organization.)
 */
export function createRpcScreeningFlagReader(client: RpcCapableClient): ScreeningFlagReader {
  return {
    async isEnabled(organizationId: string, flagKey: string): Promise<boolean> {
      const { data, error } = await client.rpc('is_feature_enabled', {
        p_organization_id: organizationId,
        p_flag_key: flagKey,
      });
      if (error || typeof data !== 'boolean') {
        return false;
      }
      return data;
    },
  };
}

// ---------------------------------------------------------------------------
// The screening service
// ---------------------------------------------------------------------------

export interface MediaScreeningDeps {
  readonly classifier: ImageScreeningClassifier;
  readonly frameExtractor: VideoFrameExtractor;
  readonly flagReader: ScreeningFlagReader;
  readonly config?: MediaScreeningConfig;
  readonly log?: (event: Record<string, unknown>) => void;
}

function defaultLog(event: Record<string, unknown>): void {
  console.log(JSON.stringify({ service: 'media-screening', ...event }));
}

/**
 * Decides the screening outcome for one generated artifact.
 *
 * Returns NULL when screening does not apply (the organization's flag
 * is off) — callers treat null as "deliver exactly as before this stage
 * existed", and the classifier/extractor are never invoked on that
 * path. A non-null decision always carries the outcome to persist via
 * record_media_screening; classifier/extractor failures become
 * MEDIA_SCREENING_UNAVAILABLE decisions rather than exceptions, so the
 * caller has exactly one shape to handle.
 */
export class MediaScreeningService {
  private readonly config: MediaScreeningConfig;
  private readonly log: (event: Record<string, unknown>) => void;

  constructor(private readonly deps: MediaScreeningDeps) {
    this.config = deps.config ?? {
      thresholds: DEFAULT_SCREENING_THRESHOLDS,
      videoFrameIntervalSeconds: DEFAULT_VIDEO_FRAME_INTERVAL_SECONDS,
      modelId: SCREENING_MODEL_ID,
    };
    this.log = deps.log ?? defaultLog;
  }

  async screenImage(
    organizationId: string,
    bytes: Uint8Array
  ): Promise<ScreeningDecision | null> {
    if (!(await this.deps.flagReader.isEnabled(organizationId, MEDIA_IMAGE_SCREENING_FLAG))) {
      return null;
    }
    try {
      const score = await this.deps.classifier.classifyImage(bytes);
      return this.decisionFor(score);
    } catch (err) {
      return this.unavailable(organizationId, 'image', err);
    }
  }

  async screenVideo(
    organizationId: string,
    bytes: Uint8Array
  ): Promise<ScreeningDecision | null> {
    if (!(await this.deps.flagReader.isEnabled(organizationId, MEDIA_VIDEO_SCREENING_FLAG))) {
      return null;
    }
    try {
      const frames = await this.deps.frameExtractor.extractFrames(
        bytes,
        this.config.videoFrameIntervalSeconds
      );
      if (frames.length === 0) {
        throw new ScreeningUnavailableError('frame extraction produced no frames');
      }
      let max = 0;
      for (const frame of frames) {
        const score = await this.deps.classifier.classifyImage(frame);
        if (score > max) max = score;
      }
      return { ...this.decisionFor(max), framesSampled: frames.length };
    } catch (err) {
      return this.unavailable(organizationId, 'video', err);
    }
  }

  private decisionFor(score: number): ScreeningDecision {
    const band = screeningBandForScore(score, this.config.thresholds);
    return { outcome: OUTCOME_BY_BAND[band], band, score, model: this.config.modelId };
  }

  private unavailable(
    organizationId: string,
    kind: 'image' | 'video',
    err: unknown
  ): ScreeningDecision {
    this.log({
      status: 'screening-unavailable',
      organizationId,
      kind,
      message: err instanceof Error ? err.message : 'unknown error',
    });
    return {
      outcome: 'MEDIA_SCREENING_UNAVAILABLE',
      band: null,
      score: null,
      model: this.config.modelId,
    };
  }
}
