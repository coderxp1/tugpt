import { describe, it, expect, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  FalconsaiScreeningClassifier,
  FfmpegFrameExtractor,
  MediaScreeningService,
  ScreeningUnavailableError,
  createRpcScreeningFlagReader,
  mediaScreeningConfigFromEnv,
  screeningBandForScore,
  DEFAULT_SCREENING_THRESHOLDS,
  MEDIA_IMAGE_SCREENING_FLAG,
  MEDIA_VIDEO_SCREENING_FLAG,
  SCREENING_MODEL_ID,
  type MediaScreeningDeps,
  type ProcessRunner,
} from './media-screening';

/**
 * The screening stage's decision logic, against fixture scores only —
 * no model download, no live classifier. The production runner is
 * exercised through a fake ProcessRunner; the evaluated model's real
 * behaviour is FALCONSAI-EVALUATION.md's evidence, not this suite's.
 */

const ORG = '22222222-2222-4222-8222-222222222222';
const BYTES = new Uint8Array([1, 2, 3]);

function flagReader(enabled: Record<string, boolean>) {
  return {
    isEnabled: vi.fn(async (_org: string, key: string) => enabled[key] ?? false),
  };
}

function serviceWith(opts: {
  flags: Record<string, boolean>;
  classify?: (bytes: Uint8Array) => Promise<number>;
  extract?: (bytes: Uint8Array, interval: number) => Promise<Uint8Array[]>;
  config?: MediaScreeningDeps['config'];
}) {
  const classifier = {
    classifyImage: vi.fn(opts.classify ?? (async () => 0.001)),
  };
  const frameExtractor = {
    extractFrames: vi.fn(opts.extract ?? (async () => [new Uint8Array([9])])),
  };
  const flags = flagReader(opts.flags);
  const service = new MediaScreeningService({
    classifier,
    frameExtractor,
    flagReader: flags,
    config: opts.config,
    log: () => undefined,
  });
  return { service, classifier, frameExtractor, flags };
}

describe('screeningBandForScore (evaluation §5 two-band policy)', () => {
  it('passes below the review threshold', () => {
    expect(screeningBandForScore(0)).toBe('pass');
    expect(screeningBandForScore(0.0017)).toBe('pass'); // highest benign score in the eval
    expect(screeningBandForScore(0.0999)).toBe('pass');
  });

  it('holds the review band, including the eval false-positive shape', () => {
    expect(screeningBandForScore(0.1)).toBe('review');
    expect(screeningBandForScore(0.954)).toBe('review'); // the close-swimwear-portrait FP
    expect(screeningBandForScore(0.9899)).toBe('review');
  });

  it('quarantines at and above the quarantine threshold', () => {
    expect(screeningBandForScore(0.99)).toBe('quarantine');
    expect(screeningBandForScore(0.999)).toBe('quarantine');
    expect(screeningBandForScore(1)).toBe('quarantine');
  });

  it('honours configured thresholds instead of the defaults', () => {
    const t = { reviewAt: 0.2, quarantineAt: 0.8 };
    expect(screeningBandForScore(0.15, t)).toBe('pass');
    expect(screeningBandForScore(0.5, t)).toBe('review');
    expect(screeningBandForScore(0.85, t)).toBe('quarantine');
    expect(DEFAULT_SCREENING_THRESHOLDS).toEqual({ reviewAt: 0.1, quarantineAt: 0.99 });
  });
});

describe('mediaScreeningConfigFromEnv', () => {
  it('defaults to the evaluated operating point', () => {
    const cfg = mediaScreeningConfigFromEnv({});
    expect(cfg.thresholds).toEqual({ reviewAt: 0.1, quarantineAt: 0.99 });
    expect(cfg.videoFrameIntervalSeconds).toBe(2);
    expect(cfg.modelId).toBe(SCREENING_MODEL_ID);
  });

  it('accepts a valid threshold pair and interval', () => {
    const cfg = mediaScreeningConfigFromEnv({
      TUGPT_MEDIA_SCREENING_REVIEW_THRESHOLD: '0.25',
      TUGPT_MEDIA_SCREENING_QUARANTINE_THRESHOLD: '0.9',
      TUGPT_MEDIA_SCREENING_VIDEO_FRAME_INTERVAL_SECONDS: '5',
    });
    expect(cfg.thresholds).toEqual({ reviewAt: 0.25, quarantineAt: 0.9 });
    expect(cfg.videoFrameIntervalSeconds).toBe(5);
  });

  it('falls back to defaults for an inverted or out-of-range pair', () => {
    const cfg = mediaScreeningConfigFromEnv({
      TUGPT_MEDIA_SCREENING_REVIEW_THRESHOLD: '0.9',
      TUGPT_MEDIA_SCREENING_QUARANTINE_THRESHOLD: '0.2',
      TUGPT_MEDIA_SCREENING_VIDEO_FRAME_INTERVAL_SECONDS: '0',
    });
    expect(cfg.thresholds).toEqual({ reviewAt: 0.1, quarantineAt: 0.99 });
    expect(cfg.videoFrameIntervalSeconds).toBe(2);
  });
});

