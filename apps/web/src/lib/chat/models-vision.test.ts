/**
 * Vision declaration tests for the chat model catalogue. The declaration
 * (TUGPT_CHAT_VISION_MODELS) is operator configuration with the same
 * fail-closed posture as the tool-calling gate: by default NO model
 * declares vision, so no model is ever sent an image. Nothing here claims
 * any model actually understands images — that is verified live on
 * staging, not in this file.
 */
import { describe, expect, it } from 'vitest';
import {
  configuredModels,
  publicModels,
  resetVisionGateWarning,
  visionGateStatus,
  visionModels,
} from './models';

const BASE = { TUGPT_PRIVATE_LLM_URL: 'http://127.0.0.1:12435/v1', LANGDOCK_API_KEY: 'k' };

describe('visionModels', () => {
  it('is empty by default', () => {
    expect(visionModels({})).toEqual(new Set());
    expect(visionModels({ TUGPT_CHAT_VISION_MODELS: '  ' })).toEqual(new Set());
  });

  it('parses a comma-separated declaration, case-insensitively', () => {
    expect(visionModels({ TUGPT_CHAT_VISION_MODELS: ' Assistant , hosted-x ' })).toEqual(
      new Set(['assistant', 'hosted-x'])
    );
  });
});

describe('configuredModels vision declaration', () => {
  it('declares vision for no model by default', () => {
    const models = configuredModels(BASE);
    expect(models.length).toBeGreaterThan(0);
    expect(models.every((m) => m.vision === false)).toBe(true);
  });

  it('declares vision by storage key and by capability id', () => {
    const byKey = configuredModels({ ...BASE, TUGPT_CHAT_VISION_MODELS: 'tugpt-scout' });
    expect(byKey.find((m) => m.key === 'tugpt-scout')?.vision).toBe(true);
    expect(byKey.filter((m) => m.key !== 'tugpt-scout').every((m) => !m.vision)).toBe(true);

    const byCapability = configuredModels({ ...BASE, TUGPT_CHAT_VISION_MODELS: 'assistant' });
    expect(byCapability.find((m) => m.key === 'tugpt-scout')?.vision).toBe(true);
  });

  it('declares vision for a hosted model by its storage key', () => {
    const models = configuredModels({ ...BASE, TUGPT_CHAT_VISION_MODELS: 'langdock:gpt-5-mini' });
    const hosted = models.filter((m) => m.provider === 'langdock');
    expect(hosted.find((m) => m.upstreamModel === 'gpt-5-mini')?.vision).toBe(true);
    expect(hosted.filter((m) => m.upstreamModel !== 'gpt-5-mini').every((m) => !m.vision)).toBe(true);
  });

  it('publicModels carries only the boolean — no upstream identity (CONF-1)', () => {
    const pub = publicModels(configuredModels({ ...BASE, TUGPT_CHAT_VISION_MODELS: 'assistant' }));
    const json = JSON.stringify(pub);
    expect(pub.find((m) => m.capabilityId === 'assistant')?.vision).toBe(true);
    expect(json).not.toContain('gpt-5');
    expect(json).not.toContain('langdock');
    expect(json).not.toContain('tugpt-scout');
  });
});

describe('visionGateStatus', () => {
  it('is unconfigured by default, matched when entries name configured models, unmatched otherwise', () => {
    resetVisionGateWarning();
    const models = configuredModels(BASE);
    expect(visionGateStatus({}, models)).toEqual({ kind: 'unconfigured' });
    expect(visionGateStatus({ TUGPT_CHAT_VISION_MODELS: 'assistant' }, models)).toEqual({ kind: 'matched' });
    expect(visionGateStatus({ TUGPT_CHAT_VISION_MODELS: 'assistant, nope' }, models)).toEqual({
      kind: 'unmatched',
      entries: ['nope'],
    });
  });
});
