import { describe, expect, it, vi, beforeEach } from 'vitest';
import { verifiedToolModels, configuredModels, endpointFor, findModel, parseEndpointUrl, publicModels, toolGateStatus, resetToolGateWarning } from './models';
import { parseToolCallList } from './openai-compatible';

describe('parseEndpointUrl', () => {
  it('accepts https anywhere and http only on loopback', () => {
    expect(parseEndpointUrl('http://127.0.0.1:12435/v1')).toBe('http://127.0.0.1:12435/v1');
    expect(parseEndpointUrl('https://llm.example.com/v1/')).toBe('https://llm.example.com/v1');
    expect(parseEndpointUrl('http://10.0.0.5:11434/v1')).toBeNull();
    expect(parseEndpointUrl('http://user:pw@127.0.0.1/v1')).toBeNull();
    expect(parseEndpointUrl('https://x.example.com/v1?key=1')).toBeNull();
    expect(parseEndpointUrl('not a url')).toBeNull();
  });
});

describe('configuredModels', () => {
  it('offers nothing when nothing is configured', () => {
    expect(configuredModels({})).toEqual([]);
  });
  it('offers the private model only with a valid endpoint', () => {
    expect(configuredModels({ TUGPT_PRIVATE_LLM_URL: 'http://192.168.1.2/v1' })).toEqual([]);
    const [m] = configuredModels({ TUGPT_PRIVATE_LLM_URL: 'http://127.0.0.1:12435/v1' });
    expect(m).toMatchObject({ key: 'tugpt-scout', private: true, toolCalling: false, upstreamModel: 'tugpt-scout:latest' });
  });
  it('enables tool calling only for models an operator marked verified', () => {
    const base = { TUGPT_PRIVATE_LLM_URL: 'http://127.0.0.1:12435/v1', LANGDOCK_API_KEY: 'k' };
    expect(configuredModels(base).every((m) => !m.toolCalling)).toBe(true);
    const all = configuredModels({ ...base, TUGPT_CHAT_VERIFIED_TOOL_MODELS: ' TUGPT-SCOUT , not-a-model ' });
    expect(all.filter((m) => m.toolCalling).map((m) => m.key)).toEqual(['tugpt-scout']);
    expect(verifiedToolModels({})).toEqual(new Set());
  });
  it('never exposes endpoints or keys to the browser', () => {
    const env = { TUGPT_PRIVATE_LLM_URL: 'http://127.0.0.1:12435/v1', TUGPT_PRIVATE_LLM_KEY: 'k-private', LANGDOCK_API_KEY: 'k-langdock' };
    const json = JSON.stringify(publicModels(configuredModels(env)));
    expect(json).not.toContain('k-private');
    expect(json).not.toContain('k-langdock');
    expect(json).not.toContain('127.0.0.1');
    expect(json).not.toContain('upstreamModel');
  });
  it('resolves endpoints and rejects unknown keys', () => {
    const env = { TUGPT_PRIVATE_LLM_URL: 'http://127.0.0.1:12435/v1' };
    const models = configuredModels(env);
    expect(endpointFor(models[0], env)).toEqual({ baseUrl: 'http://127.0.0.1:12435/v1', apiKey: null });
    expect(findModel(models, 'gpt-evil')).toBeNull();
    expect(findModel(models, 42)).toBeNull();
  });
});

describe('toolGateStatus (verified-tool-models gate diagnosis, R2)', () => {
  const base = { TUGPT_PRIVATE_LLM_URL: 'http://127.0.0.1:12435/v1', LANGDOCK_API_KEY: 'k' };

  it('is unconfigured when the env var is empty (fail-closed default)', () => {
    expect(toolGateStatus(base, configuredModels(base))).toEqual({ kind: 'unconfigured' });
  });

  it('is matched when every entry names a configured model key or capability id', () => {
    const env = { ...base, TUGPT_CHAT_VERIFIED_TOOL_MODELS: 'tugpt-scout' };
    expect(toolGateStatus(env, configuredModels(env))).toEqual({ kind: 'matched' });
    const byCapability = { ...base, TUGPT_CHAT_VERIFIED_TOOL_MODELS: 'assistant' };
    expect(toolGateStatus(byCapability, configuredModels(byCapability))).toEqual({ kind: 'matched' });
  });

  it('names exactly the entries that match nothing — the typo case that used to fail silently', () => {
    const env = { ...base, TUGPT_CHAT_VERIFIED_TOOL_MODELS: ' TUGPT-SCOUT , not-a-model ' };
    expect(toolGateStatus(env, configuredModels(env))).toEqual({ kind: 'unmatched', entries: ['not-a-model'] });
    const allWrong = { ...base, TUGPT_CHAT_VERIFIED_TOOL_MODELS: 'scout, tugpt-scoutt' };
    expect(toolGateStatus(allWrong, configuredModels(allWrong))).toEqual({
      kind: 'unmatched',
      entries: ['scout', 'tugpt-scoutt'],
    });
  });

  it('an entry for a model whose route is not configured is unmatched, not matched', () => {
    // LANGDOCK_API_KEY absent: no hosted models exist to match against.
    const env = { TUGPT_PRIVATE_LLM_URL: 'http://127.0.0.1:12435/v1', TUGPT_CHAT_VERIFIED_TOOL_MODELS: 'langdock:gpt-5' };
    expect(toolGateStatus(env, configuredModels(env))).toEqual({ kind: 'unmatched', entries: ['langdock:gpt-5'] });
  });
});

describe('tool-gate warning (once per process, server log only)', () => {
  const base = { TUGPT_PRIVATE_LLM_URL: 'http://127.0.0.1:12435/v1' };
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    resetToolGateWarning();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('warns once, naming the unmatched entry, when configuredModels resolves a typo’d gate', () => {
    const env = { ...base, TUGPT_CHAT_VERIFIED_TOOL_MODELS: 'tugpt-scoutt' };
    configuredModels(env);
    configuredModels(env);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('tugpt-scoutt');
    expect(String(warn.mock.calls[0]?.[0])).toContain('TUGPT_CHAT_VERIFIED_TOOL_MODELS');
  });

  it('stays silent for the unconfigured default and for a matched gate', () => {
    configuredModels(base);
    configuredModels({ ...base, TUGPT_CHAT_VERIFIED_TOOL_MODELS: 'tugpt-scout' });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('parseToolCallList', () => {
  const offered = new Set(['calendar_find_availability']);
  it('keeps offered calls with object arguments (string or object form)', () => {
    const out = parseToolCallList([
      { id: 'a', function: { name: 'calendar_find_availability', arguments: '{"timeMin":"x"}' } },
      { id: 'b', function: { name: 'calendar_find_availability', arguments: { timeMin: 'y' } } },
    ], offered);
    expect(out.map((c) => c.arguments)).toEqual([{ timeMin: 'x' }, { timeMin: 'y' }]);
  });
  it('drops calls to tools that were not offered, malformed JSON, arrays and oversized arguments', () => {
    expect(parseToolCallList([
      { id: 'a', function: { name: 'send_email', arguments: '{}' } },
      { id: 'b', function: { name: 'calendar_find_availability', arguments: '{nope' } },
      { id: 'c', function: { name: 'calendar_find_availability', arguments: '[1,2]' } },
      { id: 'd', function: { name: 'calendar_find_availability', arguments: JSON.stringify({ x: 'y'.repeat(20000) }) } },
    ], offered)).toEqual([]);
    expect(parseToolCallList('nope', offered)).toEqual([]);
  });
});