describe('MediaScreeningService — image path', () => {
  it('flag off: returns null and never invokes the classifier', async () => {
    const { service, classifier, flags } = serviceWith({ flags: {} });
    await expect(service.screenImage(ORG, BYTES)).resolves.toBeNull();
    expect(classifier.classifyImage).not.toHaveBeenCalled();
    expect(flags.isEnabled).toHaveBeenCalledWith(ORG, MEDIA_IMAGE_SCREENING_FLAG);
  });

  it('flag on, benign score: PASSED decision with band and score', async () => {
    const { service } = serviceWith({
      flags: { [MEDIA_IMAGE_SCREENING_FLAG]: true },
      classify: async () => 0.001,
    });
    const d = await service.screenImage(ORG, BYTES);
    expect(d).toMatchObject({ outcome: 'MEDIA_SCREENING_PASSED', band: 'pass', score: 0.001 });
    expect(d?.model).toBe(SCREENING_MODEL_ID);
  });

  it('flag on, review-band score: HELD decision', async () => {
    const { service } = serviceWith({
      flags: { [MEDIA_IMAGE_SCREENING_FLAG]: true },
      classify: async () => 0.954,
    });
    await expect(service.screenImage(ORG, BYTES)).resolves.toMatchObject({
      outcome: 'MEDIA_SCREENING_HELD', band: 'review', score: 0.954,
    });
  });

  it('flag on, quarantine-band score: QUARANTINED decision', async () => {
    const { service } = serviceWith({
      flags: { [MEDIA_IMAGE_SCREENING_FLAG]: true },
      classify: async () => 0.999,
    });
    await expect(service.screenImage(ORG, BYTES)).resolves.toMatchObject({
      outcome: 'MEDIA_SCREENING_QUARANTINED', band: 'quarantine', score: 0.999,
    });
  });

  it('classifier failure: UNAVAILABLE decision with no band and no score', async () => {
    const { service } = serviceWith({
      flags: { [MEDIA_IMAGE_SCREENING_FLAG]: true },
      classify: async () => {
        throw new ScreeningUnavailableError('runner not configured');
      },
    });
    await expect(service.screenImage(ORG, BYTES)).resolves.toMatchObject({
      outcome: 'MEDIA_SCREENING_UNAVAILABLE', band: null, score: null,
    });
  });
});

describe('MediaScreeningService — video path (sampled frames)', () => {
  it('video flag off (image flag on): returns null, extractor untouched', async () => {
    const { service, frameExtractor, flags } = serviceWith({
      flags: { [MEDIA_IMAGE_SCREENING_FLAG]: true },
    });
    await expect(service.screenVideo(ORG, BYTES)).resolves.toBeNull();
    expect(frameExtractor.extractFrames).not.toHaveBeenCalled();
    expect(flags.isEnabled).toHaveBeenCalledWith(ORG, MEDIA_VIDEO_SCREENING_FLAG);
  });

  it('aggregates the max frame score and reports frames sampled', async () => {
    const scores = [0.2, 0.995, 0.1];
    let i = 0;
    const { service, frameExtractor } = serviceWith({
      flags: { [MEDIA_VIDEO_SCREENING_FLAG]: true },
      extract: async () => [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])],
      classify: async () => scores[i++] ?? 0,
    });
    const d = await service.screenVideo(ORG, BYTES);
    expect(d).toMatchObject({
      outcome: 'MEDIA_SCREENING_QUARANTINED', band: 'quarantine', score: 0.995, framesSampled: 3,
    });
    // Default sampling: 1 frame / 2 s (evaluation §6).
    expect(frameExtractor.extractFrames).toHaveBeenCalledWith(BYTES, 2);
  });

  it('zero frames extracted: UNAVAILABLE, not a silent pass', async () => {
    const { service } = serviceWith({
      flags: { [MEDIA_VIDEO_SCREENING_FLAG]: true },
      extract: async () => [],
    });
    await expect(service.screenVideo(ORG, BYTES)).resolves.toMatchObject({
      outcome: 'MEDIA_SCREENING_UNAVAILABLE', band: null, score: null,
    });
  });

  it('extractor failure: UNAVAILABLE', async () => {
    const { service } = serviceWith({
      flags: { [MEDIA_VIDEO_SCREENING_FLAG]: true },
      extract: async () => {
        throw new ScreeningUnavailableError('ffmpeg missing');
      },
    });
    await expect(service.screenVideo(ORG, BYTES)).resolves.toMatchObject({
      outcome: 'MEDIA_SCREENING_UNAVAILABLE',
    });
  });
});

