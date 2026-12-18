/**
 * Workspace attachment flow tests for image understanding. The database
 * is a scripted fake and the blob store is in-memory — no live database,
 * storage, or model is touched.
 *
 * What is defended:
 *   - Only attachments listAttachments returns (READY files the caller can
 *     read, in the caller's organization — the existing authorization) are
 *     ever resolved; this module adds no second access path.
 *   - Non-image attachments are ignored, unsupported image types and
 *     oversized images are DECLINED with a reason (never approximated),
 *     and an oversized image's bytes are never even read.
 *   - The wire message stays a plain string when there are no images, and
 *     becomes text + data-URI image parts when there are — the bytes the
 *     model receives are the bytes in TuGPT's own storage.
 */
import { describe, expect, it } from 'vitest';
import { VISION_MAX_IMAGE_BYTES } from '@tugpt/ai-providers';
import type { WorkspaceDb } from '@/lib/workspace-data/db';
import { MemoryBlobStore, blobKey, type BlobStore } from '@/lib/workspace-data/storage';
import { resolveVisionAttachments, userMessageWithImages } from './vision-attachments';

const ORG = 'a0000000-0000-4000-8000-000000000000';
const ME = 'a0000000-0000-4000-8000-0000000000a1';
const THREAD = 'b0000000-0000-4000-8000-000000000001';
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // PNG signature
  0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, // IHDR chunk, 13-byte payload
  0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, // 1x1, 8-bit RGBA
  0x1f, 0x15, 0xc4, 0x89, // IHDR CRC
  0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82, // IEND
]);

function fileRow(id: string, mediaType: string, sizeBytes: number) {
  return {
    id, owner_user_id: ME, filename: `f-${id.slice(0, 4)}`, media_type: mediaType,
    size_bytes: sizeBytes, sha256: 'a'.repeat(64), visibility: 'private', status: 'ready',
    created_at: 't', updated_at: 't',
  };
}

/** Chainable fake answering the two listAttachments queries in order. */
function fakeDb(fileRows: unknown[]) {
  const links = fileRows.map((f) => ({ file_id: (f as { id: string }).id, created_at: 't' }));
  const db = {
    from(table: string) {
      const data = table === 'chat_thread_attachments' ? links : fileRows;
      const q: Record<string, unknown> = {};
      const chain = () => q;
      q.select = chain; q.eq = chain; q.order = chain; q.in = chain;
      q.limit = async () => ({ data, error: null });
      return q;
    },
  } as unknown as WorkspaceDb;
  return db;
}

function countingStore(inner: BlobStore) {
  let gets = 0;
  const store: BlobStore = {
    kind: inner.kind,
    put: (k, d, m) => inner.put(k, d, m),
    get: async (k) => { gets += 1; return inner.get(k); },
    delete: (k) => inner.delete(k),
    list: (p) => inner.list(p),
  };
  return { store, gets: () => gets };
}

const F1 = 'f1000000-0000-4000-8000-000000000001';

describe('resolveVisionAttachments', () => {
  it('resolves a ready image attachment to its stored bytes', async () => {
    const store = new MemoryBlobStore();
    await store.put(blobKey(ORG, F1), PNG_BYTES, 'image/png');
    const r = await resolveVisionAttachments(fakeDb([fileRow(F1, 'image/png', PNG_BYTES.length)]), {
      organizationId: ORG, userId: ME, threadId: THREAD, store,
    });
    expect(r.declined).toEqual([]);
    expect(r.images).toEqual([{ bytes: PNG_BYTES, mediaType: 'image/png' }]);
  });

  it('ignores non-image attachments entirely', async () => {
    const r = await resolveVisionAttachments(fakeDb([fileRow(F1, 'application/pdf', 100)]), {
      organizationId: ORG, userId: ME, threadId: THREAD, store: new MemoryBlobStore(),
    });
    expect(r.images).toEqual([]);
    expect(r.declined).toEqual([]);
  });

  it('declines an unsupported image type without reading bytes', async () => {
    const { store, gets } = countingStore(new MemoryBlobStore());
    const r = await resolveVisionAttachments(fakeDb([fileRow(F1, 'image/tiff', 100)]), {
      organizationId: ORG, userId: ME, threadId: THREAD, store,
    });
    expect(r.images).toEqual([]);
    expect(r.declined).toEqual([
      { fileId: F1, filename: 'f-f100', mediaType: 'image/tiff', reason: 'unsupported_type' },
    ]);
    expect(gets()).toBe(0);
  });

  it('declines an oversized image on its stored size, without reading bytes', async () => {
    const { store, gets } = countingStore(new MemoryBlobStore());
    const r = await resolveVisionAttachments(
      fakeDb([fileRow(F1, 'image/png', VISION_MAX_IMAGE_BYTES + 1)]),
      { organizationId: ORG, userId: ME, threadId: THREAD, store }
    );
    expect(r.images).toEqual([]);
    expect(r.declined.map((d) => d.reason)).toEqual(['too_large']);
    expect(gets()).toBe(0);
  });

  it('declines an image whose bytes are missing from storage as unavailable', async () => {
    const r = await resolveVisionAttachments(fakeDb([fileRow(F1, 'image/png', 10)]), {
      organizationId: ORG, userId: ME, threadId: THREAD, store: new MemoryBlobStore(),
    });
    expect(r.images).toEqual([]);
    expect(r.declined.map((d) => d.reason)).toEqual(['unavailable']);
  });

  it('caps the images per turn and declines the rest as over_limit', async () => {
    const store = new MemoryBlobStore();
    const rows = [];
    for (let i = 0; i < 5; i++) {
      const id = `f${i}000000-0000-4000-8000-00000000000${i}`;
      rows.push(fileRow(id, 'image/png', PNG_BYTES.length));
      await store.put(blobKey(ORG, id), PNG_BYTES, 'image/png');
    }
    const r = await resolveVisionAttachments(fakeDb(rows), {
      organizationId: ORG, userId: ME, threadId: THREAD, store,
    });
    expect(r.images).toHaveLength(4);
    expect(r.declined.map((d) => d.reason)).toEqual(['over_limit']);
  });
});

describe('userMessageWithImages', () => {
  it('is a plain string message when there are no images', () => {
    expect(userMessageWithImages('hello', [])).toEqual({ role: 'user', content: 'hello' });
  });

  it('becomes text plus data-URI image parts when images are present', () => {
    const msg = userMessageWithImages('what is this?', [{ bytes: PNG_BYTES, mediaType: 'image/png' }]);
    expect(msg.role).toBe('user');
    expect(msg.content).toEqual([
      { type: 'text', text: 'what is this?' },
      {
        type: 'image_url',
        image_url: { url: `data:image/png;base64,${Buffer.from(PNG_BYTES).toString('base64')}` },
      },
    ]);
  });
});
