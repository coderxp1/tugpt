// @vitest-environment jsdom
// The video card in a conversation follows the media job through the same
// API the Media pages use: queued and generating states show the job's real
// status (no invented progress), a finished job plays through its signed
// URL, and a dead-lettered job shows the failure with its typed code.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n/provider';
import type { MediaJob } from '@/lib/media-api/types';
import { Conversation } from './Conversation';
import { VideoJobCard } from './VideoJobCard';
import type { Message } from './types';

const JOB_ID = 'c1111111-1111-4111-8111-111111111111';

const job = (overrides: Partial<MediaJob> = {}): MediaJob => ({
  id: JOB_ID,
  kind: 'video',
  status: 'queued',
  prompt: 'Una tienda al amanecer',
  params: {},
  promptId: null,
  attempts: 1,
  idempotencyKey: null,
  errorCode: null,
  errorReason: null,
  cancelReason: null,
  resultPath: null,
  gpuSeconds: null,
  createdAt: '2026-11-25T10:00:00Z',
  updatedAt: '2026-11-25T10:00:00Z',
  startedAt: null,
  finishedAt: null,
  ...overrides,
});

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

function routeJob(j: MediaJob, result?: { url: string; expiresIn: number }) {
  mockFetch.mockImplementation((url: string) => {
    if (String(url).endsWith('/result')) {
      return Promise.resolve({ ok: true, status: 200, json: async () => result });
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ job: j }) });
  });
}

const card = () => render(<I18nProvider locale="es"><VideoJobCard jobId={JOB_ID} /></I18nProvider>);

afterEach(() => { cleanup(); mockFetch.mockReset(); });

describe('VideoJobCard', () => {
  it('shows the queued state and the prompt, with no player yet', async () => {
    routeJob(job({ status: 'queued' }));
    card();
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de video' });
    expect(block.getAttribute('data-video-state')).toBe('queued');
    expect(block.textContent).toContain('En cola');
    expect(block.textContent).toContain('Una tienda al amanecer');
    expect(block.querySelector('video')).toBeNull();
  });

  it('shows the generating state while the job is processing', async () => {
    routeJob(job({ status: 'processing' }));
    card();
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de video' });
    expect(block.getAttribute('data-video-state')).toBe('processing');
    expect(block.textContent).toContain('Generando el video');
    expect(block.querySelector('video')).toBeNull();
  });

  it('plays the finished video through its signed URL', async () => {
    routeJob(
      job({ status: 'completed', resultPath: `org-1/${JOB_ID}.mp4`, finishedAt: '2026-11-25T10:04:00Z' }),
      { url: 'https://storage.test/media/signed.mp4?token=abc', expiresIn: 300 },
    );
    const { container } = card();
    await waitFor(() => expect(container.querySelector('video')).not.toBeNull());
    const video = container.querySelector('video')!;
    expect(video.getAttribute('src')).toBe('https://storage.test/media/signed.mp4?token=abc');
    expect(video.hasAttribute('controls')).toBe(true);
    const asked = mockFetch.mock.calls.map(([u]) => String(u));
    expect(asked).toContain(`/api/v1/media/jobs/${JOB_ID}`);
    expect(asked).toContain(`/api/v1/media/jobs/${JOB_ID}/result`);
  });

  it('shows the failure with its typed code when the job dead-letters', async () => {
    routeJob(job({ status: 'dead_lettered', errorCode: 'P3M42', finishedAt: '2026-11-25T10:04:00Z' }));
    card();
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de video' });
    expect(block.getAttribute('data-video-state')).toBe('dead_lettered');
    expect(block.getAttribute('data-tool-state')).toBe('failed');
    expect(block.textContent).toContain('El video no se pudo generar');
    expect(block.querySelector('details')?.textContent).toContain('P3M42');
    expect(block.querySelector('video')).toBeNull();
  });

  it('shows a cancelled job as cancelled — not failed, not running, no player, no result fetch', async () => {
    routeJob(job({ status: 'cancelled', cancelReason: 'Cancelled by user', finishedAt: '2026-11-25T10:02:00Z' }));
    card();
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de video' });
    expect(block.getAttribute('data-video-state')).toBe('cancelled');
    // Honest progress state: a cancellation is not a failure and not work
    // still in flight — the state pill maps to the neutral not_run state.
    expect(block.getAttribute('data-tool-state')).not.toBe('failed');
    expect(block.querySelector('[data-tool-pill]')?.getAttribute('data-tool-pill')).toBe('not_run');
    expect(block.textContent).toContain('La generación del video se canceló.');
    expect(block.textContent).not.toContain('El video no se pudo generar');
    expect(block.querySelector('video')).toBeNull();
    // A cancelled job has no result: the signed-URL endpoint is never asked.
    const asked = mockFetch.mock.calls.map(([u]) => String(u));
    expect(asked).not.toContain(`/api/v1/media/jobs/${JOB_ID}/result`);
  });

  it('offers a retry when the job state cannot be loaded', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    card();
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de video' });
    expect(block.textContent).toContain('No se pudo cargar el estado del video');
    expect(screen.getByRole('button', { name: 'Reintentar' })).toBeTruthy();
  });
});

describe('Conversation video tool messages', () => {
  const msg = (over: Partial<Message>): Message => ({
    id: 'm1', role: 'tool', content: '', status: 'complete', mentions: [], capabilityKey: null, ...over,
  });

  it('renders the video card for a stored video line and the generic card for other tools', async () => {
    routeJob(job({ status: 'queued' }));
    render(
      <I18nProvider locale="es">
        <Conversation
          messages={[
            msg({ id: 'u1', role: 'user', content: 'Haz un video de la tienda' }),
            msg({ id: 'tl1', content: `TuGPT responded (video job ${JOB_ID})`, capabilityKey: 'video.generate' }),
            msg({ id: 'tl2', content: 'Google Calendar responded', capabilityKey: null }),
            msg({ id: 'a1', role: 'assistant', content: 'El video está en cola.' }),
          ]}
          approvals={[]}
          live={null}
          busy={false}
          canApprove={false}
          logRef={{ current: null }}
          onRun={vi.fn(async () => ({ ok: true }))}
        />
      </I18nProvider>,
    );
    const videoBlock = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de video' });
    expect(videoBlock.getAttribute('data-video-state')).toBe('queued');
    expect(screen.getByRole('region', { name: 'Resultado de herramienta: Google Calendar' })).toBeTruthy();
  });
});
