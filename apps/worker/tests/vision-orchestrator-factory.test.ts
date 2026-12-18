/**
 * @file vision-orchestrator-factory.test.ts
 * @description Tests for the worker-side image-understanding factory. The
 * database client is a FAKE; no live provider or database is touched.
 *
 * What is defended: the declaration contract. LANGDOCK_VISION_MODELS is
 * the only thing that can turn the capability on, entries must be on the
 * cost allowlist, unset means OFF (an orchestrator that refuses every
 * image), and the usage recorder maps a VisionUsageRecord onto
 * record_provider_usage exactly once per invocation, surfacing an RPC
 * error instead of swallowing or retrying it.
 */
import { describe, it, expect } from 'vitest';
import { ImageUnderstandingOrchestrator, type VisionUsageRecord } from '@tugpt/ai-orchestration';
import {
  buildImageUnderstandingOrchestrator,
  buildVisionUsageRecorder,
  resolveLangdockVisionModels,
  type VisionUsageRpcClient,
} from '../src/vision-orchestrator-factory';

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // PNG signature
  0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, // IHDR chunk, 13-byte payload
  0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, // 1x1, 8-bit RGBA
  0x1f, 0x15, 0xc4, 0x89, // IHDR CRC
  0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82, // IEND
]);

describe('resolveLangdockVisionModels', () => {
  it('declares nothing when the variable is unset or empty', () => {
    expect(resolveLangdockVisionModels({} as NodeJS.ProcessEnv)).toEqual([]);
    expect(resolveLangdockVisionModels({ LANGDOCK_VISION_MODELS: '  ' } as NodeJS.ProcessEnv)).toEqual([]);
  });

  it('parses the declaration, trimming and deduplicating', () => {
    expect(
      resolveLangdockVisionModels({ LANGDOCK_VISION_MODELS: ' gpt-5-mini , gpt-5.1, gpt-5-mini ' } as NodeJS.ProcessEnv)
    ).toEqual(['gpt-5-mini', 'gpt-5.1']);
  });

  it('rejects a declared model outside the cost allowlist, naming it', () => {
    expect(
      () => resolveLangdockVisionModels({ LANGDOCK_VISION_MODELS: 'gpt-4o' } as NodeJS.ProcessEnv)
    ).toThrow(/gpt-4o/);
  });
});

describe('buildImageUnderstandingOrchestrator', () => {
  it('throws when LANGDOCK_API_CODE is missing', () => {
    expect(() => buildImageUnderstandingOrchestrator({} as NodeJS.ProcessEnv)).toThrow(
      'Missing Langdock provider configuration'
    );
  });

  it('builds an orchestrator that refuses every image when nothing is declared', async () => {
    const orchestrator = buildImageUnderstandingOrchestrator({
      LANGDOCK_API_CODE: 'test-key',
    } as NodeJS.ProcessEnv);
    expect(orchestrator).toBeInstanceOf(ImageUnderstandingOrchestrator);
    const result = await orchestrator.analyze({
      organizationId: 'org-1',
      requestId: 'req-1',
      prompt: 'What is this?',
      images: [{ bytes: PNG_BYTES, mediaType: 'image/png' }],
      source: 'whatsapp',
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.category).toBe('INVALID_CONFIGURATION');
  });
});

describe('buildVisionUsageRecorder', () => {
  const record: VisionUsageRecord = {
    organizationId: 'org-1',
    modality: 'text',
    provider: 'langdock',
    model: 'gpt-5-mini',
    quantities: { input_tokens: 900, output_tokens: 30 },
    providerReference: 'call-1',
    requestId: 'openwa-vision:msg-1',
    metadata: { capability: 'image_understanding', source: 'whatsapp', image_count: 1, latency_ms: 42 },
  };

  it('maps the record onto record_provider_usage in one RPC call', async () => {
    const calls: Array<{ fn: string; params: Record<string, unknown> }> = [];
    const client: VisionUsageRpcClient = {
      rpc: async (fn, params) => {
        calls.push({ fn, params });
        return { error: null };
      },
    };
    await buildVisionUsageRecorder(client)(record);
    expect(calls).toEqual([
      {
        fn: 'record_provider_usage',
        params: {
          p_organization_id: 'org-1',
          p_modality: 'text',
          p_provider: 'langdock',
          p_model: 'gpt-5-mini',
          p_quantities: { input_tokens: 900, output_tokens: 30 },
          p_provider_reference: 'call-1',
          p_request_id: 'openwa-vision:msg-1',
          p_draft_generation_job_id: null,
          p_message_id: null,
          p_metadata: { capability: 'image_understanding', source: 'whatsapp', image_count: 1, latency_ms: 42 },
        },
      },
    ]);
  });

  it('surfaces an RPC error to the caller instead of swallowing it', async () => {
    const client: VisionUsageRpcClient = {
      rpc: async () => ({ error: { message: 'connection reset' } }),
    };
    await expect(buildVisionUsageRecorder(client)(record)).rejects.toThrow(/record_provider_usage failed/);
  });
});
