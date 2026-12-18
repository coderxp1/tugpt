/**
 * @file media-index.ts
 * @description Dedicated entry point for the media generation worker.
 *
 * Runs on the GPU host as a standalone process (or container). Consumes the `media_jobs` queue.
 *
 * Two connection modes (media-scoped-client.ts): scoped — the worker
 * connects as the `tugpt_media_worker` Postgres role
 * (MEDIA_WORKER_DATABASE_URL) and uploads through the upload gateway
 * (MEDIA_UPLOAD_GATEWAY_URL), holding no service-role key and no
 * storage credential; legacy — the service-role Supabase client, kept
 * for existing non-GPU deployments. Scoped is the staging/production
 * direction (migration 20261129000016).
 *
 * Package scripts:
 *   dev:media  → tsx src/media-index.ts
 *   start:media → node dist/media-index.js
 */

import { createAdminSupabaseClient } from '@tugpt/database';
import { ComfyUIAdapter } from '@tugpt/ai-providers';
import { MediaWorker } from './media-worker.js';
import { createScopedMediaClient, resolveMediaWorkerConfig, resolveMediaWorkerDomains } from './media-scoped-client.js';
import {
  FalconsaiScreeningClassifier,
  FfmpegFrameExtractor,
  MediaScreeningService,
  SCREENING_MODEL_ID,
  createRpcScreeningFlagReader,
  falconsaiClassifierConfigFromEnv,
  ffmpegFrameExtractorConfigFromEnv,
  mediaScreeningConfigFromEnv,
} from './media-screening.js';

const POLL_INTERVAL_MS = parseInt(process.env.MEDIA_WORKER_POLL_INTERVAL_MS || '5000', 10);
const VISIBILITY_TIMEOUT_SECONDS = parseInt(process.env.MEDIA_WORKER_VISIBILITY_TIMEOUT_SECONDS || '600', 10);

async function main(): Promise<void> {
  let config;
  let domains: readonly ('image' | 'video')[];
  try {
    config = resolveMediaWorkerConfig(process.env);
    domains = resolveMediaWorkerDomains(process.env);
  } catch (err) {
    console.error(JSON.stringify({
      error: 'Missing required environment variables',
      message: (err as Error).message,
    }));
    process.exit(1);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let client: any;
  let closePool: (() => Promise<void>) | null = null;
  if (config.mode === 'scoped') {
    const scoped = createScopedMediaClient(config);
    client = scoped.client;
    closePool = scoped.close;
    console.log(JSON.stringify({ service: 'media-worker', mode: 'scoped', role: 'tugpt_media_worker' }));
  } else {
    client = createAdminSupabaseClient(config.supabaseUrl, config.serviceRoleKey);
    console.log(JSON.stringify({ service: 'media-worker', mode: 'legacy' }));
  }

  const adapterFactory = () => new ComfyUIAdapter();

  // Boot check: fail closed, scoped to the lanes this worker serves
  // (MEDIA_WORKER_DOMAINS, default both). ComfyUI must be reachable
  // and the required nodes/models OF THE ENABLED LANES must be present
  // in /object_info before the worker starts polling: an image-only
  // deployment is not refused over missing video-lane models (M6),
  // and an enabled lane whose own options are absent still refuses
  // the boot. A bad render backend must never silently accept jobs.
  const bootAdapter = adapterFactory();
  try {
    await bootAdapter.validateObjectInfo(undefined, { domains });
    console.log(JSON.stringify({
      service: 'media-worker',
      status: 'boot-check-passed',
      lanes: domains,
      comfyUrl: process.env.COMFYUI_BASE_URL || 'http://comfyui:8188',
    }));
  } catch (err: unknown) {
    console.error(JSON.stringify({
      service: 'media-worker',
      status: 'boot-check-failed',
      errorCode: (err as { code?: string }).code || 'INVALID_CONFIGURATION',
      message: (err as Error).message,
    }));
    process.exit(1);
  }

  // Automated image screening (post-generation, pre-delivery). The
  // service is always constructed; it gates per organization on the
  // media_image_screening / media_video_screening flags, which default
  // off for every organization — with the flags off the classifier is
  // never invoked and delivery is unchanged. An unconfigured runner
  // only matters for a flag-enabled organization: its artifacts are
  // then held as MEDIA_SCREENING_UNAVAILABLE rather than delivered
  // unscreened.
  const screeningClassifier = new FalconsaiScreeningClassifier(
    falconsaiClassifierConfigFromEnv(process.env)
  );
  const screening = new MediaScreeningService({
    classifier: screeningClassifier,
    frameExtractor: new FfmpegFrameExtractor(
      ffmpegFrameExtractorConfigFromEnv(process.env)
    ),
    flagReader: createRpcScreeningFlagReader(client),
    config: mediaScreeningConfigFromEnv(process.env),
  });
  console.log(JSON.stringify({
    service: 'media-worker',
    status: 'screening-stage-ready',
    model: SCREENING_MODEL_ID,
    classifierConfigured: screeningClassifier.isConfigured(),
    note: 'automated image screening only; per-organization flags gate all screening and default off',
  }));

  const worker = new MediaWorker(client, adapterFactory, {
    pollIntervalMs: POLL_INTERVAL_MS,
    visibilityTimeoutSeconds: VISIBILITY_TIMEOUT_SECONDS,
    screening,
  });

  const abortController = new AbortController();
  process.on('SIGINT', () => abortController.abort());
  process.on('SIGTERM', () => abortController.abort());

  await worker.run(abortController.signal);
  await closePool?.();
}

main().catch((err) => {
  console.error(JSON.stringify({ error: 'Media worker fatal error', message: (err as Error).message }));
  process.exit(1);
});
