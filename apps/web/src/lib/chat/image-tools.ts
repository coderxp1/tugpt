/**
 * Image generation as a Workspace chat tool (Wave 3, Agent 6 — the
 * piece Agent 3's Wave 2 Task 3 report found missing).
 *
 * Unlike the platform video tools (./platform-tools.ts), image
 * generation is NOT an MCP platform capability: there is no operator
 * binding or endpoint snapshot behind it. It is TuGPT's own media
 * lane — the exact path the Image Studio pages use:
 *
 *   MediaApiService.submitMediaJob(kind: 'image')
 *     → the prompt filter (pre-submission moderation minimum bar)
 *     → the explicit-limits enablement guard (fail closed)
 *     → public.submit_media_job: per-org advisory lock, image-lane
 *       quota check + reserve, then private.enqueue_media_job
 *       (membership check, media_generation flag gate, durable pgmq
 *       journal enqueue, idempotency) — atomically, in one transaction
 *     → the media worker claims the job under its scoped identity and
 *       runs the ComfyUI image lane; the automated screening stage
 *       stays governed by the per-organization screening flags, which
 *       default OFF and are not touched here.
 *
 * Offering rule (fail-closed, mirroring the Studio): the tool exists
 * only when the media lane is configured in this deployment AND
 * checkMediaFeatureGate says the organization holds the
 * media_generation flag RIGHT NOW. Any error while checking means NO
 * tool — the turn proceeds without it.
 *
 * Executing the tool SUBMITS the job (idempotent per tool call,
 * `chat:<threadId>:<callId>` — the same discipline as the video tool);
 * generation itself happens in the media pipeline, never in the chat
 * process. No provider or upstream model name ever reaches the model
 * or the user here (CONF-1): the spec, label and result come from
 * TuGPT's own wording.
 */
import { createHash } from 'node:crypto';
import { IMAGE_SIZES, isImageSize, studioClients, type ImageSize } from '@/lib/create/media-studio';
import { checkMediaFeatureGate } from '@/lib/media-api/feature-gate';
import { mapMediaRpcError } from '@/lib/media-api/error-mapper';
import { PROMPT_MAX_LENGTH } from '@/lib/media-api/validation';
import type { ChatToolset } from './connect';
import type { ParsedToolCall } from './openai-compatible';

export const IMAGE_TOOL_NAME = 'generate_image';
export const IMAGE_CAPABILITY_KEY = 'image.generate';

/**
 * Aspect-ratio selection for the image tool (Wave 5, Agent 6). The
 * model-facing vocabulary is the ratio string — the same shape the
 * video platform tool uses — and each ratio maps to exactly one of
 * the Image Studio lane's supported sizes (media-studio IMAGE_SIZES):
 * the lane has three fixed sizes, so the ratio set is exactly their
 * three ratios (1024×1024 = 1:1, 1280×720 = 16:9, 720×1280 = 9:16).
 * No other ratio exists in the lane, so no other value is accepted:
 * an unsupported ratio is rejected, never approximated to a
 * different shape than the one requested.
 */
export const IMAGE_ASPECT_RATIOS = {
  '1:1': 'square',
  '16:9': 'landscape',
  '9:16': 'portrait',
} as const satisfies Record<string, ImageSize>;
export type ImageAspectRatio = keyof typeof IMAGE_ASPECT_RATIOS;
export const isImageAspectRatio = (v: unknown): v is ImageAspectRatio =>
  typeof v === 'string' && Object.hasOwn(IMAGE_ASPECT_RATIOS, v);
export const aspectRatioOfSize = (size: ImageSize): ImageAspectRatio =>
  (Object.entries(IMAGE_ASPECT_RATIOS) as [ImageAspectRatio, ImageSize][])
    .find(([, s]) => s === size)![0];

const PLATFORM_PROVIDER_NAME = 'TuGPT';

export interface ImageSubmitPort {
  submit(input: {
    prompt: string; size: ImageSize; width: number; height: number; idempotencyKey: string;
  }): Promise<{ jobId: string; kind: 'image'; status: string }>;
}

interface TurnScope { organizationId: string; userId: string; threadId: string }

