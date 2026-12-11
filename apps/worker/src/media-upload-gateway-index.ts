/**
 * @file media-upload-gateway-index.ts
 * @description Entry point for the media upload gateway.
 *
 * Runs in the staging SERVER environment (alongside web/worker), never
 * on the GPU host: it is the component that holds the service-role
 * credential so the GPU worker does not have to. Bind it only to an
 * interface the GPU host reaches over the private path
 * (MEDIA_UPLOAD_GATEWAY_HOST) — the per-job grant token is the
 * authorization, but the endpoint is not a public surface.
 *
 * Package scripts:
 *   dev:upload-gateway   → tsx src/media-upload-gateway-index.ts
 *   start:upload-gateway → node dist/media-upload-gateway-index.js
 */

import { createAdminSupabaseClient } from '@tugpt/database';
import { createUploadGatewayServer } from './media-upload-gateway.js';

async function main(): Promise<void> {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) {
    console.error(JSON.stringify({
      error: 'Missing required environment variables',
      required: ['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'],
    }));
    process.exit(1);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminSupabaseClient(supabaseUrl, serviceRoleKey) as any;

  const server = createUploadGatewayServer({
    redeemUploadGrant: async (token: string) => {
      const { data, error } = await admin.rpc('redeem_media_upload_grant', {
        p_token: token,
      });
      if (error) throw new Error(`grant redemption failed: ${error.message}`);
      const rows = data as Array<{ object_path?: unknown }> | null;
      const path = rows?.[0]?.object_path;
      return typeof path === 'string' ? path : null;
    },
    putObject: async (objectPath: string, bytes: Uint8Array, contentType: string) => {
      const { error } = await admin.storage
        .from('media')
        .upload(objectPath, bytes, { contentType, upsert: true });
      if (error) throw new Error(`storage upload failed: ${error.message}`);
    },
  });

  const host = process.env.MEDIA_UPLOAD_GATEWAY_HOST || '127.0.0.1';
  const port = parseInt(process.env.MEDIA_UPLOAD_GATEWAY_PORT || '8789', 10);
  server.listen(port, host, () => {
    console.log(JSON.stringify({
      service: 'media-upload-gateway',
      status: 'listening',
      host,
      port,
    }));
  });

  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(JSON.stringify({ error: 'Media upload gateway fatal error', message: (err as Error).message }));
  process.exit(1);
});
