import { describe, expect, it } from 'vitest';
import { MAX_TOOL_RESULT_CHARS, parseToolResult, toolResultForStorage, toolResultFromContent } from './tool-result';

describe('toolResultFromContent', () => {
  it('keeps a JSON tool output structured', () => {
    const events = [{ title: 'Standup', start: '2026-12-12T09:00:00Z' }, { title: 'Review', start: '2026-12-12T11:00:00Z' }];
    const r = toolResultFromContent(JSON.stringify({ events }), { ok: true });
    expect(r).toEqual({ v: 1, ok: true, kind: 'json', data: { events } });
  });

  it('keeps a plain-text output as text and carries the failure code', () => {
    const r = toolResultFromContent('upstream said no', { ok: false, code: 'UPSTREAM_ERROR' });
    expect(r).toEqual({ v: 1, ok: false, code: 'UPSTREAM_ERROR', kind: 'text', data: 'upstream said no' });
  });

  it('truncates an oversized text output and flags it', () => {
    const big = 'x'.repeat(MAX_TOOL_RESULT_CHARS + 5000);
    const r = toolResultFromContent(big, { ok: true });
    expect(r.kind).toBe('text');
    expect(r.truncated).toBe(true);
    expect((r.data as string).length).toBeLessThanOrEqual(MAX_TOOL_RESULT_CHARS);
    expect(JSON.stringify(toolResultForStorage(r)).length).toBeLessThanOrEqual(MAX_TOOL_RESULT_CHARS);
  });

  it('truncates an oversized JSON output to text form rather than storing it whole', () => {
    const big = JSON.stringify({ rows: Array.from({ length: 5000 }, (_, i) => ({ i, pad: 'y'.repeat(20) })) });
    const r = toolResultFromContent(big, { ok: true });
    expect(r.truncated).toBe(true);
    expect(r.kind).toBe('text');
    expect(JSON.stringify(toolResultForStorage(r)).length).toBeLessThanOrEqual(MAX_TOOL_RESULT_CHARS);
  });

  it('never throws on empty or odd content', () => {
    expect(toolResultFromContent('', { ok: true })).toEqual({ v: 1, ok: true, kind: 'text', data: '' });
    expect(toolResultFromContent('null', { ok: true })).toEqual({ v: 1, ok: true, kind: 'json', data: null });
  });
});

describe('parseToolResult (read-back validation)', () => {
  it('round-trips what toolResultFromContent + toolResultForStorage produce', () => {
    const stored = toolResultForStorage(toolResultFromContent('{"a":[1,2,{"b":"c"}]}', { ok: true }));
    expect(parseToolResult(stored)).toEqual({ v: 1, ok: true, kind: 'json', data: { a: [1, 2, { b: 'c' }] } });
    const failed = toolResultForStorage(toolResultFromContent('nope', { ok: false, code: 'DENIED' }));
    expect(parseToolResult(failed)).toEqual({ v: 1, ok: false, code: 'DENIED', kind: 'text', data: 'nope' });
  });

  it('rejects malformed, foreign-version and oversized values to null', () => {
    expect(parseToolResult(null)).toBeNull();
    expect(parseToolResult('{"v":1}')).toBeNull();
    expect(parseToolResult({ v: 2, ok: true, kind: 'json', data: {} })).toBeNull();
    expect(parseToolResult({ v: 1, ok: 'yes', kind: 'json', data: {} })).toBeNull();
    expect(parseToolResult({ v: 1, ok: true, kind: 'xml', data: {} })).toBeNull();
    expect(parseToolResult({ v: 1, ok: true, kind: 'text', data: 42 })).toBeNull();
    expect(parseToolResult({ v: 1, ok: true, kind: 'json' })).toBeNull();
    expect(parseToolResult({ v: 1, ok: true, kind: 'text', data: 'x'.repeat(MAX_TOOL_RESULT_CHARS + 5000) })).toBeNull();
  });

  it('drops unknown keys rather than passing them through', () => {
    const out = parseToolResult({ v: 1, ok: true, kind: 'json', data: { a: 1 }, providerSecret: 'x', extra: [1] });
    expect(out).toEqual({ v: 1, ok: true, kind: 'json', data: { a: 1 } });
    expect(JSON.stringify(out)).not.toContain('providerSecret');
  });
});