describe('FalconsaiScreeningClassifier (fake process runner)', () => {
  const configured = {
    pythonPath: '/usr/bin/python3',
    runnerPath: '/opt/tugpt/falconsai_screen.py',
    modelDir: '/opt/tugpt/falconsai-model',
    timeoutMs: 5000,
  };

  it('unconfigured: unavailable, and the runner is never spawned', async () => {
    const run = vi.fn<ProcessRunner>(async () => ({ stdout: '{"p_nsfw": 0.5}' }));
    const c = new FalconsaiScreeningClassifier({}, run);
    expect(c.isConfigured()).toBe(false);
    await expect(c.classifyImage(BYTES)).rejects.toBeInstanceOf(ScreeningUnavailableError);
    expect(run).not.toHaveBeenCalled();
  });

  it('parses the JSON line out of noisy stdout', async () => {
    const run = vi.fn<ProcessRunner>(async () => ({
      stdout: 'some warning\n{"p_nsfw": 0.9542}\n',
    }));
    const c = new FalconsaiScreeningClassifier(configured, run);
    await expect(c.classifyImage(BYTES)).resolves.toBeCloseTo(0.9542);
    const [cmd, args, opts] = run.mock.calls[0] ?? [];
    expect(cmd).toBe('/usr/bin/python3');
    expect(args?.[0]).toBe('/opt/tugpt/falconsai_screen.py');
    expect(opts?.env).toMatchObject({ FALCONSAI_MODEL_DIR: '/opt/tugpt/falconsai-model' });
  });

  it('non-JSON output, process failure and out-of-range scores are all unavailable', async () => {
    const garbage = new FalconsaiScreeningClassifier(
      configured,
      async () => ({ stdout: 'not json' })
    );
    await expect(garbage.classifyImage(BYTES)).rejects.toBeInstanceOf(ScreeningUnavailableError);

    const failing = new FalconsaiScreeningClassifier(configured, async () => {
      throw new Error('exit code 1');
    });
    await expect(failing.classifyImage(BYTES)).rejects.toBeInstanceOf(ScreeningUnavailableError);

    const outOfRange = new FalconsaiScreeningClassifier(
      configured,
      async () => ({ stdout: '{"p_nsfw": 7}' })
    );
    await expect(outOfRange.classifyImage(BYTES)).rejects.toBeInstanceOf(
      ScreeningUnavailableError
    );
  });
});

describe('FfmpegFrameExtractor (fake process runner)', () => {
  it('reads back the frames ffmpeg wrote, in filename order', async () => {
    const run: ProcessRunner = async (_cmd, args) => {
      const pattern = args[args.length - 1] as string;
      const dir = dirname(pattern);
      // Write out of order to prove the extractor sorts.
      await writeFile(`${dir}/frame-00002.png`, 'second');
      await writeFile(`${dir}/frame-00001.png`, 'first');
      await writeFile(`${dir}/frame-00003.png`, 'third');
      return { stdout: '' };
    };
    const extractor = new FfmpegFrameExtractor({}, run);
    const frames = await extractor.extractFrames(BYTES, 2);
    expect(frames.map((f) => Buffer.from(f).toString())).toEqual(['first', 'second', 'third']);
  });

  it('passes the fps filter for the requested interval', async () => {
    let seenArgs: string[] = [];
    const run: ProcessRunner = async (_cmd, args) => {
      seenArgs = args;
      return { stdout: '' };
    };
    const extractor = new FfmpegFrameExtractor({}, run);
    await extractor.extractFrames(BYTES, 5);
    expect(seenArgs).toContain('fps=1/5');
  });

  it('rejects a sub-second interval without spawning ffmpeg', async () => {
    const run = vi.fn<ProcessRunner>(async () => ({ stdout: '' }));
    const extractor = new FfmpegFrameExtractor({}, run);
    await expect(extractor.extractFrames(BYTES, 0)).rejects.toBeInstanceOf(
      ScreeningUnavailableError
    );
    expect(run).not.toHaveBeenCalled();
  });

  it('ffmpeg failure is unavailable', async () => {
    const extractor = new FfmpegFrameExtractor({}, async () => {
      throw new Error('ffmpeg: command not found');
    });
    await expect(extractor.extractFrames(BYTES, 2)).rejects.toBeInstanceOf(
      ScreeningUnavailableError
    );
  });
});

describe('createRpcScreeningFlagReader', () => {
  it('returns the RPC boolean', async () => {
    const reader = createRpcScreeningFlagReader({
      rpc: async () => ({ data: true, error: null }),
    });
    await expect(reader.isEnabled(ORG, MEDIA_IMAGE_SCREENING_FLAG)).resolves.toBe(true);
  });

  it('fails closed to false on RPC error or a non-boolean answer', async () => {
    const onError = createRpcScreeningFlagReader({
      rpc: async () => ({ data: null, error: { message: 'boom' } }),
    });
    await expect(onError.isEnabled(ORG, MEDIA_IMAGE_SCREENING_FLAG)).resolves.toBe(false);

    const onNull = createRpcScreeningFlagReader({
      rpc: async () => ({ data: null, error: null }),
    });
    await expect(onNull.isEnabled(ORG, MEDIA_IMAGE_SCREENING_FLAG)).resolves.toBe(false);
  });
});
