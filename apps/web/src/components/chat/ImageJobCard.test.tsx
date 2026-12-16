// @vitest-environment jsdom
// The image card in a conversation follows the media job through the same
// API the Media pages use, exactly as the video card does: queued and
// generating states show the job's real status (no invented progress), a
// finished job renders through its signed URL with a download action, a
// held job is shown honestly as held for screening review with no verdict
// invented, and a dead-lettered job shows the failure with its typed code.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n/provider';
import type { MediaJob } from '@/lib/media-api/types';
import { Conversation } from './Conversation';
import { ImageJobCard } from './ImageJobCard';
import type { Message } from './types';

const JOB_ID = 'c2222222-2222-4222-8222-222222222222';

const job = (overrides: Partial<MediaJob> = {}): MediaJob => ({
  id: JOB_ID,
  kind: 'image',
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

const card = () => render(<I18nProvider locale="es"><ImageJobCard jobId={JOB_ID} /></I18nProvider>);

afterEach(() => { cleanup(); mockFetch.mockReset(); });

describe('ImageJobCard', () => {
  it('shows the queued state and the prompt, with no image yet', async () => {
    routeJob(job({ status: 'queued' }));
    card();
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de imagen' });
    expect(block.getAttribute('data-image-state')).toBe('queued');
    expect(block.textContent).toContain('En cola');
    expect(block.textContent).toContain('Una tienda al amanecer');
    expect(block.querySelector('img')).toBeNull();
  });

  it('shows the generating state while the job is processing', async () => {
    routeJob(job({ status: 'processing' }));
    card();
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de imagen' });
    expect(block.getAttribute('data-image-state')).toBe('processing');
    expect(block.textContent).toContain('Generando la imagen');
    expect(block.querySelector('img')).toBeNull();
  });

  it('shows the reported percentage when the job record carries one', async () => {
    routeJob(job({ status: 'processing', progressPercent: 42, progressStage: 'generating' }));
    card();
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de imagen' });
    expect(block.textContent).toContain('42%');
    expect(block.querySelector('[data-image-spinner]')).toBeNull();
  });

  it('shows the stage, never an invented percentage, when no figure was reported', async () => {
    routeJob(job({ status: 'processing', progressPercent: null, progressStage: 'delivering' }));
    card();
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de imagen' });
    expect(block.textContent).toContain('Preparando la imagen');
    expect(block.textContent).not.toMatch(/%/);
    expect(block.querySelector('[data-image-spinner]')).not.toBeNull();
  });

  it('shows an uncertain submission as confirming — not failed, not succeeded', async () => {
    routeJob(job({
      status: 'submission_uncertain', errorCode: 'SUBMISSION_UNCERTAIN',
      submissionUncertainAt: '2026-11-25T10:01:00Z',
    }));
    card();
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de imagen' });
    expect(block.getAttribute('data-image-state')).toBe('submission_uncertain');
    expect(block.getAttribute('data-tool-state')).not.toBe('failed');
    expect(block.textContent).toContain('Estamos confirmando tu solicitud de imagen con el proveedor');
    expect(block.textContent).not.toContain('La imagen no se pudo generar');
    expect(block.textContent).not.toContain('SUBMISSION_UNCERTAIN');
    expect(block.querySelector('img')).toBeNull();
  });

  it('renders the finished image through its signed URL, with dimensions and a download action', async () => {
    routeJob(
      job({ status: 'completed', resultPath: `org-1/${JOB_ID}.png`, resultMetadata: { width: 1024, height: 1024 }, finishedAt: '2026-11-25T10:04:00Z' }),
      { url: 'https://storage.test/media/signed.png?token=abc', expiresIn: 300 },
    );
    const { container } = card();
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    const img = container.querySelector('img')!;
    expect(img.getAttribute('src')).toBe('https://storage.test/media/signed.png?token=abc');
    expect(img.getAttribute('alt')).toBe('Una tienda al amanecer');
    expect(await screen.findByText(/1024×1024/)).toBeTruthy();
    const download = screen.getByRole('link', { name: 'Descargar imagen' });
    expect(download.getAttribute('href')).toBe('https://storage.test/media/signed.png?token=abc');
    expect(download.hasAttribute('download')).toBe(true);
    const asked = mockFetch.mock.calls.map(([u]) => String(u));
    expect(asked).toContain(`/api/v1/media/jobs/${JOB_ID}`);
    expect(asked).toContain(`/api/v1/media/jobs/${JOB_ID}/result`);
  });

  it('shows the failure with its typed code when the job dead-letters', async () => {
    routeJob(job({ status: 'dead_lettered', errorCode: 'P3M42', finishedAt: '2026-11-25T10:04:00Z' }));
    card();
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de imagen' });
    expect(block.getAttribute('data-image-state')).toBe('dead_lettered');
    expect(block.getAttribute('data-tool-state')).toBe('failed');
    expect(block.textContent).toContain('La imagen no se pudo generar');
    expect(block.querySelector('details')?.textContent).toContain('P3M42');
    expect(block.querySelector('img')).toBeNull();
  });

  it('shows a held job as held for screening review — honestly, with no verdict, score, image or result fetch', async () => {
    routeJob(job({
      status: 'held',
      screeningOutcome: 'MEDIA_SCREENING_HELD',
      screeningBand: 'review',
      screeningScore: 0.5,
      finishedAt: '2026-11-25T10:02:00Z',
    }));
    card();
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de imagen' });
    expect(block.getAttribute('data-image-state')).toBe('held');
    expect(block.querySelector('[data-tool-pill]')?.getAttribute('data-tool-pill')).toBe('not_run');
    expect(block.textContent).toContain('Esta imagen está retenida para revisión');
    // No invented verdict: the raw outcome code and the score never render.
    expect(block.textContent).not.toContain('MEDIA_SCREENING_HELD');
    expect(block.textContent).not.toContain('0.5');
    expect(block.querySelector('img')).toBeNull();
    const asked = mockFetch.mock.calls.map(([u]) => String(u));
    expect(asked.some((u) => u.endsWith('/result'))).toBe(false);
  });

  it('shows a cancelled job as cancelled — not failed, not running, no image, no result fetch', async () => {
    routeJob(job({ status: 'cancelled', cancelReason: 'Cancelled by user', finishedAt: '2026-11-25T10:02:00Z' }));
    card();
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de imagen' });
    expect(block.getAttribute('data-image-state')).toBe('cancelled');
    expect(block.getAttribute('data-tool-state')).not.toBe('failed');
    expect(block.querySelector('[data-tool-pill]')?.getAttribute('data-tool-pill')).toBe('not_run');
    expect(block.textContent).toContain('La generación de la imagen se canceló.');
    expect(block.querySelector('img')).toBeNull();
    const asked = mockFetch.mock.calls.map(([u]) => String(u));
    expect(asked).not.toContain(`/api/v1/media/jobs/${JOB_ID}/result`);
  });

  it('offers a retry when the job state cannot be loaded', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    card();
    const block = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de imagen' });
    expect(block.textContent).toContain('No se pudo cargar el estado de la imagen');
    expect(screen.getByRole('button', { name: 'Reintentar' })).toBeTruthy();
  });

  it('renders the card in English too', async () => {
    routeJob(job({ status: 'queued' }));
    render(<I18nProvider locale="en"><ImageJobCard jobId={JOB_ID} /></I18nProvider>);
    const block = await screen.findByRole('region', { name: 'Tool result: Image generation' });
    expect(block.textContent).toContain('Queued: the image will be generated shortly.');
  });
});

describe('Conversation image tool messages', () => {
  const msg = (over: Partial<Message>): Message => ({
    id: 'm1', role: 'tool', content: '', status: 'complete', mentions: [], capabilityKey: null, ...over,
  });

  it('renders the image card for a stored image line (the reload path) and the generic card for other tools', async () => {
    routeJob(job({ status: 'queued' }));
    render(
      <I18nProvider locale="es">
        <Conversation
          messages={[
            msg({ id: 'u1', role: 'user', content: 'Haz una imagen de la tienda' }),
            msg({ id: 'tl1', content: `TuGPT responded (image job ${JOB_ID})`, capabilityKey: 'image.generate' }),
            msg({ id: 'tl2', content: 'Google Calendar responded', capabilityKey: null }),
            msg({ id: 'a1', role: 'assistant', content: 'La imagen está en cola.' }),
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
    const imageBlock = await screen.findByRole('region', { name: 'Resultado de herramienta: Generación de imagen' });
    expect(imageBlock.getAttribute('data-image-state')).toBe('queued');
    expect(screen.getByRole('region', { name: 'Resultado de herramienta: Google Calendar' })).toBeTruthy();
  });

  it('recovers after a reload mid-generation: stored line only, progress resumes, result appears (Wave 4)', async () => {
    vi.useFakeTimers();
    try {
      const processing = job({ status: 'processing', progressPercent: 42, progressStage: 'generating' });
      const completed = job({
        status: 'completed', resultPath: `org-1/${JOB_ID}.png`,
        resultMetadata: { width: 1024, height: 1024 }, finishedAt: '2026-11-25T10:04:00Z',
      });
      let jobFetches = 0;
      mockFetch.mockImplementation((url: string) => {
        if (String(url).endsWith('/result')) {
          return Promise.resolve({
            ok: true, status: 200,
            json: async () => ({ url: 'https://storage.test/media/signed.png?token=x', expiresIn: 300 }),
          });
        }
        jobFetches += 1;
        // The job completes between the second and third reads: the
        // first mount and the post-reload mount see it processing, the
        // post-reload poll sees it completed.
        return Promise.resolve({
          ok: true, status: 200,
          json: async () => ({ job: jobFetches <= 2 ? processing : completed }),
        });
      });
      const tree = () => (
        <I18nProvider locale="es">
          <Conversation
            messages={[
              msg({ id: 'u1', role: 'user', content: 'Haz una imagen de la tienda' }),
              msg({ id: 'tl1', content: `TuGPT responded (image job ${JOB_ID})`, capabilityKey: 'image.generate' }),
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
      let block = screen.getByRole('region', { name: 'Resultado de herramienta: Generación de imagen' });
      expect(block.getAttribute('data-image-state')).toBe('processing');
      expect(block.textContent).toContain('42%');
      const fetchesBeforeReload = jobFetches;
      expect(fetchesBeforeReload).toBeGreaterThanOrEqual(1);

      // The reload: everything in memory is gone; only the persisted
      // conversation (the stored line) comes back.
      first.unmount();
      render(tree());
      await act(async () => {});
      // Progress resumes from a FRESH fetch of the durable job record,
      // not from anything the first mount left behind.
      expect(jobFetches).toBeGreaterThan(fetchesBeforeReload);
      block = screen.getByRole('region', { name: 'Resultado de herramienta: Generación de imagen' });
      expect(block.getAttribute('data-image-state')).toBe('processing');
      expect(block.textContent).toContain('42%');

      // The next poll observes completion; the result is fetched and
      // rendered, and polling stops at the terminal state.
      await act(async () => { vi.advanceTimersByTime(5000); });
      await act(async () => {});
      block = screen.getByRole('region', { name: 'Resultado de herramienta: Generación de imagen' });
      expect(block.getAttribute('data-image-state')).toBe('completed');
      const img = block.querySelector('img');
      expect(img?.getAttribute('src')).toBe('https://storage.test/media/signed.png?token=x');
      expect(screen.getByRole('link', { name: 'Descargar imagen' })).toBeTruthy();
      const fetchesAtCompletion = jobFetches;
      await act(async () => { vi.advanceTimersByTime(15000); });
      expect(jobFetches).toBe(fetchesAtCompletion);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not render an image card for a non-UUID image suffix', async () => {
    render(
      <I18nProvider locale="es">
        <Conversation
          messages={[msg({ id: 'tl1', content: 'TuGPT responded (image job soon)', capabilityKey: 'image.generate' })]}
          approvals={[]}
          live={null}
          busy={false}
          canApprove={false}
          logRef={{ current: null }}
          onRun={vi.fn(async () => ({ ok: true }))}
        />
      </I18nProvider>,
    );
    expect(screen.queryByRole('region', { name: 'Resultado de herramienta: Generación de imagen' })).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
