// @vitest-environment jsdom
// Conversation-level wiring for Wave 2:
// - a saved tool message's stored structured output (toolResult) reaches the
//   generic tool card through Conversation;
// - a stored video-job line still wins over the generic card, even when the
//   message also carries a structured result;
// - the live (in-turn) tool rows speak the shared ToolState pill language
//   (running / completed / failed) instead of ad-hoc row text.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n/provider';
import { Conversation } from './Conversation';
import type { Live, Message } from './types';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const JOB_ID = 'c1111111-1111-4111-8111-111111111111';

const msg = (over: Partial<Message>): Message => ({
  id: 'm1', role: 'assistant', content: '', status: 'complete', mentions: [], capabilityKey: null, ...over,
});

function view(messages: Message[], live: Live = null) {
  return render(
    <I18nProvider locale="es">
      <Conversation
        messages={messages}
        approvals={[]}
        live={live}
        busy={live !== null}
        canApprove={false}
        logRef={{ current: null }}
        onRun={vi.fn(async () => ({ ok: true }))}
      />
    </I18nProvider>,
  );
}

describe('Conversation tool messages', () => {
  it('passes a saved message’s structured output to its tool card', () => {
    view([
      msg({ id: 'u1', role: 'user', content: '¿Cuándo estoy libre?' }),
      msg({
        id: 'tl1', role: 'tool', content: 'Google Calendar responded', capabilityKey: 'calendar.find_availability',
        toolResult: { v: 1, ok: true, kind: 'json', data: { free: 'martes 09:00' } },
      }),
    ]);
    const block = screen.getByRole('region', { name: 'Resultado de herramienta: Google Calendar' });
    expect(block.querySelector('details')?.textContent).toContain('free');
    expect(block.querySelector('details')?.textContent).toContain('martes 09:00');
    expect(block.querySelector('details')?.textContent).not.toContain('no guarda la salida original');
  });

  it('keeps the video card for a stored video line that also carries a structured result', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      job: {
        id: JOB_ID, kind: 'video', status: 'queued', prompt: 'La tienda', progressPercent: null,
        progressStage: null, resultMetadata: null, errorCode: null,
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })));
    view([
      msg({
        id: 'tl1', role: 'tool', content: `TuGPT responded (video job ${JOB_ID})`, capabilityKey: 'video.generate',
        toolResult: { v: 1, ok: true, kind: 'json', data: { jobId: JOB_ID, status: 'queued' } },
      }),
    ]);
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de video' });
    expect(block.getAttribute('data-video-state')).toBe('queued');
  });
});

describe('Conversation empty state', () => {
  it('names the empty state instead of rendering a blank log', () => {
    view([]);
    expect(screen.getByRole('log').textContent).toContain('Todavía no hay mensajes en este chat');
  });

  it('does not show the empty state while an answer is live', () => {
    view([], { text: 'Redactando', tools: [] });
    expect(screen.getByRole('log').textContent).not.toContain('Todavía no hay mensajes en este chat');
  });
});

describe('Conversation live tool rows', () => {
  it('renders running, completed and failed steps as ToolState pills', () => {
    view([], {
      text: 'Redactando la respuesta',
      tools: [
        { tool: 'calendar_find_availability', provider: 'Google Calendar' },
        { tool: 'calendar_find_availability', provider: 'Microsoft 365', ok: true },
        { tool: 'calendar_find_availability', provider: 'Outlook', ok: false, code: 'PROVIDER_UNAVAILABLE' },
      ],
    });
    const pills = document.querySelectorAll('[data-tool-pill]');
    expect(Array.from(pills).map((p) => p.getAttribute('data-tool-pill'))).toEqual(['running', 'completed', 'failed']);
    const log = screen.getByRole('log');
    expect(log.textContent).toContain('Checking calendar availability in Google Calendar');
    expect(log.textContent).toContain('The app could not be reached right now.');
    // The ad-hoc row wording is gone: state lives in the pill alone.
    expect(log.textContent).not.toContain('…');
  });
});
