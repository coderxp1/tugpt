/**
 * ROUTE-1 backport pins (staging line, based on the font-remediation pin).
 *
 * The frozen tree had no tier mechanism: with several routes configured and
 * no declared tiers, the Workspace presentation offers nothing (the
 * deliberate CONF-1 behaviour). ROUTE-1 adds operator-declared tiers via
 * TUGPT_CHAT_MODEL_TIERS, parsed by modelTiers() and emitted by
 * publicModels() as `experience`, which the unchanged presentation filter
 * (customerModels) admits and labels by tier. These tests pin both halves:
 * tiered multi-route offers every declared model, and every untiered
 * behaviour is byte-for-byte the frozen behaviour.
 */
import { describe, expect, it } from 'vitest';
import { configuredModels, modelTiers, publicModels } from './models';
import { capabilityCatalogue } from './capability-catalogue';
import { customerModels } from '../workspace/assistant-capabilities';

const STAGING_TIERS =
  'langdock:gpt-5-mini=fast,langdock:gpt-5.1=standard,langdock:gpt-5.2=advanced,langdock:gpt-5=advanced';

const LANGDOCK_ONLY = { LANGDOCK_API_KEY: 'unit-test-key' } as const;
const PRIVATE_ONLY = { TUGPT_PRIVATE_LLM_URL: 'http://127.0.0.1:11434' } as const;

/** The exact composition the Workspace layout uses. */
function offered(env: Readonly<Record<string, string>>) {
  return customerModels(publicModels(configuredModels(env)));
}

describe('modelTiers (ROUTE-1 parsing)', () => {
  it('is empty when the variable is unset or blank', () => {
    expect(modelTiers({})).toEqual(new Map());
    expect(modelTiers({ TUGPT_CHAT_MODEL_TIERS: '  ' })).toEqual(new Map());
  });

  it('parses the staging declaration by storage key', () => {
    const tiers = modelTiers({ TUGPT_CHAT_MODEL_TIERS: STAGING_TIERS });
    expect(tiers.get('langdock:gpt-5-mini')).toBe('fast');
    expect(tiers.get('langdock:gpt-5.1')).toBe('standard');
    expect(tiers.get('langdock:gpt-5.2')).toBe('advanced');
    expect(tiers.get('langdock:gpt-5')).toBe('advanced');
    expect(tiers.size).toBe(4);
  });

  it('accepts capability ids as well as storage keys', () => {
    const tiers = modelTiers({ TUGPT_CHAT_MODEL_TIERS: 'hosted-cf598ea5=fast,assistant=standard' });
    expect(tiers.get('hosted-cf598ea5')).toBe('fast');
    expect(tiers.get('assistant')).toBe('standard');
  });

  it('ignores unknown tiers, entries without "=", and empty ids', () => {
    const tiers = modelTiers({
      TUGPT_CHAT_MODEL_TIERS: 'langdock:gpt-5=turbo,langdock:gpt-5.1,=fast,langdock:gpt-5.2=advanced',
    });
    expect([...tiers.entries()]).toEqual([['langdock:gpt-5.2', 'advanced']]);
  });

  it('trims and lowercases both sides of each entry', () => {
    const tiers = modelTiers({ TUGPT_CHAT_MODEL_TIERS: ' Langdock:GPT-5 = FAST ' });
    expect(tiers.get('langdock:gpt-5')).toBe('fast');
  });
});

