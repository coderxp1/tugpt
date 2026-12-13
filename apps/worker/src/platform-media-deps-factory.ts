/**
 * @file platform-media-deps-factory.ts
 * @description Builds the platform media executor's dependencies, per job.
 *
 * Everything here is process configuration read at job time, never at
 * boot — the transcription worker's rule, for the same reason: the worker
 * must be safe to run with the track unconfigured (it simply never claims
 * platform work it cannot execute... and if a job IS claimed while the
 * track is unconfigured, the factory's typed refusal archives it loudly
 * instead of guessing).
 *
 * Credentials resolve ONLY through the credential broker's platform
 * namespace: the broker client is constructed with caller 'platform' and
 * the key from TUGPT_BROKER_PLATFORM_KEY, exactly like the web platform
 * broker client. This process never holds a provider credential and never
 * sees a platform_connection_credentials row.
 *
 * The audit hook: the schema has no platform execution audit table (the
 * persistent, dual-attribution audit record is B8's verified-metering
 * scope, and adding a table is a migration this change does not make).
 * What the hook does here is the fail-closed checkpoint the bridge
 * contract requires, against the durable state that exists today:
 *
 *   - the event is written to the process's structured audit log, and
 *   - on the submit phase, the job row is re-read and must still be in
 *     `processing` — a job cancelled or settled between claim and submit
 *     aborts here, BEFORE the billable call, with the bridge's
 *     AUDIT_UNAVAILABLE code.
 *
 * If either step throws, the provider is never called.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { Logger } from '@tugpt/observability';
import { BrokerClient } from '@tugpt/credential-broker/dist/client.js';
import { createPlatformMediaRepository } from './platform-media-repo.js';
import { createPlatformCaller } from './platform-media-resolver.js';
import { createPlatformMediaJobsPort, MEDIA_BUCKET } from './platform-media-jobs.js';
import { createEgressBinaryFetch, createEgressMcpFetch, parseEgressProxy, EGRESS_PROXY_ENV } from './platform-media-egress.js';
import { createFfprobeProbe } from './platform-media-probe.js';
import { PlatformMediaNotConfiguredError, type PlatformMediaDepsFactory } from './platform-media-worker.js';
import type { PlatformMediaExecutorDeps } from './platform-media-executor.js';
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
import {
  MediaScreeningGate,
  mediaContentType,
  screeningArtifactKey,
  type ScreeningArtifactSink,
} from './media-screening-gate.js';

const auditLogger = new Logger({ service: 'platform-media-audit' });
const screeningLogger = new Logger({ service: 'platform-media-screening' });

/**
 * Broker client for the platform namespace (ADR-022 D2): caller
 * 'platform', key from TUGPT_BROKER_PLATFORM_KEY (hex, >= 32 bytes),
 * broker at TUGPT_BROKER_URL. Null when unconfigured so the factory can
 * refuse with a typed code instead of guessing.
 */
export function platformBrokerClient(env: NodeJS.ProcessEnv = process.env): BrokerClient | null {
  const baseUrl = env.TUGPT_BROKER_URL;
  const key = env.TUGPT_BROKER_PLATFORM_KEY?.trim();
  if (!baseUrl || !key) return null;
  try {
    return new BrokerClient({ baseUrl, caller: 'platform', key: Buffer.from(key, 'hex') });
  } catch {
    return null;
  }
}

