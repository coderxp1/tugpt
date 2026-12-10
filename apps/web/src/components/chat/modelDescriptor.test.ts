import { describe, expect, it } from 'vitest';
import { modelDisplayLabel } from './modelDescriptor';
import type { PublicModel } from './types';

const AGENT = 'TuGPT Assistant';
const FALLBACK = 'Capability';
const model = (label: string): PublicModel => ({ key: 'assistant', label, description: '', private: true, toolCalling: false });

describe('modelDisplayLabel', () => {
  it('never returns the agent name for the route that carries no tier of its own', () => {
    expect(modelDisplayLabel(model('TuGPT Assistant'), AGENT, FALLBACK)).toBe('Capability');
    expect(modelDisplayLabel(model(''), AGENT, FALLBACK)).toBe('Capability');
  });

  it('keeps a distinct customer tier or route label unchanged', () => {
    expect(modelDisplayLabel(model('Standard'), AGENT, FALLBACK)).toBe('Standard');
    expect(modelDisplayLabel(model('Advanced'), AGENT, FALLBACK)).toBe('Advanced');
    expect(modelDisplayLabel(model('TuGPT Scout'), AGENT, FALLBACK)).toBe('TuGPT Scout');
  });

  it('reduces "<agent> (<qualifier>)" to the qualifier only', () => {
    expect(modelDisplayLabel(model('TuGPT Assistant (hosted option 1)'), AGENT, FALLBACK)).toBe('Hosted option 1');
  });

  it('is relative to the agent name it is given, not a hardcoded string', () => {
    expect(modelDisplayLabel(model('Research Agent'), 'Research Agent', FALLBACK)).toBe('Capability');
    expect(modelDisplayLabel(model('TuGPT Assistant'), 'Research Agent', FALLBACK)).toBe('TuGPT Assistant');
  });
});
