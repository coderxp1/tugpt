/**
 * Workspace Image Studio on the platform media lane (consolidation,
 * paul 2026-12-10 — IMAGE-STUDIO-CONSOLIDATION.md).
 *
 * The studio previously ran on a private, single-purpose GPU image
 * service (its own queue, quota and history table). It now submits
 * through the one media capability every other surface uses:
 * MediaApiService.submitMediaJob → the submit_media_job RPC → the
 * media_jobs queue → the media worker → the ComfyUI executor. The
 * `media_generation` feature flag, the explicit-limits guard, the
 * per-lane quota, the prompt filter and the one-active-job rule
 * therefore apply to the studio exactly as they do to the Dashboard
 * media API — there is no second quota, queue or moderation path.
 *
 * What the customer sees does not change: same routes, same response
 * shapes (publicImage), same three sizes. Two honest differences:
 *  - History is owner-private by projection: reads are creator-scoped
 *    (MediaJobReadScope) because media jobs are organization-scoped.
 *  - The media lane records no render percentage, so `processing`
 *    projects an indeterminate midpoint (50) rather than a measured
 *    progress value; queued is 0 and completed is 100. The
 *    `confirming` projection (a provider submission being confirmed)
 *    shares that indeterminate midpoint.
 * The `expired` state disappears: results live in Storage under the
 * job's canonical path and are delivered by signed URL, so a completed
 * image no longer vanishes with a private service's local disk.
 *
 * The legacy `image_generations` table and its store module remain as
 * a dormant read model during transition (their RLS contract is still
 * under test); no route reads or writes them any more. Retiring the
 * table is a separate migration decision.
 */
import { createAdminSupabaseClient, type TypedSupabaseClient } from '@tugpt/database';
import { createAuthenticatedServerClient } from '@/lib/supabase/server';
import { MediaApiService } from '@/lib/media-api/service';
import { checkMediaFeatureGate } from '@/lib/media-api/feature-gate';
import { mapMediaRpcError } from '@/lib/media-api/error-mapper';
import type { MediaJob, MediaJobStatus } from '@/lib/media-api/types';
import type { ImageGeneration, ImageStatus } from './store';

export const IMAGE_SIZES = {
  square: { width: 1024, height: 1024 },
  landscape: { width: 1280, height: 720 },
  portrait: { width: 720, height: 1280 },
} as const;
export type ImageSize = keyof typeof IMAGE_SIZES;
export const isImageSize = (v: unknown): v is ImageSize =>
  typeof v === 'string' && Object.hasOwn(IMAGE_SIZES, v);
export function sizeOf(width: number, height: number): ImageSize | null {
  for (const [k, s] of Object.entries(IMAGE_SIZES)) {
    if (s.width === width && s.height === height) return k as ImageSize;
  }
  return null;
}

/** A customer-safe studio failure: HTTP status + wire code + message. */
export class StudioError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'StudioError';
  }
}

export const studioNotConfigured = (): StudioError =>
  new StudioError(503, 'NOT_CONFIGURED', 'Image generation is not available on this workspace yet.');

/**
 * Whether the platform media lane is wired in this deployment at all
 * (the server-side Supabase configuration the lane runs on). Used by
 * the hub's deployment feature summary, which previously probed the
 * private image service's environment instead.
 */
export function mediaLaneConfigured(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return Boolean(env.NEXT_PUBLIC_SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY);
}

export interface StudioClients {
  readonly service: MediaApiService;
  readonly admin: TypedSupabaseClient;
}

/**
 * Build the studio's media clients the same way the media routes do:
 * the caller's session client for RLS-bound reads and the service-role
 * client for the RPCs and signed URLs. Returns null when the lane is
 * not wired in this deployment, which the routes answer as
 * NOT_CONFIGURED — the same answer the private-service path gave when
 * its environment was absent.
 */
export async function studioClients(): Promise<StudioClients | null> {
  if (!mediaLaneConfigured()) return null;
  const supabase = await createAuthenticatedServerClient();
  const admin = createAdminSupabaseClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
  return { service: new MediaApiService(supabase, admin), admin };
}

export interface StudioAvailability {
  readonly configured: boolean;
  readonly available: boolean;
}

