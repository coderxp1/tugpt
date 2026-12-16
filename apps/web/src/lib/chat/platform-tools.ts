/**
 * Platform capabilities as Workspace chat tools (ADR-022 D6/D7).
 *
 * The customer MCP toolset (./connect.ts) is connection-shaped: every
 * tool hangs off a connected_accounts row and the Connect runtime. A
 * platform capability has NO connection — it is TuGPT's own capability,
 * entitled per organization (B6) and executed by the media pipeline
 * (B7), never by the chat process. This module therefore builds a
 * sibling ChatToolset with the same shape and unions it with the
 * Connect toolset in the messages route.
 *
 * Offering rule (fail-closed): the tool exists only when
 * listEntitledCapabilities says the organization is entitled RIGHT NOW
 * (feature flag on, capability binding enabled, endpoint's approved
 * snapshot contains the bound tool). Any error while checking means NO
 * tool — the turn proceeds without it, exactly like the knowledge
 * degradation in the route.
 *
 * Executing the tool SUBMITS a media job (idempotent per tool call);
 * generation itself happens in the media pipeline, whose executor
 * re-resolves the platform endpoint per job and audits before the
 * billable provider call (media-bridge). The model is told the job is
 * queued and where the result will appear. No provider name, endpoint
 * or platform internal ever reaches the model or the user here: the
 * spec, label and describe output come from TuGPT's own capability
 * definition (B6), never from the provider.
 */
import { listEntitledCapabilities, type EntitledCapability } from '@/lib/platform/capabilities';
import { createPlatformRepository } from '@/lib/platform/platform-repo';
import { createMediaJobsPort } from '@/lib/platform/media-jobs-port';
import {
  AVATAR_CAPABILITY_KEY, MediaBridgeError, submitPlatformAvatarRequest,
  submitPlatformVideoRequest, VIDEO_CAPABILITY_KEY,
} from '@/lib/platform/media-bridge';
import { createSsoControlClient } from '@/lib/supabase/server';
import { imageToolsetForTurn } from './image-tools';
import type { ChatToolset } from './connect';
import type { ParsedToolCall } from './openai-compatible';

const PLATFORM_PROVIDER_NAME = 'TuGPT';

export interface PlatformSubmitPort {
  submit(input: {
    prompt: string; aspectRatio?: string; idempotencyKey: string;
    durationSeconds?: number; narration?: boolean; music?: boolean; language?: string;
    avatarId?: string;
  }): Promise<{ jobId: string; alreadyExists: boolean }>;
}

interface TurnScope { organizationId: string; userId: string; threadId: string }

/**
 * A validation failure at the chat-tool boundary: the machine detail for
 * logs plus a customer-clear message in BOTH product languages (the
 * tool result reaches the model, which relays it to the customer in
 * the conversation's language — a Spanish-first product must not hand
 * the model an English-only explanation to improvise from).
 */
function invalidArguments(detail: string, message: string, messageEs: string) {
  return {
    ok: false as const, code: 'INVALID_ARGUMENTS',
    content: JSON.stringify({ error: 'INVALID_ARGUMENTS', detail, message, messageEs }),
  };
}

