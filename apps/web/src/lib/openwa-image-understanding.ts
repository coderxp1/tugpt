/**
 * WhatsApp seam for image understanding: an OpenWA inbound image, as
 * normalized by `openwa-media-normalizer.ts`, connected to the SAME
 * image-understanding capability the Workspace uses
 * (`ImageUnderstandingOrchestrator` in @tugpt/ai-orchestration). There is
 * no WhatsApp-specific vision runtime, and this module does not grow one:
 * it resolves the image bytes from the normalizer's disposition and hands
 * them to the shared capability.
 *
 * WHERE THIS SITS, AND WHAT IT DOES NOT DO
 *
 * This seam runs only on an event the caller has already accepted through
 * the existing inbound path: the connection (and with it the organization)
 * resolved by `whatsapp-inbound-gate.ts` from `whatsapp_connections`, and
 * the message ingested and deduplicated by provider message id. The
 * organizationId is therefore a required input from that resolution —
 * never anything the payload claims. Deduplication matters beyond
 * tidiness: a redelivered webhook must never reach this seam twice,
 * because the analysis is a billable model call (the G1 rule — see the
 * requestId below).
 *
 * THE DISPOSITION DECIDES WHERE BYTES COME FROM
 *
 *   inline        the webhook carried the bytes; they are already here,
 *                 digest-verified by the normalizer.
 *   fetch         the gateway omitted them; they are downloaded through
 *                 the injected fetcher (the session-scoped gateway media
 *                 route, behind the session-restricted key — the
 *                 OpenWaMediaClient of OPENWA-MEDIA.md phase M1). With no
 *                 fetcher configured, the image declines as unavailable
 *                 rather than guessing another source.
 *   metadata_only the bytes exist but may not be carried (over the intake
 *                 ceiling, or malformed): the analysis declines with the
 *                 reason. The MESSAGE still ingested upstream; only its
 *                 understanding declines — the existing behavior for
 *                 oversized Meta audio, applied to images.
 *
 * UNTRUSTED CONTENT
 *
 * The image and its caption are sender-controlled. The caption becomes
 * the question asked about the image (inside the capability's own
 * untrusted-content framing), and the analysis text that comes back is
 * data for the caller's draft/automation path: it authorizes nothing,
 * and no tool may be executed on its basis beyond the organization
 * existing authorization and approval rules.
 */
import {
  VISION_SUPPORTED_MEDIA_TYPES,
  type VisionImageInput,
} from '@tugpt/ai-providers';
import type { NormalizedOpenWaEvent } from './openwa-media-normalizer';

/**
 * The shared capability, structurally. `ImageUnderstandingOrchestrator`
 * satisfies this shape as-is; the production composition (worker-side,
 * where the orchestrator is built by vision-orchestrator-factory) passes
 * it directly. Usage recording happens inside the capability, exactly
 * once per call, under the requestId this seam supplies.
 */
export interface WhatsAppImageAnalyzer {
  analyze(request: {
    organizationId: string;
    requestId: string;
    prompt: string;
    images: readonly VisionImageInput[];
    source: 'whatsapp';
    model?: string;
  }): Promise<
    | {
        success: true;
        result: { text: string; model: string; providerReference: string; usageRecorded: boolean };
      }
    | { success: false; error: { category: string } }
  >;
}

export interface OpenWaImageUnderstandingDeps {
  readonly analyzer: WhatsAppImageAnalyzer;
  /** The organization the inbound gate resolved for this event's connection. */
  readonly organizationId: string;
  /**
   * Downloads bytes for a 'fetch' disposition (the gateway's
   * session-scoped media route). Must enforce the same declared-size and
   * streamed-ceiling discipline as `whatsapp-media.ts`. Returns null when
   * the bytes cannot be had.
   */
  readonly fetchMedia?: (event: NormalizedOpenWaEvent) => Promise<Uint8Array | null>;
  /** Explicit model; must be declared vision-capable or the capability refuses it. */
  readonly model?: string;
}

export type OpenWaImageUnderstandingOutcome =
  | {
      readonly kind: 'analyzed';
      readonly text: string;
      readonly model: string;
      readonly providerReference: string;
      readonly usageRecorded: boolean;
    }
  | {
      readonly kind: 'declined';
      readonly reason: 'not_an_image' | 'unsupported_type' | 'too_large' | 'bytes_unavailable' | 'analysis_failed';
      /** A category or disposition detail for logs. Never payload content. */
      readonly detail?: string;
    };

const DEFAULT_PROMPT = 'Describe this image and extract any text it contains, so the business can act on it.';

/**
 * Understand one normalized OpenWA image event. Declines — never throws —
 * for anything that is not an analyzable image, so a webhook or worker
 * loop can treat every outcome as data.
 */
export async function understandOpenWaImage(
  event: NormalizedOpenWaEvent,
  deps: OpenWaImageUnderstandingDeps
): Promise<OpenWaImageUnderstandingOutcome> {
  if (event.kind !== 'image') {
    // Includes kind:null (sticker, location, and the rest of the wider
    // OpenWA vocabulary): no kind in the closed vocabulary, no analysis.
    return { kind: 'declined', reason: 'not_an_image', detail: event.openWaType };
  }

  const { media } = event;
  if (media.baseMimeType && !VISION_SUPPORTED_MEDIA_TYPES.has(media.baseMimeType)) {
    return { kind: 'declined', reason: 'unsupported_type', detail: media.baseMimeType };
  }

  let bytes: Uint8Array | null = null;
  switch (media.disposition) {
    case 'inline':
      bytes = media.bytes;
      break;
    case 'fetch': {
      if (!deps.fetchMedia) {
        return { kind: 'declined', reason: 'bytes_unavailable', detail: 'fetch_not_configured' };
      }
      bytes = await deps.fetchMedia(event);
      break;
    }
    case 'metadata_only':
      return media.omittedReason === 'over_intake_cap'
        ? { kind: 'declined', reason: 'too_large' }
        : { kind: 'declined', reason: 'bytes_unavailable', detail: media.omittedReason ?? 'metadata_only' };
    case 'none':
      return { kind: 'declined', reason: 'bytes_unavailable', detail: 'no_media' };
  }
  if (!bytes) {
    return { kind: 'declined', reason: 'bytes_unavailable' };
  }

  // The requestId is derived from the provider message id, so this
  // execution has ONE identity: the ingest dedupe keeps a redelivery from
  // reaching here at all, and if one ever did, its usage recording would
  // key on the same request_id as the first attempt's.
  const result = await deps.analyzer.analyze({
    organizationId: deps.organizationId,
    requestId: `openwa-vision:${event.providerMessageId}`,
    prompt: event.bodyText?.trim() ? event.bodyText : DEFAULT_PROMPT,
    images: [{ bytes, mediaType: media.baseMimeType ?? '' }],
    source: 'whatsapp',
    ...(deps.model ? { model: deps.model } : {}),
  });

  if (!result.success) {
    // Returned, never retried here: an ambiguous failure may already be
    // billed, and repeating it is the caller's explicit decision, not a
    // default of this seam.
    return { kind: 'declined', reason: 'analysis_failed', detail: result.error.category };
  }
  return {
    kind: 'analyzed',
    text: result.result.text,
    model: result.result.model,
    providerReference: result.result.providerReference,
    usageRecorded: result.result.usageRecorded,
  };
}
