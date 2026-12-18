/**
 * @file vision-orchestrator-factory.ts
 * @description Builds the ImageUnderstandingOrchestrator used by worker-side
 * image understanding (WhatsApp inbound images; the Workspace path runs in
 * the web app through the chat runtime instead — one capability, two call
 * sites, see packages/ai-orchestration/src/vision.ts).
 *
 * MODEL CONFIGURATION — the deployment contract
 *
 *   LANGDOCK_VISION_MODELS  Comma-separated list of models the OPERATOR
 *                    declares vision-capable. Every entry must also be on
 *                    LANGDOCK_ALLOWED_MODELS (the cost allowlist); anything
 *                    else fails construction. Unset or empty declares
 *                    NOTHING: the capability is off, and every image
 *                    request is refused with INVALID_CONFIGURATION rather
 *                    than sent to a model on an assumption. Declaring a
 *                    model here is the operator asserting it accepts image
 *                    input on the Langdock endpoint; that assertion is
 *                    verified live only on staging, never in code.
 *   LANGDOCK_MODELS / LANGDOCK_MODEL
 *                    The routing order, resolved by the same function the
 *                    draft factory uses, so vision routing follows the
 *                    deployment's text routing order instead of inventing
 *                    a second one.
 *
 * USAGE RECORDING
 *
 * The recorder writes through the existing `record_provider_usage` RPC —
 * the same path the draft and transcription workers record through — with
 * modality 'text' (a vision call is token-billed; see the orchestrator's
 * VisionUsageRecord for why the modality vocabulary is not widened here)
 * and the caller's requestId as the idempotency identity. A recording
 * error is thrown to the orchestrator, which flags the result
 * usageRecorded=false and keeps the quantities on it; nothing here
 * retries a recording, because a retry after a lost response could write
 * the event twice.
 *
 * Called lazily, like the draft factory: constructing it requires the
 * Langdock credential, so callers build it only on a path that has
 * already decided image understanding is in play. Credential values are
 * never logged.
 */

import {
  LANGDOCK_ALLOWED_MODELS,
  LangdockVisionAdapter,
  isAllowedLangdockModel,
} from '@tugpt/ai-providers';
import { ImageUnderstandingOrchestrator, type VisionUsageRecord } from '@tugpt/ai-orchestration';
import { Logger } from '@tugpt/observability';
import { resolveLangdockModels } from './draft-orchestrator-factory.js';

const logger = new Logger({ service: 'vision' });

/** The slice of the worker's database client the usage recorder needs. */
export interface VisionUsageRpcClient {
  rpc(
    fn: 'record_provider_usage',
    params: Record<string, unknown>
  ): Promise<{ error: { message: string } | null }>;
}

/**
 * Resolve the operator's vision declaration from the environment.
 *
 * @returns The declared models, in declaration order. Empty when
 * LANGDOCK_VISION_MODELS is unset or empty — the capability is off.
 * @throws Error naming the offending value when an entry is outside the
 * cost allowlist. The message contains only model names, never secrets.
 */
export function resolveLangdockVisionModels(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.LANGDOCK_VISION_MODELS?.trim();
  if (!raw) return [];

  const models = raw.split(',').map((m) => m.trim()).filter(Boolean);
  for (const model of models) {
    if (!isAllowedLangdockModel(model)) {
      throw new Error(
        `Invalid LANGDOCK_VISION_MODELS entry '${model}'. Declared vision models must be on the ` +
          `Langdock cost allowlist: ${LANGDOCK_ALLOWED_MODELS.join(', ')}.`
      );
    }
  }
  return [...new Set(models)];
}

/**
 * Build the production usage recorder over a worker database client.
 * Exported so the mapping to `record_provider_usage` is testable without
 * an orchestrator.
 */
export function buildVisionUsageRecorder(client: VisionUsageRpcClient) {
  return async (record: VisionUsageRecord): Promise<void> => {
    const { error } = await client.rpc('record_provider_usage', {
      p_organization_id: record.organizationId,
      p_modality: record.modality,
      p_provider: record.provider,
      p_model: record.model,
      p_quantities: record.quantities,
      p_provider_reference: record.providerReference,
      p_request_id: record.requestId,
      p_draft_generation_job_id: null,
      p_message_id: null,
      p_metadata: record.metadata,
    });
    if (error) {
      throw new Error(`record_provider_usage failed: ${error.message}`);
    }
  };
}

/**
 * Build the ImageUnderstandingOrchestrator from environment variables.
 *
 * @param client - The worker's database client, used only for usage
 * recording. When omitted, the orchestrator is built without a recorder
 * and results carry usageRecorded=false (the caller then owns recording).
 * @throws Error if LANGDOCK_API_CODE is missing, or the vision declaration
 * or routing order names a model outside the allowlist.
 */
export function buildImageUnderstandingOrchestrator(
  env: NodeJS.ProcessEnv = process.env,
  client?: VisionUsageRpcClient
): ImageUnderstandingOrchestrator {
  const langdockApiKey = env.LANGDOCK_API_CODE;

  if (!langdockApiKey) {
    throw new Error('Missing Langdock provider configuration');
  }

  const visionModels = resolveLangdockVisionModels(env);
  const modelOrder = resolveLangdockModels(env).models;

  logger.info('Langdock vision declaration resolved', {
    visionModels: visionModels.length > 0 ? visionModels.join(',') : '(none declared)',
    routingOrder: modelOrder.join(','),
  });

  const provider = new LangdockVisionAdapter({
    apiKey: langdockApiKey,
    endpointUrl: env.LANGDOCK_ENDPOINT_URL,
    visionModels,
  });

  return new ImageUnderstandingOrchestrator({
    provider,
    modelOrder,
    ...(client ? { recordUsage: buildVisionUsageRecorder(client) } : {}),
  });
}