export function buildPlatformToolset(scope: TurnScope, entitled: EntitledCapability, port: PlatformSubmitPort): ChatToolset {
  const properties = (entitled.parameters.properties ?? {}) as Record<string, Record<string, unknown>>;
  const maxPrompt = typeof properties.prompt?.maxLength === 'number' ? (properties.prompt.maxLength as number) : 1000;
  const ratios = Array.isArray(properties.aspectRatio?.enum) ? (properties.aspectRatio.enum as unknown[]).map(String) : ['16:9', '9:16'];
  const toolName = entitled.toolName;
  return {
    specs: [{ name: toolName, description: entitled.description, parameters: entitled.parameters }],
    labels: [`${PLATFORM_PROVIDER_NAME}: ${entitled.displayName}`],
    describe: (name) => (name === toolName
      ? { capabilityKey: entitled.capabilityKey, providerName: PLATFORM_PROVIDER_NAME, providerKey: 'platform' }
      : null),
    // Submission is the organization's own entitled capability — the same
    // action the media UI offers without an approval card. The billable
    // provider call stays behind the executor's fail-closed audit.
    approvalTarget: () => null,
    async execute(call: ParsedToolCall) {
      if (call.name !== toolName) return { ok: false, code: 'UNKNOWN_TOOL', content: '{"error":"UNKNOWN_TOOL"}' };
      const prompt = typeof call.arguments.prompt === 'string' ? call.arguments.prompt.trim() : '';
      if (!prompt || prompt.length > maxPrompt) {
        return invalidArguments(
          `prompt must be 1-${maxPrompt} characters`,
          `Please describe the video you want (1-${maxPrompt} characters).`,
          `Describe el video que quieres (de 1 a ${maxPrompt} caracteres).`,
        );
      }
      const aspect = call.arguments.aspectRatio;
      if (aspect !== undefined && (typeof aspect !== 'string' || !ratios.includes(aspect))) {
        return invalidArguments(
          `aspectRatio must be one of ${ratios.join(', ')}`,
          `Choose an aspect ratio: 16:9 (landscape), 9:16 (vertical) or 1:1 (square).`,
          `Elige una relación de aspecto: 16:9 (horizontal), 9:16 (vertical) o 1:1 (cuadrada).`,
        );
      }
      // Production-spec fields, validated against the capability
      // definition's own bounds (the same fail-closed discipline as
      // aspectRatio): a malformed spec is rejected before any job exists.
      const duration = call.arguments.durationSeconds;
      const minDuration = typeof properties.durationSeconds?.minimum === 'number' ? (properties.durationSeconds.minimum as number) : 5;
      const maxDuration = typeof properties.durationSeconds?.maximum === 'number' ? (properties.durationSeconds.maximum as number) : 120;
      if (duration !== undefined && (typeof duration !== 'number' || !Number.isInteger(duration) || duration < minDuration || duration > maxDuration)) {
        return invalidArguments(
          `durationSeconds must be an integer between ${minDuration} and ${maxDuration}`,
          `The video length must be between ${minDuration} and ${maxDuration} seconds.`,
          `La duración del video debe estar entre ${minDuration} y ${maxDuration} segundos.`,
        );
      }
      const narration = call.arguments.narration;
      if (narration !== undefined && typeof narration !== 'boolean') {
        return invalidArguments(
          'narration must be a boolean',
          'Please say whether the video should have narration (yes or no).',
          'Indica si el video debe tener narración (sí o no).',
        );
      }
      const music = call.arguments.music;
      if (music !== undefined && typeof music !== 'boolean') {
        return invalidArguments(
          'music must be a boolean',
          'Please say whether the video should have background music (yes or no).',
          'Indica si el video debe tener música de fondo (sí o no).',
        );
      }
      const language = call.arguments.language;
      const maxLanguage = typeof properties.language?.maxLength === 'number' ? (properties.language.maxLength as number) : 40;
      if (language !== undefined && (typeof language !== 'string' || language.trim() === '' || language.length > maxLanguage)) {
        return invalidArguments(
          `language must be a string of at most ${maxLanguage} characters`,
          `Name the narration language with a short name such as "Spanish" or "English" (up to ${maxLanguage} characters).`,
          `Indica el idioma de la narración con un nombre corto como «Español» o «Inglés» (hasta ${maxLanguage} caracteres).`,
        );
      }
      // Avatar capabilities declare avatarId (required): validated with
      // the same definition-driven discipline, before any job exists.
      const avatarId = call.arguments.avatarId;
      if (properties.avatarId !== undefined) {
        const maxAvatar = typeof properties.avatarId.maxLength === 'number' ? (properties.avatarId.maxLength as number) : 200;
        if (typeof avatarId !== 'string' || avatarId.trim() === '' || avatarId.length > maxAvatar) {
          return invalidArguments(
            `avatarId must be a string of 1-${maxAvatar} characters`,
            'Please choose an avatar to present the video.',
            'Elige un avatar para presentar el video.',
          );
        }
      }
      try {
        const { jobId, alreadyExists } = await port.submit({
          prompt,
          ...(typeof aspect === 'string' ? { aspectRatio: aspect } : {}),
          ...(typeof duration === 'number' ? { durationSeconds: duration } : {}),
          ...(typeof narration === 'boolean' ? { narration } : {}),
          ...(typeof music === 'boolean' ? { music } : {}),
          ...(typeof language === 'string' ? { language: language.trim() } : {}),
          ...(typeof avatarId === 'string' ? { avatarId: avatarId.trim() } : {}),
          idempotencyKey: `chat:${scope.threadId}:${call.id}`,
        });
        return {
          ok: true,
          mediaJobId: jobId,
          mediaJobKind: 'video',
          content: JSON.stringify({
            jobId, kind: 'video', status: 'queued', alreadyExists,
            note: 'The video is being generated. Its progress card is shown in this conversation and the finished video will play there and in the media library; tell the user it has been queued.',
          }),
        };
      } catch (e) {
        if (e instanceof MediaBridgeError) return { ok: false, code: e.code, content: JSON.stringify({ error: e.code }) };
        return { ok: false, code: 'UNAVAILABLE', content: '{"error":"UNAVAILABLE"}' };
      }
    },
  };
}