/**
 * The studio badge states, in platform-lane terms:
 *  - configured: the `media_generation` flag is on for this org (the
 *    feature is part of their workspace);
 *  - available: configured AND explicit media limits exist, i.e. a
 *    submission would actually be accepted. Flag-on without limits is
 *    "configured but down" — an operator setup step is still missing.
 */
export async function studioAvailability(
  clients: StudioClients,
  organizationId: string
): Promise<StudioAvailability> {
  const gate = await checkMediaFeatureGate(clients.admin, organizationId);
  if (!gate.allowed) return { configured: false, available: false };
  const available = await clients.service.hasExplicitMediaLimits(organizationId);
  return { configured: true, available };
}

const STATUS_MAP: Readonly<Record<MediaJobStatus, ImageStatus>> = {
  queued: 'queued',
  processing: 'processing',
  completed: 'completed',
  cancelled: 'cancelled',
  // A dead-lettered job exhausted its attempts; a skipped job was
  // refused by the worker. Both are terminal failures in studio terms.
  dead_lettered: 'failed',
  skipped: 'failed',
  // Landing Batch 05 status correction (paul 2026-12-10 §3): the two
  // statuses the media branches added to the shared union keep their
  // own honest studio presentations rather than borrowing neighbours.
  // `submission_uncertain` projects as `confirming` — the provider
  // submission is being confirmed; it is not a failure, not ordinary
  // processing, and not terminal (the job may still complete, so the
  // studio keeps polling). `held` projects as `held` — the artifact
  // was produced but is held under review by automated screening; it
  // is not delivered and is not a generation failure. The precise
  // screening explanation lives on the media detail surface.
  submission_uncertain: 'confirming',
  held: 'held',
};

function intParam(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) ? v : null;
}

/**
 * Project a media job onto the studio's generation shape. Dimensions
 * and seed round-trip through the job's params (that is where the
 * worker reads them); jobs submitted from other surfaces without
 * studio params fall back to the square defaults. `modelKey` stays
 * empty: the projection never carries a model identity (CONF-1) and
 * publicImage does not serialize it.
 */
export function projectJob(job: MediaJob): ImageGeneration {
  const status = STATUS_MAP[job.status];
  return {
    id: job.id,
    prompt: job.prompt,
    width: intParam(job.params['width']) ?? 1024,
    height: intParam(job.params['height']) ?? 1024,
    seed: intParam(job.params['seed']) ?? 0,
    modelKey: '',
    status,
    // `confirming` shares processing's indeterminate midpoint: the
    // request is in flight with the provider and the lane records no
    // measured percentage for either state.
    progress: status === 'completed' ? 100 : status === 'processing' || status === 'confirming' ? 50 : 0,
    errorCode: job.errorCode,
    seconds: job.gpuSeconds,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt,
  };
}

/**
 * Map a media-lane failure onto the studio's established customer
 * vocabulary. The two answers customers already know keep their exact
 * wording (busy organization, not configured); quota and the prompt
 * filter get studio sentences; anything else collapses to the generic
 * unavailable answer so no SQLSTATE or upstream detail can leak.
 */
export function studioSubmitError(e: unknown): StudioError {
  if (e instanceof StudioError) return e;
  const code = (e as { code?: string } | null | undefined)?.code;
  if (code === 'P3M09') {
    return new StudioError(
      429,
      'ORGANIZATION_BUSY',
      'Another image for your organization is still being generated. Try again when it finishes.'
    );
  }
  if (code === 'P3M16') {
    return new StudioError(
      429,
      'QUOTA_EXCEEDED',
      'Your organization has reached its image generation limit for now. Please try again later.'
    );
  }
  const mapped = mapMediaRpcError(e);
  if (mapped.code === 'MEDIA_PROMPT_BLOCKED') {
    return new StudioError(422, mapped.code, 'This prompt cannot be used to generate an image.');
  }
  if (mapped.code === 'FEATURE_UNAVAILABLE') {
    return studioNotConfigured();
  }
  return new StudioError(
    503,
    'UNAVAILABLE',
    'Image generation is not available right now. Please try again in a minute.'
  );
}