/** Same bilingual validation shape as the video platform tool. */
function invalidArguments(detail: string, message: string, messageEs: string) {
  return {
    ok: false as const, code: 'INVALID_ARGUMENTS',
    content: JSON.stringify({ error: 'INVALID_ARGUMENTS', detail, message, messageEs }),
  };
}

export const IMAGE_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    prompt: { type: 'string', minLength: 1, maxLength: PROMPT_MAX_LENGTH, description: 'What the image should show, including style and mood.' },
    size: { type: 'string', enum: Object.keys(IMAGE_SIZES), description: 'Image shape: square, landscape (horizontal) or portrait (vertical). Defaults to square.' },
    aspectRatio: { type: 'string', enum: Object.keys(IMAGE_ASPECT_RATIOS), description: 'Image aspect ratio: 1:1 (square), 16:9 (landscape) or 9:16 (portrait). Equivalent to size; if both are given they must agree.' },
  },
  required: ['prompt'],
  additionalProperties: false,
};

export function buildImageToolset(scope: TurnScope, port: ImageSubmitPort): ChatToolset {
  return {
    specs: [{
      name: IMAGE_TOOL_NAME,
      description: 'Create an AI-generated image from a written prompt. The image is produced asynchronously and appears in this conversation and in the media library when it is ready.',
      parameters: IMAGE_TOOL_PARAMETERS,
    }],
    labels: [`${PLATFORM_PROVIDER_NAME}: Image generation`],
    describe: (name) => (name === IMAGE_TOOL_NAME
      ? { capabilityKey: IMAGE_CAPABILITY_KEY, providerName: PLATFORM_PROVIDER_NAME, providerKey: 'platform' }
      : null),
    // Submission is the organization's own entitled capability — the
    // same action the Image Studio offers without an approval card.
    approvalTarget: () => null,
    async execute(call: ParsedToolCall) {
      if (call.name !== IMAGE_TOOL_NAME) return { ok: false, code: 'UNKNOWN_TOOL', content: '{"error":"UNKNOWN_TOOL"}' };
      const prompt = typeof call.arguments.prompt === 'string' ? call.arguments.prompt.trim() : '';
      if (!prompt || prompt.length > PROMPT_MAX_LENGTH) {
        return invalidArguments(
          `prompt must be 1-${PROMPT_MAX_LENGTH} characters`,
          `Please describe the image you want (1-${PROMPT_MAX_LENGTH} characters).`,
          `Describe la imagen que quieres (de 1 a ${PROMPT_MAX_LENGTH} caracteres).`,
        );
      }
      const sizeArg = call.arguments.size;
      if (sizeArg !== undefined && !isImageSize(sizeArg)) {
        return invalidArguments(
          `size must be one of ${Object.keys(IMAGE_SIZES).join(', ')}`,
          'Choose an image shape: square, landscape (horizontal) or portrait (vertical).',
          'Elige una forma de imagen: cuadrada, horizontal o vertical.',
        );
      }
      const ratioArg = call.arguments.aspectRatio;
      if (ratioArg !== undefined && !isImageAspectRatio(ratioArg)) {
        return invalidArguments(
          `aspectRatio must be one of ${Object.keys(IMAGE_ASPECT_RATIOS).join(', ')}`,
          'Choose an aspect ratio: 1:1 (square), 16:9 (landscape) or 9:16 (portrait).',
          'Elige una proporción: 1:1 (cuadrada), 16:9 (horizontal) o 9:16 (vertical).',
        );
      }
      const ratioSize: ImageSize | undefined = isImageAspectRatio(ratioArg)
        ? IMAGE_ASPECT_RATIOS[ratioArg]
        : undefined;
      if (isImageSize(sizeArg) && ratioSize !== undefined && ratioSize !== sizeArg) {
        return invalidArguments(
          `size ${sizeArg} and aspectRatio ${String(ratioArg)} describe different shapes`,
          'The size and the aspect ratio describe different shapes; choose one shape.',
          'El tamaño y la proporción describen formas distintas; elige una sola forma.',
        );
      }
      const size: ImageSize = ratioSize ?? (isImageSize(sizeArg) ? sizeArg : 'square');
      const { width, height } = IMAGE_SIZES[size];
      try {
        const job = await port.submit({
          prompt, size, width, height,
          idempotencyKey: `chat:${scope.threadId}:${call.id}`,
        });
        return {
          ok: true,
          mediaJobId: job.jobId,
          mediaJobKind: 'image' as const,
          content: JSON.stringify({
            jobId: job.jobId, kind: 'image', status: job.status,
            size, aspectRatio: aspectRatioOfSize(size),
            note: 'The image is being generated. Its progress card is shown in this conversation and the finished image will appear there and in the media library; tell the user it has been queued.',
          }),
        };
      } catch (e) {
        // The media lane's typed failures keep their stable wire code
        // (quota, concurrency, prompt blocked, feature unavailable,
        // idempotency conflict, forbidden) — the sanitized mapping the
        // media routes use, never the raw database detail. Anything
        // unrecognized collapses to UNAVAILABLE, mirroring the video
        // tool's honesty: no invented result, no leaked internals.
        const mapped = mapMediaRpcError(e);
        if (mapped.code !== 'INTERNAL_ERROR') {
          return { ok: false, code: mapped.code, content: JSON.stringify({ error: mapped.code }) };
        }
        return { ok: false, code: 'UNAVAILABLE', content: '{"error":"UNAVAILABLE"}' };
      }
    },
  };
}