describe('configuredModels / publicModels tier stamping', () => {
  it('stamps the declared tier by storage key and emits it as experience', () => {
    const models = configuredModels({ ...LANGDOCK_ONLY, TUGPT_CHAT_MODEL_TIERS: STAGING_TIERS });
    expect(models.map((m) => m.experience)).toEqual(['fast', 'standard', 'advanced', 'advanced']);
    expect(publicModels(models).map((m) => m.experience)).toEqual(['fast', 'standard', 'advanced', 'advanced']);
  });

  it('stamps by capability id when the operator declares ids instead of keys', () => {
    const models = configuredModels({
      ...LANGDOCK_ONLY,
      TUGPT_CHAT_MODEL_TIERS: 'hosted-cf598ea5=fast',
    });
    expect(models.map((m) => m.experience)).toEqual(['fast', undefined, undefined, undefined]);
  });

  it('emits no experience anywhere when no tiers are declared', () => {
    const pub = publicModels(configuredModels({ ...LANGDOCK_ONLY, ...PRIVATE_ONLY }));
    expect(pub).toHaveLength(5);
    expect(pub.every((m) => !('experience' in m))).toBe(true);
  });

  it('never leaks the tier variable, storage keys, or upstream names into public models', () => {
    const json = JSON.stringify(
      publicModels(configuredModels({ ...LANGDOCK_ONLY, TUGPT_CHAT_MODEL_TIERS: STAGING_TIERS })),
    );
    expect(json).not.toContain('langdock');
    expect(json).not.toContain('gpt-5');
    expect(json).not.toContain('TUGPT_CHAT_MODEL_TIERS');
  });
});

describe('Workspace presentation with ROUTE-1', () => {
  it('offers all four Langdock models labelled by tier under the staging declaration', () => {
    const models = offered({ ...LANGDOCK_ONLY, TUGPT_CHAT_MODEL_TIERS: STAGING_TIERS });
    expect(models.map((m) => [m.key, m.label, m.experience])).toEqual([
      ['hosted-cf598ea5', 'Fast', 'fast'],
      ['hosted-423a4f22', 'Standard', 'standard'],
      ['hosted-413a4d8f', 'Advanced', 'advanced'],
      ['hosted-2694ac33', 'Advanced', 'advanced'],
    ]);
    expect(models.every((m) => m.available)).toBe(true);
  });

  it('without tiers, multiple routes still offer none (CONF-1 behaviour unchanged)', () => {
    expect(offered(LANGDOCK_ONLY)).toEqual([]);
    expect(offered({ ...LANGDOCK_ONLY, ...PRIVATE_ONLY })).toEqual([]);
  });

  it('a single configured route is still offered untiered as TuGPT Assistant', () => {
    const models = offered(PRIVATE_ONLY);
    expect(models).toHaveLength(1);
    expect(models[0]?.label).toBe('TuGPT Assistant');
    expect(models[0]?.experience).toBeUndefined();
  });

  it('the private route is unchanged: tiering it is optional and opt-in only', () => {
    // Untiered private route among several routes stays hidden, as on frozen.
    expect(offered({ ...LANGDOCK_ONLY, ...PRIVATE_ONLY })).toEqual([]);
    // An operator may declare the private route's tier like any other.
    const models = offered({
      ...LANGDOCK_ONLY,
      ...PRIVATE_ONLY,
      TUGPT_CHAT_MODEL_TIERS: 'assistant=standard',
    });
    expect(models.map((m) => [m.key, m.label])).toEqual([['assistant', 'Standard']]);
  });

  it('partial tiering offers exactly the declared models; untiered ones stay hidden', () => {
    const models = offered({
      ...LANGDOCK_ONLY,
      TUGPT_CHAT_MODEL_TIERS: 'langdock:gpt-5-mini=fast',
    });
    expect(models.map((m) => [m.key, m.label])).toEqual([['hosted-cf598ea5', 'Fast']]);
  });

  it('tiers do not change the capabilities endpoint contract', () => {
    const plain = capabilityCatalogue(configuredModels(LANGDOCK_ONLY));
    const tiered = capabilityCatalogue(
      configuredModels({ ...LANGDOCK_ONLY, TUGPT_CHAT_MODEL_TIERS: STAGING_TIERS }),
    );
    expect(tiered.capabilities.map((c) => c.id)).toEqual(plain.capabilities.map((c) => c.id));
    expect(tiered.defaultCapabilityId).toBe(plain.defaultCapabilityId);
    expect(JSON.stringify(tiered)).not.toContain('experience');
  });
});