export function buildPlatformMediaDepsFactory(
  client: SupabaseClient,
  env: NodeJS.ProcessEnv = process.env,
): PlatformMediaDepsFactory {
  const repo = createPlatformMediaRepository(client);
  const jobs = createPlatformMediaJobsPort(client);

  // Automated image screening (post-generation, pre-delivery), through
  // the COMMON gate (media-screening-gate.ts) — the same stage the
  // ComfyUI lane's media-index wires. The service is constructed once;
  // it gates per organization on the media_video_screening flag, which
  // defaults off for every organization — with the flag off the
  // classifier is never invoked and delivery is unchanged. An
  // unconfigured runner only matters for a flag-enabled organization:
  // its artifacts are then held as MEDIA_SCREENING_UNAVAILABLE rather
  // than delivered unscreened. This process's client is the service-role
  // admin client, which is exactly the role record_media_screening is
  // granted to.
  const screeningClassifier = new FalconsaiScreeningClassifier(
    falconsaiClassifierConfigFromEnv(env),
  );
  const screeningService = new MediaScreeningService({
    classifier: screeningClassifier,
    frameExtractor: new FfmpegFrameExtractor(ffmpegFrameExtractorConfigFromEnv(env)),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    flagReader: createRpcScreeningFlagReader(client as any),
    config: mediaScreeningConfigFromEnv(env),
  });
  screeningLogger.info('Platform media screening stage ready', {
    model: SCREENING_MODEL_ID,
    classifierConfigured: screeningClassifier.isConfigured(),
    note: 'automated image screening only; per-organization flags gate all screening and default off',
  });

  return async (): Promise<PlatformMediaExecutorDeps> => {
    const broker = platformBrokerClient(env);
    if (!broker) {
      throw new PlatformMediaNotConfiguredError(
        'the platform broker client is not configured (TUGPT_BROKER_URL / TUGPT_BROKER_PLATFORM_KEY)',
      );
    }
    const proxyUrl = env[EGRESS_PROXY_ENV];
    if (!parseEgressProxy(proxyUrl)) {
      throw new PlatformMediaNotConfiguredError(
        `the egress proxy is not configured (${EGRESS_PROXY_ENV})`,
      );
    }

    const egressFetch = createEgressMcpFetch({ proxyUrl });
    const fetchBinary = createEgressBinaryFetch({ proxyUrl });
    const caller = createPlatformCaller({ repo, broker, egressFetch });

    const store = async (path: string, bytes: Uint8Array, contentType: string): Promise<void> => {
      // The media bucket has no customer-facing storage policies by
      // design; the service-role client writes the tenant key directly.
      // upsert: a redelivered attempt that already stored the object
      // (crash between store and complete) must be able to store the
      // same job-scoped key again — the content is the same job's MP4.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const storage = (client as any).storage;
      const { error } = await storage.from(MEDIA_BUCKET).upload(path, bytes, {
        contentType, upsert: true,
      });
      if (error) throw new Error(`media storage upload failed: ${error.message ?? 'unknown error'}`);
    };

    // This lane's screening sink: preservation rides the same store the
    // deliverable upload uses (at the screening key, never the
    // deliverable key); recording goes through the jobs port's
    // record_media_screening binding.
    const screeningSink: ScreeningArtifactSink = {
      preserveScreeningArtifact: async (job, bytes) => {
        const path = screeningArtifactKey(job.organizationId, job.id, job.kind);
        await store(path, bytes, mediaContentType(job.kind));
        return path;
      },
      recordScreening: async (input) => {
        await jobs.recordScreening(input.jobId, typeof input.msgId === 'number' ? input.msgId : null, input.decision, input.artifactPath);
      },
    };
    const screening = new MediaScreeningGate(screeningService, screeningSink, {
      log: (event) => screeningLogger.info('Platform media screening event', event),
    });

    return {
      repo,
      caller,
      jobs,
      fetchBinary,
      // Ingest verification is always wired in production: an artifact
      // that cannot be ffprobe-verified never completes a job.
      probe: createFfprobeProbe(),
      screening,
      store,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      audit: async (event) => {
        auditLogger.info('Platform media execution audit', event);
        if (event.phase === 'submit') {
          const job = await jobs.getJob(String(event.jobId));
          if (!job || job.status !== 'processing') {
            throw new Error('the job is no longer in processing; refusing the billable submit');
          }
        }
      },
    };
  };
}
