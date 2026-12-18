/**
 * Workspace seam for image understanding: a conversation's image
 * attachments, offered to the model as image input.
 *
 * This is the ONLY way an image reaches a Workspace model call, and it is
 * deliberately thin:
 *
 *   - Authorization is the existing one, untouched. Attachments are listed
 *     through `listAttachments`, which returns only READY files the caller
 *     can read, pinned to the caller's organization by composite FKs. A
 *     file the caller cannot read does not appear, so it cannot be offered
 *     — there is no second authorization decision here to get wrong.
 *   - The model gate is the caller's: this module is only invoked when the
 *     turn's model declares vision (`ChatModel.vision`, operator-declared
 *     via TUGPT_CHAT_VISION_MODELS). A model that does not declare vision
 *     support is never sent an image, and this module is never even read
 *     for one.
 *   - Bytes are read from TuGPT's own blob storage under the attachment's
 *     organization key and inlined as data URIs. The provider is never
 *     handed a storage URL: it could not authenticate to it, and a
 *     fetchable URL would outlive the authorization that produced it.
 *   - Limits are the capability's intake limits (VISION_MAX_IMAGE_BYTES,
 *     VISION_MAX_IMAGES, the supported format set), applied here on the
 *     stored size BEFORE reading bytes, and again by the capability layer
 *     from the bytes themselves. An attachment that cannot be offered is
 *     reported in `declined`, never silently dropped and never
 *     approximated (no downscaling, no format conversion).
 *
 * The image is untrusted content, exactly as a WhatsApp sender's image is:
 * it goes to the model as data in a user message, the runtime's prompt
 * discipline treats user content as data, and nothing in an image can
 * authorize a tool call — tools are offered only from the caller's own
 * attachments and connections, as before.
 *
 * Usage: the model call that carries these images is the turn's own call,
 * metered once by the existing USAGE-1 meter (lib/chat/usage-meter.ts).
 * This module records nothing itself, so an image in a chat turn is never
 * double-counted.
 */
import {
  VISION_MAX_IMAGE_BYTES,
  VISION_MAX_IMAGES,
  VISION_SUPPORTED_MEDIA_TYPES,
  inspectVisionImage,
  type VisionImageInput,
} from '@tugpt/ai-providers';
import { listAttachments } from '@/lib/workspace-data/attachments';
import type { WorkspaceDb } from '@/lib/workspace-data/db';
import { blobKey, configuredBlobStore, type BlobStore } from '@/lib/workspace-data/storage';
import type { WireMessage } from './openai-compatible';

export interface DeclinedVisionAttachment {
  readonly fileId: string;
  readonly filename: string;
  readonly mediaType: string;
  readonly reason: 'unsupported_type' | 'too_large' | 'over_limit' | 'unavailable' | 'invalid_image';
}

export interface ResolvedVisionAttachments {
  readonly images: readonly VisionImageInput[];
  readonly declined: readonly DeclinedVisionAttachment[];
}

export interface ResolveVisionAttachmentsInput {
  readonly organizationId: string;
  readonly userId: string;
  readonly threadId: string;
  /** Test seam: the blob store to read from. Defaults to the configured store. */
  readonly store?: BlobStore | null;
}

/**
 * Resolve a thread's image attachments to model-ready image inputs.
 * Non-image attachments are not vision input and are ignored (they keep
 * their existing paths — extraction, knowledge, download). Image
 * attachments that cannot be offered land in `declined` with the reason.
 */
export async function resolveVisionAttachments(
  db: WorkspaceDb,
  input: ResolveVisionAttachmentsInput
): Promise<ResolvedVisionAttachments> {
  const attachments = await listAttachments(db, input.organizationId, input.userId, input.threadId);
  const images: VisionImageInput[] = [];
  const declined: DeclinedVisionAttachment[] = [];
  const store = input.store !== undefined ? input.store : configuredBlobStore();

  for (const { file } of attachments) {
    if (!file.mediaType.startsWith('image/')) continue;
    const base = { fileId: file.id, filename: file.filename, mediaType: file.mediaType };
    if (!VISION_SUPPORTED_MEDIA_TYPES.has(file.mediaType)) {
      declined.push({ ...base, reason: 'unsupported_type' });
      continue;
    }
    if (file.sizeBytes > VISION_MAX_IMAGE_BYTES) {
      // Declined on the stored size, before any byte is read.
      declined.push({ ...base, reason: 'too_large' });
      continue;
    }
    if (images.length >= VISION_MAX_IMAGES) {
      declined.push({ ...base, reason: 'over_limit' });
      continue;
    }
    const bytes = store ? await store.get(blobKey(input.organizationId, file.id)) : null;
    if (!bytes) {
      declined.push({ ...base, reason: 'unavailable' });
      continue;
    }
    // The safety battery runs on every read, here as at the capability's
    // own intake: the stored bytes are re-sniffed against the stored type,
    // the header's declared dimensions must pass the pixel limits (the
    // decompression-bomb gate — a small stored file may declare an
    // enormous canvas), a malformed header declines the image, and the
    // bytes that propagate are the SANITIZED bytes, metadata stripped.
    // The original stays in the organization's own storage, untouched.
    try {
      const inspection = inspectVisionImage('workspace', { bytes, mediaType: file.mediaType });
      images.push({ bytes: inspection.bytes, mediaType: inspection.mediaType });
    } catch {
      declined.push({ ...base, reason: 'invalid_image' });
    }
  }

  return { images, declined };
}

/**
 * Build the turn's user wire message: plain text when there are no images
 * (byte-identical to the pre-vision shape), or OpenAI-compatible content
 * parts — the text first, then one image part per image — when there are.
 */
export function userMessageWithImages(content: string, images: readonly VisionImageInput[]): WireMessage {
  if (images.length === 0) return { role: 'user', content };
  return {
    role: 'user',
    content: [
      { type: 'text', text: content },
      ...images.map((image) => ({
        type: 'image_url' as const,
        image_url: {
          url: `data:${image.mediaType};base64,${Buffer.from(image.bytes).toString('base64')}`,
        },
      })),
    ],
  };
}
