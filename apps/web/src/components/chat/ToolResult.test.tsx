// @vitest-environment jsdom
// A saved tool call renders its stored summary line as the collapsed card.
// When the server also stored the structured output (toolResult), the
// details show that output as structure — key/value rows, lists, links —
// and stop claiming the output was not kept. Without the field (older
// messages, pre-migration databases) or with a malformed value, the card
// renders exactly as it did before the field existed.
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n/provider';
import type { ToolResultData } from '@/lib/chat/tool-result';
import { ToolResult } from './ToolResult';

afterEach(cleanup);

const OUTPUT_NOTE = 'TuGPT no guarda la salida original de la herramienta.';
const TRUNCATED_NOTE = 'El resultado guardado se acortó porque era muy grande.';

function card(props: Partial<React.ComponentProps<typeof ToolResult>> = {}) {
  return render(
    <I18nProvider locale="es">
      <ToolResult content="Google Calendar responded" status="complete" capabilityKey="calendar.find_availability" {...props} />
    </I18nProvider>,
  );
}

const block = () => screen.getByRole('region', { name: 'Resultado de herramienta: Google Calendar' });
const details = () => block().querySelector('details');

describe('ToolResult structured output', () => {
  it('renders a stored JSON object as key/value rows and drops the not-kept note', () => {
    const toolResult: ToolResultData = {
      v: 1, ok: true, kind: 'json',
      data: { summary: 'Sin reuniones', free: [{ start: '2026-12-14T09:00:00Z', end: '2026-12-14T10:00:00Z' }], count: 2, busy: false },
    };
    card({ toolResult });
    const d = details();
    expect(d?.textContent).toContain('summary');
    expect(d?.textContent).toContain('Sin reuniones');
    expect(d?.textContent).toContain('count');
    expect(d?.textContent).toContain('2');
    expect(d?.textContent).toContain('start');
    expect(d?.textContent).toContain('2026-12-14T09:00:00Z');
    expect(d?.textContent).not.toContain(OUTPUT_NOTE);
    expect(block().getAttribute('data-tool-state')).toBe('completed');
  });

  it('renders a stored JSON array as a list', () => {
    card({ toolResult: { v: 1, ok: true, kind: 'json', data: ['alpha', 'beta'] } });
    const items = details()?.querySelectorAll('li');
    expect(items?.length).toBe(2);
    expect(items?.[0].textContent).toBe('alpha');
    expect(items?.[1].textContent).toBe('beta');
  });

  it('renders an http(s) string as a link and any other scheme as plain text', () => {
    card({
      toolResult: {
        v: 1, ok: true, kind: 'json',
        data: { page: 'https://example.com/events/42', action: 'javascript:alert(1)' },
      },
    });
    const link = details()?.querySelector('a');
    expect(link?.getAttribute('href')).toBe('https://example.com/events/42');
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toContain('noreferrer');
    // The javascript: string is present as text but is not an anchor.
    expect(details()?.textContent).toContain('javascript:alert(1)');
    expect(details()?.querySelectorAll('a').length).toBe(1);
  });

  it('renders a text result in a pre block', () => {
    card({ toolResult: { v: 1, ok: true, kind: 'text', data: 'primera línea\nsegunda línea' } });
    const pre = details()?.querySelector('pre');
    expect(pre?.textContent).toBe('primera línea\nsegunda línea');
  });

  it('notes when the stored result was truncated', () => {
    card({ toolResult: { v: 1, ok: true, kind: 'text', data: 'recorte…', truncated: true } });
    expect(details()?.textContent).toContain(TRUNCATED_NOTE);
  });

  it('shows a failed call’s stored output alongside its problem line and code', () => {
    card({
      content: 'Google Calendar failed: PROVIDER_UNAVAILABLE', status: 'error',
      toolResult: { v: 1, ok: false, code: 'PROVIDER_UNAVAILABLE', kind: 'json', data: { error: 'PROVIDER_UNAVAILABLE' } },
    });
    expect(block().getAttribute('data-tool-state')).toBe('failed');
    expect(block().textContent).toContain('No se pudo contactar con la app');
    expect(details()?.textContent).toContain('error');
    expect(details()?.textContent).toContain('PROVIDER_UNAVAILABLE');
    expect(details()?.textContent).not.toContain('No se usó ninguna salida');
  });
});

describe('ToolResult fallback (no usable structured output)', () => {
  it('renders exactly as before when the field is absent', () => {
    card();
    expect(details()?.textContent).toContain(OUTPUT_NOTE);
    expect(block().getAttribute('data-tool-state')).toBe('completed');
  });

  it('renders exactly as before when the field is null (pre-migration row)', () => {
    card({ toolResult: null });
    expect(details()?.textContent).toContain(OUTPUT_NOTE);
  });

  it('ignores a malformed payload instead of rendering or crashing on it', () => {
    const malformed = { v: 99, ok: 'yes', kind: 'json', data: { secret: 'SHOULD_NOT_RENDER' } } as unknown as ToolResultData;
    card({ toolResult: malformed });
    expect(details()?.textContent).toContain(OUTPUT_NOTE);
    expect(block().textContent).not.toContain('SHOULD_NOT_RENDER');
  });

  it('ignores a payload whose data member is missing', () => {
    const malformed = { v: 1, ok: true, kind: 'json' } as unknown as ToolResultData;
    card({ toolResult: malformed });
    expect(details()?.textContent).toContain(OUTPUT_NOTE);
  });
});
