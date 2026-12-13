import { describe, expect, it } from 'vitest';
import { configuredModels, modelTiers, publicModels } from './models';

/**
 * ROUTE-1: the customer experience tier is emitted by publicModels() only
 * when an operator declared it in TUGPT_CHAT_MODEL_TIERS. Tier words are
 * provider-neutral; CONF-1 (no provider/upstream names in browser payloads)
 * is asserted on the serialized output, with tiers configured.
 */
const BASE_ENV = {
  TUGPT_PRIVATE_LLM_URL: 'https://llm.internal.example/v1',
  TUGPT_PRIVATE_LLM_MODEL: 'secret-upstream-1',
  LANGDOCK_API_KEY: 'sk-test',
  LANGDOCK_OPENAI_URL: 'https://api.langdock.example/v1',
};

describe('modelTiers parsing', () => {
  it('parses id=tier entries by storage key or capability id, case-insensitively', () => {
    const tiers = modelTiers({ TUGPT_CHAT_MODEL_TIERS: 'assistant=Standard, hosted-ABCDEF12=fast , tugpt-scout=advanced' });
    expect(tiers.get('assistant')).toBe('standard');
    expect(tiers.get('hosted-abcdef12')).toBe('fast');
    expect(tiers.get('tugpt-scout')).toBe('advanced');
  });

  it('ignores malformed entries and unknown tiers; empty by default', () => {
    expect(modelTiers({}).size).toBe(0);
    const tiers = modelTiers({ TUGPT_CHAT_MODEL_TIERS: 'assistant=turbo,=fast,noequals,assistant2=standard' });
    expect(tiers.size).toBe(1);
    expect(tiers.get('assistant2')).toBe('standard');
  });
});

describe('publicModels experience emission (ROUTE-1)', () => {
  it('emits no experience field when no tier was declared (current behaviour preserved)', () => {
    const pub = publicModels(configuredModels(BASE_ENV));
    expect(pub.length).toBeGreaterThan(1);
    for (const m of pub) expect(m).not.toHaveProperty('experience');
  });

  it('emits the declared tier for the private capability and for hosted capabilities addressed by capability id', () => {
    const all = configuredModels(BASE_ENV);
    const hostedId = all.find((m) => m.provider === 'langdock')!.capabilityId;
    const pub = publicModels(configuredModels({
      ...BASE_ENV,
      TUGPT_CHAT_MODEL_TIERS: `assistant=standard,${hostedId}=advanced`,
    }));
    const byId = new Map(pub.map((m) => [m.capabilityId, m]));
    expect(byId.get('assistant')!.experience).toBe('standard');
    expect(byId.get(hostedId)!.experience).toBe('advanced');
    // Undeclared hosted options stay tier-less.
    const others = pub.filter((m) => m.capabilityId !== 'assistant' && m.capabilityId !== hostedId);
    for (const m of others) expect(m).not.toHaveProperty('experience');
  });

  it('also accepts the storage key for the private route', () => {
    const pub = publicModels(configuredModels({ ...BASE_ENV, TUGPT_CHAT_MODEL_TIERS: 'tugpt-scout=fast' }));
    expect(pub.find((m) => m.capabilityId === 'assistant')!.experience).toBe('fast');
  });

  it('CONF-1: the serialized public payload contains no provider or upstream identifiers, tiers or not', () => {
    const all = configuredModels(BASE_ENV);
    const hostedId = all.find((m) => m.provider === 'langdock')!.capabilityId;
    const pub = publicModels(configuredModels({ ...BASE_ENV, TUGPT_CHAT_MODEL_TIERS: `assistant=standard,${hostedId}=advanced` }));
    const json = JSON.stringify(pub);
    expect(json).not.toContain('langdock');
    expect(json).not.toContain('gpt-');
    expect(json).not.toContain('secret-upstream-1');
    expect(json).not.toContain('tugpt-scout');
    expect(json).not.toContain('llm.internal.example');
    expect(json).toContain('"experience":"standard"');
    expect(json).toContain('"experience":"advanced"');
  });
});
