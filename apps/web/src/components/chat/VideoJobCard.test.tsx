// @vitest-environment jsdom
// The video card in a conversation follows the media job through the same
// API the Media pages use: queued and generating states show the job's real
// status (no invented progress), a finished job plays through its signed
// URL, and a dead-lettered job shows the failure with its typed code.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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
  screeningOutcome: null,
  screeningBand: null,
  screeningScore: null,
  resultPath: null,
  gpuSeconds: null,
  progressPercent: null,
  progressStage: null,
  resultMetadata: null,
  createdAt: '2026-11-25T10:00:00Z',
  updatedAt: '2026-11-25T10:00:00Z',
  startedAt: null,
  finishedAt: null,
  submissionUncertainAt: null,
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

  it('shows the provider-reported percentage when the job record carries one', async () => {
    routeJob(job({ status: 'processing', progressPercent: 42, progressStage: 'generating' }));
    card();
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de video' });
    expect(block.textContent).toContain('42%');
    // A reported figure stands on its own: no animated indicator beside it.
    expect(block.querySelector('[data-video-spinner]')).toBeNull();
  });

  it('shows the stage, never an invented percentage, when no figure was reported', async () => {
    routeJob(job({ status: 'processing', progressPercent: null, progressStage: 'delivering' }));
    card();
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de video' });
    expect(block.textContent).toContain('Preparando el video');
    expect(block.textContent).not.toMatch(/%/);
    // …and the animated processing indicator stands in for the figure.
    expect(block.querySelector('[data-video-spinner]')).not.toBeNull();
  });

  it('shows an uncertain submission as confirming with the provider — not failed, not succeeded, no charge ruled out', async () => {
    routeJob(job({
      status: 'submission_uncertain', errorCode: 'SUBMISSION_UNCERTAIN',
      submissionUncertainAt: '2026-11-25T10:01:00Z',
    }));
    card();
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de video' });
    expect(block.getAttribute('data-video-state')).toBe('submission_uncertain');
    expect(block.getAttribute('data-tool-state')).not.toBe('failed');
    expect(block.textContent).toContain('Estamos confirmando tu solicitud de video con el proveedor');
    expect(block.textContent).toContain('TuGPT no enviará automáticamente otra solicitud de generación');
    expect(block.textContent).not.toContain('cargo nuevo');
    expect(block.textContent).not.toContain('El video no se pudo generar');
    expect(block.textContent).not.toContain('SUBMISSION_UNCERTAIN');
    expect(block.querySelector('[data-video-spinner]')).not.toBeNull();
    expect(block.querySelector('video')).toBeNull();
  });

  it('renders the confirming state in English too', async () => {
    routeJob(job({ status: 'submission_uncertain', submissionUncertainAt: '2026-11-25T10:01:00Z' }));
    render(<I18nProvider locale="en"><VideoJobCard jobId={JOB_ID} /></I18nProvider>);
    const block = await screen.findByRole('region', { name: 'Tool result: Video generation' });
    expect(block.textContent).toContain('We are confirming your video request with the provider');
    expect(block.textContent).toContain('TuGPT will not automatically submit another generation request');
    expect(block.textContent).not.toContain('no new charge');
  });

  it('shows the verified duration and dimensions under the finished video', async () => {
    routeJob(
      job({ status: 'completed', resultMetadata: { durationSeconds: 30.04, width: 1080, height: 1920, hasAudio: true } }),
      { url: 'https://signed.example.test/v.mp4', expiresIn: 3600 },
    );
    card();
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de video' });
    await screen.findByText(/0:30 · 1080×1920/);
    expect(block.querySelector('video')).not.toBeNull();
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
    // The finished artifact can also be downloaded from the card, as on the
    // media detail page — previously the card offered playback only.
    const download = screen.getByRole('link', { name: 'Descargar video' });
    expect(download.getAttribute('href')).toBe('https://storage.test/media/signed.mp4?token=abc');
    expect(download.hasAttribute('download')).toBe(true);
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

  it('shows a held job as held for screening review — not running, no player, no result fetch', async () => {
    routeJob(job({
      status: 'held',
      screeningOutcome: 'MEDIA_SCREENING_HELD',
      screeningBand: 'review',
      screeningScore: 0.5,
      finishedAt: '2026-11-25T10:02:00Z',
    }));
    card();
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de video' });
    expect(block.getAttribute('data-video-state')).toBe('held');
    expect(block.querySelector('[data-tool-pill]')?.getAttribute('data-tool-pill')).toBe('not_run');
    expect(block.textContent).toContain('Este video está retenido para revisión');
    expect(block.querySelector('video')).toBeNull();
    const asked = mockFetch.mock.calls.map(([u]) => String(u));
    expect(asked.some((u) => u.endsWith('/result'))).toBe(false);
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

  it('cancels a queued job from the card and settles on the refetched cancelled record', async () => {
    const user = userEvent.setup();
    let current = job({ status: 'queued' });
    const calls: [string, RequestInit | undefined][] = [];
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      calls.push([String(url), init]);
      if (String(url).endsWith('/cancel')) {
        current = job({ status: 'cancelled', cancelReason: 'Cancelled by user', finishedAt: '2026-11-25T10:02:00Z' });
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ job: current }) });
      }
      if (String(url).endsWith('/result')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ url: 'https://signed.example.test/v.mp4', expiresIn: 3600 }) });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ job: current }) });
    });
    card();
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de video' });
    const button = screen.getByRole('button', { name: 'Cancelar generación' });
    await user.click(button);
    // The cancel went to the org-scoped cancel route as a POST.
    const cancelCall = calls.find(([url]) => url.endsWith('/cancel'));
    expect(cancelCall).toBeTruthy();
    expect(cancelCall![1]?.method).toBe('POST');
    // The route's origin/CSRF guard requires the mutation header.
    expect(cancelCall![1]?.headers).toEqual({ 'Content-Type': 'application/json', 'x-tugpt-csrf': '1' });
    // Recovery: the card settles on the job RECORD (terminal cancelled),
    // not on the POST response — and a cancelled job never asks for a
    // result URL, so it can never be delivered from this card.
    await waitFor(() => expect(block.getAttribute('data-video-state')).toBe('cancelled'));
    expect(block.textContent).toContain('La generación del video se canceló.');
    expect(screen.queryByRole('button', { name: 'Cancelar generación' })).toBeNull();
    expect(calls.some(([url]) => url.endsWith('/result'))).toBe(false);
    expect(block.querySelector('video')).toBeNull();
  });

  it('offers cancel with the provider note while processing and while submission is uncertain', async () => {
    routeJob(job({ status: 'processing' }));
    const { unmount } = card();
    await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de video' });
    expect(screen.getByRole('button', { name: 'Cancelar generación' })).toBeTruthy();
    expect(screen.getByText(/Cancelar detiene este trabajo en TuGPT/)).toBeTruthy();
    unmount();
    cleanup();
    routeJob(job({ status: 'submission_uncertain', submissionUncertainAt: '2026-11-25T10:01:00Z' }));
    card();
    await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de video' });
    expect(screen.getByRole('button', { name: 'Cancelar generación' })).toBeTruthy();
  });

  it('offers no cancel control once the job is terminal', async () => {
    routeJob(
      job({ status: 'completed', resultPath: `org-1/${JOB_ID}.mp4`, finishedAt: '2026-11-25T10:04:00Z' }),
      { url: 'https://signed.example.test/v.mp4', expiresIn: 3600 },
    );
    card();
    await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de video' });
    await waitFor(() => expect(document.querySelector('video')).not.toBeNull());
    expect(screen.queryByRole('button', { name: 'Cancelar generación' })).toBeNull();
  });

  it('keeps the job state and re-enables the control when the cancel request fails', async () => {
    const user = userEvent.setup();
    mockFetch.mockImplementation((url: string) => {
      if (String(url).endsWith('/cancel')) return Promise.reject(new Error('offline'));
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ job: job({ status: 'processing' }) }) });
    });
    card();
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de video' });
    const button = screen.getByRole('button', { name: 'Cancelar generación' });
    await user.click(button);
    // The failure is shown, the job is NOT locally marked cancelled,
    // and the control is usable again — the record is the only truth.
    await screen.findByText('No se pudo cancelar la generación.');
    expect(block.getAttribute('data-video-state')).toBe('processing');
    expect(button.hasAttribute('disabled')).toBe(false);
    expect(block.textContent).not.toContain('La generación del video se canceló.');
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

  it('recovers after a reload mid-generation: stored line only, progress resumes, result plays (Wave 4)', async () => {
    vi.useFakeTimers();
    try {
      const processing = job({ status: 'processing', progressPercent: 42, progressStage: 'generating' });
      const completed = job({
        status: 'completed', resultPath: `org-1/${JOB_ID}.mp4`, finishedAt: '2026-11-25T10:04:00Z',
      });
      let jobFetches = 0;
      mockFetch.mockImplementation((url: string) => {
        if (String(url).endsWith('/result')) {
          return Promise.resolve({
            ok: true, status: 200,
            json: async () => ({ url: 'https://storage.test/media/signed.mp4?token=x', expiresIn: 300 }),
          });
        }
        jobFetches += 1;
        return Promise.resolve({
          ok: true, status: 200,
          json: async () => ({ job: jobFetches <= 2 ? processing : completed }),
        });
      });
      const tree = () => (
        <I18nProvider locale="es">
          <Conversation
            messages={[
              msg({ id: 'u1', role: 'user', content: 'Haz un video de la tienda' }),
              msg({ id: 'tl1', content: `TuGPT responded (video job ${JOB_ID})`, capabilityKey: 'video.generate' }),
            ]}
            approvals={[]}
            live={null}
            busy={false}
            canApprove={false}
            logRef={{ current: null }}
            onRun={vi.fn(async () => ({ ok: true }))}
          />
        </I18nProvider>
      );

      const first = render(tree());
      await act(async () => {});
      let block = screen.getByRole('region', { name: 'Resultado de herramienta: Generación de video' });
      expect(block.getAttribute('data-video-state')).toBe('processing');
      expect(block.textContent).toContain('42%');
      const fetchesBeforeReload = jobFetches;
      expect(fetchesBeforeReload).toBeGreaterThanOrEqual(1);

      first.unmount();
      render(tree());
      await act(async () => {});
      expect(jobFetches).toBeGreaterThan(fetchesBeforeReload);
      block = screen.getByRole('region', { name: 'Resultado de herramienta: Generación de video' });
      expect(block.getAttribute('data-video-state')).toBe('processing');
      expect(block.textContent).toContain('42%');

      await act(async () => { vi.advanceTimersByTime(5000); });
      await act(async () => {});
      block = screen.getByRole('region', { name: 'Resultado de herramienta: Generación de video' });
      expect(block.getAttribute('data-video-state')).toBe('completed');
      const video = block.querySelector('video');
      expect(video?.getAttribute('src')).toBe('https://storage.test/media/signed.mp4?token=x');
      const fetchesAtCompletion = jobFetches;
      await act(async () => { vi.advanceTimersByTime(15000); });
      expect(jobFetches).toBe(fetchesAtCompletion);
    } finally {
      vi.useRealTimers();
    }
  });
});