/**
 * The image toolset for one turn, or null when the organization is not
 * entitled (or entitlement cannot be verified). Builds the Studio's
 * own clients (the caller's session client for RLS-bound reads, the
 * service-role client for the RPCs) exactly as studioClients() does
 * for the Image Studio routes, and runs the same feature gate those
 * routes run before submitting.
 */
/**
 * The seed for one chat image submission, derived deterministically
 * from the submission's idempotency key (Wave 4 fix).
 *
 * The media lane's idempotent replay returns the existing job only
 * when the replayed call presents IDENTICAL params; the enqueue
 * compares the full stored params JSONB and raises
 * MEDIA_IDEMPOTENCY_CONFLICT on any difference. A fresh random seed
 * per submit() therefore turned every legitimate replay of the same
 * tool call into a 409 conflict instead of the existing job (usage
 * still stayed exactly once, but the promised replay semantic did
 * not hold end to end). Deriving the seed from the idempotency key
 * keeps it server-chosen (the model never sees or picks it) while
 * making a replay byte-identical to the original submission.
 * Distinct calls get distinct keys and therefore distinct seeds.
 */
export function imageSeedForIdempotencyKey(idempotencyKey: string): number {
  const digest = createHash('sha256').update(idempotencyKey).digest();
  return digest.readUInt32BE(0) & 0x7fffffff;
}

/** The minimal service surface the production submit port needs. */
export interface ImageSubmitService {
  submitMediaJob(
    organizationId: string,
    userId: string,
    input: {
      kind: 'image';
      prompt: string;
      params: { width: number; height: number; seed: number };
      idempotencyKey: string;
    },
  ): Promise<{ id: string; kind: string; status: string }>;
}

/**
 * The production ImageSubmitPort over MediaApiService (the Image
 * Studio path), factored out of imageToolsetForTurn so the exact
 * production closure is unit-testable (Wave 4).
 */
export function buildStudioImageSubmitPort(service: ImageSubmitService, scope: TurnScope): ImageSubmitPort {
  return {
    submit: async (input) => {
      const job = await service.submitMediaJob(scope.organizationId, scope.userId, {
        kind: 'image',
        prompt: input.prompt,
        // The Studio's parameter shape: dimensions the worker reads,
        // plus the server-side seed (deterministic per idempotency
        // key, see above; the model never chooses it).
        params: { width: input.width, height: input.height, seed: imageSeedForIdempotencyKey(input.idempotencyKey) },
        idempotencyKey: input.idempotencyKey,
      });
      if (job.kind !== 'image') {
        // Defensive: submitMediaJob was asked for an image; a different
        // kind back would break the kind contract this tool promises.
        throw new Error('submitted media job is not an image job');
      }
      return { jobId: job.id, kind: 'image', status: job.status };
    },
  };
}

export async function imageToolsetForTurn(scope: TurnScope): Promise<ChatToolset | null> {
  const clients = await studioClients();
  if (!clients) return null;
  const gate = await checkMediaFeatureGate(clients.admin, scope.organizationId);
  if (!gate.allowed) return null;
  return buildImageToolset(scope, buildStudioImageSubmitPort(clients.service, scope));
}