/** Union of two toolsets; the primary wins name conflicts. */
export function unionToolsets(primary: ChatToolset, extra: ChatToolset): ChatToolset {
  const primaryNames = new Set(primary.specs.map((s) => s.name));
  const extraSpecs = extra.specs.filter((s) => !primaryNames.has(s.name));
  const extraNames = new Set(extraSpecs.map((s) => s.name));
  return {
    specs: [...primary.specs, ...extraSpecs],
    labels: [...primary.labels, ...extra.labels],
    describe: (name) => (extraNames.has(name) ? extra.describe(name) : primary.describe(name)),
    approvalTarget: (name) => (extraNames.has(name) ? extra.approvalTarget(name) : primary.approvalTarget(name)),
    execute: (call) => (extraNames.has(call.name) ? extra.execute(call) : primary.execute(call)),
  };
}

/**
 * The platform toolset for one turn, or null when the organization is
 * not entitled (or entitlement cannot be verified). Uses the trusted
 * sso-control client: entitlement reads service-side platform state and
 * enqueue_media_job membership-checks the user inside the database.
 */
export async function platformToolsetForTurn(scope: TurnScope): Promise<ChatToolset | null> {
  const db = await createSsoControlClient();
  const repo = createPlatformRepository(db);
  const entitled = await listEntitledCapabilities(db, repo, scope.organizationId);
  const jobs = createMediaJobsPort(db);
  // One toolset per entitled media capability, unioned: the video
  // capability and the avatar capability are entitled independently
  // (either, both, or neither may be present for an organization).
  const toolsets: ChatToolset[] = [];
  const video = entitled.find((c) => c.capabilityKey === VIDEO_CAPABILITY_KEY);
  if (video) {
    toolsets.push(buildPlatformToolset(scope, video, {
      submit: (input) => submitPlatformVideoRequest({ repo, jobs }, {
        organizationId: scope.organizationId, userId: scope.userId,
        prompt: input.prompt, aspectRatio: input.aspectRatio, idempotencyKey: input.idempotencyKey,
        durationSeconds: input.durationSeconds, narration: input.narration,
        music: input.music, language: input.language,
      }),
    }));
  }
  const avatar = entitled.find((c) => c.capabilityKey === AVATAR_CAPABILITY_KEY);
  if (avatar) {
    toolsets.push(buildPlatformToolset(scope, avatar, {
      submit: (input) => {
        if (!input.avatarId) {
          throw new MediaBridgeError('INVALID_ARGUMENTS', 'avatarId is required for the avatar capability');
        }
        return submitPlatformAvatarRequest({ repo, jobs }, {
          organizationId: scope.organizationId, userId: scope.userId,
          prompt: input.prompt, avatarId: input.avatarId, idempotencyKey: input.idempotencyKey,
          language: input.language,
        });
      },
    }));
  }
  // The image tool is not a platform capability (no binding/endpoint):
  // it rides the Studio's media lane and carries its own fail-closed
  // offering check (deployment configured + media_generation flag).
  // Its failure degrades to "no image tool", never to a broken turn.
  const image = await imageToolsetForTurn(scope).catch(() => null);
  if (image) toolsets.push(image);
  if (toolsets.length === 0) return null;
  return toolsets.reduce((combined, next) => unionToolsets(combined, next));
}
