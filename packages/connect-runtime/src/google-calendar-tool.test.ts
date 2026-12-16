/**
 * @file google-calendar-tool.test.ts
 * @description The builtin Google Calendar tool must propagate the
 * runtime's execution signal into the FreeBusy provider's HTTP request:
 * when the turn is cancelled (deadline / request abort), the downstream
 * Google call is aborted itself, not merely raced and discarded. The
 * provider's own 10s timeout bound is untouched — the signal is an
 * additional, earlier bound the caller controls.
 */

import { describe, it, expect } from 'vitest';
import type { FreeBusyFetch, FreeBusyFetchInit } from '@tugpt/appointments';
import { createCalendarFindAvailabilityTool, type FindAvailabilityArgs } from './google-calendar-tool.js';
import type { ToolHandlerDeps } from './types.js';

const NOW = Date.parse('2026-01-15T12:00:00.000Z');
const ARGS: FindAvailabilityArgs = {
  start: '2026-01-16T09:00:00.000Z',
  end: '2026-01-16T12:00:00.000Z',
  durationMinutes: 60,
  timeZone: 'UTC',
  limit: 5,
};

function deps(over: Partial<ToolHandlerDeps> = {}): ToolHandlerDeps {
  // Field-by-field rather than a spread: Partial<> makes every property
  // `| undefined`, which ToolHandlerDeps does not accept for the required
  // externalAccountId (string | null, no undefined).
  return {
    accessToken: over.accessToken ?? 'tok',
    now: over.now ?? (() => NOW),
    externalAccountId: over.externalAccountId ?? null,
    ...(over.signal ? { signal: over.signal } : {}),
  };
}

describe('calendar.find_availability — cancellation propagation', () => {
  it('aborts the provider fetch when the execution signal fires mid-flight', async () => {
    let seenSignal: AbortSignal | undefined;
    const hangingFetch: FreeBusyFetch = async (_url: string, init: FreeBusyFetchInit) => {
      seenSignal = init.signal;
      await new Promise<void>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
      throw new Error('unreachable');
    };
    const tool = createCalendarFindAvailabilityTool({ fetchFn: hangingFetch, timeoutMs: 60_000 });
    const caller = new AbortController();

    const pending = tool.execute(ARGS, deps({ signal: caller.signal }));
    await new Promise((r) => setTimeout(r, 10));
    expect(seenSignal).toBeDefined();
    expect(seenSignal?.aborted).toBe(false);
    caller.abort();

    const out = await pending;
    // The provider maps the aborted transport to UNAVAILABLE, which the
    // tool maps to PROVIDER_UNAVAILABLE — an honest, customer-safe code,
    // with no provider payload attached.
    expect(out).toEqual({ ok: false, code: 'PROVIDER_UNAVAILABLE' });
    expect(seenSignal?.aborted).toBe(true);
  });

  it('without a signal the tool behaves exactly as before (provider timeout is the only bound)', async () => {
    const okFetch: FreeBusyFetch = async () => ({
      status: 200,
      json: async () => ({ calendars: { primary: { busy: [] } } }),
    });
    const tool = createCalendarFindAvailabilityTool({ fetchFn: okFetch });

    const out = await tool.execute(ARGS, deps());

    expect(out.ok).toBe(true);
    if (out.ok) {
      const data = out.data as { slots: unknown[] };
      expect(data.slots.length).toBeGreaterThan(0);
    }
  });

  it('with a signal that never fires the result is unchanged', async () => {
    const okFetch: FreeBusyFetch = async () => ({
      status: 200,
      json: async () => ({ calendars: { primary: { busy: [] } } }),
    });
    const tool = createCalendarFindAvailabilityTool({ fetchFn: okFetch });
    const caller = new AbortController();

    const out = await tool.execute(ARGS, deps({ signal: caller.signal }));

    expect(out.ok).toBe(true);
  });
});
