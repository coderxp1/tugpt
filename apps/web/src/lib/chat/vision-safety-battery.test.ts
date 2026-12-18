/**
 * Workspace-side vision safety battery: private artifact authorization
 * on every image read, exercised through `resolveVisionAttachments`
 * with a scripted database fake and an in-memory blob store. No live
 * database, storage, or model is touched.
 *
 * What is defended:
 *   - Bytes are read ONLY under the caller's organization key
 *     (`blobKey(organizationId, fileId)`): an image whose bytes exist
 *     solely under ANOTHER organization's key resolves to nothing —
 *     the read is authorized per organization on every single read,
 *     not inherited from the attachment row.
 *   - The bytes that propagate toward the model are the SANITIZED
 *     bytes: metadata embedded in the stored image (here a PNG text
 *     chunk carrying a location) is stripped at this intake too.
 *   - A stored image whose header declares an enormous canvas (a
 *     decompression bomb at rest) or whose header is malformed is
 *     DECLINED as invalid_image, never offered.
 */
import { describe, expect, it } from 'vitest';
import type { WorkspaceDb } from '@/lib/workspace-data/db';
import { MemoryBlobStore, blobKey } from '@/lib/workspace-data/storage';
import { resolveVisionAttachments } from './vision-attachments';

const ORG = 'a0000000-0000-4000-8000-000000000000';
const OTHER_ORG = 'a0000000-0000-4000-8000-0000000000ff';
const ME = 'a0000000-0000-4000-8000-0000000000a1';
const THREAD = 'b0000000-0000-4000-8000-000000000001';
const F1 = 'f1000000-0000-4000-8000-000000000001';

function png(width: number, height: number, withText = false): Uint8Array {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    new DataView(out.buffer).setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    return out;
  };
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    ...(withText
      ? [chunk('tEXt', new Uint8Array([...Buffer.from('Location: Berlin HQ', 'latin1')]))]
      : []),
    chunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function fileRow(id: string, mediaType: string, sizeBytes: number) {
  return {
    id, owner_user_id: ME, filename: `f-${id.slice(0, 4)}`, media_type: mediaType,
    size_bytes: sizeBytes, sha256: 'a'.repeat(64), visibility: 'private', status: 'ready',
    created_at: 't', updated_at: 't',
  };
}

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

describe('vision safety battery: authorization on every read', () => {
  it('bytes stored only under another organization key resolve to nothing', async () => {
    const store = new MemoryBlobStore();
    const bytes = png(64, 64);
    await store.put(blobKey(OTHER_ORG, F1), bytes, 'image/png'); // not the caller's org
    const r = await resolveVisionAttachments(fakeDb([fileRow(F1, 'image/png', bytes.length)]), {
      organizationId: ORG, userId: ME, threadId: THREAD, store,
    });
    expect(r.images).toEqual([]);
    expect(r.declined.map((d) => d.reason)).toEqual(['unavailable']);
  });

  it('the same bytes under the caller organization key resolve, sanitized', async () => {
    const store = new MemoryBlobStore();
    const bytes = png(64, 64, true);
    await store.put(blobKey(ORG, F1), bytes, 'image/png');
    const r = await resolveVisionAttachments(fakeDb([fileRow(F1, 'image/png', bytes.length)]), {
      organizationId: ORG, userId: ME, threadId: THREAD, store,
    });
    expect(r.declined).toEqual([]);
    expect(r.images).toHaveLength(1);
    // The stored original carried a location in a text chunk; what
    // propagates toward the model does not.
    expect(Buffer.from(r.images[0].bytes).includes('Berlin HQ')).toBe(false);
    // And the stored original is untouched: stripping happens on the
    // bytes read out, never on the artifact at rest.
    const stored = await store.get(blobKey(ORG, F1));
    expect(stored && Buffer.from(stored).includes('Berlin HQ')).toBe(true);
  });

  it('a stored decompression bomb is declined as invalid_image, never offered', async () => {
    const store = new MemoryBlobStore();
    const bomb = png(100_000, 100_000); // tiny file, enormous declared canvas
    await store.put(blobKey(ORG, F1), bomb, 'image/png');
    const r = await resolveVisionAttachments(fakeDb([fileRow(F1, 'image/png', bomb.length)]), {
      organizationId: ORG, userId: ME, threadId: THREAD, store,
    });
    expect(r.images).toEqual([]);
    expect(r.declined.map((d) => d.reason)).toEqual(['invalid_image']);
  });

  it('a stored image with a malformed header is declined as invalid_image', async () => {
    const store = new MemoryBlobStore();
    const malformed = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    await store.put(blobKey(ORG, F1), malformed, 'image/png');
    const r = await resolveVisionAttachments(
      fakeDb([fileRow(F1, 'image/png', malformed.length)]),
      { organizationId: ORG, userId: ME, threadId: THREAD, store }
    );
    expect(r.images).toEqual([]);
    expect(r.declined.map((d) => d.reason)).toEqual(['invalid_image']);
  });
});
